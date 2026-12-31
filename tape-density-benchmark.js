'use strict'

const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')

const count = 2000
const out = path.join(__dirname, 'bench', 'density-2000')
fs.mkdirSync(out, { recursive: true })
const legacyFile = path.join(out, 'store-677cd55.js')
fs.writeFileSync(legacyFile, execFileSync('git', ['show', '677cd55:tape-store.js'], { cwd: __dirname }))
const LegacyTapeStore = require(legacyFile).TapeStore
const utf16File = path.join(out, 'store-074148e.js')
fs.writeFileSync(utf16File, execFileSync('git', ['show', '074148e:tape-store.js'], { cwd: __dirname }))
const UTF16TapeStore = require(utf16File).TapeStore
const comparePaths = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0

function timed(action) {
	const start = performance.now()
	const result = action()
	return { result, milliseconds: performance.now() - start }
}

function pseudoRandom(seed, length) {
	const bytes = Buffer.alloc(length)
	let x = seed >>> 0
	for (let i = 0; i < length; i++) {
		x ^= x << 13
		x ^= x >>> 17
		x ^= x << 5
		bytes[i] = x & 255
	}
	return bytes
}

function auditRecords() {
	// The first 2,000 generated records from the supplied audit workload.
	return Array.from({ length: count }, (_, i) => ({
		path: 'r' + String(i).padStart(6, '0') + '.json',
		value: Buffer.from(JSON.stringify({
			schema: 'camera.event.v1', device: 'camera-' + (i % 128), ts: 1700000000000 + i * 1000,
			state: ['active', 'idle', 'motion', 'night'][i % 4], temperature: (i * 37 % 560) / 10,
			location: 'north-east', message: 'The stationary device is reporting an ordinary observation',
			tags: ['normal', 'camera', 'daily'], id: i,
			random: pseudoRandom(0x98a321 + Math.imul(i, 99991), 32 + i * 73 % 320).toString('hex')
		}))
	}))
}

function* walk(directory) {
	for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const item = path.join(directory, entry.name)
		if (entry.isDirectory()) yield* walk(item)
		else if (entry.isFile()) yield item
	}
}

function realRecords() {
	const root = path.join(__dirname, 'dataset')
	const matches = []
	if (!fs.existsSync(root)) return matches
	for (const file of walk(root)) {
		if (fs.statSync(file).size > 4096) continue
		const value = fs.readFileSync(file)
		if (value.length > 4096) continue
		matches.push({ path: path.relative(root, file).split(path.sep).join('/'), value })
		if (matches.length === count) return matches.sort(comparePaths)
	}
	return []
}

const modes = [
	{ name: 'previous-utf8', options: { compactPageRecords: false, binaryHexPages: false, implicitIndex: false } },
	{ name: 'compact-utf8-control', options: { pageDirectory: false } },
	{ name: 'directory-utf8-no-path-refs', options: { pagePathReferences: false } },
	{ name: 'directory-utf8-no-columns', options: { jsonColumnPages: false } },
	{ name: 'compact-utf8', options: {} },
	{ name: 'directory-utf8-48', options: { pageRecords: 48 } },
	{ name: 'compact-utf16le', options: { compressionLevel: 4 }, engine: UTF16TapeStore },
	{ name: 'default-utf16le', options: {}, engine: UTF16TapeStore },
	{ name: 'default-binary', options: {}, engine: TapeStore }
]

function bench(workload, records, { name, options, engine = LegacyTapeStore }, redundancy) {
	const suffix = redundancy ? 'parity' : 'checksums'
	const target = path.join(out, `${workload}-${name}-${suffix}.tape`)
	fs.rmSync(target, { force: true })
	const pack = timed(() => engine.bulkLoad(target, records, { ...options, redundancy, maxTapeBytes: 52_000_000 }))
	const open = timed(() => TapeStore.open(target, { readOnly: true }))
	const store = open.result
	try {
		const readRandom = () => {
			for (let i = 0; i < count; i++) {
				const expected = records[i * 9973 % count]
				assert(store.get(expected.path).data.equals(expected.value))
			}
		}
		const firstSeek = timed(readRandom)
		const scan = timed(() => {
			let i = 0
			for (const { path, data } of store.scan()) {
				assert.equal(path, records[i].path)
				assert(data.equals(records[i++].value))
			}
			assert.equal(i, count)
		})
		const seek = timed(readRandom)
		const verify = timed(() => store.verify())
		assert(verify.result.repairable, verify.result.error)
		const stats = pack.result
		return { workload, mode: name, protection: suffix, raw_bytes: stats.raw_bytes,
			tape_bytes: stats.tape_bytes, row_bytes: stats.row_bytes, record_metadata_bytes: stats.frame_metadata_bytes,
			directory_pages: stats.directory_pages, json_column_pages: stats.json_column_pages,
			page_path_references: stats.page_path_references,
			page_packed_bytes: stats.page_packed_bytes, index_bytes: stats.packed_index_bytes, index_layout: stats.index_layout,
			pack_ms: Math.round(pack.milliseconds), scan_ms: Math.round(scan.milliseconds),
			open_ms: Math.round(open.milliseconds), first_seek_ms: Math.round(firstSeek.milliseconds),
			open_first_seek_ms: Math.round(open.milliseconds + firstSeek.milliseconds),
			seek_ms: Math.round(seek.milliseconds), verify_ms: Math.round(verify.milliseconds)
		}
	} finally { store.close(false) }
}

const input = [['audit-shaped', auditRecords()]]
const supplied = realRecords()
if (supplied.length) input.push(['dataset', supplied])
const results = []
for (const [workload, records] of input) {
	for (const parity of [true, false]) {
		for (const mode of modes) {
			const result = bench(workload, records, mode, parity)
			console.log(JSON.stringify(result))
			results.push(result)
		}
	}
}
const checked = path.join(out, 'audit-shaped-default-binary-parity.tape')
const damaged = path.join(out, 'audit-shaped-binary-missing-row.tape')
fs.writeFileSync(damaged, fs.readFileSync(checked).subarray(128))
const recovery = TapeStore.open(damaged, { readOnly: true, prefetchPages: false })
let damageResult
try {
	damageResult = recovery.verify()
	assert(damageResult.repairable)
	assert.equal(damageResult.missing_rows, 1)
	assert(recovery.get(input[0][1][0].path).data.equals(input[0][1][0].value))
} finally { recovery.close(false) }

const report = { records_per_workload: count, node: process.version, results, dense_missing_row: damageResult }
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(report, null, 2) + '\n')
const fields = ['files', ...Object.keys(results[0])]
const tsv = [fields.join('\t'), ...results.map(row => fields.map(key => key === 'files' ? count : row[key]).join('\t'))].join('\n') + '\n'
fs.writeFileSync(path.join(__dirname, 'density-results.tsv'), tsv)
