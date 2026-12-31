'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { TapeStore } = require('./tape-store')

const bench = path.join(__dirname, 'bench')
fs.mkdirSync(bench, { recursive: true })
const scratch = fs.mkdtempSync(path.join(bench, 'binary-test-'))
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }))

const payload = Buffer.concat(Array.from({ length: 112 }, (_, index) => crypto.createHash('sha256').update(String(index)).digest()))

function fixture(name) {
	const file = path.join(scratch, name + '.tape')
	const stats = TapeStore.bulkLoad(file, [{ path: 'sample/data.bin', value: payload }], { segmentId: 42 })
	return { file, stats, bytes: fs.readFileSync(file) }
}

function checkRecord(store) {
	assert.deepEqual(store.get('sample/data.bin').data, payload)
	const audit = store.verify()
	assert.equal(audit.repairable, true, JSON.stringify(audit))
	return audit
}

test('native rows and both preview modes represent identical stored bytes', () => {
	const { file, stats, bytes } = fixture('preview')
	assert.equal(stats.row_encoding, 'binary')
	assert.equal(stats.row_bytes, 128)
	assert.equal(bytes.length, stats.rows * stats.row_bytes)
	assert.equal(stats.physical_accounting.unicode_expansion, 0)
	assert.equal(stats.physical_accounting.newlines, 0)
	const braille = TapeStore.preview(file, 2)
	const hex = TapeStore.preview(file, 2, 'hex')
	assert.deepEqual(braille.trimEnd().split('\n').map(row => row.length), [128, 128])
	assert.deepEqual(Buffer.from([...braille.replaceAll('\n', '')].map(value => value.charCodeAt(0) - 0x2800)), bytes.subarray(0, 256))
	assert.deepEqual(Buffer.from(hex.replace(/\s/g, ''), 'hex'), bytes.subarray(0, 256))
})

test('native recovery handles corrupted metadata, inserted bytes, and removed rows', () => {
	const { file, bytes } = fixture('resync')
	const damaged = Buffer.from(bytes)
	damaged[96] ^= 0xff
	damaged[128 * 9 + 4] ^= 0xff
	fs.writeFileSync(file, Buffer.concat([damaged.subarray(0, 128 * 3 + 5), Buffer.from([10, 1, 0x90]),
		damaged.subarray(128 * 3 + 5, 128 * 5), damaged.subarray(128 * 6)]))
	const store = TapeStore.open(file, { readOnly: true })
	try {
		assert.equal(store.describe().row_encoding, 'binary')
		const audit = checkRecord(store)
		assert(audit.missing_rows >= 2)
		assert(audit.damaged_cells >= 7)
	} finally { store.close(false) }
})

test('both legacy carriers append homogeneously and migrate to a verified binary copy', () => {
	const { file, stats } = fixture('migration')
	const text = TapeStore.preview(file, stats.rows)
	for (const encoding of ['utf8', 'utf16le']) {
		const legacy = path.join(scratch, encoding + '.tape')
		const output = path.join(scratch, encoding + '-binary.tape')
		fs.writeFileSync(legacy, text, encoding)
		assert.equal(TapeStore.preview(legacy, 4, 'hex'), TapeStore.preview(file, 4, 'hex'))
		const store = TapeStore.open(legacy)
		try {
			assert.equal(store.describe().row_encoding, encoding)
			store.add({ path: 'append.txt', value: 'appended' })
			store.commit()
			assert.equal(store.describe().row_encoding, encoding)
			checkRecord(store)
		} finally { store.close(false) }
		const before = fs.readFileSync(legacy)
		const result = TapeStore.migrateBinary(legacy, output)
		assert.equal(result.tape_bytes, result.rows * 128)
		assert(result.tape_bytes < before.length)
		assert.deepEqual(fs.readFileSync(legacy), before)
		assert.throws(() => TapeStore.migrateBinary(legacy, output), /already exists/)
		const migrated = TapeStore.open(output)
		try {
			assert.equal(migrated.describe().row_encoding, 'binary')
			assert.equal(migrated.get('append.txt').data.toString(), 'appended')
			checkRecord(migrated)
		} finally { migrated.close(false) }
	}
})

test('native maintenance journal recovers after losing its final metadata', () => {
	const { file } = fixture('journal')
	const store = TapeStore.open(file)
	try {
		for (let i = 0; i < 5; i++) {
			store.add({ path: 'duplicate/' + i, value: payload })
			store.commit()
		}
	} finally { store.close(false) }
	const interrupted = spawnSync(process.execPath, ['-e', `
		const { TapeStore } = require('./tape-store')
		TapeStore.open(process.argv[1]).maintain({ progress: ({ phase }) => { if (phase === 'relocate') process.exit(93) } })
	`, file], { cwd: __dirname, encoding: 'utf8', timeout: 30_000 })
	assert.equal(interrupted.status, 93, interrupted.stderr)
	const damaged = fs.readFileSync(file)
	damaged[damaged.length - 32] ^= 0xff
	fs.writeFileSync(file, damaged)
	const recovered = TapeStore.open(file)
	try {
		checkRecord(recovered)
		assert.deepEqual(recovered.get('duplicate/4').data, payload)
		assert.equal(recovered.verify().damaged_cells, 0)
	} finally { recovered.close(false) }
})
