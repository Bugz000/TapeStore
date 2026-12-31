'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const test = require('node:test')
const { TapeDB } = require('./tape-db')
const { TapeStore } = require('./tape-store')
const { makeServer } = require('./tape-web')

const baseDir = path.resolve(__dirname, 'bench')
fs.mkdirSync(baseDir, { recursive: true })

async function workspace(context, options = {}) {
	const directory = fs.mkdtempSync(path.join(baseDir, 'workspace-test-'))
	const file = path.join(directory, 'main.tape')
	TapeDB.open(file, { create: true }).close()
	const current = TapeDB.open(file, options)
	const server = makeServer(current).listen(0, '127.0.0.1')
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
	for (const stripeRow of [parityRows[0], parityRows.at(-1)]) {
		const parity = (await call(lookup + '&sequence=' + stripeRow.sequence + '&column=64')).result
		assert.equal(parity.kind, 'parity')
		assert.equal(parity.stripe, stripeRow.stripe)
		assert.deepEqual(parity.owners.map(owner => owner.path), ['a.bin', 'b.bin'])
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
	assert.equal(compact.find(event => event.phase === 'commit-durable').tape_bytes, final.length)
	assert.equal(compact.at(-1).result.reclaimed_bytes, original.length - final.length)
	assert.equal((await call('/api/info')).result.tape_bytes, final.length)
	await call('/api/put?collection=notes&id=pending', { method: 'POST', json: { document: { value: true } } })
	await call('/api/maintenance/live', { method: 'POST', json: { operation: 'compact' }, status: 409 })
	assert.equal(decode((await live('verify')).result).at(-1).result.repairable, true)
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
	assert.match((await call('/maintenance.js')).result, /Pause replay/)
})
