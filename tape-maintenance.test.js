'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { TapeStore } = require('./tape-store')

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
	const text = bytes.toString('utf16le')
	assert(text.trimEnd().split('\n').every(row => /^[\u2800-\u28ff]{128}$/.test(row)))
	const legacy = path.join(scratch, 'legacy.tape')
	const converted = path.join(scratch, 'converted.tape')
	fs.writeFileSync(legacy, text, 'utf8')
	assert.equal(TapeStore.migrateLegacy(legacy, converted).tape_bytes, bytes.length)
	assert(fs.readFileSync(legacy).equals(Buffer.from(text)))
	assert(fs.readFileSync(converted).equals(bytes))
	const store = TapeStore.open(converted)
	try {
		const info = store.describe()
		assert.equal(Object.values(info.physical_accounting).reduce((a, b) => a + b), info.tape_bytes)
		check(store, expected)
	} finally { store.close(false) }
})

test('compaction repairs live damage, deduplicates different paths and survives deletion of a canonical path', () => {
	const { file, expected } = fixture('dedupe')
	const store = TapeStore.open(file)
	try {
		const changed = fs.readFileSync(file)
		changed[store.segments[1].start] ^= 1
		changed[store.segments[2].start + 258 + 192] ^= 1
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

for (const phase of ['stage', 'seal', 'relocate', 'truncate']) test(`process exit during ${phase} preserves committed records`, () => {
	const { file, expected } = fixture(phase)
	const before = fs.readFileSync(file)
	const child = spawnSync(process.execPath, [__filename, '--interrupt', file, phase], { encoding: 'utf8', timeout: 30_000 })
	assert.equal(child.status, 93, child.stderr)
	if (phase === 'relocate') {
		const damaged = fs.readFileSync(file)
		for (let offset = before.length; offset < damaged.length; offset += 258) {
			const row = TapeStore._parseRowMeta(damaged.subarray(offset, offset + 258))
			if (row?.journal) { damaged[offset] ^= 1; break }
		}
		fs.writeFileSync(file, damaged)
	}
	const recovered = TapeStore.open(file)
	try {
		check(recovered, expected)
		if (phase === 'stage') assert(fs.readFileSync(file).equals(before))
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
		assert(result.tape_bytes < before.length + 4 * 4128)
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
