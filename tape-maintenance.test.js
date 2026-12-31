'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { once } = require('node:events')
const test = require('node:test')
const { TapeStore } = require('./tape-store')
const { TapeDB } = require('./tape-db')
const { makeServer } = require('./tape-web')

if (process.argv[2] === '--interrupt') {
	const store = TapeStore.open(process.argv[3])
	store.maintain({ progress: ({ phase }) => { if (phase === process.argv[4]) process.exit(93) } })
	process.exit(94)
}

const root = path.join(__dirname, 'bench')
fs.mkdirSync(root, { recursive: true })
const scratch = fs.mkdtempSync(path.join(root, 'maintenance-test-'))
test.after(() => {
	assert.equal(path.dirname(scratch), root)
	fs.rmSync(scratch, { recursive: true, force: true })
})

const payload = Buffer.concat(Array.from({ length: 12 }, (_, i) => crypto.createHash('sha256').update(String(i)).digest())).toString('hex')
function fixture(name, batches = 5) {
	const file = path.join(scratch, name + '.tape')
	TapeStore.bulkLoad(file, [])
	const expected = new Map()
	const store = TapeStore.open(file)
	try {
		for (let segment = 0; segment < batches; segment++) {
			for (let i = 0; i < 8; i++) {
				const key = `${segment}/${i}`
				const value = `${payload} checksum and metadata test ${i % 2}`
				store.add({ path: key, id: `id-${key}`, value })
				expected.set(key, value)
			}
			store.commit()
		}
	} finally { store.close(false) }
	return { file, expected }
}

function check(store, expected) {
	const verified = store.verify()
	assert(verified.repairable, JSON.stringify(verified))
	assert.deepEqual(new Map([...store.scan()].map(record => [record.path, record.data.toString()])), expected)
	for (const [key, value] of expected) {
		const record = store.get(key)
		assert.equal(record.id, `id-${key}`)
		assert.equal(record.data.toString(), value)
	}
}

test('canonical geometry, exact physical accounting and preserved legacy migration', () => {
	const { file, expected } = fixture('geometry', 2)
	const bytes = fs.readFileSync(file)
	assert.equal(bytes.length % 128, 0)
	const text = TapeStore.preview(file, bytes.length / 128)
	assert(text.trimEnd().split('\n').every(row => /^[\u2800-\u28ff]{128}$/.test(row)))
	const legacy = path.join(scratch, 'legacy.tape')
	const converted = path.join(scratch, 'converted.tape')
	const utf16 = path.join(scratch, 'converted-utf16.tape')
	fs.writeFileSync(legacy, text, 'utf8')
	assert.equal(TapeStore.migrateLegacy(legacy, utf16).tape_bytes, text.length * 2)
	assert.equal(TapeStore.migrateBinary(utf16, converted).tape_bytes, bytes.length)
	assert(fs.readFileSync(legacy).equals(Buffer.from(text)))
	assert(fs.readFileSync(converted).equals(bytes))
	const store = TapeStore.open(converted)
	try {
		const info = store.describe()
		assert.equal(Object.values(info.physical_accounting).reduce((a, b) => a + b), info.tape_bytes)
		check(store, expected)
	} finally { store.close(false) }
})

test('default Brotli writes match explicit quality 6 in pages and standalone frames', () => {
	const records = Array.from({ length: 48 }, (_, i) => ({ path: `data/${String(i).padStart(2, '0')}.txt`,
		value: `${i} TapeStore uses independent pages and exact recovery. `.repeat(18) }))
	for (const pagePacking of [true, false]) {
		const implicit = path.join(scratch, `quality-default-${pagePacking}.tape`)
		const explicit = path.join(scratch, `quality-6-${pagePacking}.tape`)
		const options = { pagePacking, segmentId: 10 }
		const result = TapeStore.bulkLoad(implicit, records, options)
		TapeStore.bulkLoad(explicit, records, { ...options, compressionLevel: 6 })
		assert.equal(result.compression_method, 'brotli')
		assert.equal(result.compression_level, 6)
		assert.equal(result.pages > 0, pagePacking)
		assert(fs.readFileSync(implicit).equals(fs.readFileSync(explicit)))
		const store = TapeStore.open(implicit)
		try {
			assert.equal(store.maintenanceSettings().desired.compressionLevel, 6)
			assert(store.verify().repairable)
			assert.deepEqual([...store.scan()].map(record => record.data.toString()), records.map(record => record.value))
		} finally { store.close(false) }
	}
	const control = path.join(scratch, 'quality-4.tape')
	assert.equal(TapeStore.bulkLoad(control, records, { compressionLevel: 4 }).compression_level, 4)
})

test('compaction repairs live damage, deduplicates different paths and survives deletion of a canonical path', () => {
	const { file, expected } = fixture('dedupe')
	const store = TapeStore.open(file)
	try {
		const changed = fs.readFileSync(file)
		changed[store.segments[1].start] ^= 1
		changed[store.segments[2].start + 128 + 96] ^= 1
		fs.writeFileSync(file, changed)
		fs.utimesSync(file, new Date(), new Date(Date.now() + 2000))
		const result = store.maintain()
		assert.equal(result.repaired_rows, 2)
		assert(result.duplicate_records >= 32)
		assert(result.reclaimed_bytes > 0)
		check(store, expected)
		store.delete('0/0')
		store.commit()
		expected.delete('0/0')
		check(store, expected)
	} finally { store.close(false) }
})

for (const phase of ['stage', 'verified', 'seal', 'relocate', 'truncate']) test(`process exit during ${phase} preserves committed records`, () => {
	const { file, expected } = fixture(phase)
	const before = fs.readFileSync(file)
	const child = spawnSync(process.execPath, [__filename, '--interrupt', file, phase], { encoding: 'utf8', timeout: 30_000 })
	assert.equal(child.status, 93, child.stderr)
	if (phase === 'relocate') {
		const damaged = fs.readFileSync(file)
		for (let offset = before.length; offset < damaged.length; offset += 128) {
			const row = TapeStore._parseRowMeta(damaged.subarray(offset, offset + 128))
			if (row?.journal) { damaged[offset] ^= 1; break }
		}
		fs.writeFileSync(file, damaged)
	}
	const recovered = TapeStore.open(file)
	try {
		check(recovered, expected)
		if (phase === 'stage' || phase === 'verified') assert(fs.readFileSync(file).equals(before))
		else assert(recovered.openSize < before.length)
	} finally { recovered.close(false) }
})

test('bounded suffix retains the prefix and applies a tombstone against it', () => {
	const file = path.join(scratch, 'bounded.tape')
	const prefix = crypto.randomBytes(20_000)
	TapeStore.bulkLoad(file, [{ path: 'base', value: prefix }])
	const before = fs.readFileSync(file)
	const store = TapeStore.open(file)
	try {
		store.delete('base')
		store.commit()
		for (let i = 0; i < 3; i++) { store.add({ path: 'new/' + i, value: payload }); store.commit() }
		const result = store.maintain({ workspaceBytes: 256 * 1024 })
		assert.equal(result.prefix_segments, 1)
		assert(result.tape_bytes < before.length + 4 * 2048)
		assert(fs.readFileSync(file).subarray(0, before.length).equals(before))
		assert.equal(store.get('base'), null)
		assert(store.verify().repairable)
	} finally { store.close(false) }
})

test('queued settings survive restart and cancellation and apply only after verified compaction', () => {
	const { file, expected } = fixture('settings')
	let store = TapeStore.open(file)
	try {
		assert.throws(() => store.queueMaintenance({ rowEncoding: 'utf8' }), /unsupported/)
		assert.throws(() => store.queueMaintenance({ compressionLevel: 100 }), /invalid/)
		assert(store.queueMaintenance({ compressionMethod: 'deflate', pageRecords: 12 }).pending)
		assert(store.queueMaintenance({ pageRecords: 48, deduplicateRecords: false }).pending)
		assert(!store.queueMaintenance(null).pending)
		assert(store.queueMaintenance({ compressionMethod: 'deflate', deduplicateRecords: false }).pending)
	} finally { store.close(false) }
	store = TapeStore.open(file)
	try {
		assert(store.maintenanceSettings().pending)
		assert.equal(store.maintenanceSettings().applied, null)
		check(store, expected)
		const result = store.maintain()
		assert(result.settings_applied, JSON.stringify(result))
		assert.equal(result.duplicate_records, 0)
		assert(!store.maintenanceSettings().pending)
		assert.equal(store.maintenanceSettings().applied.compressionMethod, 'deflate')
		check(store, expected)
	} finally { store.close(false) }
})

test('shifted files use exact bounded one-hop deltas and can disable them', () => {
	const shared = crypto.createHash('sha512').update('canonical raw body').digest()
	const content = Buffer.concat(Array.from({ length: 40 }, (_, i) => crypto.createHash('sha512').update(shared).update(String(i)).digest()))
	const records = Array.from({ length: 20 }, (_, i) => ({ path: String(i).padStart(3, '0'), value: Buffer.concat([Buffer.alloc(i, i), content]) }))
	for (const deltaRecords of [false, true]) {
		const file = path.join(scratch, `delta-${deltaRecords}.tape`)
		const result = TapeStore.bulkLoad(file, records, { deltaRecords, deduplicateBlocks: false })
		assert.equal(result.delta_records, deltaRecords ? 19 : 0)
		const store = TapeStore.open(file, { readOnly: true })
		try {
			assert(store.verify().repairable)
			for (const record of records) assert(store.get(record.path).data.equals(record.value))
		} finally { store.close(false) }
	}
})

test('compaction leaves the tape unchanged when a changed segment index cannot be verified', () => {
	const { file } = fixture('unrecoverable')
	const store = TapeStore.open(file)
	try {
		const part = store.segments[1]
		const damage = fs.readFileSync(file)
		const first = TapeStore._parseRowMeta(damage.subarray(part.start, part.start + 128))
		for (let at = part.start; at < part.end; at += 128) {
			const row = TapeStore._parseRowMeta(damage.subarray(at, at + 128))
			if (row.group === first.group) damage[at] ^= 1
		}
		// Remove a seventeenth data cell in the same group.
		damage[part.start + 32] ^= 1
		fs.writeFileSync(file, damage)
		fs.utimesSync(file, new Date(), new Date(Date.now() + 2000))
		assert.throws(() => store.maintain(), /repair capacity|reconstruct/)
		assert(fs.readFileSync(file).equals(damage))
	} finally { store.close(false) }
})

test('the Web UI serves and applies deferred settings through its maintenance API', async () => {
	const { file, expected } = fixture('web')
	const db = TapeDB.open(file)
	const server = makeServer(db).listen(0, '127.0.0.1')
	await once(server, 'listening')
	const base = `http://127.0.0.1:${server.address().port}`
	async function api(route, data) {
		const options = data === undefined ? {} : { method: 'POST', headers: { 'X-TapeStore-Request': 'local', 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
		const response = await fetch(`${base}/api/${route}`, options)
		const result = await response.json()
		assert(response.ok, JSON.stringify(result))
		return result
	}
	try {
		const markup = await (await fetch(base)).text()
		assert(markup.includes('Queue settings'))
		assert(!markup.includes('name="rowEncoding"'))
		assert(!(await api('maintenance')).pending)
		assert((await api('maintenance-settings', { compressionMethod: 'deflate', pageRecords: 48 })).pending)
		assert.equal((await api('maintenance')).applied, null)
		assert((await api('compact', { workspaceBytes: 64 * 1024 * 1024 })).settings_applied)
		assert.equal((await api('maintenance')).applied.pageRecords, 48)
		check(db.store, expected)
	} finally {
		await new Promise(resolve => server.close(resolve))
		db.close()
	}
})
