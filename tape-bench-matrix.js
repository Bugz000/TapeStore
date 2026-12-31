'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')

const out = path.join(__dirname, 'benchstats')
const scratch = path.join(__dirname, 'bench', 'matrix')
fs.mkdirSync(out, { recursive: true })
fs.mkdirSync(scratch, { recursive: true })

function measure(run) {
	const start = performance.now()
	const result = run()
	return { result, ms: performance.now() - start }
}

function bytes(seed, length) {
	const output = Buffer.allocUnsafe(length)
	let state = seed >>> 0 || 1
	for (let i = 0; i < length; i++) {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		output[i] = state & 255
	}
	return output
}

function generated(count, value) {
	return Array.from({ length: count }, (_, i) => ({ path: `records/${String(i).padStart(6, '0')}.dat`, value: Buffer.from(value(i)) }))
}

function* walk(directory) {
	for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const file = path.join(directory, entry.name)
		if (entry.isDirectory()) yield* walk(file)
		else if (entry.isFile()) yield file
	}
}

function dataset() {
	const base = path.join(__dirname, 'dataset')
	const records = []
	if (!fs.existsSync(base)) return records
	for (const source of walk(base)) {
		if (fs.statSync(source).size > 4096) continue
		records.push({ path: path.relative(base, source).split(path.sep).join('/'), source, value: fs.readFileSync(source) })
		if (records.length === 2000) break
	}
	return records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

function document(i) {
	return JSON.stringify({ schema: 'event.v1', source: `device-${i % 128}`, ts: 1700000000000 + i * 1000,
		state: ['active','idle','motion','night'][i % 4], nested: { room: 'north', temperature: (i * 37 % 560) / 10 },
		id: i, sample: bytes(1 + Math.imul(i + 1, 99991), 32 + i * 73 % 256).toString('hex') })
}

function shuffled(records, limit) {
	return Array.from({ length: Math.min(records.length, limit) }, (_, i) => records[Math.floor(i / Math.min(records.length, limit) * records.length)])
		.map((record, i) => ({ record, rank: Math.imul(i + 1, 0x9e3779b1) >>> 0 }))
		.sort((a, b) => a.rank - b.rank).map(item => item.record)
}

const variants = [
	['Default', {}], ['Deflate 1', { compressionMethod: 'deflate', compressionLevel: 1 }],
	['Deflate 6', { compressionMethod: 'deflate', compressionLevel: 6 }], ['Deflate 9', { compressionMethod: 'deflate', compressionLevel: 9 }],
	['Brotli 1', { compressionLevel: 1 }], ['Brotli 4', { compressionLevel: 4 }], ['Brotli 8', { compressionLevel: 8 }],
	['Best of both 4', { compressionMethod: 'best', compressionLevel: 4 }], ['Best of both 7', { compressionMethod: 'best', compressionLevel: 7 }],
	['Pages of 8', { pageRecords: 8 }], ['Pages of 12', { pageRecords: 12 }], ['Pages of 48', { pageRecords: 48 }],
	['JSON columns off', { jsonColumnPages: false }], ['Binary hex off', { binaryHexPages: false }],
	['No page paths', { pagePathReferences: false }], ['Standalone dictionary', { pagePacking: false, compressionMethod: 'deflate' }],
	['Standalone Brotli', { pagePacking: false, dictionary: false }], ['Whole-record dedupe', { deduplicateRecords: true }],
	['Block dedupe off', { deduplicateBlocks: false }], ['Raw payload', { compressionMethod: 'none', deduplicateBlocks: false }],
	['Default, checksum only', { redundancy: false }], ['Dense, checksum only', { pageRecords: 48, compressionLevel: 6, redundancy: false }],
	['Bounded similar-file delta', { deltaRecords: true }]
]

function tape(mode, options, records, sample) {
	const target = path.join(scratch, 'current.tape')
	fs.rmSync(target, { force: true })
	const Engine = options.legacy ?? TapeStore
	const pack = measure(() => Engine.bulkLoad(target, records, options))
	const open = measure(() => Engine.open(target, { readOnly: true }))
	const store = open.result
	try {
		const seekOrder = shuffled(records, 2000)
		const seek = measure(() => seekOrder.map(record => measure(() => assert(store.get(record.path).data.equals(record.value))).ms))
		const latency = seek.result.sort((a, b) => a - b)
		const scan = measure(() => {
			let i = 0
			for (const record of store.scan()) {
				assert.equal(record.path, records[i].path)
				assert(record.data.equals(records[i++].value))
			}
			assert.equal(i, records.length)
		})
		const verify = measure(() => store.verify())
		assert(verify.result.repairable)
		if (sample) fs.copyFileSync(target, path.join(scratch, 'matrix-sample.tape'))
		return { mode, protection: pack.result.redundancy, row_bytes: pack.result.row_bytes, bytes: pack.result.tape_bytes,
			compression_method: pack.result.compression_method ?? 'brotli', compression_level: pack.result.compression_level ?? 4,
			packed_bytes: store.info.sourceLength,
			pack_ms: pack.ms, open_ms: open.ms, scan_ms: scan.ms, seek_count: seekOrder.length,
			seek_ms: seek.ms, open_seek_ms: open.ms + seek.ms, seek_p95_ms: latency[Math.ceil(latency.length * .95) - 1], verify_ms: verify.ms,
			duplicate_records: pack.result.duplicate_records ?? 0, delta_records: pack.result.delta_records ?? 0, physical_accounting: pack.result.physical_accounting,
			max_rss_kib: process.resourceUsage().maxRSS }
	} finally { store.close(false); fs.rmSync(target, { force: true }) }
}

function framed(records, kind, compress, decompress) {
	const archive = path.join(scratch, 'stream.archive')
	try {
		const pack = measure(() => {
			const blocks = []
			for (const record of records) {
				const name = Buffer.from(record.path)
				const header = Buffer.alloc(8)
				header.writeUInt32LE(name.length)
				header.writeUInt32LE(record.value.length, 4)
				blocks.push(header, name, record.value)
			}
			const result = compress(Buffer.concat(blocks))
			fs.writeFileSync(archive, result, { flush: true })
			return result.length
		})
		const scan = measure(() => {
			const raw = decompress(fs.readFileSync(archive))
			let offset = 0
			for (const record of records) {
				const name = raw.readUInt32LE(offset)
				const length = raw.readUInt32LE(offset + 4)
				offset += 8
				assert.equal(raw.toString('utf8', offset, offset + name), record.path)
				offset += name
				assert(raw.subarray(offset, offset + length).equals(record.value))
				offset += length
			}
			assert.equal(offset, raw.length)
		})
		return { mode: kind, protection: kind.includes('gzip') ? 'stream checksum' : 'no parity', bytes: pack.result, pack_ms: pack.ms, scan_ms: scan.ms,
			max_rss_kib: process.resourceUsage().maxRSS }
	} finally { fs.rmSync(archive, { force: true }) }
}

function maintenance(records, quality) {
	const target = path.join(scratch, 'maintenance.tape')
	fs.rmSync(target, { force: true })
	TapeStore.bulkLoad(target, [])
	const store = TapeStore.open(target, { compressionLevel: quality })
	const input = records.slice(0, 400)
	try {
		const append = measure(() => {
			for (let batch = 0; batch < 4; batch++) {
				for (const item of input) store.add({ path: `b${batch}/${item.path}`, value: item.value })
				store.commit()
			}
		})
		const first = input[0]
		store.delete('b0/' + first.path)
		store.commit()
		store.queueMaintenance({ pageRecords: 48, compressionLevel: quality })
		const original = fs.readFileSync(target)
		const damage = Buffer.from(original)
		damage[store.segments[1].start + store.rowLayout.bytes] ^= 1
		fs.writeFileSync(target, damage)
		fs.utimesSync(target, new Date(), new Date(Date.now() + 2000))
		const optimized = measure(() => store.maintain())
		assert(optimized.result.changed)
		assert.equal(store.get('b0/' + first.path), null)
		assert(store.get('b3/' + first.path).data.equals(first.value))
		assert(store.verify().repairable)
		return { mode: 'Deferred maintenance after 4 append batches', compression_level: quality, protection: 'reed-solomon', bytes: store.openSize, before_bytes: original.length,
			append_ms: append.ms, compact_ms: optimized.ms, reclaimed_bytes: optimized.result.reclaimed_bytes,
			repaired_rows: optimized.result.repaired_rows, duplicate_records: optimized.result.duplicate_records,
			temporary_tape_growth: optimized.result.temporary_tape_growth, workspace_bytes: optimized.result.workspace_bytes }
	} finally { store.close(false); fs.rmSync(target, { force: true }) }
}

const qualityMetrics = [['bytes', 'Tape bytes'], ['packed_bytes', 'Packed bytes'], ['pack_ms', 'Pack ms'],
	['scan_ms', 'Scan ms'], ['open_seek_ms', 'Open + shuffled ms'], ['seek_p95_ms', 'Lookup p95 ms'], ['verify_ms', 'Verify ms']]

function compareQuality(cases) {
	const pairs = []
	const repeats = 3
	for (const [workload, , records] of cases) {
		if (!records.length) continue
		const runs = { 4: [], 6: [] }
		for (let i = 0; i < repeats; i++) {
			for (const level of i % 2 ? [6, 4] : [4, 6]) runs[level].push(tape(`Brotli ${level}`, { compressionLevel: level }, records, false))
		}
		const medians = [4, 6].map(level => Object.fromEntries(qualityMetrics.map(([key]) => {
			const values = runs[level].map(result => result[key]).sort((a, b) => a - b)
			return [key, values[Math.floor(values.length / 2)]]
		})))
		pairs.push({ workload, records: records.length, previous: medians[0], current: medians[1] })
		console.log(`${workload}: quality 4 and 6 paired over ${repeats} runs per quality`)
	}
	return { repeats, pairs }
}

function qualityTsv({ pairs }) {
	const fields = ['workload', 'files', 'quality', ...qualityMetrics.map(([key]) => key)]
	const rows = pairs.flatMap(pair => [[4, pair.previous], [6, pair.current]].map(([level, metrics]) =>
		[pair.workload, pair.records, level, ...qualityMetrics.map(([key]) => Number(metrics[key].toFixed(3)))].join('\t')))
	return [fields.join('\t'), ...rows].join('\n') + '\n'
}

function html(report) {
	const esc = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
	const f = value => value == null ? '—' : typeof value === 'number' ? value.toLocaleString('en-US', { maximumFractionDigits: 3 }) : esc(value)
	const columns = [['mode','Mode'],['protection','Protection'],['compression_level','Level'],['bytes','Bytes'],['packed_bytes','Logical bytes'],['pack_ms','Pack ms'],['open_ms','Open ms'],
		['scan_ms','Scan ms'],['open_seek_ms','Open + shuffled ms'],['seek_ms','Shuffled ms'],['seek_p95_ms','p95 ms'],['verify_ms','Verify ms'],['duplicate_records','File aliases'],['delta_records','Deltas'],['max_rss_kib','High-water KiB']]
	const quality = report.quality ? `<section><h2>Brotli quality 4 vs 6</h2><p>Protected tapes with 24-record pages. Median of ${report.quality.repeats} runs per quality, with alternating run order. Each timing is shown as quality 4 → 6. <a href="brotli-quality.tsv">Download the TSV</a>.</p><div class="scroll"><table><thead><tr><th>Workload</th><th>Files</th>${qualityMetrics.map(([, label]) => `<th>${label}</th>`).join('')}</tr></thead><tbody>${report.quality.pairs.map(pair => `<tr><td>${esc(pair.workload)}</td><td>${f(pair.records)}</td>${qualityMetrics.map(([key]) => `<td>${f(pair.previous[key])} → ${f(pair.current[key])}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>` : ''
	const sections = report.workloads.map(workload => {
		const sorted = [...workload.results].sort((a, b) => a.bytes - b.bytes)
		const max = Math.max(...sorted.map(row => row.bytes))
		const charts = sorted.slice(0, 12).map(row => `<div class="bar"><span>${esc(row.mode)}</span><meter min="0" max="${max}" value="${row.bytes}"></meter><span>${f(row.bytes)} B</span></div>`).join('')
		const rows = workload.results.map(row => `<tr>${columns.map(([key]) => `<td>${f(row[key])}</td>`).join('')}</tr>`).join('')
		const defaults = workload.results.find(row => row.mode === 'Default')
		const components = Object.entries(defaults?.physical_accounting ?? {}).filter(([, count]) => count > 0)
		const colors = ['#70c2a9', '#83d8e5', '#e7c891', '#de8a87', '#d6a7ec', '#91a8e5', '#b4ad9e']
		const geometry = components.map(([key, bytes], i) => `<span title="${esc(key)} ${f(bytes)} B" style="background:${colors[i]};width:${100 * bytes / defaults.bytes}%"></span>`).join('')
		const key = components.map(([label, bytes], i) => `<span><i style="background:${colors[i]}"></i>${esc(label.replaceAll('_', ' '))} ${f(bytes)} B</span>`).join('')
		return `<section><h2>${esc(workload.name)}</h2><p>${f(workload.records)} records · ${f(workload.raw_bytes)} payload bytes · ${esc(workload.description)}</p>${charts}${geometry ? `<h3>Where the default tape spends its bytes</h3><div class="stack">${geometry}</div><div class="legend">${key}</div>` : ''}<details open><summary>All measurements</summary><div class="scroll"><table><thead><tr>${columns.map(([, label]) => `<th>${label}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div></details></section>`
	}).join('')
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>TapeStore benchmark matrix</title><style>
:root{color-scheme:dark}body{margin:auto;max-width:82rem;padding:1.5rem;font:16px system-ui;background:#111b1a;color:#e1eee9}h1{font-size:clamp(2rem,6vw,4rem);letter-spacing:-.05em;margin:.5em 0}h2{color:#b0e4d2}p,li{max-width:78ch}section{margin:2rem 0;border-top:1px solid #37514a;padding-top:1rem}.bar{display:grid;grid-template-columns:minmax(6rem,15rem) 1fr minmax(6rem,9rem);gap:.5rem;align-items:center;margin:.3rem 0;font-size:.9rem}meter{width:100%;height:1.2rem}summary{cursor:pointer;margin:1rem 0}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}td,th{padding:.45rem .55rem;text-align:right;border-bottom:1px solid #2a4039;white-space:nowrap}td:first-child,td:nth-child(2),th:first-child,th:nth-child(2){text-align:left}tr:hover{background:#203630}a{color:#a0e8cb}pre{overflow:auto}.stack{display:flex;height:1.2rem;overflow:hidden;border-radius:.3rem}.legend{display:flex;flex-wrap:wrap;gap:.35rem 1rem;margin-top:.7rem;font-size:.82rem}.legend i{display:inline-block;width:.8em;height:.8em;margin-right:.35rem}</style>
<main><h1>TapeStore benchmark matrix</h1><p>${esc(report.created)} · ${esc(report.node)} · ${esc(report.cpu)} · ${f(report.ram_gib)} GiB RAM · ${esc(report.baseline)}</p>
<p>Bars show archive bytes. The gzip and Brotli stream archives include paths and lengths and use whole-stream decoding. Their timing includes reading the compressed file. Tape scan timings start after open, and the shuffled pass checks up to 2,000 records. The RSS column is the process high-water mark as of each case, including previous cases. Unmeasured cells show a dash.</p>
<p><a href="matrix.json">Machine-readable results and physical accounting</a> · <a href="carrier-density.tsv">Braille, octants, ASCII and raw binary comparison</a> · <a href="native-binary.tsv">Native binary vs. Braille and raw files (2,000 files)</a></p>${quality}${sections}<section><h2>Deferred maintenance lifecycle</h2>
<pre>${esc(JSON.stringify(report.maintenance, null, 2))}</pre></section></main></html>`
}

if (process.argv.includes('--render')) {
	const saved = JSON.parse(fs.readFileSync(path.join(out, 'matrix.json'), 'utf8'))
	fs.writeFileSync(path.join(out, 'index.html'), html(saved))
	process.exit(0)
}

const supplied = dataset()
const fixed = bytes(0x36182, 4096)
const cases = [
	['Real dataset', 'First 2,000 files no larger than 4 KiB, preserving exact paths and bytes', supplied],
	['Tiny text', 'Short repeated sentences with unique counters', generated(2000, i => `Entry ${i}. A short repeated operational note.\n`)],
	['Structured JSON', 'Canonical objects with nested metadata and a unique hex field', generated(2000, document)],
	['Identical binary', 'Each file reuses the same pseudorandom 4 KiB', generated(250, () => fixed)],
	['Shifted binary', 'Files share a 4 KiB body after a variable-length prefix', generated(250, i => Buffer.concat([bytes(71 + i, i % 89), fixed]))],
	['Unique binary', 'Distinct 2 KiB pseudorandom blocks', generated(250, i => bytes(0x8ea511 + i * 379, 2048))],
	['Already compressed', 'Gzip frames containing small text arrays and incompressible bytes', generated(128, i => zlib.gzipSync(Buffer.concat([Buffer.from(document(i).repeat(8)), bytes(i + 1, 1024)])))],
	['Large binary records', '16 separately indexed 512 KiB files with a mix of repeated and unique chunks', generated(16, i => Buffer.concat([Buffer.alloc(256 * 1024, i % 4), bytes(i + 8, 256 * 1024)]))]
]
const report = { created: new Date().toISOString(), node: process.version, cpu: os.cpus()[0]?.model, ram_gib: os.totalmem() / 2 ** 30,
	platform: `${process.platform} ${os.release()}`, baseline: 'Paste audit baseline 677cd55 used for the legacy file encoding control', workloads: [] }
let legacy
try {
	const filename = path.join(scratch, 'store-677cd55.js')
	fs.writeFileSync(filename, execFileSync('git', ['show', '677cd55:tape-store.js'], { cwd: __dirname }))
	legacy = require(filename).TapeStore
} catch { report.baseline = 'Previous implementation unavailable in this checkout' }

function runCase(name, description, records, modes) {
	if (!records.length) return
	const results = []
	if (records[0].source) {
		const scan = measure(() => { for (const record of records) assert(fs.readFileSync(record.source).equals(record.value)) })
		const seek = measure(() => shuffled(records, 2000).map(record => measure(() => assert(fs.readFileSync(record.source).equals(record.value))).ms))
		const latency = seek.result.sort((a, b) => a - b)
		results.push({ mode: 'Raw files, 4 KiB modeled allocation', protection: 'ordinary files', bytes: records.reduce((n, record) => n + 4096 * Math.ceil(record.value.length / 4096), 0),
			scan_ms: scan.ms, seek_ms: seek.ms, seek_p95_ms: latency[Math.ceil(latency.length * .95) - 1] })
	}
	for (const [mode, options] of modes) results.push(tape(mode, options, records, name === 'Structured JSON' && mode === 'Default'))
	if (legacy && name === 'Real dataset') results.push(tape('Previous TapeStore UTF-8', { legacy }, records))
	results.push(framed(records, 'Framed gzip 6', zlib.gzipSync, zlib.gunzipSync))
	results.push(framed(records, 'Framed Brotli 6', data => zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }), zlib.brotliDecompressSync))
	report.workloads.push({ name, description, records: records.length, raw_bytes: records.reduce((n, record) => n + record.value.length, 0), results })
	console.log(`${name}: ${results.length} comparisons across ${records.length} files`)
	fs.writeFileSync(path.join(out, 'matrix.json'), JSON.stringify(report, null, 2))
	fs.writeFileSync(path.join(out, 'index.html'), html(report))
}

if (process.argv.includes('--delta-only')) {
	const previous = JSON.parse(fs.readFileSync(path.join(out, 'matrix.json'), 'utf8'))
	const [mode, options] = variants.at(-1)
	for (const [name, , records] of cases) {
		const workload = previous.workloads.find(item => item.name === name)
		if (!workload || !records.length) continue
		assert.equal(records.length, workload.records)
		assert.equal(records.reduce((sum, record) => sum + record.value.length, 0), workload.raw_bytes)
		workload.results = workload.results.filter(row => row.mode !== mode)
		workload.results.push(tape(mode, options, records, false))
		console.log(`${name}: ${workload.results.at(-1).delta_records} stored deltas`)
	}
	previous.delta_run = new Date().toISOString()
	fs.writeFileSync(path.join(out, 'matrix.json'), JSON.stringify(previous, null, 2) + '\n')
	fs.writeFileSync(path.join(out, 'index.html'), html(previous))
	process.exit(0)
}

for (const [name, description, records] of cases) {
	const modes = process.argv.includes('--quick') ? variants.filter((_, i) => [0, 1, 5, 11, 17, 20].includes(i)) :
		name === 'Large binary records' ? variants.filter((_, i) => [0, 1, 5, 17, 19, 20, 22].includes(i)) : variants
	runCase(name, description, records, modes)
}
report.quality = compareQuality(cases.filter((_, i) => [0, 1, 2, 7].includes(i)))
fs.writeFileSync(path.join(out, 'brotli-quality.tsv'), qualityTsv(report.quality))
const maintenanceInput = supplied.length ? supplied : cases[2][2]
report.maintenance = [4, 6].map(level => maintenance(maintenanceInput, level))
if (process.argv.includes('--large')) {
	const modes = variants.filter((_, i) => [0, 5, 11].includes(i))
	runCase('100,000 tiny files', 'Deterministic short repetitive text, full scan and verification', generated(100_000, i => `Entry ${i}. A short repeated operational note.\n`), modes)
	runCase('100,000 JSON files', 'Deterministic distinct JSON documents with binary hex fields', generated(100_000, document), modes)
}
fs.writeFileSync(path.join(out, 'matrix.json'), JSON.stringify(report, null, 2) + '\n')
fs.writeFileSync(path.join(out, 'index.html'), html(report))
console.log('Reports written to benchstats/index.html and benchstats/matrix.json')
