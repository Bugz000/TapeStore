'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { fork, spawn, spawnSync } = require('node:child_process')
const net = require('node:net')
const test = require('node:test')
const vm = require('node:vm')
const { TapeDB } = require('./tape-db')
const { TapeStore } = require('./tape-store')
const { makeServer } = require('./tape-web')

const baseDir = path.resolve(__dirname, 'bench')
fs.mkdirSync(baseDir, { recursive: true })

test('the tape map fits the pane and preserves its physical row when changing formats or columns', () => {
	const app = fs.readFileSync(path.join(__dirname, 'web', 'app.js'), 'utf8')
	const map = { dataset: {}, style: { setProperty() {}, removeProperty() {} }, clientWidth: 350,
		clientHeight: 400, scrollTop: 1600, append() {} }
	const tapeMap = { format: 'braille', columns: 128, results: { from: 0, totalRows: 10000 } }
	const settings = { 'map-format': 'braille', 'map-width': 'auto' }
	const context = {
		$: () => map, tapeMap, value: id => settings[id],
		element: (_, text) => ({ style: {}, setAttribute() {}, remove() {}, getBoundingClientRect: () => ({ width: text.length * 3.9 }) }),
		renderTapeMap: scrollTop => { map.scrollTop = scrollTop },
		followWholeTapeScroll() {}
	}
	const resize = vm.runInNewContext(app.slice(app.indexOf('function wholeTape'), app.indexOf('function positionTapeWindow')) + '\nresizeTapeMap', context)
	resize()
	assert.equal(tapeMap.columns, 64)
	assert.equal(map.scrollTop, 200 * 8 * 2)
	map.clientWidth = 490
	settings['map-format'] = 'hex'
	resize()
	assert.equal(tapeMap.columns, 32)
	assert.equal(map.scrollTop, 200 * 9 * 4)
	settings['map-width'] = '128'
	resize()
	assert.equal(tapeMap.columns, 128)
	assert.equal(map.scrollTop, 200 * 9)
})

test('the Braille map reserves columns for blank cells and keeps them copyable', () => {
	const app = fs.readFileSync(path.join(__dirname, 'web', 'app.js'), 'utf8')
	const element = (_, textContent, className) => {
		const style = new Map()
		return { textContent, className, style: { setProperty: (key, value) => style.set(key, value) }, properties: style }
	}
	const render = vm.runInNewContext(app.slice(app.indexOf('function appendBraille'), app.indexOf('function resizeTapeMap')) + '\nappendBraille', { element })
	const parts = []
	const row = '\u2800'.repeat(64) + '\u282f' + '\u2800'.repeat(63)
	render({ append: part => parts.push(part) }, row)
	assert.deepEqual(parts.map(part => typeof part === 'string' ? part : part.className), ['braille-blank', '\u282f', 'braille-blank'])
	assert.deepEqual([parts[0].properties.get('--braille-cells'), parts[2].properties.get('--braille-cells')], [64, 63])
	assert.equal(parts.map(part => part.textContent ?? part).join(''), row)
})

async function workspace(context, options = {}, serverOptions) {
	const directory = fs.mkdtempSync(path.join(baseDir, 'workspace-test-'))
	const file = path.join(directory, 'main.tape')
	TapeDB.open(file, { create: true }).close()
	const current = TapeDB.open(file, options)
	const server = makeServer(current, serverOptions).listen(0, '127.0.0.1')
	await once(server, 'listening')
	const origin = `http://127.0.0.1:${server.address().port}`
	context.after(async () => {
		await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
		assert.equal(path.dirname(directory), baseDir)
		fs.rmSync(directory, { recursive: true, force: true })
	})
	async function call(route, { method = 'GET', json, body, status = 200, headers } = {}) {
		const response = await fetch(origin + route, {
			method, headers: { 'X-TapeStore-Request': 'local', ...(json === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
			body: json === undefined ? body : JSON.stringify(json)
		})
		const result = response.headers.get('Content-Type')?.includes('application/json') ? await response.json() : await response.text()
		assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(result)}`)
		return { result, headers: response.headers }
	}
	return { call, directory, file, origin, db: current }
}

test('tables save, edit and delete immediately while unrelated staged edits remain', async context => {
	const { call, file } = await workspace(context)
	const document = '/api/document?collection=notes&id=first'
	const draft = '/api/put?collection=notes&id=other'
	await call(draft, { method: 'POST', json: { document: { title: 'draft' } } })
	await call(document, { method: 'POST', json: { document: { title: 'saved', count: 0 } } })
	await call(document, { method: 'PATCH', json: { changes: { count: 2 } } })
	const found = (await call('/api/find?collection=notes', { method: 'POST', json: { where: { count: 2 } } })).result
	assert.deepEqual(found.results, [{ id: 'first', document: { title: 'saved', count: 2 } }])
	await call('/api/index?collection=notes', { method: 'POST', json: { field: 'count' } })
	assert.equal((await call(document, { method: 'DELETE' })).result.deleted, true)
	await call(document, { status: 404 })
	const readback = TapeDB.open(file, { readOnly: true })
	try { assert.equal(readback.get('notes', 'first'), null); assert.equal(readback.get('notes', 'other'), null) }
	finally { readback.close() }
	assert.deepEqual((await call('/api/staged')).result.results, [{ collection: 'notes', id: 'other', action: 'save' }])
	await call('/api/unstage', { method: 'POST', json: { collection: 'notes', id: 'other' } })
	assert.equal((await call('/api/info')).result.staged, 0)
})

test('archive uploads commit together, show safe previews and support rename and deletion', async context => {
	const { call } = await workspace(context)
	const content = '<script>alert("archive")</script>'
	const form = new FormData()
	form.append('paths', JSON.stringify(['folder/sample.html', 'folder/other.txt']))
	form.append('files', new Blob([content]), 'sample.html')
	form.append('files', new Blob(['record']), 'other.txt')
	assert.equal((await call('/api/upload', { method: 'POST', body: form, status: 201 })).result.commit.changed, 2)
	assert.equal((await call('/api/files?directory=folder')).result.length, 2)
	const preview = (await call('/api/file-preview?path=folder/sample.html')).result
	assert.equal(preview.type, 'text/plain')
	assert.equal(preview.text, content)
	const decoded = (await call('/api/tape-map?path=folder/sample.html&lens=decoded')).result
	assert.equal(decoded.decoded, true)
	assert.equal(Buffer.from(decoded.rows[0].hex, 'hex').toString(), content)
	await call('/api/file-inline?path=folder/sample.html', { status: 415 })
	const download = await call('/api/file?path=folder/sample.html')
	assert.match(download.headers.get('Content-Disposition'), /^attachment;/)
	assert.equal(download.result, content)
	await call('/api/move-file?path=folder/sample.html', { method: 'POST', json: { destination: 'finished/example.html' } })
	const search = (await call('/api/search-files?query=example')).result
	assert.deepEqual(search.results.map(row => row.path), ['finished/example.html'])
	await call('/api/file?path=folder/direct.txt', { method: 'PUT', body: 'immediate upload' })
	assert.equal((await call('/api/file?path=folder/direct.txt')).result, 'immediate upload')
	await call('/api/file?path=finished/example.html', { method: 'DELETE' })
	await call('/api/file?path=finished/example.html', { status: 404 })
})

test('replaying committed multipart files does not append duplicate versions', async context => {
	const { call, db, file } = await workspace(context)
	const key = 'media/sha256-sample.bin'
	const bytes = Buffer.from('archive media bytes')
	const upload = async (files, status = 201) => {
		const form = new FormData()
		form.append('paths', JSON.stringify(files.map(([name]) => name)))
		for (const [name, data] of files) form.append('files', new Blob([data]), path.posix.basename(name))
		return (await call('/api/upload', { method: 'POST', body: form, status })).result
	}
	const first = await upload([[key, bytes]])
	assert.equal(first.commit.changed, 1)
	const original = fs.readFileSync(file)
	const sequence = db.store.stat(key).sequence
	db.putFile(key, Buffer.from('a draft to discard'))
	const replay = await upload([[key, bytes]])
	assert.equal(replay.files, 1)
	assert.equal(replay.bytes, bytes.length)
	assert.equal(replay.commit.changed, 0)
	assert.equal(replay.commit.appended_bytes, 0)
	assert.equal(replay.commit.generation, first.commit.generation)
	assert.ok(fs.readFileSync(file).equals(original))
	assert.equal(db.pending.size, 0)
	const mixed = await upload([[key, bytes], ['second.bin', Buffer.from('new')]])
	assert.equal(mixed.files, 2)
	assert.equal(mixed.commit.changed, 1)
	assert.equal(db.store.stat(key).sequence, sequence)
	const streamed = 'streamed.bin'
	await db.store.writeFile(streamed, [bytes], { chunkBytes: 6 })
	assert.equal(db.store.openFile(streamed).chunked, true)
	assert.equal((await upload([[streamed, bytes]])).commit.changed, 0)
	const replacement = Buffer.from('changed media bytes')
	assert.equal((await upload([[key, replacement]])).commit.changed, 1)
	assert.deepEqual(db.getFile(key).data, replacement)
	const other = TapeDB.open(file)
	try { other.storeFiles([{ path: key, data: bytes }]) }
	finally { other.close() }
	assert.match((await upload([[key, replacement]], 500)).error, /tape changed/)
})

test('flushing file drafts accepts committed replays without dropping other staged writes', async context => {
	const { db, file } = await workspace(context)
	const key = 'files/example.bin'
	const data = Buffer.from('first')
	db.putFile(key, data)
	const original = db.flush()
	const sequence = db.store.stat(key).sequence
	const snapshot = fs.readFileSync(file)

	const reopened = TapeDB.open(file)
	try {
		reopened.putFile(key, Buffer.from(data))
		const replay = reopened.flush()
		assert.equal(replay.changed, 0)
		assert.equal(replay.appended_bytes, 0)
		assert.equal(replay.generation, original.generation)
		assert.deepEqual(fs.readFileSync(file), snapshot)
		assert.equal(reopened.pending.size, 0)
		assert.equal(reopened.pendingBytes, 0)

		reopened.putFile(key, data)
		reopened.put('notes', 'one', { count: 1 })
		reopened.putFile('files/new.bin', Buffer.alloc(0))
		const mixed = reopened.flush()
		assert.equal(mixed.changed, 2)
		assert.equal(mixed.generation, original.generation + 1)
		assert.equal(reopened.store.stat(key).sequence, sequence)
		assert.deepEqual(reopened.get('notes', 'one').document, { count: 1 })
		assert.deepEqual(reopened.getFile('files/new.bin').data, Buffer.alloc(0))

		const replacement = Buffer.from('later')
		reopened.putFile(key, replacement)
		assert.equal(reopened.flush().changed, 1)
		assert.deepEqual(reopened.getFile(key).data, replacement)
	} finally {
		reopened.close()
	}
})

test('downloads and media support byte ranges, HEAD, and safe resume after file replacement', async context => {
	const { call } = await workspace(context)
	const file = '/api/file?path=audio.wav'
	const inline = '/api/file-inline?path=audio.wav'
	const wav = 'RIFF....WAVE0123456789'
	await call(file, { method: 'PUT', body: wav })
	const head = await call(file, { method: 'HEAD', headers: { Range: 'bytes=0-2' } })
	assert.equal(head.result, '')
	assert.equal(head.headers.get('Content-Length'), String(wav.length))
	assert.equal(head.headers.get('Accept-Ranges'), 'bytes')
	assert.match(head.headers.get('Content-Disposition'), /^attachment;/)
	const etag = head.headers.get('ETag')
	assert.match(etag, /^"[a-f0-9]{64}"$/)
	const slice = await call(inline, { headers: { Range: 'bytes=8-11' }, status: 206 })
	assert.equal(slice.headers.get('Content-Type'), 'audio/wav')
	assert.equal(slice.headers.get('Content-Range'), `bytes 8-11/${wav.length}`)
	assert.equal(slice.headers.get('Content-Length'), '4')
	assert.equal(slice.result, 'WAVE')
	assert.equal((await call(inline, { method: 'HEAD' })).headers.get('Content-Length'), String(wav.length))
	assert.equal((await call(file, { headers: { Range: 'bytes=-3' }, status: 206 })).result, '789')
	assert.equal((await call(file, { headers: { Range: 'bytes=12-', 'If-Range': etag }, status: 206 })).result, '0123456789')
	assert.equal((await call(file, { headers: { Range: 'bytes=12-9999999' }, status: 206 })).result, '0123456789')
	assert.equal((await call(file, { headers: { Range: 'bytes=0-1,8-9' } })).result, wav)
	const unsatisfiable = await call(file, { headers: { Range: 'bytes=999-' }, status: 416 })
	assert.equal(unsatisfiable.headers.get('Content-Range'), `bytes */${wav.length}`)
	await call(file, { headers: { Range: 'bytes=0-1', 'If-None-Match': 'W/' + etag }, status: 304 })
	const replacement = 'new audio data'
	await call(file, { method: 'PUT', body: replacement })
	const fallback = await call(file, { headers: { Range: 'bytes=12-', 'If-Range': etag } })
	assert.equal(fallback.result, replacement)
	assert.notEqual(fallback.headers.get('ETag'), etag)
	await call(file, { headers: { Range: 'bytes=12-', 'If-Match': etag }, status: 412 })
	await call(inline, { headers: { Range: 'bytes=1-2' }, status: 415 })
	await call(file, { method: 'PUT', body: '' })
	assert.equal((await call(file, { headers: { Range: 'bytes=0-1' }, status: 416 })).headers.get('Content-Range'), 'bytes */0')
})

test('browser uploads queue during a transfer, show committed progress, and continue after a failed batch', async () => {
	const source = fs.readFileSync(path.join(__dirname, 'web', 'uploads.js'), 'utf8')
	const makeUploadQueue = vm.runInNewContext(source + '\nmakeUploadQueue', { FormData })
	const requests = []
	const snapshots = []
	const firstBatch = Promise.withResolvers()
	const finished = Promise.withResolvers()
	const queue = makeUploadQueue({
		async send({ form }, mountId) {
			const paths = JSON.parse(form.get('paths'))
			assert.equal(form.getAll('files').length, paths.length)
			requests.push({ paths, mountId })
			if (requests.length === 1) await firstBatch.promise
			if (requests.length === 2) throw new Error('batch rejected')
			return { files: paths.length }
		},
		update: jobs => snapshots.push(Array.from(jobs, ({ status, uploaded }) => [status, uploaded])),
		drained: finished.resolve
	})
	const folder = Array.from({ length: 130 }, (_, i) => {
		const file = new File([''], `${i}.txt`)
		Object.defineProperty(file, 'webkitRelativePath', { value: `folder/${i}.txt` })
		return file
	})
	queue.add(folder, 'first', 'mounted')
	queue.add([new File([''], 'next.txt')], 'second', 'mounted')
	assert.equal(queue.running, true)
	assert.deepEqual(snapshots.at(-1), [['uploading', 0], ['queued', 0]])
	assert.equal(requests.length, 1)
	firstBatch.resolve()
	await finished.promise
	assert.equal(queue.running, false)
	assert.deepEqual(requests.map(({ paths }) => paths.length), [128, 2, 1])
	assert.deepEqual(requests.map(({ paths }) => paths[0]), ['first/folder/0.txt', 'first/folder/128.txt', 'second/next.txt'])
	assert.ok(requests.every(({ mountId }) => mountId === 'mounted'))
	assert.ok(snapshots.some(jobs => jobs[0][0] === 'uploading' && jobs[0][1] === 128))
	assert.deepEqual(snapshots.at(-1), [['failed', 128], ['complete', 1]])
})

test('large files upload individually with byte progress before the file is committed', async context => {
	const { call, origin } = await workspace(context)
	const source = fs.readFileSync(path.join(__dirname, 'web', 'uploads.js'), 'utf8')
	const makeUploadQueue = vm.runInNewContext(source + '\nmakeUploadQueue', { FormData })
	const { mountId } = (await call('/api/info')).result
	const bytes = Buffer.alloc(64 * 1024 ** 2 + 1, 175)
	bytes[bytes.length - 1] = 4
	const file = new File([bytes], 'large.dll')
	const finished = Promise.withResolvers()
	let sent
	let transfer
	let result
	const queue = makeUploadQueue({
		async send(batch, id, progress) {
			sent = batch
			progress({ loaded: 1024, total: batch.file.size })
			const params = new URLSearchParams({ path: batch.path })
			const response = await call('/api/file?' + params, {
				method: 'PUT', body: batch.file, headers: { 'X-TapeStore-Mount': id }
			})
			assert.equal(response.result.commit.chunked, true)
			progress(null)
			return response.result
		},
		update([job]) {
			if (job.transfer?.loaded) transfer = [job.transfer.loaded, job.transfer.total, job.uploaded]
			result = [job.status, job.uploaded, job.error]
		},
		drained: finished.resolve
	})
	queue.add([file], 'runtime', mountId)
	await finished.promise
	assert.deepEqual(transfer, [1024, bytes.length, 0])
	assert.equal(sent.file, file)
	assert.equal(sent.path, 'runtime/large.dll')
	assert.deepEqual(result, ['complete', 1, undefined])
	const downloaded = await fetch(origin + '/api/file?path=runtime/large.dll')
	assert.equal(downloaded.status, 200)
	assert.ok(Buffer.from(await downloaded.arrayBuffer()).equals(bytes))
})

test('file metadata and HTTP range offsets can address bytes beyond 14 GiB without a giant fixture', async context => {
	const { call, directory } = await workspace(context)
	const start = 14 * 1024 ** 3
	const tail = 'TAIL'
	const chunkBytes = 16 * 1024 ** 2
	const index = start / chunkBytes
	const digest = require('node:crypto').createHash('sha256').update(tail).digest('hex')
	const id = 'a'.repeat(32)
	const manifest = { id, size: start + tail.length, chunkBytes, digests: [...Array(index).fill('0'.repeat(64)), digest],
		sha256: '1'.repeat(64), contentType: 'application/zip' }
	TapeStore.bulkLoad(path.join(directory, 'sparse-address-test.tape'), [
		{ path: `@tapestore/chunks/v1/${id}/${index.toString(36)}`, id: 'TapeStore file chunk v1', value: Buffer.from(tail) },
		{ path: 'large.zip', id: 'TapeStore chunked file v1', contentType: 'application/vnd.tapestore.chunked-file+json', value: manifest }
	])
	await call('/api/tape/open', { method: 'POST', json: { path: 'sparse-address-test.tape' } })
	const route = '/api/file?path=large.zip'
	const head = await call(route, { method: 'HEAD' })
	assert.equal(head.headers.get('Content-Length'), String(start + tail.length))
	const range = await call(route, { headers: { Range: `bytes=${start}-` }, status: 206 })
	assert.equal(range.result, tail)
	assert.equal(range.headers.get('Content-Range'), `bytes ${start}-${start + tail.length - 1}/${start + tail.length}`)
	const decoded = await call('/api/tape-map?path=large.zip&lens=decoded&rows=16&page=' + start / 2048)
	assert.deepEqual(decoded.result.rows, [{ offset: start, hex: Buffer.from(tail).toString('hex') }])
	const audit = (await call('/api/verify', { method: 'POST' })).result
	assert.equal(audit.repairable, false)
	assert.deepEqual(audit.unreadable_files, [{ path: 'large.zip', reason: 'file chunk 0 is missing or damaged' }])
	await call('/api/move-file?path=large.zip', { method: 'POST', json: { destination: 'archive/large.zip' } })
	await call(route, { status: 404 })
	assert.equal((await call('/api/file?path=archive/large.zip', { headers: { Range: `bytes=${start}-` }, status: 206 })).result, tail)
})

test('multipart uploads accept payloads above 32 MiB and more than 128 files', async context => {
	const { call } = await workspace(context)
	const form = new FormData()
	const paths = Array.from({ length: 129 }, (_, i) => `${i}.bin`)
	form.append('paths', JSON.stringify(paths))
	const large = new Blob([Buffer.alloc(32 * 1024 ** 2 + 1, 255)])
	for (const [i, path] of paths.entries()) form.append('files', i === 0 ? large : new Blob(), path)
	const { result } = await call('/api/upload', { method: 'POST', body: form, status: 201 })
	assert.equal(result.files, paths.length)
	assert.equal(result.bytes, large.size)
	assert.equal((await call('/api/file-preview?path=0.bin')).result.bytes, large.size)
})

test('queued uploads cannot write to a different mounted tape', async context => {
	const { call } = await workspace(context)
	assert.match((await call('/')).result, /<script src="\/uploads\.js" defer>/)
	assert.match((await call('/uploads.js')).result, /function makeUploadQueue/)
	const { mountId } = (await call('/api/info')).result
	assert.ok(mountId)
	const next = (await call('/api/tape/create', { method: 'POST', json: { path: 'other.tape' }, status: 201 })).result
	assert.notEqual(next.mountId, mountId)
	const form = new FormData()
	form.append('paths', '["queued.txt"]')
	form.append('files', new File(['test upload'], 'queued.txt'))
	const send = (id, status) => call('/api/upload', { method: 'POST', body: form, headers: { 'X-TapeStore-Mount': id }, status })
	assert.match((await send(mountId, 409)).result.error, /tape changed/)
	await call('/api/file?path=queued.txt', { method: 'PUT', body: 'stale raw upload', headers: { 'X-TapeStore-Mount': mountId }, status: 409 })
	await call('/api/file?path=queued.txt', { status: 404 })
	assert.equal((await send(next.mountId, 201)).result.files, 1)
	assert.equal((await call('/api/info')).result.mountId, next.mountId)
	assert.equal((await call('/api/file?path=queued.txt')).result, 'test upload')
})

test('the tape map returns exact bytes and every parity stripe for a file and its folder', async context => {
	const { call, file, db } = await workspace(context)
	db.storeFiles([{ path: 'folder/one.txt', data: Buffer.from('first record') }])
	db.storeFiles([{ path: 'folder/two.txt', data: Buffer.from('second record') }])
	const raw = fs.readFileSync(file)
	const preview = (await call('/api/preview?rows=1&format=hex')).result.rows.trim().split(' ')
	assert.equal(preview.join(''), raw.subarray(0, 128).toString('hex'))
	const one = (await call('/api/tape-map?path=folder%2Fone.txt')).result
	assert.equal(one.files, 1)
	assert.equal(one.rowBytes, 128)
	assert.equal(one.encoding, 'binary')
	assert.equal(one.groupCount, 1)
	assert.equal(one.rows.length, 16)
	assert.ok(one.rows.some(row => row.runs.some(run => ['frame', 'page', 'selected'].includes(run.kind))))
	assert.deepEqual(one.rows.map(row => row.stripe).sort((a, b) => a - b), [...Array(16).keys()])
	for (const row of one.rows) {
		assert.equal(row.hex, raw.subarray(row.offset, row.offset + 128).toString('hex'))
		assert.deepEqual(row.runs.find(run => run.kind === 'recovery'), { start: 64, end: 96, kind: 'recovery' })
		assert.ok(row.runs.some(run => run.kind === 'selected-checksum' && run.start <= 120 && run.end >= 124))
	}
	const folder = (await call('/api/tape-map?path=folder&directory=true')).result
	assert.equal(folder.files, 2)
	assert.equal(new Set(folder.rows.map(row => row.segment)).size, 2)
	await call('/api/tape-map?path=..', { status: 400 })
	await call('/api/tape-map?page=-2', { status: 400 })
})

test('the tape map follows shared payloads, pages large selections and marks no-parity columns as data', async context => {
	const { call, directory } = await workspace(context)
	const file = path.join(directory, 'mapped.bin')
	const bytes = require('node:crypto').randomBytes(10240)
	TapeStore.bulkLoad(file, [{ path: 'a.bin', value: bytes }, { path: 'b.bin', value: bytes }], {
		redundancy: false, pagePacking: false, dictionary: false, compressionMethod: 'none', deduplicateRecords: true
	})
	await call('/api/tape/open', { method: 'POST', json: { path: 'mapped.bin' } })
	const map = await call('/api/tape-map?path=b.bin')
	assert.ok(map.result.pages > 1)
	assert.equal(map.result.rows.length, 32)
	assert.ok(map.result.rows.some(row => row.runs.some(run => run.kind === 'dependency')))
	assert.ok(map.result.rows.every(row => row.runs.every(run => run.kind !== 'recovery')))
	const last = (await call('/api/tape-map?path=b.bin&page=' + (map.result.pages - 1))).result
	assert.ok(last.rows.some(row => row.runs.some(run => run.kind === 'reference')))
	assert.equal(new Set(last.rows.map(row => row.group)).size <= 2, true)
})

test('reverse byte lookup follows shared data and parity coverage and rejects stale maps', async context => {
	const { call, directory } = await workspace(context)
	const file = path.join(directory, 'reverse.tape')
	const value = Buffer.alloc(140, 42)
	TapeStore.bulkLoad(file, [{ path: 'a.bin', value }, { path: 'b.bin', value }], {
		pagePacking: false, dictionary: false, compressionMethod: 'none', deduplicateRecords: true
	})
	await call('/api/tape/open', { method: 'POST', json: { path: 'reverse.tape' } })
	const map = (await call('/api/tape-map?path=a.bin')).result
	const row = map.rows.find(row => row.runs.some(run => run.kind === 'selected'))
	const dataColumn = row.runs.find(run => run.kind === 'selected').start
	const lookup = '/api/tape-map/cell?segment=0&revision=' + map.revision
	const data = (await call(lookup + '&sequence=' + row.sequence + '&column=' + dataColumn)).result
	assert.equal(data.kind, 'data')
	assert.deepEqual(data.owners.map(({ path, relation }) => [path, relation]), [['a.bin', 'selected'], ['b.bin', 'dependency']])
	const parityRows = map.rows.filter(item => item.group === row.group)
	const app = fs.readFileSync(path.join(__dirname, 'web', 'app.js'), 'utf8')
	const describe = vm.runInNewContext(app.slice(app.indexOf('function describeMapCell'), app.indexOf('async function findByteOwners')) + '\ndescribeMapCell')
	for (const stripeRow of [parityRows[0], parityRows.at(-1)]) {
		const parity = (await call(lookup + '&sequence=' + stripeRow.sequence + '&column=64')).result
		assert.equal(parity.kind, 'parity')
		assert.equal(parity.stripe, stripeRow.stripe)
		assert.deepEqual(parity.owners.map(owner => owner.path), ['a.bin', 'b.bin'])
		assert.match(describe(parity), /2 file or record entries/)
	}
	const metadata = (await call(lookup + '&sequence=' + row.sequence + '&column=96')).result
	assert.equal(metadata.field, 'versionAndStripe')
	assert.deepEqual(metadata.owners, [])
	await call(lookup + '&sequence=' + row.sequence + '&column=128', { status: 400 })
	await call('/api/file?path=a.bin', { method: 'DELETE' })
	await call(lookup + '&sequence=' + row.sequence + '&column=' + dataColumn, { status: 409 })
	const refreshed = (await call('/api/tape-map?path=b.bin')).result
	const updated = (await call('/api/tape-map/cell?segment=0&revision=' + refreshed.revision +
		'&sequence=' + row.sequence + '&column=' + dataColumn)).result
	assert.deepEqual(updated.owners.map(({ path, state }) => [path, state]), [['b.bin', 'current'], ['a.bin', 'deleted']])
})

test('opening a directory restores unhighlighted rows and file hover is temporary', async () => {
	const app = fs.readFileSync(path.join(__dirname, 'web', 'app.js'), 'utf8')
	const code = app.slice(app.indexOf('function focusTapeMap'), app.indexOf('function jumpToTrace')) +
		app.slice(app.indexOf('async function browse(after)'), app.indexOf('async function inspectFile'))
	const nodes = new Map()
	const element = () => ({
		children: [], dataset: {}, handlers: {}, value: '',
		addEventListener(event, callback) { this.handlers[event] = callback },
		setAttribute() {},
		append(...nodes) { this.children.push(...nodes) },
		replaceChildren(...nodes) { this.children = nodes }
	})
	const $ = id => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id) }
	const tapeMap = { hovered: null, trace: null, active: null, results: {} }
	let timer
	const context = {
		$, tapeMap, state: {}, element, run: callback => callback, url: route => route,
		control: (title, action) => Object.assign(element(), { click: action }),
		archiveDirectory: () => $('directory').value, value: name => $(name).value,
		drawPath() {}, mapFileRows() {}, clearFile() { tapeMap.hovered = null },
		request: async (route, { params }) => params.directory
			? [{ name: 'example.txt', path: 'folder/example.txt', type: 'file' }]
			: [{ name: 'folder', path: 'folder', type: 'directory' }],
		showTapeMap(target = tapeMap.hovered ?? tapeMap.trace) { tapeMap.active = target },
		clearTimeout() { timer = null }, setTimeout(callback) { timer = callback }
	}
	const browse = vm.runInNewContext(code + '\nbrowse', context)
	await browse()
	const folder = $('file-results').children[0]
	folder.handlers.pointerenter()
	timer()
	assert.equal(tapeMap.active.path, 'folder')
	assert.equal(tapeMap.active.directory, true)
	await folder.children[0].click()
	assert.equal($('directory').value, 'folder')
	assert.equal(tapeMap.active, null)
	const file = $('file-results').children[0]
	file.handlers.pointerenter()
	timer()
	assert.equal(tapeMap.active.path, 'folder/example.txt')
	assert.equal(tapeMap.active.directory, false)
	file.handlers.pointerleave()
	assert.equal(tapeMap.active, null)
})

test('whole-tape scroll windows return unhighlighted rows at arbitrary physical positions', async context => {
	const { call, directory } = await workspace(context)
	const file = path.join(directory, 'scroll.tape')
	TapeStore.bulkLoad(file, [{ path: 'data.bin', value: Buffer.alloc(24000, 71) }], {
		pagePacking: false, compressionMethod: 'none', deduplicateBlocks: false
	})
	await call('/api/tape/open', { method: 'POST', json: { path: 'scroll.tape' } })
	const first = (await call('/api/tape-map?rows=192')).result
	assert.ok(first.totalRows > 192)
	const scrolled = (await call('/api/tape-map?rows=192&from=201')).result
	assert.equal(scrolled.rows[0].offset, 201 * 128)
	assert.equal(scrolled.from, 201)
	assert.equal(scrolled.totalRows, first.totalRows)
	assert.ok(scrolled.rows.every(row => row.runs.every(run => !['selected', 'recovery', 'page'].includes(run.kind))))
	const reset = (await call('/api/tape-map?rows=192&from=0')).result
	assert.equal(reset.rows[0].offset, 0)
	assert.deepEqual(reset.rows, first.rows)
})

test('the library creates, switches and ejects tapes, and protects pending work', async context => {
	const { call, directory } = await workspace(context)
	fs.mkdirSync(path.join(directory, 'sub'))
	await call('/api/tapes?directory=..', { status: 403 })
	const opened = await call('/api/tape/create', { method: 'POST', json: { path: 'sub/new.tape', redundancy: false }, status: 201 })
	assert.equal(opened.result.name, 'new.tape')
	assert.equal(opened.result.redundancy, 'none')
	await call('/api/put?collection=notes&id=staged', { method: 'POST', json: { document: { value: 1 } } })
	await call('/api/tape/eject', { method: 'POST', status: 409 })
	await call('/api/discard', { method: 'POST' })
	await call('/api/tape/eject', { method: 'POST' })
	assert.equal((await call('/api/info')).result.attached, false)
	await call('/api/collections', { status: 409 })
	const list = (await call('/api/tapes?directory=sub')).result
	assert.deepEqual(list.entries.map(row => row.path), ['sub/new.tape'])
	fs.writeFileSync(path.join(directory, 'unrecognized.bin'), Buffer.from('ordinary binary file'))
	await call('/api/tape/open', { method: 'POST', json: { path: 'unrecognized.bin' }, status: 422 })
	await call('/api/tape/open', { method: 'POST', json: { path: 'main.tape', readOnly: true } })
	assert.equal((await call('/api/info')).result.readOnly, true)
	await call('/api/tape/open', { method: 'POST', json: { path: 'main.tape' } })
	assert.equal((await call('/api/info')).result.name, 'main.tape')
	assert.equal((await call('/api/info')).result.readOnly, false)
})

test('batch, NDJSON and PostgREST workflows share the committed table', async context => {
	const { call } = await workspace(context)
	const query = '?collection=notes'
	await call('/api/import' + query, { method: 'POST', body: '{"id":"imported","document":{"score":1}}\n' })
	await call('/api/transact' + query, { method: 'POST', json: { operations: [{ op: 'put', id: 'batch', document: { score: 2 } }] } })
	const rest = '/rest/v1/notes'
	await call(rest, { method: 'POST', json: { id: 'rest', score: 3 }, status: 201, headers: { Prefer: 'return=representation' } })
	const found = (await call(rest + '?score=gte.2&select=id,score&order=score.asc')).result
	assert.deepEqual(found, [{ id: 'batch', score: 2 }, { id: 'rest', score: 3 }])
	await call(rest + '?id=eq.rest', { method: 'PATCH', json: { score: 4 }, headers: { Prefer: 'return=representation' } })
	const exported = (await call('/api/export' + query + '&where=' + encodeURIComponent('{"score":4}'))).result
	assert.deepEqual(exported.trim().split('\n').map(JSON.parse), [{ id: 'rest', document: { id: 'rest', score: 4 } }])
	await call('/api/batch' + query, { method: 'POST', json: { operations: [{ op: 'delete', id: 'imported' }] } })
	await call(rest + '?id=eq.rest', { method: 'DELETE', status: 409 })
	await call('/api/flush', { method: 'POST' })
	await call(rest + '?id=eq.rest', { method: 'DELETE', status: 204 })
	await call('/api/document' + query + '&id=rest', { status: 404 })
})

test('the live log correlates PostgREST payloads with physical writes and maintenance', async context => {
	const { call } = await workspace(context)
	const logRoute = '/api/maintenance/log'
	const start = (await call(logRoute)).result
	const restored = await call('/rest/v1/notes', {
		method: 'POST', status: 201, json: { id: 'log-example', title: 'Observable write', password: 'hidden-body-value' },
		headers: { Prefer: 'return=representation', Authorization: 'Bearer hidden-header-value', Cookie: 'hidden-cookie-value' }
	})
	const requestId = restored.headers.get('X-TapeStore-Request-Id')
	assert.ok(requestId)
	assert.equal(restored.headers.get('X-TapeStore-Operation'), requestId)

	const verified = await call('/api/verify', { method: 'POST' })
	const feed = (await call(logRoute + '?after=' + start.cursor + '&server=' + start.server_id)).result
	const writes = feed.events.filter(event => event.request_id === requestId)
	const expected = ['Request received', 'Request queued', 'Request started', 'Request payload', 'Packing segment',
		'Candidate rows encoded', 'Segment packed', 'Writing tape rows', 'Tape rows synced to disk', 'Index published', 'Response sent']
	for (let i = 0, previous = -1; i < expected.length; i++) {
		const index = writes.findIndex(event => event.event === expected[i])
		assert.ok(index > previous, 'missing or out of order: ' + expected[i])
		previous = index
	}
	assert.equal(writes[0].source, 'postgrest')
	assert.equal(writes[0].route, 'POST /rest/v1/notes')
	assert.equal(writes[0].details.address, '127.0.0.1')
	const payload = writes.find(event => event.event === 'Request payload')
	assert.equal(payload.details.body.title, 'Observable write')
	assert.equal(payload.details.body.password, '[redacted]')
	assert.doesNotMatch(JSON.stringify(feed), /hidden-(?:body|header|cookie)-value/)
	const announced = writes.find(event => event.event === 'Writing tape rows')
	assert.ok(announced.details.rows_written >= 16)
	assert.equal(announced.details.cells_written, announced.details.rows_written * 3)
	assert.equal(announced.details.parity_cells_written, announced.details.rows_written)

	const phases = feed.events.filter(event => event.request_id === verified.headers.get('X-TapeStore-Request-Id') && event.source === 'maintenance')
	assert.ok(phases.some(event => event.event === 'Maintenance started'))
	assert.ok(phases.some(event => event.event === 'verify-parity'))
	assert.ok(phases.some(event => event.event === 'Maintenance completed'))
	assert.deepEqual((await call(logRoute + '?after=' + feed.cursor)).result.events, [])
	assert.equal((await call('/live-log.js')).headers.get('content-type'), 'text/javascript; charset=utf-8')
})

test('the live log distinguishes cold tape reads from warm page cache hits', async context => {
	const { call, db } = await workspace(context, { prefetchPages: false })
	db.batch('notes', Array.from({ length: 20 }, (_, index) => ({
		op: 'put', id: 'item-' + String(index).padStart(2, '0'),
		document: { status: 'ready', label: 'An archive entry with shared structure', value: index }
	})))
	db.flush()
	const item = db.store.indexEntries.find(entry => entry.path.startsWith('@tapedb/notes/'))
	assert.ok(item && item.pageOffset !== undefined)
	const part = db.store.segments?.[item.segment] ?? db.store
	part.windows.clear()
	part.groupCache?.clear()
	part.pageCache.clear()

	async function search() {
		return call('/api/find?collection=notes', { method: 'POST', json: { limit: 3 } })
	}
	const cold = await search()
	const warm = await search()
	assert.deepEqual(warm.result, cold.result)
	const { events } = (await call('/api/maintenance/log')).result
	const summary = response => events.find(event =>
		event.request_id === response.headers.get('X-TapeStore-Request-Id') && event.event === 'Read summary').details
	const coldRead = summary(cold)
	const warmRead = summary(warm)
	assert.ok(coldRead.index.ordered_seeks > 0)
	assert.ok(coldRead.records >= cold.result.results.length)
	assert.equal(coldRead.page_cache.misses, 1)
	assert.ok(coldRead.file_io.reads > 0)
	assert.ok(coldRead.file_io.bytes > 0)
	assert.ok(coldRead.file_io.sample.every(range => range.offset >= 0 && range.bytes > 0))
	assert.equal(warmRead.records, coldRead.records)
	assert.equal(warmRead.page_cache.hits, warmRead.records)
	assert.equal(warmRead.file_io.reads, 0)
})

test('archived SQLite supports verified row updates and rejects stale revisions', async context => {
	const { DatabaseSync } = require('node:sqlite')
	const { call, directory, db } = await workspace(context)
	const file = path.join(directory, 'source.sqlite')
	const sqlite = new DatabaseSync(file)
	sqlite.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT NOT NULL, body BLOB); INSERT INTO items VALUES(1,'original',x'00ff');")
	sqlite.exec("CREATE TABLE keyed(a TEXT, b INTEGER, label TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID; INSERT INTO keyed VALUES('x', 2, 'original');")
	sqlite.close()
	db.storeFiles([{ path: 'source.sqlite', data: fs.readFileSync(file) }])
	const route = '/api/sqlite?path=source.sqlite&table=items'
	const first = (await call(route)).result
	assert.deepEqual(first.results[0], { key: [1], values: { id: 1, label: 'original', body: { $blob: 'AP8=' } } })
	await call(route, { method: 'POST', json: { key: [1], values: { label: 'edited' }, revision: first.revision } })
	await call(route, { method: 'DELETE', json: { key: [1], revision: first.revision }, status: 409 })
	const refreshed = (await call(route)).result
	assert.equal(refreshed.results[0].values.label, 'edited')
	await call(route, { method: 'POST', json: { key: null, values: { label: 'new' }, revision: refreshed.revision } })
	const keyed = (await call('/api/sqlite?path=source.sqlite&table=keyed')).result
	assert.deepEqual(keyed.results[0].key, ['x', 2])
	await call('/api/sqlite?path=source.sqlite&table=keyed', { method: 'DELETE', json: { key: ['x', 2], revision: keyed.revision } })
	assert.equal((await call('/api/sqlite?path=source.sqlite&table=keyed')).result.results.length, 0)
	assert.equal((await call(route)).result.results.length, 2)
})

test('live repair and compaction report the real parity bytes, replacement offsets and durable commit', async context => {
	const { call, file, db } = await workspace(context)
	for (let i = 0; i < 3; i++) db.storeFiles([{ path: 'file-' + i + '.txt', data: Buffer.from('maintained data '.repeat(24)) }])
	const original = fs.readFileSync(file)
	const damaged = Buffer.from(original)
	const dataRow = db.store.segments[1]._rowOffset(0)
	damaged[dataRow] ^= 1
	fs.writeFileSync(file, damaged)
	const live = (operation, options = {}) => call('/api/maintenance/live', { method: 'POST', json: { operation, ...options } })
	const decode = text => text.trim().split('\n').map(line => JSON.parse(line))
	const repair = decode((await live('repair')).result)
	assert.equal(repair[0].phase, 'opening')
	const reconstruction = repair.find(event => event.phase === 'repair-group')
	assert.ok(reconstruction, JSON.stringify(repair.at(-1)))
	assert.equal(reconstruction.sources.length, 1)
	const [source] = reconstruction.sources
	const [target] = reconstruction.targets
	assert.equal(source.hex, original.subarray(source.row_offset + source.column, source.row_offset + source.column + 32).toString('hex'))
	assert.equal(target.row_offset, dataRow)
	assert.equal(target.hex, original.subarray(dataRow, dataRow + 32).toString('hex'))
	const capture = reconstruction.capture
	assert.equal(capture.rows.length, 16)
	assert.ok(capture.owners.some(owner => owner.path === 'file-0.txt'))
	const capturedSource = capture.rows.find(row => row.offset === source.row_offset)
	assert.equal(capturedSource.hex.slice(source.column * 2, (source.column + 32) * 2), source.hex)
	assert.equal(repair.find(event => event.phase === 'repair-durable').repaired_cells, 1)
	assert.equal(repair.at(-1).result.verified, true)
	assert.ok(fs.readFileSync(file).equals(original))

	const compact = decode((await live('compact', { workspaceBytes: 8 * 1024 ** 2 })).result)
	const reserve = compact.find(event => event.phase === 'reserve')
	assert.ok(reserve, JSON.stringify(compact.at(-1)))
	assert.equal(reserve.temporary_bytes, reserve.redo_bytes + reserve.seal_bytes)
	const phases = compact.map(event => event.phase)
	for (const [before, after] of [['reserve', 'verified'], ['seal-durable', 'relocate'], ['relocate', 'destination-verified'], ['destination-verified', 'commit-durable']]) {
		assert.ok(phases.includes(before) && phases.indexOf(after) > phases.indexOf(before), phases.join(', '))
	}
	const relocated = compact.find(event => event.phase === 'relocate')
	const final = fs.readFileSync(file)
	assert.equal(relocated.destination, reserve.destination)
	assert.equal(relocated.hex, final.subarray(relocated.destination, relocated.destination + 32).toString('hex'))
	const range = '/api/tape-map/range?start=' + relocated.destination + '&length=' + relocated.chunk_bytes + '&hash='
	const moved = (await call(range + relocated.fingerprint)).result
	assert.equal(moved.rows[0].offset, relocated.destination)
	assert.deepEqual(moved.rows[0].focus, [0, 128])
	assert.equal(moved.total, 3)
	await call(range + '0'.repeat(64), { status: 409 })
	assert.equal(compact.find(event => event.phase === 'commit-durable').tape_bytes, final.length)
	assert.equal(compact.at(-1).result.reclaimed_bytes, original.length - final.length)
	assert.equal((await call('/api/info')).result.tape_bytes, final.length)
	const nodes = new Map()
	const create = (tag, text) => ({
		tag, textContent: text, value: 'braille', children: [], style: {}, dataset: {},
		replaceChildren(...children) { this.children = children },
		append(...children) { this.children.push(...children) },
		animate() { return { cancel() {} } }
	})
	const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, create()); return nodes.get(id) } }
	const traceScript = fs.readFileSync(path.join(__dirname, 'web', 'maintenance.js'), 'utf8')
	let feed
	const stream = new ReadableStream({ start(controller) { feed = controller } })
	const view = vm.runInNewContext(traceScript + '\nmakeMaintenanceView', {
		document, TextDecoder, matchMedia: () => ({ matches: false }), fetch: async () => new Response(stream)
	})
	let selected
	const started = view(create, String, location => { selected = location }).start('compact', {}, () => 'Done')
	const publish = async event => {
		feed.enqueue(Buffer.from(JSON.stringify(event) + '\n'))
		await new Promise(resolve => setImmediate(resolve))
	}
	await publish(reconstruction)
	const input = nodes.get('trace-sources').children[0]
	assert.equal(input.tag, 'button')
	input.onclick()
	assert.equal(JSON.stringify(selected.capture.rows), JSON.stringify(capture.rows))
	assert.equal(selected.column, source.column)
	await publish(relocated)
	nodes.get('trace-targets').children[0].onclick()
	assert.equal(selected.range.start, relocated.destination)
	assert.equal(selected.range.hash, relocated.fingerprint)
	await publish(compact.at(-1))
	feed.close()
	await started
	await call('/api/put?collection=notes&id=pending', { method: 'POST', json: { document: { value: true } } })
	await call('/api/maintenance/live', { method: 'POST', json: { operation: 'compact' }, status: 409 })
	assert.equal(decode((await live('verify')).result).at(-1).result.repairable, true)
})

test('maintenance status remains visible to other clients and the UI agrees with it after the initiator disconnects', async context => {
	const started = Promise.withResolvers()
	const complete = Promise.withResolvers()
	const { call, origin } = await workspace(context, {}, {
		async maintenanceRunner({ operation }, publish) {
			if (operation === 'repair') throw new Error('The repair worker failed.')
			publish({ type: 'progress', phase: 'verify-parity', segment: 2, total_segments: 4, groups: 17, total_groups: 80 })
			started.resolve()
			return complete.promise
		}
	})
	const status = async () => (await call('/api/maintenance/status')).result
	const script = fs.readFileSync(path.join(__dirname, 'web', 'maintenance.js'), 'utf8')
	const app = fs.readFileSync(path.join(__dirname, 'web', 'app.js'), 'utf8')
	const nodes = new Map()
	const node = id => {
		if (!nodes.has(id)) nodes.set(id, { dataset: {}, removeAttribute(name) { delete this[name] } })
		return nodes.get(id)
	}
	const browser = vm.runInNewContext(script + '\n' + app.slice(app.indexOf('let maintenanceNeedsRefresh'), app.indexOf('async function pollTapeStatus')) +
		'\n({ describeTapeMaintenance, acceptTapeStatus, renderTapeStatus })', { $: node, fileSize: String, state: {}, tapeMap: {} })
	const describe = browser.describeTapeMaintenance
	const idle = await status()
	assert.equal(idle.state, 'idle')
	assert.equal(describe(idle, String).label, 'Tape idle')
	assert.match((await call('/')).result, /id="tape-status-progress"/)
	const controller = new AbortController()
	try {
		const response = await fetch(origin + '/api/maintenance/live', { method: 'POST', signal: controller.signal,
			headers: { 'X-TapeStore-Request': 'local', 'Content-Type': 'application/json' }, body: '{"operation":"compact"}' })
		assert.equal(response.status, 200)
		await started.promise
		const running = await status()
		assert.equal(running.state, 'running')
		assert.equal(running.active.operation, 'compact')
		assert.equal(running.active.mount_id, idle.mount_id)
		assert.equal(running.active.tape, 'main.tape')
		assert.ok(running.active.updated_at >= running.active.started_at)
		assert.deepEqual(running.active.progress, { unit: 'groups', completed: 17, total: 80 })
		assert.deepEqual((await call('/api/info')).result.maintenance.active, running.active)
		const shown = describe(running, String)
		assert.equal(shown.state, running.state)
		assert.equal(shown.label, 'Compaction running')
		assert.match(shown.detail, /Segment 2 of 4 · 17 \/ 80 groups/)
		assert.equal(describe(null, String).label, 'Tape status unavailable')
		browser.acceptTapeStatus(running)
		browser.acceptTapeStatus(idle)
		assert.equal(node('tape-status').dataset.state, 'running')
		assert.equal(node('tape-status-progress').value, 17)
		assert.equal(node('tape-status-progress').max, 80)
		browser.renderTapeStatus(null)
		assert.equal(node('tape-status-progress').hidden, true)
		await call('/api/collections', { status: 409 })
		await call('/api/compact', { method: 'POST', status: 409 })
		const blocked = (await status()).activity
		assert.equal(blocked.active.id, running.active.id)
		assert.equal(blocked.last_failure.state, 'blocked')
		assert.equal(blocked.last_failure.blocked_by, running.active.id)
		assert.equal(blocked.last_failure.error.code, 'MAINTENANCE_ACTIVE')
		controller.abort()
		assert.equal((await status()).active.id, running.active.id)
		complete.resolve({ verified: true, reclaimed_bytes: 256 })
		let done = await status()
		for (let i = 0; done.state === 'running' && i < 25; i++) done = await status()
		assert.equal(done.state, 'completed')
		assert.equal(done.active, null)
		assert.equal(done.last.id, running.active.id)
		assert.equal(done.last.result.reclaimed_bytes, 256)
		assert.equal(describe(done, String).label, 'Compaction completed')
		browser.acceptTapeStatus(done)
		assert.equal(node('tape-status-label').textContent, 'Compaction completed')
		assert.equal(node('tape-status-progress').hidden, true)
		await call('/api/collections')
		await call('/api/repair', { method: 'POST', status: 500 })
		const failed = await status()
		assert.equal(failed.state, 'failed')
		assert.equal(failed.active, null)
		assert.equal(failed.last.error, 'The repair worker failed.')
		assert.equal(describe(failed, String).label, 'Repair failed')
	} finally { controller.abort(); complete.resolve({ verified: true }) }
})

test('operation status follows a stalled upload and its write queue, then retains the latest failure', async context => {
	const { call, origin } = await workspace(context)
	const presenter = fs.readFileSync(path.join(__dirname, 'web', 'maintenance.js'), 'utf8')
	const describe = vm.runInNewContext(presenter + '\ndescribeTapeMaintenance')
	const status = async () => {
		const { result } = await call('/api/maintenance/status')
		const shown = describe(result, String)
		return { ...result.activity, shown }
	}
	const waitFor = async predicate => {
		for (let i = 0; i < 100; i++) {
			const activity = await status()
			if (predicate(activity)) return activity
			await new Promise(resolve => setTimeout(resolve, 15))
		}
		assert.fail('expected request activity was not observed')
	}
	assert.equal((await status()).state, 'idle')
	const abort = new AbortController()
	let stream
	const body = new ReadableStream({ start(controller) {
		stream = controller
		controller.enqueue(Buffer.from('first'))
	} })
	const headers = { 'X-TapeStore-Request': 'local' }
	const upload = fetch(origin + '/api/file?path=sample.bin', { method: 'PUT', duplex: 'half', body,
		signal: abort.signal, headers: { ...headers, 'Content-Length': '10' } })
	upload.catch(() => {})
	let flush
	try {
		const receiving = await waitFor(activity => activity.active?.progress?.completed === 5)
		assert.equal(receiving.state, 'running')
		assert.equal(receiving.active.route, 'PUT /api/file')
		assert.equal(receiving.active.operation, 'upload')
		assert.equal(receiving.active.phase, 'receiving')
		assert.ok(receiving.active.last_progress_at >= receiving.active.started_at)
		assert.deepEqual(receiving.active.progress, { unit: 'bytes', completed: 5, total: 10, percent: 50 })
		assert.equal(receiving.shown.label, 'File upload running')
		assert.match(receiving.shown.detail, /Receiving request data · 5 \/ 10/)
		assert.equal(receiving.lock.source, 'server')
		assert.equal(receiving.lock.operation_id, receiving.active.id)
		assert.equal(receiving.lock.pid, process.pid)
		assert.ok(receiving.lock.age_ms >= 0)
		assert.deepEqual((await call('/api/info')).result.maintenance.activity.active, receiving.active)

		flush = fetch(origin + '/api/flush', { method: 'POST', headers, signal: abort.signal })
		flush.catch(() => {})
		const queued = await waitFor(activity => activity.queue.count === 1)
		assert.equal(queued.active.id, receiving.active.id)
		assert.equal(queued.queue.next.state, 'queued')
		assert.equal(queued.queue.next.started_at, null)
		assert.equal(queued.queue.next.route, 'POST /api/flush')
		assert.equal(queued.queue.next.blocked_by, receiving.active.id)
		stream.enqueue(Buffer.from('later'))
		stream.close()
		const uploaded = await upload
		assert.equal(uploaded.status, 200)
		assert.equal(uploaded.headers.get('X-TapeStore-Operation'), receiving.active.id)
		await uploaded.json()
		const flushed = await flush
		assert.equal(flushed.headers.get('X-TapeStore-Operation'), queued.queue.next.id)
		await flushed.json()
		const complete = await status()
		assert.equal(complete.state, 'completed')
		assert.equal(complete.last.id, queued.queue.next.id)
		assert.equal(complete.last_success_at, complete.last.finished_at)
		assert.equal(complete.lock, null)

		const imported = await call('/api/import?collection=notes', { method: 'POST',
			body: '{"id":"one","document":{"count":1}}\n' })
		assert.equal(imported.result.imported, 1)
		assert.deepEqual((await status()).last.progress, { unit: 'records', completed: 1, total: null })
		await call('/api/import?collection=notes', { method: 'POST', body: '{{\n', status: 400 })
		const failed = await status()
		assert.equal(failed.state, 'failed')
		assert.equal(failed.last_failure.collection, 'notes')
		assert.equal(failed.last_failure.error.code, 'REQUEST_REJECTED')
		assert.equal(failed.last_failure.error.http_status, 400)
		assert.match(failed.last_failure.error.message, /NDJSON line 1/)
		assert.equal(failed.last_failure.id, failed.last.id)
		assert.ok(failed.last_success_at <= failed.last.finished_at)
		assert.equal(failed.shown.label, 'NDJSON import failed')
	} finally {
		abort.abort()
		await Promise.allSettled([upload, flush])
	}
})

test('a new server reports an abandoned writer lock as unknown and carries no active job from the old runtime', async context => {
	const { call, file } = await workspace(context)
	const first = (await call('/api/maintenance/status')).result
	fs.writeFileSync(file + '.lock', String(process.pid))
	const external = (await call('/api/maintenance/status')).result
	assert.equal(external.activity.state, 'unknown')
	assert.equal(external.activity.lock.source, 'untracked')
	assert.equal(external.activity.lock.operation_id, null)
	assert.deepEqual(external.lock, { state: 'live', pid: process.pid })
	assert.equal(external.state, 'unknown')
	assert.equal(external.active, null)
	const child = spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8', timeout: 5000 })
	assert.equal(child.status, 0, child.stderr)
	const pid = Number(child.stdout.trim())
	fs.writeFileSync(file + '.lock', String(pid))
	const server = makeServer(TapeDB.open(file)).listen(0, '127.0.0.1')
	await once(server, 'listening')
	try {
		const restarted = await (await fetch(`http://127.0.0.1:${server.address().port}/api/maintenance/status`)).json()
		assert.notEqual(restarted.server_id, first.server_id)
		assert.deepEqual(restarted.lock, { state: 'stale', pid })
		assert.equal(restarted.state, 'unknown')
		assert.equal(restarted.active, null)
		assert.equal(restarted.last, null)
		assert.equal(fs.readFileSync(file + '.lock', 'utf8'), String(pid))
	} finally { await new Promise(resolve => server.close(resolve)) }
})

test('live verification refreshes the damaged tape map and upgrade opens a verified binary copy', async context => {
	const { call, directory } = await workspace(context)
	const binary = path.join(directory, 'fixture.bin')
	const legacy = path.join(directory, 'legacy.tape')
	const payload = require('node:crypto').randomBytes(7000)
	const build = TapeStore.bulkLoad(binary, [{ path: 'payload.bin', value: payload }], { compressionMethod: 'none', dictionary: false })
	fs.writeFileSync(legacy, TapeStore.preview(binary, build.rows), 'utf8')
	await call('/api/tape/open', { method: 'POST', json: { path: 'legacy.tape' } })
	const oldMap = (await call('/api/tape-map?rows=192')).result
	const original = fs.readFileSync(legacy)
	const start = 385 * 6
	const damaged = Buffer.concat([original.subarray(0, start), original.subarray(start + 385)])
	fs.writeFileSync(legacy, damaged)
	const maintain = async json => (await call('/api/maintenance/live', { method: 'POST', json })).result.trim().split('\n').map(JSON.parse).at(-1)
	const verified = await maintain({ operation: 'verify' })
	assert.equal(verified.result.missing_rows, 1)
	assert.equal(verified.result.damaged_cells, 3)
	const map = (await call('/api/tape-map?rows=192')).result
	assert.notEqual(map.revision, oldMap.revision)
	assert.equal(map.rows.find(row => row.sequence === 6).hex, null)
	const upgrade = await maintain({ operation: 'recover', destination: 'upgraded.bin' })
	assert.equal(upgrade.result.opened, 'upgraded.bin')
	assert.equal(upgrade.result.recovered_rows, 1)
	assert.deepEqual(fs.readFileSync(legacy), damaged)
	const current = (await call('/api/info')).result
	assert.equal(current.name, 'upgraded.bin')
	assert.equal(current.row_encoding, 'binary')
	assert.equal((await call('/api/tape-map?rows=192')).result.rows.some(row => row.hex === null), false)
	assert.equal((await maintain({ operation: 'verify' })).result.affected_rows, 0)
})

test('read-only mode blocks mutations and the docs serve the isolated anatomy lab', async context => {
	const { call } = await workspace(context, { readOnly: true })
	await call('/api/document?collection=notes&id=a', { method: 'DELETE', status: 403 })
	await call('/api/tape/create', { method: 'POST', json: { path: 'other.tape' }, status: 403 })
	const page = await call('/')
	assert.match(page.result, /Upload files/)
	assert.match(page.result, /Delete record/)
	assert.match((await call('/docs')).result, /Anatomy of a tape/)
	const lab = await call('/docs/anatomy')
	assert.match(lab.result, /Build a real V9 tape/)
	assert.match(lab.result, /128 bytes/)
	assert.match(lab.headers.get('Content-Security-Policy'), /^sandbox allow-scripts allow-downloads;/)
	assert.doesNotMatch((await call('/app.js')).result, /window\.confirm\(/)
	assert.doesNotMatch(page.result, /id="trace-(?:replay|seek|follow)"/)
})

test('the Web UI exits on Ctrl+C even when an HTTP client is holding a partial request', { timeout: 10000 }, async context => {
	const { directory } = await workspace(context)
	const signalHook = path.join(directory, 'signal-hook.js')
	fs.writeFileSync(signalHook, 'process.once("message", () => { process.disconnect(); process.emit("SIGINT", "SIGINT") })')
	const child = fork(require.resolve('./tape-web'), ['--library', directory, '--port', '0'], { execArgv: ['-r', signalHook], silent: true })
	context.after(() => { if (child.exitCode === null) child.kill() })
	const exited = once(child, 'exit')
	const [address] = await once(child.stdout, 'data')
	const port = Number(new URL(String(address).trim()).port)
	const socket = net.connect(port, '127.0.0.1')
	context.after(() => socket.destroy())
	await once(socket, 'connect')
	socket.write(['POST /api/tape/open HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Content-Type: application/json',
		'Content-Length: 32', 'Expect: 100-continue', 'X-TapeStore-Request: local', '', ''].join('\r\n'))
	const [interim] = await once(socket, 'data')
	assert.match(String(interim), /100 Continue/)
	socket.write('{')
	child.send('interrupt')
	assert.deepEqual(await exited, [130, null])
})

test('the terminal handles a forwarded Ctrl+C and discards only staged writes', { timeout: 10000 }, async context => {
	const { file, db } = await workspace(context)
	db.saveDocument('notes', 'saved', { value: 1 })
	const child = spawn(process.execPath, [require.resolve('./tape-db-cli'), file, 'tui'], { stdio: ['pipe', 'pipe', 'pipe'] })
	context.after(() => { if (child.exitCode === null) child.kill() })
	const exited = once(child, 'exit')
	await once(child.stdout, 'data')
	const staged = once(child.stdout, 'data')
	child.stdin.write('put staged {"value":2}\n')
	assert.match(String((await staged)[0]), /staged/)
	child.stdin.write(Buffer.from([3]))
	assert.deepEqual(await exited, [130, null])
	const check = TapeDB.open(file, { readOnly: true })
	try {
		assert.equal(check.get('notes', 'staged'), null)
		assert.deepEqual(check.get('notes', 'saved').document, { value: 1 })
	} finally { check.close() }
})
