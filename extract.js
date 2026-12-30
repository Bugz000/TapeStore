if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '32'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const os = require('node:os')
const readline = require('node:readline')
const { Worker, threadId } = require('node:worker_threads')
const { choose } = require('./adapters')
const irc = require('./adapters/irc')
const zip = require('./zip')

const projectDir = path.resolve(process.env.CHAT_ARCHIVE_HOME || __dirname)
const cloudDir = path.join(projectDir, 'cloud')
const root = path.resolve(process.argv[2] || '..')
const extractorVersion = 4
const mediaExtensions = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.avif', '.svg', '.ogg', '.opus', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.mp4', '.webm', '.mov', '.avi', '.mkv', '.mpg', '.mpeg', '.3gp', '.wmv', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'])
const mediaHashCache = new Map()
const mediaIndexCache = new Map()
const mediaReferenceCache = new Map()
const mediaLocationCache = new Set()
const lockWait = new Int32Array(new SharedArrayBuffer(4))

function hashFile(file) {
	const hash = crypto.createHash('sha256')
	const handle = fs.openSync(file, 'r')
	const buffer = Buffer.alloc(1024 * 1024)
	let bytes
	try {
		do {
			bytes = fs.readSync(handle, buffer, 0, buffer.length, null)
			if (bytes) hash.update(buffer.subarray(0, bytes))
		} while (bytes)
	} finally { fs.closeSync(handle) }
	return hash.digest('hex')
}

function atomicJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true })
	const temp = file + '.' + process.pid + '.' + threadId + '.' + crypto.randomUUID() + '.tmp'
	try {
		fs.writeFileSync(temp, JSON.stringify(value, null, 2), { flag: 'wx' })
		fs.renameSync(temp, file)
	} catch (error) {
		try { fs.rmSync(temp, { force: true }) } catch {}
		throw error
	}
}

async function walkFiles(start, concurrency) {
	const pending = [start]
	const files = []
	let active = 0
	await new Promise(function (resolve) {
		function pump() {
			while (active < concurrency && pending.length) {
				const directory = pending.pop()
				active++
				fs.promises.readdir(directory, { withFileTypes: true }).then(function (entries) {
					for (const entry of entries) {
						const file = path.join(directory, entry.name)
						if (path.resolve(file) === path.resolve(projectDir)) continue
						if (entry.isDirectory() && ['node_modules', '.git'].includes(entry.name)) continue
						if (entry.isDirectory()) pending.push(file)
						else if (entry.isFile()) files.push(file)
					}
				}).catch(function () {}).finally(function () {
					active--
					if (!active && !pending.length) resolve()
					else pump()
				})
			}
			if (!active && !pending.length) resolve()
		}
		pump()
	})
	return files
}

function isMediaAttachmentPath(file) {
	return String(file).replace(/!/g, '/').replace(/\\/g, '/').split('/').some(function (part) { return part.toLowerCase() === 'media' })
}

function fileInfo(file, logicalPath, statOverride) {
	const stat = statOverride || fs.statSync(file)
	const handle = fs.openSync(file, 'r')
	const sample = Buffer.alloc(Math.min(32768, stat.size))
	let length = 0
	try { length = fs.readSync(handle, sample, 0, sample.length, 0) }
	finally { fs.closeSync(handle) }
	const bytes = sample.subarray(0, length)
	const extension = path.extname(file).toLowerCase()
	const mediaTextAttachment = extension === '.txt' && isMediaAttachmentPath(logicalPath || file)
	let format = 'unknown'
	if (bytes.subarray(0, 4).toString() === 'PK\u0003\u0004') format = 'zip'
	else if (bytes.subarray(0, 16).toString().startsWith('SQLite format 3')) format = 'sqlite'
	else if (bytes.subarray(0, 3).toString('hex') === '1f8b08') format = 'gzip'
	else if (bytes.subarray(0, 4).toString('hex') === '377abcaf') format = '7z'
	else if (bytes.subarray(0, 4).toString('hex') === '52617221') format = 'rar'
	else if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff' || bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' || bytes.subarray(0, 4).toString() === 'GIF8' || bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') format = 'media'
	else if (bytes.subarray(4, 8).toString() === 'ftyp' || bytes.subarray(0, 4).toString() === '\u001aE\xdf\xa3') format = 'media'
	else if (bytes.subarray(0, 4).toString() === 'OggS') format = 'media'
	else if (bytes.subarray(0, 4).toString() === '%PDF') format = 'media'
	else if (bytes.subarray(0, 3).toString() === 'ID3' || bytes.subarray(0, 4).toString() === 'fLaC' || bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE') format = 'media'
	else if (mediaTextAttachment) format = 'text'
	else if (['.json', '.jsonl', '.ndjson'].includes(extension) || /^\s*\{\s*"/.test(bytes.toString('utf8')) || /^\s*\[\s*(?:\{|\])/.test(bytes.toString('utf8'))) format = extension === '.jsonl' || extension === '.ndjson' ? extension.slice(1) : 'json'
	else if (extension === '.xml') format = 'xml'
	else if (/^\s*<(?:!doctype\s+html|html|\?xml|[a-z][\w:-]*[\s>])/i.test(bytes.toString('utf8'))) format = 'html'
	else if (['.html', '.htm'].includes(extension)) format = 'html'
	else if (['.csv', '.tsv'].includes(extension)) format = extension.slice(1)
	else if (mediaExtensions.has(extension)) format = 'media'
	else if (!bytes.includes(0)) format = 'text'
	return { size: stat.size, mtime_ms: stat.mtimeMs, extension, format }
}

function readPrefix(file, limit) {
	const handle = fs.openSync(file, 'r')
	const buffer = Buffer.alloc(limit)
	let length = 0
	try { length = fs.readSync(handle, buffer, 0, limit, 0) }
	finally { fs.closeSync(handle) }
	return buffer.subarray(0, length).toString('utf8')
}

function sourceId(file) {
	return crypto.createHash('sha256').update(path.resolve(file).toLowerCase()).digest('hex')
}

function entityId(source, kind, locator) {
	return crypto.createHash('sha256').update([source.id, source.content_sha256, kind, locator].join('|')).digest('hex')
}

function insideRoot(file, rootPath) {
	const relative = path.relative(path.resolve(rootPath), path.resolve(file))
	return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function writeEntity(source, kind, locator, fields) {
	const id = entityId(source, kind, locator)
	const entity = { cloud_schema_version: 1, extractor_version: extractorVersion, entity_id: id, entity_kind: kind, source, locator, ...fields }
	const target = path.join(cloudDir, 'entities', id.slice(0, 2), id + '.json')
	atomicJson(target, entity)
	return id
}

function mediaSidecar(file, source, reference) {
	const stat = fs.statSync(file)
	const extension = path.extname(file).toLowerCase() || '.bin'
	const key = path.resolve(file).toLowerCase()
	let cached = mediaHashCache.get(key)
	if (!cached || cached.size !== stat.size || cached.mtime_ms !== stat.mtimeMs) {
		cached = { sha256: source.path === path.resolve(file) && source.content_sha256 ? source.content_sha256 : hashFile(file), size: stat.size, mtime_ms: stat.mtimeMs }
		mediaHashCache.set(key, cached)
	}
	return saveMediaSidecar(cached.sha256, cached.size, extension, file, source, reference)
}

function withMediaLock(hash, callback) {
	const lockDir = path.join(cloudDir, '.locks', 'media')
	fs.mkdirSync(lockDir, { recursive: true })
	const lockFile = path.join(lockDir, hash + '.lock')
	const started = Date.now()
	let fd
	while (fd == null) {
		try {
			fd = fs.openSync(lockFile, 'wx')
			fs.writeSync(fd, JSON.stringify({ pid: process.pid, thread_id: threadId, acquired_at: new Date().toISOString() }))
		} catch (error) {
			if (error.code !== 'EEXIST') throw error
			try {
				if (Date.now() - fs.statSync(lockFile).mtimeMs > 120000) fs.rmSync(lockFile, { force: true })
			} catch (statError) {
				if (statError.code !== 'ENOENT') throw statError
			}
			if (Date.now() - started > 300000) throw new Error('timed out waiting for media sidecar lock ' + hash)
			Atomics.wait(lockWait, 0, 0, 5)
		}
	}
	try { return callback() }
	finally {
		try { fs.closeSync(fd) } catch {}
		try { fs.rmSync(lockFile, { force: true }) } catch {}
	}
}

function saveMediaSidecar(hash, size, extension, file, source, reference) {
	const target = path.join(cloudDir, 'media', hash.slice(0, 2), hash + '.json')
	let references = mediaReferenceCache.get(hash)
	if (!references || !references.has(file)) {
		withMediaLock(hash, function () {
			let media = { cloud_schema_version: 1, entity_kind: 'media_asset', sha256: hash, size, extension, media_type: mediaType(extension), source_references: [] }
			if (fs.existsSync(target)) {
				try { media = JSON.parse(fs.readFileSync(target, 'utf8')) } catch {}
			}
			if (!Array.isArray(media.source_references)) media.source_references = []
			references = new Set(media.source_references.map(function (item) { return item.source_path }))
			if (!references.has(file)) {
				media.source_references.push({ source_path: file })
				references.add(file)
				atomicJson(target, media)
			}
			mediaReferenceCache.set(hash, references)
		})
	}
	mediaIndexCache.set(hash, true)
	const location = String(file).replace(/\\/g, '/').toLowerCase()
	if (!mediaLocationCache.has(location)) {
		const locationId = crypto.createHash('sha256').update(location).digest('hex')
		atomicJson(path.join(cloudDir, 'media-locations', locationId.slice(0, 2), locationId + '.json'), { location, source_path: file, sha256: hash })
		mediaLocationCache.add(location)
	}
	return { sha256: hash, media_entity: hash, size, extension, canonical_ref: path.relative(cloudDir, target) }
}

function hasMediaIndex(hash) {
	if (!hash) return false
	if (!mediaIndexCache.has(hash)) mediaIndexCache.set(hash, fs.existsSync(path.join(cloudDir, 'media', hash.slice(0, 2), hash + '.json')))
	return mediaIndexCache.get(hash)
}

function mediaType(extension) {
	if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.avif', '.svg'].includes(extension)) return extension === '.gif' ? 'animated_image' : 'image'
	if (['.ogg', '.opus', '.mp3', '.wav', '.m4a', '.aac', '.flac'].includes(extension)) return 'audio'
	if (['.mp4', '.webm', '.mov', '.avi', '.mkv', '.mpg', '.mpeg', '.3gp', '.wmv'].includes(extension)) return 'video'
	if (['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'].includes(extension)) return 'document'
	return 'unknown_media'
}

function attachmentType(attachment) {
	if (attachment && attachment.kind) return attachment.kind
	const raw = attachment && (attachment.original || attachment.raw || attachment)
	const mime = raw && (raw.content_type || raw.mime_type || raw.mimeType) || ''
	if (/^image\//i.test(mime)) return /gif/i.test(mime) ? 'animated_image' : 'image'
	if (/^audio\//i.test(mime)) return 'audio'
	if (/^video\//i.test(mime)) return 'video'
	const file = raw && (raw.fileName || raw.filename || raw.name || attachment.path || attachment.uri) || ''
	return mediaType(path.extname(String(file)).toLowerCase())
}

function resolveAttachment(attachment, source, parentId, index, deferWrite) {
	const rawPath = typeof attachment === 'string' ? attachment : attachment && (attachment.path || attachment.uri || attachment.url || attachment.fileName || attachment.filename)
	const result = { kind: attachmentType(attachment), raw: attachment, original_path: rawPath || null, status: 'unresolved' }
	if (rawPath && !/^https?:\/\//i.test(rawPath)) {
		const relative = rawPath.replace(/[\\/]/g, path.sep)
		const basename = path.basename(relative)
		const stem = path.basename(source.path, path.extname(source.path))
		const candidates = path.isAbsolute(rawPath) ? [rawPath] : [
			path.resolve(path.dirname(source.path), relative),
			path.resolve(source.root, relative),
			path.join(path.dirname(source.path), stem + '_Files', basename),
			path.join(path.dirname(source.path), path.basename(source.path) + '_Files', basename)
		]
	const localPath = candidates.find(function (candidate) {
		if (!insideRoot(candidate, source.root)) return false
		try { return fs.statSync(candidate).isFile() } catch { return false }
	})
		if (localPath) {
			Object.assign(result, mediaSidecar(localPath, source, parentId))
			result.status = 'resolved'
		}
	} else if (rawPath) result.status = 'remote_reference'
	const locator = parentId + ':' + index
	const referenceId = entityId(source, 'attachment_reference', locator)
	if (!deferWrite) writeEntity(source, 'attachment_reference', locator, { parent_entity_id: parentId, attachment: result })
	result.entity_id = referenceId
	return result
}

function writeFileEntity(source) {
	return writeEntity(source, 'source_file', 'file', { file: { path: source.path, directory: source.directory, basename: source.basename, format: source.format, size: source.size, content_sha256: source.content_sha256 } })
}

function promoteMediaSource(source, stateFile, archiveParentHash, archiveCrc32) {
	if (!source.content_sha256) return false
	const mediaFile = path.join(cloudDir, 'media', source.content_sha256.slice(0, 2), source.content_sha256 + '.json')
	if (!hasMediaIndex(source.content_sha256)) return false
	let media
	try { media = JSON.parse(fs.readFileSync(mediaFile, 'utf8')) } catch { return false }
	const fileEntityId = writeFileEntity(source)
	writeEntity(source, 'media_reference', 'file', { media })
	atomicJson(stateFile, { extractor_version: extractorVersion, source: Object.assign({}, source, { archive_parent_hash: archiveParentHash || source.archive_parent_hash, archive_crc32: archiveCrc32 == null ? source.archive_crc32 : archiveCrc32 }), status: 'processed', parser: 'media-hash-reused', entity_count: 1 })
	return Boolean(fileEntityId)
}

function genericJson(data) {
	const records = []
	function visit(value, locator, inherited) {
		if (Array.isArray(value)) {
			if (value.some(function (item) { return item && typeof item === 'object' })) {
				for (let index = 0; index < value.length; index++) {
					const item = value[index]
					if (item && typeof item === 'object') records.push({ locator: locator + '[' + index + ']', context: inherited, raw_record: item })
				}
			}
			return
		}
		if (!value || typeof value !== 'object') return
		for (const key of Object.keys(value)) {
			if (Array.isArray(value[key])) visit(value[key], locator ? locator + '.' + key : key, Object.assign({}, inherited, { [key + '_context']: Object.fromEntries(Object.entries(value).filter(function (entry) { return !Array.isArray(entry[1]) })) }))
		}
	}
	visit(data, '', {})
	if (!records.length) records.push({ locator: 'root', context: {}, raw_record: data })
	return records
}

function extractedFromGeneric(record) {
	const raw = record.raw_record
	const pick = function (keys) { for (const key of keys) if (raw[key] != null) return raw[key]; return null }
	const body = pick(['content', 'text', 'message', 'body', 'transcript'])
	const author = pick(['author', 'sender'])
	const conversation = pick(['conversation', 'channel', 'thread'])
	const originalTime = pick(['timestamp_ms', 'timestamp', 'date', 'created_at', 'time'])
	const numericTime = Number(originalTime)
	const time = originalTime != null && Number.isFinite(numericTime) && originalTime !== '' ? new Date(Math.abs(numericTime) < 100000000000 ? numericTime * 1000 : numericTime) : originalTime ? new Date(originalTime) : null
	return {
		platform: raw.platform || 'unknown',
		native_message_id: pick(['message_id', 'native_id', 'id']),
		conversation_id: pick(['conversation_id', 'thread_id', 'channel_id']) || conversation && (conversation.id || conversation.name) || null,
		conversation_name: conversation && (conversation.name || conversation.title) || null,
		sender_id: pick(['sender_id', 'user_id', 'author_id']) || author && author.id || null,
		sender_name: pick(['sender_name', 'username']) || author && (author.name || author.username || author.display_name) || (typeof author === 'string' ? author : null),
		timestamp_original: originalTime == null ? null : String(originalTime),
		timestamp_utc: time && !Number.isNaN(time.valueOf()) ? time.toISOString() : null,
		timestamp_precision: originalTime == null ? 'unknown' : 'source',
		text: typeof body === 'string' ? body : '',
		message_type: body == null ? 'structured_record' : raw.type || 'message',
		attachments: pick(['attachments', 'files', 'media']) || []
	}
}

function processJson(file, source) {
	const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
	const adapter = choose(file)
	const rows = adapter ? adapter.parse(data, source) : genericJson(data).map(function (record, index) {
		const extracted = extractedFromGeneric(record)
		return { entity_kind: extracted.message_type === 'structured_record' ? 'structured_record' : 'message', record_index: index, ...extracted, raw_record: record.raw_record, context: record.context, locator: record.locator, source }
	})
	let count = 0
	const duplicateCounts = new Map()
	for (const row of rows) {
		const identity = row.native_message_id ? [row.platform, row.conversation_id, row.native_message_id].join('|') : [row.platform, row.conversation_id, row.timestamp_original, row.sender_id, row.sender_name, row.text, JSON.stringify(row.attachments || [])].join('|')
		row.duplicate_ordinal = duplicateCounts.get(identity) || 0
		duplicateCounts.set(identity, row.duplicate_ordinal + 1)
		const locator = row.record_index == null ? String(count) : String(row.record_index)
		const kind = row.entity_kind || 'message'
		const id = entityId(source, kind, locator)
		const attachmentRefs = (row.attachments || []).map(function (attachment, index) { return resolveAttachment(attachment, source, id, index, true) })
		writeEntity(source, kind, locator, { extracted: row, raw_record: row.raw_record || null, ...(attachmentRefs.length ? { attachment_references: attachmentRefs } : {}) })
		for (let index = 0; index < attachmentRefs.length; index++) {
			const attachment = attachmentRefs[index]
			writeEntity(source, 'attachment_reference', id + ':' + index, { parent_entity_id: id, attachment })
		}
		count++
	}
	return { parser: adapter ? adapter.name : 'generic-json', entities: count }
}

async function processJsonBestEffort(file, source) {
	try { return processJson(file, source) }
	catch (error) {
		const textSource = Object.assign({}, source, { format: 'text' })
		const fallback = await processText(file, textSource)
		return { parser: 'json-fallback-text', entities: fallback.entities, warnings: [String(error.message || error)] }
	}
}

function recordPreviousFailure(state) {
	if (!state || !state.source || !(state.status === 'failed' || state.status === 'partial_failed' && state.errors)) return
	const source = state.source
	const error = String(state.error || ('partial failure with ' + state.errors + ' parser errors'))
	const match = error.match(/position\s+(\d+)/i)
	const position = match ? Number(match[1]) : null
	let offending = null
	if (position != null && !source.archive_parent) {
		try {
			const text = fs.readFileSync(source.path, 'utf8').replace(/^\uFEFF/, '')
			const before = text.slice(0, position)
			const codePoint = text.codePointAt(position)
			offending = {
				character_number_one_based: position + 1,
				line: (before.match(/\n/g) || []).length + 1,
				column: position - (before.lastIndexOf('\n') + 1) + 1,
				character: codePoint == null ? null : String.fromCodePoint(codePoint),
				code_point: codePoint == null ? null : 'U+' + codePoint.toString(16).toUpperCase()
			}
		} catch {}
	}
	const report = { recorded_at: new Date().toISOString(), prior_extractor_version: state.extractor_version, status: state.status, error_count: state.errors || 1, source, parser_error: error, parser_position_zero_based: position, offending_character: offending }
	atomicJson(path.join(cloudDir, 'recovery', 'previous-errors', source.id + '.json'), report)
}

async function processJsonLines(file, source) {
	const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
	let index = 0
	for await (const line of lines) {
		if (!line.trim()) continue
		const raw = JSON.parse(line)
		const generic = { raw_record: raw }
		const extracted = { entity_kind: 'structured_record', record_index: index, ...extractedFromGeneric(generic), source }
		writeEntity(source, extracted.entity_kind, String(index), { extracted, raw_record: raw })
		index++
	}
	return { parser: 'jsonl-generic', entities: index }
}

async function processText(file, source) {
	const input = fs.createReadStream(file, { encoding: 'utf8' })
	const lines = readline.createInterface({ input, crlfDelay: Infinity })
	let sample = ''
	try { sample = readPrefix(file, 32768) } catch {}
	const isIrc = irc.canHandle(sample)
	let index = 0
	let emitted = 0
	const duplicateCounts = new Map()
	let chunkStart = 0
	let rawChunk = []
	let textChunk = []
	for await (const line of lines) {
		if (!isIrc && !['csv', 'tsv'].includes(source.format)) {
			if (!rawChunk.length) chunkStart = index
			rawChunk.push(line)
			let parsedLine = line
			if (source.format === 'html') parsedLine = line.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#39;/g, "'").replace(/&quot;/gi, '"').replace(/\s+/g, ' ').trim()
			textChunk.push(parsedLine)
			if (rawChunk.length >= 128) {
				const raw = rawChunk.join('\n')
				writeEntity(source, 'text_chunk', String(chunkStart), { extracted: { entity_kind: 'text_chunk', record_index: chunkStart, line_end: index, platform: 'unknown', text: textChunk.join('\n'), raw_text: raw }, raw_record: raw })
				emitted++
				rawChunk = []
				textChunk = []
			}
			index++
			continue
		}
		let text = line
		let metadata = {}
		if (source.format === 'csv' || source.format === 'tsv') metadata.fields = splitDelimited(line, source.format === 'tsv' ? '\t' : ',')
		const extracted = isIrc ? irc.parseLine(line, source, index) : { entity_kind: source.format === 'csv' || source.format === 'tsv' ? 'delimited_record' : 'text_line', record_index: index, platform: 'unknown', text, raw_text: line, metadata }
		if (extracted) {
			if (extracted.entity_kind === 'message') {
				const identity = [extracted.platform, extracted.conversation_id, extracted.timestamp_original, extracted.sender_name, extracted.message_type, extracted.text].join('|')
				extracted.duplicate_ordinal = duplicateCounts.get(identity) || 0
				duplicateCounts.set(identity, extracted.duplicate_ordinal + 1)
			}
			writeEntity(source, extracted.entity_kind || 'message', String(index), { extracted, raw_record: line })
			emitted++
		}
		index++
	}
	if (rawChunk.length) {
		const raw = rawChunk.join('\n')
		writeEntity(source, 'text_chunk', String(chunkStart), { extracted: { entity_kind: 'text_chunk', record_index: chunkStart, line_end: index - 1, platform: 'unknown', text: textChunk.join('\n'), raw_text: raw }, raw_record: raw })
		emitted++
	}
	return { parser: isIrc ? irc.name : 'generic-text-chunks', entities: emitted }
}

function splitDelimited(line, delimiter) {
	const fields = []
	let value = ''
	let quoted = false
	for (let index = 0; index < line.length; index++) {
		const character = line[index]
		if (character === '"' && quoted && line[index + 1] === '"') { value += '"'; index++ }
		else if (character === '"') quoted = !quoted
		else if (character === delimiter && !quoted) { fields.push(value); value = '' }
		else value += character
	}
	fields.push(value)
	return fields
}

function sourceStateFile(source) {
	return path.join(cloudDir, 'sources', source.id + '.json')
}

function isMediaName(name) {
	return mediaExtensions.has(path.extname(name).toLowerCase())
}

async function processArchive(file, archiveSource, depth) {
	if (depth > 8) throw new Error('nested ZIP depth exceeded eight levels')
	const summary = { entities: 0, errors: 0 }
	for (const entry of zip.entries(file)) {
		const virtualPath = archiveSource.path + '!' + entry.name
		const id = sourceId(virtualPath)
		const stateFile = path.join(cloudDir, 'sources', id + '.json')
		let prior
		try { prior = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch {}
		recordPreviousFailure(prior)
		if (prior && prior.source && prior.status === 'processed' && prior.source.format === 'media' && prior.source.size === entry.size && prior.source.archive_crc32 === entry.crc32 && prior.source.archive_parent_hash === archiveSource.content_sha256 && promoteMediaSource(prior.source, stateFile, archiveSource.content_sha256, entry.crc32)) continue
		const matchingEntry = prior && prior.source && prior.source.size === entry.size && prior.source.archive_crc32 === entry.crc32 && prior.source.archive_parent_hash === archiveSource.content_sha256
		const mediaTextReclassified = isMediaAttachmentPath(virtualPath) && path.extname(entry.name).toLowerCase() === '.txt' && prior && prior.source && prior.source.format !== 'text'
		if (matchingEntry && prior.extractor_version >= 3 && prior.extractor_version <= extractorVersion && ['processed', 'deferred_large_member'].includes(prior.status) && !mediaTextReclassified) continue
		const member = {
			id,
			path: virtualPath,
			directory: path.posix.dirname(entry.name),
			basename: path.posix.basename(entry.name),
			root: archiveSource.root,
			size: entry.size,
			mtime_ms: archiveSource.mtime_ms,
			format: isMediaName(entry.name) ? 'media' : path.extname(entry.name).toLowerCase() === '.zip' ? 'zip' : path.extname(entry.name).toLowerCase().slice(1) || 'unknown',
			archive_parent: { source_id: archiveSource.id, path: archiveSource.path, entry_name: entry.name },
			archive_parent_hash: archiveSource.content_sha256,
			archive_crc32: entry.crc32
		}
		let temp
		try {
			let contentHash
			if (member.format === 'media') {
				const info = await zip.hashEntry(file, entry)
				contentHash = info.sha256
				member.size = info.size
				member.content_sha256 = contentHash
				const fileEntityId = writeFileEntity(member)
				const media = saveMediaSidecar(contentHash, info.size, path.extname(entry.name).toLowerCase() || '.bin', virtualPath, member, fileEntityId)
				writeEntity(member, 'media_reference', 'file', { media })
				atomicJson(stateFile, { extractor_version: extractorVersion, source: member, status: 'processed', parser: 'zip-media', entity_count: 1 })
				summary.entities++
				continue
			}
			if (entry.size > 512 * 1024 * 1024) {
				const info = await zip.hashEntry(file, entry)
				member.content_sha256 = info.sha256
				writeFileEntity(member)
				atomicJson(stateFile, { extractor_version: extractorVersion, source: member, status: 'deferred_large_member', parser: 'zip-inventory-only', error: 'member exceeds 512 MiB parse limit' })
				summary.entities++
				continue
			}
			const workDir = path.join(cloudDir, '.work')
			fs.mkdirSync(workDir, { recursive: true })
			temp = path.join(workDir, threadId + '-' + crypto.randomUUID() + path.extname(entry.name))
			const info = await zip.extractEntry(file, entry, temp)
			contentHash = info.sha256
			member.content_sha256 = contentHash
			const fileEntityId = writeFileEntity(member)
			let itemResult = { parser: 'inventory-only', entities: 0 }
			const memberInfo = fileInfo(temp, virtualPath)
			member.format = memberInfo.format
			if (memberInfo.format === 'zip') {
				const nested = await processArchive(temp, member, depth + 1)
				itemResult = { parser: 'nested-zip', entities: nested.entities, errors: nested.errors }
			}
			else if (memberInfo.format === 'media') {
				const media = saveMediaSidecar(contentHash, info.size, path.extname(entry.name).toLowerCase() || '.bin', virtualPath, member, fileEntityId)
				writeEntity(member, 'media_reference', 'file', { media })
				itemResult = { parser: 'zip-media', entities: 1 }
			}
			else if (memberInfo.format === 'json') itemResult = await processJsonBestEffort(temp, member)
			else if (['jsonl', 'ndjson'].includes(memberInfo.format)) itemResult = await processJsonLines(temp, member)
			else if (['text', 'html', 'xml', 'csv', 'tsv'].includes(memberInfo.format)) itemResult = await processText(temp, member)
			const state = { extractor_version: extractorVersion, source: member, status: itemResult.errors ? 'partial_failed' : 'processed', parser: itemResult.parser, entity_count: itemResult.entities, errors: itemResult.errors || 0 }
			if (itemResult.warnings) state.warnings = itemResult.warnings
			atomicJson(stateFile, state)
			summary.entities += itemResult.entities + 1
			summary.errors += itemResult.errors || 0
		} catch (error) {
			atomicJson(stateFile, { extractor_version: extractorVersion, source: member, status: 'failed', error: String(error.stack || error) })
			summary.errors++
		} finally {
			if (temp && fs.existsSync(temp)) fs.rmSync(temp, { force: true })
		}
	}
	return summary
}

async function processFile(file, rootPath) {
	const resultTotals = { scanned: 0, skipped_unchanged: 0, processed: 0, entities: 0, media: 0, errors: 0 }
	let stat
	try { stat = fs.statSync(file) } catch { return resultTotals }
	resultTotals.scanned = 1
	const id = sourceId(file)
	const stateFile = path.join(cloudDir, 'sources', id + '.json')
	let prior
	try { prior = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch {}
	recordPreviousFailure(prior)
	const priorVersion = Number(prior && prior.extractor_version) || 0
	const sameFileMetadata = prior && prior.source && prior.source.size === stat.size && prior.source.mtime_ms === stat.mtimeMs
	const needsAttachmentTextMigration = sameFileMetadata && isMediaAttachmentPath(file) && path.extname(file).toLowerCase() === '.txt' && !['text', 'media'].includes(prior.source.format)
	const revisitOldArchive = sameFileMetadata && prior.source.format === 'zip' && priorVersion < extractorVersion
	const mediaIndexExists = prior && prior.source && hasMediaIndex(prior.source.content_sha256)
	if (sameFileMetadata && prior.status === 'processed' && priorVersion >= 3 && priorVersion <= extractorVersion && !revisitOldArchive && !needsAttachmentTextMigration && (prior.source.format !== 'media' || mediaIndexExists)) {
		resultTotals.skipped_unchanged++
		return resultTotals
	}
	const info = fileInfo(file, file, stat)
	const source = { id, path: path.resolve(file), directory: path.dirname(path.resolve(file)), basename: path.basename(file), root: rootPath || root, size: info.size, mtime_ms: info.mtime_ms, format: info.format }
	try {
		source.content_sha256 = hashFile(file)
		const fileEntityId = writeFileEntity(source)
		let result = { parser: 'inventory-only', entities: 0 }
		if (info.format === 'media') {
			const media = saveMediaSidecar(source.content_sha256, source.size, info.extension || '.bin', file, source, fileEntityId)
			writeEntity(source, 'media_reference', 'file', { media })
			resultTotals.media++
			result.entities = 1
		} else if (info.format === 'zip') {
			const archiveResult = await processArchive(file, source, 0)
			result = { parser: 'zip', entities: archiveResult.entities }
			if (archiveResult.errors) result.errors = archiveResult.errors
		}
		else if (info.format === 'json') result = await processJsonBestEffort(file, source)
		else if (['jsonl', 'ndjson'].includes(info.format)) result = await processJsonLines(file, source)
		else if (['text', 'html', 'xml', 'csv', 'tsv'].includes(info.format)) result = await processText(file, source)
		const state = { extractor_version: extractorVersion, source, status: result.errors ? 'partial_failed' : 'processed', parser: result.parser, entity_count: result.entities, errors: result.errors || 0, processed_at: new Date().toISOString() }
		if (result.warnings) state.warnings = result.warnings
		atomicJson(stateFile, state)
		resultTotals.processed++
		resultTotals.entities += result.entities + 1
		resultTotals.errors += result.errors || 0
	} catch (error) {
		atomicJson(stateFile, { extractor_version: extractorVersion, source, status: 'failed', error: String(error.stack || error), processed_at: new Date().toISOString() })
		resultTotals.errors++
	}
	return resultTotals
}

function createWorkerClient(worker) {
	let pending = null
	let failure = null
	let closing = false
	worker.on('message', function (message) {
		const request = pending
		if (!request || !message || message.id !== request.id) {
			if (request) {
				pending = null
				request.reject(new Error('extract worker returned an unexpected task id'))
			}
			return
		}
		pending = null
		if (message.error) request.reject(new Error(message.error))
		else request.resolve(message.result)
	})
	worker.on('error', function (error) {
		failure = error
		if (pending) { const request = pending; pending = null; request.reject(error) }
	})
	worker.on('exit', function (code) {
		if (closing) return
		failure = new Error('extract worker exited unexpectedly (code ' + code + ')')
		if (pending) { const request = pending; pending = null; request.reject(failure) }
	})
	return {
		request: function (id, file) {
			if (failure) return Promise.reject(failure)
			return new Promise(function (resolve, reject) {
				pending = { id, resolve, reject }
				try { worker.postMessage({ id, file }) }
				catch (error) { pending = null; reject(error) }
			})
		},
		close: function () { closing = true }
	}
}

async function run() {
	fs.mkdirSync(path.join(cloudDir, 'entities'), { recursive: true })
	fs.mkdirSync(path.join(cloudDir, 'sources'), { recursive: true })
	fs.mkdirSync(path.join(cloudDir, 'media'), { recursive: true })
	const availableCores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
	const maximumWorkers = Math.min(64, Math.max(1, availableCores * 2))
	const discoveryWorkers = Math.min(32, maximumWorkers)
	console.log(JSON.stringify({ phase: 'discovery', root, workers: discoveryWorkers }))
	const files = await walkFiles(root, discoveryWorkers)
	const totals = { scanned: 0, skipped_unchanged: 0, processed: 0, entities: 0, media: 0, errors: 0 }
	const configuredWorkers = Number(process.env.CHAT_ARCHIVE_WORKERS)
	const workerCount = Math.max(1, Math.min(files.length || 1, Number.isInteger(configuredWorkers) && configuredWorkers > 0 ? configuredWorkers : maximumWorkers))
	let cursor = 0
	let completed = 0
	let fatal = null
	console.log(JSON.stringify({ phase: 'start', total_files: files.length, workers: workerCount, completion_percent: 0 }))
	async function workerLoop() {
		const worker = new Worker(path.join(__dirname, 'extract-worker.js'), { workerData: { root } })
		const client = createWorkerClient(worker)
		try {
			while (!fatal) {
				const index = cursor++
				if (index >= files.length) break
				const fileResult = await client.request(index, files[index])
				totals.scanned += fileResult.scanned || 0
				totals.skipped_unchanged += fileResult.skipped_unchanged || 0
				totals.processed += fileResult.processed || 0
				totals.entities += fileResult.entities || 0
				totals.media += fileResult.media || 0
				totals.errors += fileResult.errors || 0
				completed++
				if (completed % 1000 === 0 || completed === files.length) {
					console.log(JSON.stringify({ ...totals, completed_files: completed, total_files: files.length, completion_percent: Number((completed * 100 / Math.max(files.length, 1)).toFixed(2)), workers: workerCount }))
				}
			}
		} catch (error) {
			if (!fatal) fatal = error
		} finally {
			client.close()
			try { await worker.terminate() } catch {}
		}
	}
	await Promise.all(Array.from({ length: workerCount }, workerLoop))
	if (fatal) throw fatal
	const manifest = { schema_version: 1, extractor_version: extractorVersion, generated_at: new Date().toISOString(), root, total_files: files.length, workers: workerCount, completion_percent: 100, ...totals }
	atomicJson(path.join(cloudDir, 'manifest.json'), manifest)
	console.log(JSON.stringify(manifest, null, 2))
}

if (require.main === module) run().catch(function (error) { console.error(error); process.exitCode = 1 })
module.exports = { run, processFile }
