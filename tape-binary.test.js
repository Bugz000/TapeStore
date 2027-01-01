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

test('a large read leaves the block cache available while later records can still resolve its blocks', () => {
	const file = path.join(scratch, 'large-block-cache.tape')
	const extended = Buffer.concat([payload, Buffer.from('additional bytes')])
	const stats = TapeStore.bulkLoad(file, [{ path: 'first.bin', value: payload }, { path: 'second.bin', value: extended }], { compressionMethod: 'none' })
	assert.ok(stats.deduplicated_blocks > 0)
	const store = TapeStore.open(file, { readOnly: true, blockCacheBytes: 256 })
	try {
		assert.ok(store.get('first.bin').data.equals(payload))
		assert.equal(store.blockCache.size, 0)
		assert.ok(store.get('second.bin').data.equals(extended))
		assert.ok(store.blockCacheUsed <= 256)
		assert.equal(store.verify().affected_rows, 0)
	} finally { store.close(false) }
})

test('streamed files stay private until complete and support ranges, extraction, compaction and deletion', async () => {
	const file = path.join(scratch, 'chunked.tape')
	const target = path.join(scratch, 'chunked-extracted')
	const store = TapeStore.create(file)
	const input = payload.subarray(0, 412)
	const previousIndex = store.indexEntries
	try {
		async function* source() {
			yield input.subarray(0, 252)
			assert.strictEqual(store.indexEntries, previousIndex)
			assert.equal(store.get('archive/package.zip'), null)
			assert.deepEqual(store.list(), [])
			yield input.subarray(252)
		}
		const result = await store.writeFile('archive/package.zip', source(), { size: input.length, chunkBytes: 100 })
		assert.equal(result.chunked, true)
		assert.notStrictEqual(store.indexEntries, previousIndex)
		assert.equal(store.describe().records, 1)
		assert.equal(store.list()[0].name, 'archive')
		const entries = [...store.fileParts(store.stat('archive/package.zip'))]
		assert.equal(entries.length, 6)
		for (const entry of entries) assert.equal(store.filePartOwner(entry), 'archive/package.zip')
		assert.equal(store.openFile('archive/package.zip').rawLength, input.length)
		assert.deepEqual(Buffer.concat([...store.openFile('archive/package.zip').read(88, 221)]), input.subarray(88, 221))
		assert.deepEqual(store.get('archive/package.zip').data, input)
		assert.equal(store.verify().repairable, true)
		store.maintain({ workspaceBytes: 256 * 1024 })
		assert.deepEqual(store.get('archive/package.zip').data, input)
		assert.deepEqual(store.extractToDirectory(target), { records: 1, raw_bytes: input.length })
		assert.ok(fs.readFileSync(path.join(target, 'archive', 'package.zip')).equals(input))
		store.delete('archive/package.zip')
		store.commit()
		assert.equal(store.openFile('archive/package.zip'), null)
		assert.equal(store.indexEntries.filter(entry => entry.kind === 'record').length, 0)
	} finally { store.close(false) }
})

test('replacing a streamed file publishes one index after all chunks are written', async () => {
	const { file } = fixture('stream-index')
	const store = TapeStore.open(file)
	try {
		const target = 'package.zip'
		const original = payload.subarray(0, 320)
		const replacement = payload.subarray(320, 840)
		await store.writeFile(target, [original], { chunkBytes: 100 })
		const index = store.indexEntries
		const size = store.openSize
		const revision = store.generation
		const parts = [...store.fileParts(store.stat(target))].slice(1)
		async function* uploading() {
			yield replacement.subarray(0, 300)
			assert.ok(fs.statSync(file).size > size)
			assert.strictEqual(store.indexEntries, index)
			assert.equal(store.openSize, size)
			assert.equal(store.generation, revision)
			assert.deepEqual(store.get(target).data, original)
			yield replacement.subarray(300)
		}
		const result = await store.writeFile(target, uploading(), { chunkBytes: 100 })
		assert.equal(result.changed, 1)
		assert.equal(result.appended_bytes, store.openSize - size)
		assert.notStrictEqual(store.indexEntries, index)
		assert.ok(parts.every(part => store._find(part.path).kind === 'tombstone'))
		assert.deepEqual(store.get(target).data, replacement)
		checkRecord(store)
	} finally { store.close(false) }
	const reopened = TapeStore.open(file, { readOnly: true })
	try { assert.deepEqual(reopened.get('package.zip').data, payload.subarray(320, 840)) }
	finally { reopened.close(false) }
})

test('a failed stream and an interrupted process both preserve the previous tape', async () => {
	const { file, bytes } = fixture('failed-stream')
	let store = TapeStore.open(file)
	try {
		const index = store.indexEntries
		async function* disconnected() {
			yield Buffer.alloc(300, 19)
			throw new Error('client disconnected')
		}
		await assert.rejects(store.writeFile('sample/data.bin', disconnected(), { chunkBytes: 100 }), /client disconnected/)
		assert.strictEqual(store.indexEntries, index)
		assert.ok(fs.readFileSync(file).equals(bytes))
		checkRecord(store)
	} finally { store.close(false) }
	const child = spawnSync(process.execPath, ['-e', `
		const { TapeStore } = require(process.argv[1]);
		async function* interrupted() {
			yield Buffer.alloc(300, 19);
			process.exit(97);
		}
		TapeStore.open(process.argv[2]).writeFile('sample/data.bin', interrupted(), { chunkBytes: 100 });
	`, path.join(__dirname, 'tape-store.js'), file], { timeout: 10000, encoding: 'utf8' })
	assert.equal(child.status, 97, child.stderr)
	assert.ok(fs.statSync(file).size > bytes.length)
	store = TapeStore.open(file)
	try {
		assert.ok(fs.readFileSync(file).equals(bytes))
		assert.equal(fs.existsSync(file + '.streaming-upload.tmp'), false)
		checkRecord(store)
	} finally { store.close(false) }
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

test('five missing rows are fifteen cells, and a binary recovery copy restores the complete layout', () => {
	const file = path.join(scratch, 'five-missing.tape')
	const destination = path.join(scratch, 'five-restored.bin')
	const bytes = Buffer.concat(Array.from({ length: 400 }, (_, i) => crypto.createHash('sha256').update('missing:' + i).digest()))
	TapeStore.bulkLoad(file, [{ path: 'data.bin', value: bytes }], { compressionMethod: 'none', dictionary: false })
	const original = fs.readFileSync(file)
	const tape = TapeStore.open(file)
	const groupCount = tape.info.groupCount
	tape.close(false)
	const { rowSequence } = TapeStore.rowGeometry()
	const missing = new Set([0, 1, 2, 3, 4].map(i => rowSequence(i, 3, groupCount)))
	const pieces = []
	for (let start = 0; start < original.length; start += 128) if (!missing.has(start / 128)) pieces.push(original.subarray(start, start + 128))
	const damage = Buffer.concat(pieces)
	fs.writeFileSync(file, damage)
	const damaged = TapeStore.open(file)
	try {
		const audit = damaged.verify()
		assert.equal(audit.missing_rows, 5)
		assert.equal(audit.damaged_rows, 0)
		assert.equal(audit.damaged_cells, 15)
		assert.equal(audit.repaired_groups, 5)
		const recovered = damaged.recoverBinary(destination)
		assert.equal(recovered.records, 1)
		assert.equal(recovered.recovered_rows, 5)
		assert.equal(recovered.omitted_records, 0)
		assert.deepEqual(fs.readFileSync(destination), original)
		assert.deepEqual(fs.readFileSync(file), damage)
		const repair = damaged.repair()
		assert.equal(repair.repaired_rows, 5)
		assert.equal(repair.reconstructed_rows, 5)
		assert.equal(repair.recovery_required, false)
		assert.deepEqual(fs.readFileSync(file), original)
		assert.deepEqual(fs.readFileSync(repair.previous), damage)
	} finally { damaged.close(false) }
	fs.writeFileSync(file, damage)
	const compact = TapeStore.open(file)
	try {
		const result = compact.maintain()
		assert.equal(result.layout_restored, true)
		assert.equal(result.repaired_rows, 5)
		assert.equal(compact.verify().affected_rows, 0)
		assert.deepEqual(fs.readFileSync(result.previous), damage)
	} finally { compact.close(false) }
})

test('repair restores later groups, salvages readable files, and preserves a backup when parity is exceeded', () => {
	const file = path.join(scratch, 'partial-repair.tape')
	const dest = path.join(scratch, 'partial-salvage.bin')
	const records = [
		{ path: 'lost.bin', value: crypto.randomBytes(7000) },
		{ path: 'saved.bin', value: crypto.randomBytes(2000) }
	]
	TapeStore.bulkLoad(file, records, { compressionMethod: 'none', dictionary: false, deduplicateBlocks: false })
	const original = fs.readFileSync(file)
	const damaged = Buffer.from(original)
	const healthy = TapeStore.open(file, { readOnly: true })
	const { groupCount } = healthy.info
	healthy.close(false)
	const { rowSequence } = TapeStore.rowGeometry()
	for (let stripe = 0; stripe < 16; stripe++) damaged[rowSequence(1, stripe, groupCount) * 128] ^= 1
	damaged[rowSequence(1, 0, groupCount) * 128 + 32] ^= 1
	const later = rowSequence(8, 0, groupCount) * 128
	damaged[later] ^= 1
	fs.writeFileSync(file, damaged)
	const tape = TapeStore.open(file)
	try {
		const salvage = tape.recoverBinary(dest)
		assert.deepEqual(salvage.omitted.map(entry => entry.path), ['lost.bin'])
		assert.equal(salvage.records, 1)
		const rescued = TapeStore.open(dest, { readOnly: true })
		try {
			assert.deepEqual(rescued.get('saved.bin').data, records[1].value)
			assert.equal(rescued.get('lost.bin'), null)
			assert.equal(rescued.verify().affected_rows, 0)
		} finally { rescued.close(false) }
		const result = tape.repair()
		assert.equal(result.repaired_rows, 1)
		assert.deepEqual(result.omitted.map(({ path }) => path), ['lost.bin'])
		assert.equal(fs.readFileSync(result.previous)[later], original[later])
		assert.equal(tape.get('lost.bin'), null)
		assert.deepEqual(tape.get('saved.bin').data, records[1].value)
		assert.equal(tape.verify().affected_rows, 0)
		const compactPath = path.join(scratch, 'partial-compact.tape')
		fs.copyFileSync(result.previous, compactPath)
		const compact = TapeStore.open(compactPath)
		try {
			assert.deepEqual(compact.maintain().omitted.map(({ path }) => path), ['lost.bin'])
			assert.equal(compact.verify().affected_rows, 0)
			assert.deepEqual(compact.get('saved.bin').data, records[1].value)
		} finally { compact.close(false) }
	} finally { tape.close(false) }
})

test('binary recovery can rebuild an unreadable index from intact frames', () => {
	const file = path.join(scratch, 'lost-index.tape')
	const output = path.join(scratch, 'recovered-index.bin')
	const records = Array.from({ length: 2000 }, (_, i) => ({ path: 'file/' + String(i).padStart(4, '0'), value: 'file value ' + i }))
	TapeStore.bulkLoad(file, records, { extraDirectories: ['empty'] })
	const tape = TapeStore.open(file, { readOnly: true })
	const { groupCount, groupBytes, indexOffset } = tape.info
	tape.close(false)
	const last = groupCount - 1
	assert.ok(indexOffset <= last * groupBytes, 'fixture must have an index-only group')
	const damaged = fs.readFileSync(file)
	const { rowSequence } = TapeStore.rowGeometry()
	for (let stripe = 0; stripe < 16; stripe++) damaged[rowSequence(last, stripe, groupCount) * 128] ^= 1
	damaged[rowSequence(last, 0, groupCount) * 128 + 32] ^= 1
	fs.writeFileSync(file, damaged)
	assert.throws(() => TapeStore.open(file, { readOnly: true }), /repair capacity/)
	const recovered = TapeStore.open(file, { readOnly: true, recoverIndex: true })
	try {
		const result = recovered.recoverBinary(output)
		assert.equal(result.rebuilt_indexes, 1)
		assert.equal(result.records, records.length)
		assert.equal(result.omitted_records, 0)
		const copy = TapeStore.open(output, { readOnly: true })
		try {
			assert.equal(copy.stat('empty').kind, 'directory')
			assert.deepEqual([...copy.scan()].map(record => record.data.toString()), records.map(record => record.value))
		} finally { copy.close(false) }
	} finally { recovered.close(false) }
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
