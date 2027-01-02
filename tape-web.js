'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { isUtf8 } = require('node:buffer')
const { createHash, randomUUID } = require('node:crypto')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { setImmediate: yieldToRequests } = require('node:timers/promises')
const { TapeDB, TapeDBError } = require('./tape-db')
const { postgrest } = require('./tape-postgrest')
const { TapeStore } = require('./tape-store')
const { browseSQLite, editSQLite } = require('./tape-sqlite')
const { runMaintenance } = require('./tape-maintenance-worker')
const { makeLiveLog, logRoute, readSummary, requestId, traceBody, traceEvent, traceResponse } = require('./tape-live-log')

const EDIT_LIMIT = 12 * 1024 * 1024
const IMPORT_LIMIT = 32 * 1024 * 1024
const maintenanceRoutes = { 'POST /api/verify': 'verify', 'POST /api/repair': 'repair', 'POST /api/compact': 'compact' }
const readOnlyPosts = new Set(['POST /api/find', 'POST /api/aggregate', 'POST /api/get-many'])
const requestJobs = new WeakMap()
const assets = {
	'/': ['index.html', 'text/html; charset=utf-8'],
	'/docs': ['docs.html', 'text/html; charset=utf-8'],
	'/docs/anatomy': ['anatomy.html', 'text/html; charset=utf-8'],
	'/app.js': ['app.js', 'text/javascript; charset=utf-8'],
	'/maintenance.js': ['maintenance.js', 'text/javascript; charset=utf-8'],
	'/live-log.js': ['live-log.js', 'text/javascript; charset=utf-8'],
	'/uploads.js': ['uploads.js', 'text/javascript; charset=utf-8'],
	'/style.css': ['style.css', 'text/css; charset=utf-8']
}

function progress(job, phase, unit, completed, total = null) {
	if (!job) return
	job.phase = phase
	job.updated_at = Date.now()
	job.last_progress_at = job.updated_at
	job.progress = { unit, completed, total }
}

async function* requestBytes(request, source = request) {
	const job = requestJobs.get(request)
	const declared = Number(request.headers['content-length'])
	const total = Number.isSafeInteger(declared) && declared >= 0 ? declared : null
	const trace = traceBody(request, total)
	let received = 0
	let complete = false
	progress(job, 'receiving', 'bytes', received, total)
	try {
		for await (const chunk of source) {
			received += chunk.length
			trace?.chunk(chunk)
			progress(job, 'receiving', 'bytes', received, total)
			yield chunk
		}
		complete = true
		if (job) job.phase = 'processing'
	} finally {
		trace?.finish(complete)
	}
}

async function body(request, limit = Infinity) {
	const size = Number(request.headers['content-length'])
	if (size > limit) throw new TapeDBError('request body is too large', 413)
	const chunks = []
	let received = 0
	// Keep the connection open long enough to send a 413 after an oversized stream.
	for await (const chunk of requestBytes(request, request.iterator({ destroyOnReturn: false }))) {
		received += chunk.length
		if (received > limit) {
			request.resume()
			throw new TapeDBError('request body is too large', 413)
		}
		chunks.push(chunk)
	}
	return Buffer.concat(chunks, received)
}

async function jsonBody(request) {
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new TapeDBError('expected application/json', 415)
	const data = await body(request, EDIT_LIMIT)
	try { return JSON.parse(data.toString('utf8')) }
	catch { throw new TapeDBError('invalid JSON body', 400) }
}

function send(response, data, status = 200) {
	const payload = JSON.stringify(data)
	if (payload !== undefined) traceResponse(Buffer.byteLength(payload), data)
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
	response.end(payload)
}

function requireRow(row) {
	if (!row) throw new TapeDBError('not found', 404)
	return row
}

function downloadDisposition(name) {
	return `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16))}`
}

function attachment(response, name, type) {
	response.writeHead(200, { 'Content-Type': type, 'Content-Disposition': downloadDisposition(name) })
}

function byteRange(header, size) {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header || '')
	if (!match || (!match[1] && !match[2])) return undefined
	const [, first, last] = match
	if (first && last && Number(last) < Number(first)) return undefined
	const start = first ? Number(first) : Math.max(0, size - Number(last))
	const end = Math.min(size - 1, first && last ? Number(last) : size - 1)
	return start <= end ? { start, end } : null
}

async function sendFile(request, response, file, type, download = false) {
	const { data, rawLength: size } = file
	const etag = '"' + (file.payloadSha256 ?? createHash('sha256').update(data).digest('hex')) + '"'
	const headers = request.headers
	response.setHeader('ETag', etag)
	response.setHeader('Accept-Ranges', 'bytes')
	if (headers['if-match'] && !headers['if-match'].split(',').some(tag => ['*', etag].includes(tag.trim()))) {
		response.writeHead(412)
		return response.end()
	}
	if (headers['if-none-match']?.split(',').some(tag => ['*', etag].includes(tag.trim().replace(/^W\//, '')))) {
		response.writeHead(304)
		return response.end()
	}
	const head = request.method === 'HEAD'
	const range = !head && (!headers['if-range'] || headers['if-range'] === etag) ? byteRange(headers.range, size) : undefined
	if (range === null) {
		response.writeHead(416, { 'Content-Range': `bytes */${size}` })
		return response.end()
	}
	const start = range?.start ?? 0
	const end = range ? range.end + 1 : size
	if (range) response.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
	if (download) response.setHeader('Content-Disposition', downloadDisposition(path.posix.basename(file.path)))
	response.writeHead(range ? 206 : 200, { 'Content-Type': type, 'Content-Length': end - start })
	if (head) return response.end()
	traceEvent('tape', 'Reading file bytes', { path: file.path, start, end, bytes: end - start, size, ranged: Boolean(range) })
	if (data) return response.end(data.subarray(start, end))
	await pipeline(Readable.from(file.read(start, end)), response)
}

function previewType(data) {
	if (data.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) return 'application/vnd.sqlite3'
	if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
	if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
	if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif'
	if (data.toString('latin1', 0, 4) === 'RIFF') {
		const format = data.toString('latin1', 8, 12)
		if (format === 'WEBP') return 'image/webp'
		if (format === 'WAVE') return 'audio/wav'
	}
	if (data.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4'
	if (data.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg'
	return null
}

function filePrefix(file, limit) {
	const end = Math.min(file.rawLength, limit)
	return file.data?.subarray(0, end) ?? Buffer.concat([...file.read(0, end)], end)
}

function filePreview(file) {
	const limit = 64 * 1024
	const data = filePrefix(file, limit)
	const result = { path: file.path, bytes: file.rawLength }
	const media = previewType(data)
	if (media) return { ...result, type: media }
	let sample = data
	for (let i = 0; file.rawLength > limit && i < 3 && !isUtf8(sample); i++) sample = sample.subarray(0, -1)
	if (isUtf8(sample)) {
		const text = sample.toString('utf8')
		if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return { ...result, type: 'text/plain', text, truncated: sample.length < file.rawLength }
	}
	return { ...result, type: 'application/octet-stream', hex: data.subarray(0, 256).toString('hex') }
}

async function upload(request) {
	const contentType = request.headers['content-type'] || ''
	if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) throw new TapeDBError('expected a multipart file upload', 415)
	const bytes = await body(request)
	let form
	let paths
	try {
		form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData()
		paths = JSON.parse(form.get('paths'))
	} catch { throw new TapeDBError('invalid multipart upload', 400) }
	const files = form.getAll('files')
	if (!Array.isArray(paths) || paths.length !== files.length || !files.length) throw new TapeDBError('upload requires files and matching paths', 400)
	traceEvent('http', 'Multipart files', { files: files.length, parts: files.slice(0, 32).map((file, i) =>
		({ path: paths[i], name: file.name, bytes: file.size, content_type: file.type })), omitted_parts: Math.max(0, files.length - 32) })
	return Promise.all(files.map(async (file, i) => {
		if (!(file instanceof File)) throw new TapeDBError('upload part is not a file', 400)
		return { path: paths[i], data: Buffer.from(await file.arrayBuffer()) }
	}))
}

async function route(db, request, response, url) {
	const get = key => url.searchParams.get(key) ?? undefined
	const collection = get('collection')
	const id = get('id')
	const key = request.method + ' ' + url.pathname
	switch (key) {
		case 'GET /api/maintenance': return send(response, db.maintenance(get('workspace') === undefined ? undefined : Number(get('workspace'))))
		case 'GET /api/collections': return send(response, db.collections())
		case 'GET /api/document': return send(response, requireRow(db.get(collection, id)))
		case 'POST /api/document': return send(response, db.saveDocument(collection, id, (await jsonBody(request)).document), id === undefined ? 201 : 200)
		case 'PATCH /api/document': return send(response, db.mergeDocument(collection, id, (await jsonBody(request)).changes))
		case 'DELETE /api/document': return send(response, db.deleteDocument(collection, id))
		case 'POST /api/put': {
			const { document } = await jsonBody(request)
			return send(response, db.put(collection, id, document))
		}
		case 'POST /api/push': {
			const { document } = await jsonBody(request)
			return send(response, db.push(collection, document), 201)
		}
		case 'POST /api/patch': {
			const { changes } = await jsonBody(request)
			return send(response, db.patch(collection, id, changes))
		}
		case 'POST /api/batch': return send(response, db.batch(collection, (await jsonBody(request)).operations))
		case 'POST /api/transact': return send(response, db.transact(collection, (await jsonBody(request)).operations))
		case 'POST /api/get-many': return send(response, db.getMany(collection, (await jsonBody(request)).ids))
		case 'POST /api/delete': return send(response, db.delete(collection, id))
		case 'POST /api/find': return send(response, db.find(collection, await jsonBody(request)))
		case 'POST /api/aggregate': return send(response, db.aggregate(collection, await jsonBody(request)))
		case 'POST /api/index': return send(response, db.index(collection, (await jsonBody(request)).field))
		case 'POST /api/flush': return send(response, db.flush())
		case 'POST /api/discard': return send(response, db.discard())
		case 'GET /api/staged': return send(response, db.stagedChanges({ offset: get('offset'), limit: get('limit') }))
		case 'POST /api/unstage': return send(response, db.unstage(await jsonBody(request)))
		case 'POST /api/maintenance-settings': return send(response, db.queueMaintenance(await jsonBody(request)))
		case 'GET /api/export': {
			let where
			try { if (get('where') !== undefined) where = JSON.parse(get('where')) }
			catch { throw new TapeDBError('invalid export filter JSON', 400) }
			db.find(collection, { where, limit: 1 })
			attachment(response, collection + '.ndjson', 'application/x-ndjson')
			await pipeline(Readable.from(db.exportJSONL(collection, { where })), response)
			return
		}
		case 'POST /api/import': {
			const job = requestJobs.get(request)
			const data = await body(request, IMPORT_LIMIT)
			progress(job, 'importing', 'records', 0)
			const result = await db.importJSONL(collection, Readable.from([data]), { onProgress: count => {
				progress(job, 'importing', 'records', count)
				traceEvent('tape', 'NDJSON batch committed', { collection, records_committed: count })
				return yieldToRequests()
			} })
			return send(response, result)
		}
		case 'GET /api/files': return send(response, db.listFiles(get('directory') || '', { after: get('after'), limit: Math.max(1, Math.min(1000, Number(get('limit')) || 200)) }))
		case 'GET /api/search-files': return send(response, db.searchFiles(get('query'), { directory: get('directory'), after: get('after') }))
		case 'GET /api/file-preview': return send(response, filePreview(requireRow(db.openFile(get('path')))))
		case 'HEAD /api/file-inline':
		case 'GET /api/file-inline': {
			const file = requireRow(db.openFile(get('path')))
			const type = previewType(filePrefix(file, 16))
			if (!type || !/^(image|audio|video)\//.test(type)) throw new TapeDBError('this file has no inline media preview', 415)
			return sendFile(request, response, file, type)
		}
		case 'HEAD /api/file':
		case 'GET /api/file': return sendFile(request, response, requireRow(db.openFile(get('path'))), 'application/octet-stream', true)
		case 'POST /api/file': return send(response, db.putFile(get('path'), await body(request, db.availableFileDraftBytes(get('path')))), 201)
		case 'PUT /api/file': {
			const length = request.headers['content-length']
			const result = await db.writeFile(get('path'), requestBytes(request), { size: length === undefined ? undefined : Number(length) })
			progress(requestJobs.get(request), 'committed', 'files', result.files, result.files)
			return send(response, result)
		}
		case 'POST /api/upload': {
			const files = await upload(request)
			const result = db.storeFiles(files)
			progress(requestJobs.get(request), 'committed', 'files', result.files, files.length)
			return send(response, result, 201)
		}
		case 'POST /api/move-file': return send(response, db.moveFile(get('path'), (await jsonBody(request)).destination))
		case 'DELETE /api/file': return send(response, db.removeFile(get('path')))
		case 'GET /api/sqlite': return send(response, browseSQLite(db, get('path'), get('table'), get('offset')))
		case 'POST /api/sqlite': return send(response, editSQLite(db, get('path'), get('table'), await jsonBody(request)))
		case 'DELETE /api/sqlite': return send(response, editSQLite(db, get('path'), get('table'), await jsonBody(request), true))
		case 'POST /api/remove-file': return send(response, db.deleteFile(get('path')))
		case 'GET /api/preview': {
			const format = get('format') ?? 'braille'
			const count = get('rows') === undefined ? 8 : Number(get('rows'))
			if (!['braille', 'hex'].includes(format) || !Number.isInteger(count) || count < 1 || count > 200)
				throw new TapeDBError('choose Braille or hex and 1–200 rows', 400)
			return send(response, { rows: TapeStore.preview(db.store.filePath, count, format) })
		}
		case 'GET /api/tape-map': {
			const page = Number(get('page') ?? 0)
			const maxRows = Number(get('rows') ?? 32)
			const from = get('from') === undefined ? undefined : Number(get('from'))
			if (!Number.isSafeInteger(page) || page < 0 || !Number.isInteger(maxRows) || maxRows < 16 || maxRows > 256 ||
				from !== undefined && (!Number.isSafeInteger(from) || from < 0))
				throw new TapeDBError('choose a nonnegative page and 16–256 rows', 400)
			return send(response, requireRow(db.fileMap(get('path'), { page, from, maxRows, lens: get('lens'), directory: get('directory') === 'true', after: get('after') })))
		}
		case 'GET /api/tape-map/range': {
			const fields = { start: get('start'), length: get('length'), page: get('page') ?? '0', maxRows: get('rows') ?? '192', offset: get('offset') ?? '0' }
			if (Object.values(fields).some(value => !/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value))))
				throw new TapeDBError('choose a byte offset and range length', 400)
			const options = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Number(value)]))
			options.hash = get('hash')
			if (!options.length || options.length > 65536 || options.maxRows < 16 || options.maxRows > 256 ||
				!Number.isSafeInteger(options.start + options.length) || options.hash !== undefined && !/^[a-f0-9]{64}$/.test(options.hash))
				throw new TapeDBError('choose a range of 1–65,536 bytes and 16–256 rows', 400)
			const result = await db.fileMapRange(options)
			if (result.stale) throw new TapeDBError('those bytes have moved since this operation was recorded', 409)
			return send(response, result)
		}
		case 'GET /api/tape-map/cell': {
			const fields = { segment: get('segment'), sequence: get('sequence'), column: get('column'), offset: get('offset') ?? '0' }
			if (get('revision') !== undefined) fields.revision = get('revision')
			if (Object.values(fields).some(value => !/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) || Number(fields.column) >= 128)
				throw new TapeDBError('choose a segment, row sequence and byte column from 0 to 127', 400)
			const result = requireRow(await db.fileMapCell(Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, Number(value)]))))
			if (result.stale) throw new TapeDBError('the tape map changed. Refresh its rows before inspecting a byte.', 409)
			return send(response, result)
		}
		default: throw new TapeDBError('route not found', 404)
	}
}

function libraryPath(root, relative, creating = false) {
	if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new TapeDBError('use a path inside the tape library', 400)
	const candidate = path.resolve(root, relative)
	const inRoot = value => {
		const fromRoot = path.relative(root, value)
		return fromRoot !== '..' && !fromRoot.startsWith('..' + path.sep) && !path.isAbsolute(fromRoot)
	}
	if (!inRoot(candidate)) throw new TapeDBError('path is outside the tape library', 403)
	let actual
	try { actual = creating ? path.join(fs.realpathSync(path.dirname(candidate)), path.basename(candidate)) : fs.realpathSync(candidate) }
	catch (error) { if (error.code === 'ENOENT') throw new TapeDBError('library path not found', 404); throw error }
	if (!inRoot(actual)) throw new TapeDBError('path is outside the tape library', 403)
	return actual
}

function tapeLockStatus(file, now) {
	const lock = file + '.lock'
	try {
		const stat = fs.lstatSync(lock)
		const age_ms = Math.max(0, now - stat.mtimeMs)
		if (!stat.isFile() || stat.size > 32) return { state: 'unknown', age_ms }
		const pid = Number(fs.readFileSync(lock, 'utf8'))
		if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return { state: 'unknown', age_ms }
		try { process.kill(pid, 0); return { state: 'live', pid, age_ms } }
		catch (error) { return { state: error.code === 'ESRCH' ? 'stale' : 'unknown', pid, age_ms } }
	} catch (error) { return error.code === 'ENOENT' ? null : { state: 'unknown' } }
}

function maintenanceProgress(event) {
	if (event.groups !== undefined) return { unit: 'groups', completed: event.groups, total: event.total_groups ?? null }
	if (event.bytes_scanned !== undefined) return { unit: 'bytes', completed: event.bytes_scanned, total: event.total_bytes ?? null }
	if (event.bytes !== undefined) return { unit: 'bytes', completed: event.bytes, total: event.total ?? null }
	if (event.records !== undefined) return { unit: 'records', completed: event.records, total: event.total_records ?? null }
	return null
}

function operationView(job) {
	if (!job) return null
	const measured = job.progress
	return measured?.total > 0 ? { ...job, progress: { ...measured, percent: Math.floor(measured.completed * 100 / measured.total) } } : job
}

function makeServer(db, { library = db ? path.dirname(db.store.filePath) : process.cwd(), readOnly = db?.store.readOnly ?? false,
	maintenanceRunner = runMaintenance } = {}) {
	const root = fs.realpathSync(library)
	const observe = opened => {
		if (!opened) return opened
		const { store } = opened
		const name = path.basename(store.filePath)
		const diagnostics = {
			activity: (event, details, level) => traceEvent('tape', event, { tape: name, ...details }, level),
			readSummary: () => readSummary(name)
		}
		for (const part of [store, ...(store.segments ?? [])]) part.options = { ...part.options, ...diagnostics }
		return opened
	}
	let tape = observe(db)
	let mountId = tape ? randomUUID() : null
	let writes = Promise.resolve()
	let activeRequests = 0
	const serverId = randomUUID()
	const liveLog = makeLiveLog(serverId)
	let statusSequence = 0
	let activeMaintenance = null
	let lastMaintenance = null
	let maintenanceTapeInfo
	let serverClosed = false
	const queued = new Set()
	let running = null
	let lastRequest = null
	let lastFailure = null
	let lastSuccess = null
	let cachedInfo
	const status = () => {
		if (!tape) return { attached: false, readOnly: true, staged: 0 }
		const { store } = tape
		if (cachedInfo?.index !== store.indexEntries)
			cachedInfo = { index: store.indexEntries, description: store.describe() }
		return { ...cachedInfo.description, attached: true, readOnly: store.readOnly, staged: tape.pending.size, stagedBytes: tape.pendingBytes,
			canCreate: !readOnly, mountId, name: path.basename(store.filePath),
			libraryPath: path.relative(root, store.filePath).split(path.sep).join('/') }
	}
	const finishRequest = (job, response, error, rejection) => {
		const finished = Date.now()
		job.updated_at = job.finished_at = finished
		job.mount_id = mountId
		if (error) {
			const lockPath = tape && tape.store.filePath + '.lock'
			const locked = error.code === 'EEXIST' && lockPath && [lockPath, lockPath + '.reap'].includes(error.path)
			job.state = rejection || locked ? 'blocked' : 'failed'
			job.error = {
				code: rejection ?? (locked ? 'TAPE_LOCKED' : error.status ? 'REQUEST_REJECTED' : 'OPERATION_FAILED'),
				http_status: response.headersSent ? response.statusCode : error.status || 500, message: String(error.message ?? error).slice(0, 1024)
			}
			lastFailure = job
		} else {
			job.state = 'completed'
			if (readOnlyPosts.has(job.route)) return
			lastSuccess = job
		}
		lastRequest = job
	}
	const maintenanceStatus = () => {
		const now = Date.now()
		const physicalLock = tape ? tapeLockStatus(tape.store.filePath, now) : null
		const trackedLock = physicalLock?.pid === process.pid && tape?.store.writingFile && running?.route === 'PUT /api/file'
		const lock = physicalLock && !activeMaintenance && !trackedLock
			? { state: physicalLock.state, ...(physicalLock.pid !== undefined && { pid: physicalLock.pid }) } : null
		const belongsToMount = mountId && (lastMaintenance?.mount_id === mountId || lastMaintenance?.opened_mount_id === mountId)
		const last = belongsToMount || !mountId && lastMaintenance?.detached ? lastMaintenance : null
		const recent = lastRequest?.mount_id === mountId ? lastRequest : null
		const failure = lastFailure?.mount_id === mountId ? lastFailure : null
		const success = lastSuccess?.mount_id === mountId ? lastSuccess : null
		const next = queued.values().next().value
		const activity = {
			state: running ? 'running' : queued.size ? 'queued' : physicalLock && recent?.state !== 'blocked' ? 'unknown' : recent?.state ?? 'idle',
			active: operationView(running), queue: { count: queued.size, next: next ? { ...next, blocked_by: running?.id ?? null } : null },
			last: operationView(recent), last_failure: operationView(failure), last_success_at: success?.finished_at ?? null,
			lock: physicalLock ? { ...physicalLock, pid: physicalLock.pid ?? null, age_ms: physicalLock.age_ms ?? null,
				source: trackedLock ? 'server' : 'untracked', operation_id: trackedLock ? running.id : null } : null
		}
		return { state: activeMaintenance ? 'running' : lock ? 'unknown' : last?.state ?? 'idle',
			server_id: serverId, sequence: ++statusSequence, mount_id: mountId, attached: Boolean(tape), observed_at: now, active: activeMaintenance, last, lock, activity }
	}
	async function handle(request, response) {
		response.setHeader('X-Content-Type-Options', 'nosniff')
		response.setHeader('Cache-Control', 'no-store')
		response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		let rest = false
		let job
		let liveError
		try {
			const port = request.socket.localPort
			const host = request.headers.host
			if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new TapeDBError('use the local server address', 403)
			if (request.headers.origin && request.headers.origin !== `http://${host}`) throw new TapeDBError('cross-origin requests are disabled', 403)
			const url = new URL(request.url, `http://${host}`)
			rest = url.pathname.startsWith('/rest/v1/')
			if (url.pathname === logRoute && request.method === 'GET') {
				const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : undefined
				if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new TapeDBError('choose a nonnegative log cursor', 400)
				return send(response, liveLog.snapshot({ after, server: url.searchParams.get('server') }))
			}
			if (rest || url.pathname.startsWith('/api/')) {
				const action = async () => {
					const key = request.method + ' ' + url.pathname
					if (key === 'GET /api/info') return send(response, { ...(maintenanceTapeInfo ?? status()), maintenance: maintenanceStatus() })
					if (key === 'GET /api/maintenance/status') return send(response, maintenanceStatus())
					if (key === 'GET /api/tapes') {
						const directory = libraryPath(root, url.searchParams.get('directory') ?? '')
						if (!fs.statSync(directory).isDirectory()) throw new TapeDBError('choose a directory', 400)
						const entries = fs.readdirSync(directory, { withFileTypes: true })
							.filter(entry => entry.isDirectory() || entry.isFile() && /\.(tape|bin)$/i.test(entry.name))
							.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
							.map(entry => ({ name: entry.name, path: path.relative(root, path.join(directory, entry.name)).split(path.sep).join('/'), directory: entry.isDirectory() }))
						const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0))
						return send(response, { root, directory: path.relative(root, directory).split(path.sep).join('/'),
							entries: entries.slice(offset, offset + 200), next: offset + 200 < entries.length ? offset + 200 : null, canCreate: !readOnly })
					}
					if (activeMaintenance) throw new TapeDBError('wait for tape maintenance to finish', 409)
					if (['POST /api/tape/open', 'POST /api/tape/create', 'POST /api/tape/eject'].includes(key)) {
						const eject = key.endsWith('/eject')
						const create = key.endsWith('/create')
						const input = eject ? {} : await jsonBody(request)
						if (tape?.pending.size) throw new TapeDBError('commit or discard staged changes before switching tapes', 409)
						if (activeRequests) throw new TapeDBError('wait for the current tape request to finish', 409)
						if (create && readOnly) throw new TapeDBError('the workspace is read-only', 403)
						let next = null
						if (!eject) {
							const openReadOnly = readOnly || !create && input?.readOnly === true
							const file = libraryPath(root, input?.path, create)
							if (!/\.(tape|bin)$/i.test(file)) throw new TapeDBError('choose a .tape or .bin file', 400)
							if (create && fs.existsSync(file)) throw new TapeDBError('a tape with that name already exists', 409)
							if (!create && !fs.statSync(file).isFile()) throw new TapeDBError('choose a tape file', 400)
							if (!create && tape && tape.store.readOnly === openReadOnly && fs.realpathSync(tape.store.filePath) === file) return send(response, status())
							traceEvent('tape', create ? 'Creating tape' : 'Opening tape', { tape: input.path, read_only: openReadOnly })
							try { next = observe(TapeDB.open(file, { create, readOnly: openReadOnly, redundancy: input?.redundancy !== false })) }
							catch (error) {
								if (error.message === 'no valid v9 tape rows were found') throw new TapeDBError('this file contains no readable TapeStore rows', 422)
								throw error
							}
						}
						tape?.close()
						tape = next
						mountId = tape ? randomUUID() : null
						traceEvent('tape', tape ? 'Tape mounted' : 'Tape ejected', { mount_id: mountId, tape: input.path })
						return send(response, status(), create ? 201 : 200)
					}
					if ((key === 'POST /api/upload' || key === 'PUT /api/file') && request.headers['x-tapestore-mount'] !== undefined &&
						(!tape || request.headers['x-tapestore-mount'] !== mountId)) {
						request.resume()
						throw new TapeDBError('the tape changed since this upload was queued', 409)
					}
					if (!tape) throw new TapeDBError('open a tape first', 409)
					const live = key === 'POST /api/maintenance/live'
					if (live || Object.hasOwn(maintenanceRoutes, key)) {
						const input = live || key === 'POST /api/compact' && request.headers['content-type'] ? (await jsonBody(request)) || {} : {}
						const { workspaceBytes, destination } = input
						const operation = live ? input.operation : maintenanceRoutes[key]
						if (!['verify', 'repair', 'compact', 'recover'].includes(operation)) throw new TapeDBError('choose verify, repair, compact, or recover', 400)
						if (workspaceBytes !== undefined && (!Number.isSafeInteger(workspaceBytes) || workspaceBytes < 256 * 1024 || workspaceBytes > 256 * 1024 ** 2))
							throw new TapeDBError('workspace must be between 256 KiB and 256 MiB', 400)
						if (activeRequests) throw new TapeDBError('wait for the current tape request to finish', 409)
						const { store, pending } = tape
						let output
						if (operation === 'recover') {
							if (readOnly) throw new TapeDBError('the workspace is read-only', 403)
							output = libraryPath(root, destination, true)
							if (!/\.(tape|bin)$/i.test(output)) throw new TapeDBError('choose a destination ending in .bin or .tape', 400)
							if (fs.existsSync(output)) throw new TapeDBError('a tape with that name already exists', 409)
						} else if (operation !== 'verify' && store.readOnly) throw new TapeDBError('the tape is read-only', 403)
						if (operation !== 'verify' && (live || operation === 'compact') && pending.size)
							throw new TapeDBError('commit or discard staged changes before maintenance', 409)
						const released = operation === 'repair' || operation === 'compact'
						const mounted = status()
						if (released) store.close(false)
						maintenanceTapeInfo = mounted
						activeMaintenance = Object.assign(job, { operation, tape: mounted.libraryPath, phase: 'starting', progress: null })
						traceEvent('maintenance', 'Maintenance started', { operation, tape: mounted.libraryPath, workspace_bytes: workspaceBytes })
						const publish = event => { if (live && !response.destroyed) response.write(JSON.stringify(event) + '\n') }
						const update = event => {
							const now = Date.now()
							Object.assign(activeMaintenance, { phase: event.phase, stage: event.stage ?? null, segment: event.segment ?? null,
								total_segments: event.total_segments ?? null, updated_at: now, last_progress_at: now, progress: maintenanceProgress(event) })
							const { capture, type, phase, ...details } = event
							traceEvent('maintenance', phase ?? 'Maintenance progress', { operation, ...details })
							publish(event)
						}
						const finish = (state, details) => {
							const finished = Date.now()
							lastMaintenance = { ...activeMaintenance, ...details, state, updated_at: finished, finished_at: finished }
							activeMaintenance = null
							maintenanceTapeInfo = null
						}
						try {
							if (live) {
								response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
								response.flushHeaders()
							}
							const storeOptions = Object.fromEntries(Object.entries(store.options).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)))
							const result = await maintenanceRunner({ file: store.filePath, operation, workspaceBytes, destination: output, storeOptions, trace: live }, update)
							update({ type: 'progress', phase: 'reopening' })
							if (output && !store.closed) {
								const next = observe(TapeDB.open(output))
								tape.close()
								tape = next
								mountId = randomUUID()
								result.opened = path.relative(root, output).split(path.sep).join('/')
							} else if (released && !serverClosed) {
								store._reload()
							} else if (!store.closed) {
								const current = fs.statSync(store.filePath)
								if (operation !== 'verify' || store.openSize !== current.size || store.openMtime !== current.mtimeMs) store._reload()
							}
							const { omitted, segments, unreadable_files, ...summary } = result
							finish('completed', { result: summary, ...(result.opened && { opened_mount_id: mountId }) })
							traceEvent('maintenance', 'Maintenance completed', { operation, ...summary })
							if (!live) return send(response, result)
							publish({ type: 'result', result })
						} catch (error) {
							if (activeMaintenance && released && !serverClosed) {
								try { store._reload() }
								catch { tape = null; mountId = null }
							}
							if (activeMaintenance) finish('failed', { error: error.message, detached: !tape })
							traceEvent('maintenance', 'Maintenance failed', { operation, message: error.message }, 'error')
							if (!live) throw error
							liveError = error
							publish({ type: 'error', error: error.message })
						} finally {
							if (live) response.end()
						}
						return
					}
					activeRequests++
					try {
						return await (rest ? postgrest(tape, request, response, url, { jsonBody, send }) : route(tape, request, response, url))
					} finally { activeRequests-- }
				}
				if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) await action()
				else {
					if (!rest && request.headers['x-tapestore-request'] !== 'local') throw new TapeDBError('write requests require X-TapeStore-Request: local', 403)
					const route = request.method + ' ' + url.pathname
					const now = Date.now()
					job = { id: requestId() ?? randomUUID(), mount_id: mountId, route,
						operation: route === 'PUT /api/file' ? 'upload' : rest ? 'rest' : url.pathname.slice(5),
						collection: url.searchParams.get('collection')?.slice(0, 64) ?? null,
						state: 'queued', phase: 'waiting', queued_at: now, started_at: null, updated_at: now, last_progress_at: null, progress: null }
					requestJobs.set(request, job)
					response.setHeader('X-TapeStore-Operation', job.id)
					if (activeMaintenance) {
						request.resume()
						const error = new TapeDBError('wait for tape maintenance to finish', 409)
						job.blocked_by = activeMaintenance.id
						finishRequest(job, response, error, 'MAINTENANCE_ACTIVE')
						throw error
					}
					queued.add(job)
					traceEvent(null, 'Request queued', { waiting: queued.size, blocked_by: running?.id ?? null })
					const work = writes.then(async () => {
						queued.delete(job)
						running = job
						Object.assign(job, { state: 'running', phase: 'processing', mount_id: mountId, started_at: Date.now(), updated_at: Date.now() })
						traceEvent(null, 'Request started', { waited_ms: job.started_at - job.queued_at, mount_id: mountId })
						try {
							await action()
							finishRequest(job, response, liveError)
						} catch (error) {
							finishRequest(job, response, error)
							throw error
						} finally { running = null }
					})
					writes = work.catch(() => {})
					await work
				}
				return
			}
			const asset = Object.hasOwn(assets, url.pathname) && assets[url.pathname]
			if (request.method !== 'GET' || !asset) throw new TapeDBError('page not found', 404)
			if (url.pathname === '/docs/anatomy') response.setHeader('Content-Security-Policy',
				"sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
			const [name, type] = asset
			const contents = await fs.promises.readFile(path.join(__dirname, 'web', name))
			traceResponse(contents.length)
			response.writeHead(200, { 'Content-Type': type })
			response.end(contents)
		} catch (error) {
			traceEvent(null, 'Request failed', { status: error.status || 500, code: error.code, message: error.message },
				error.status && error.status < 500 ? 'warning' : 'error')
			if (response.headersSent) response.destroy()
			else send(response, rest ? { code: 'TAPESTORE', message: error.message, details: null, hint: null } : { error: error.message }, error.status || 500)
		}
	}
	const server = http.createServer({ requestTimeout: 0, headersTimeout: 30000 }, (request, response) => liveLog.trace(request, response, handle))
	server.once('listening', () => liveLog.add(null, 'system', 'TapeStore listening',
		{ address: server.address().address, port: server.address().port, tape: tape ? path.basename(tape.store.filePath) : null }))
	server.once('close', () => {
		serverClosed = true
		tape?.close()
	})
	return server
}

function run(args) {
	if (!args.length || args.includes('--help')) {
		console.log('Usage: node tape-web.js [tape] [--port 8787] [--library <directory>] [--create] [--read-only] [--no-parity]')
		return
	}
	const file = args[0]?.startsWith('--') ? null : args.shift()
	let port = 8787
	let library
	const options = {}
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--port') port = Number(args[++i])
		else if (args[i] === '--library') {
			library = args[++i]
			if (!library || library.startsWith('--')) throw new Error('--library needs a directory')
		}
		else if (args[i] === '--create') options.create = true
		else if (args[i] === '--read-only') options.readOnly = true
		else if (args[i] === '--no-parity') options.redundancy = false
		else if (args[i] === '--utf16le') continue // Compatibility with older launch commands.
		else throw new Error('unknown option ' + args[i])
	}
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer from 0 to 65535')
	if (options.create && !file) throw new Error('--create needs a tape path')
	const db = file ? TapeDB.open(file, options) : null
	const server = makeServer(db, { library, readOnly: options.readOnly })
	server.once('error', error => {
		console.error(error.message)
		db?.close()
		process.exitCode = 1
	})
	server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`))
	let stopping = false
	const close = signal => {
		if (stopping) return
		stopping = true
		process.exitCode = signal === 'SIGINT' ? 130 : 143
		server.close()
		server.closeAllConnections()
	}
	process.on('SIGINT', close)
	process.on('SIGTERM', close)
}

if (require.main === module) {
	try { run(process.argv.slice(2)) }
	catch (error) { console.error(error.message); process.exitCode = 1 }
}

module.exports = { makeServer }
