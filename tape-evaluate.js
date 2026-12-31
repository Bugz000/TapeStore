'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')

const out = path.join(__dirname, 'bench', 'v9-2000')
const dataset = path.join(__dirname, 'dataset')
const sampleCount = 2000
const maxBytes = 52_000_000
const started = performance.now()
const block = 4096
const rowBytes = 128
fs.mkdirSync(out, { recursive: true })

const rounded = value => Number(value.toFixed(3))
const allocated = bytes => Math.ceil(bytes / block) * block
const compare = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
function timed(action) {
	const start = performance.now()
	const value = action()
	return { value, ms: performance.now() - start }
}
function reset(name) {
	const file = path.join(out, name)
	if (fs.existsSync(file)) fs.unlinkSync(file)
	return file
}
function* filesUnder(directory) {
	for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const file = path.join(directory, entry.name)
		if (entry.isDirectory()) yield* filesUnder(file)
		else if (entry.isFile()) yield file
	}
}

function datasetCases() {
	if (!fs.existsSync(dataset)) return []
	const roots = fs.readdirSync(dataset, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(dataset, entry.name)).sort()
	const chosen = roots.length >= 3 ? [roots[0], roots[Math.floor(roots.length / 2)], roots.at(-1)] : [dataset]
	const visited = new Set()
	return chosen.flatMap((root, i) => {
		const records = []
		for (const scope of new Set([root, dataset])) {
			for (const source of filesUnder(scope)) {
				if (records.length >= sampleCount) break
				if (visited.has(source) || fs.statSync(source).size > 4096) continue
				visited.add(source)
				const value = fs.readFileSync(source)
				if (value.length > 4096) continue
				records.push({ path: path.relative(dataset, source).split(path.sep).join('/'), source, value })
			}
			if (records.length >= sampleCount) break
		}
		if (records.length === sampleCount) return [{ name: 'dataset-' + (i + 1), records: records.sort(compare) }]
		return []
	})
}

function generated(name, count, value) {
	const directory = path.join(out, 'raw-' + name)
	fs.mkdirSync(directory, { recursive: true })
	const records = Array.from({ length: count }, (_, i) => {
		const virtual = String(i).padStart(4, '0') + '.txt'
		const source = path.join(directory, virtual)
		const data = Buffer.from(value(i))
		if (!fs.existsSync(source)) fs.writeFileSync(source, data)
		return { path: virtual, source, value: data }
	})
	return { name, records }
}

function benchmark(group, variant, baseline) {
	const { name, records } = group
	const keep = variant.name === 'paged-text' && (name === 'dataset-1' || name === 'tiny') || name === 'unique' && variant.name === 'raw-payload'
		|| variant.name === 'paged-text-no-parity' && (name === 'dataset-1' || name === 'tiny')
	const file = reset(keep ? name + '-' + variant.name + '.tape' : 'working.tape')
	const packed = timed(() => TapeStore.bulkLoad(file, records, { ...variant.options, maxTapeBytes: maxBytes }))
	const opened = timed(() => TapeStore.open(file, { readOnly: true }))
	const store = opened.value
	try {
		const expected = new Map(records.map(r => [r.path, r.value]))
		let scanBytes = 0
		const scanMs = median(Array.from({ length: 3 }, () => timed(() => {
			let count = 0
			scanBytes = 0
			for (const record of store.scan()) {
				if (!expected.get(record.path)?.equals(record.data)) throw new Error('round trip failed for ' + file)
				scanBytes += record.data.length
				count++
			}
			if (count !== records.length) throw new Error('record count disagrees')
		}).ms))
		const seeking = seekOrder(records)
		const seekOpened = timed(() => TapeStore.open(file, { readOnly: true, ...variant.openOptions }))
		const seekStore = seekOpened.value
		let seeks
		let repeatedSeeks
		let onDemand
		let onDemandOpenMs
		try {
			seeks = seeking.map(record => {
				const result = timed(() => seekStore.get(record.path))
				if (!record.value.equals(result.value?.data)) throw new Error('seek returned the wrong data')
				return result.ms
			})
			repeatedSeeks = seeking.map(record => timed(() => seekStore.get(record.path)).ms)
		} finally { seekStore.close(false) }
		if (name.startsWith('dataset') && variant.name === 'paged-text') {
			const lazy = timed(() => TapeStore.open(file, { readOnly: true, prefetchPages: false }))
			onDemandOpenMs = lazy.ms
			try { onDemand = seeking.map(record => timed(() => lazy.value.get(record.path)).ms) }
			finally { lazy.value.close(false) }
		}
		const verified = timed(() => store.verify())
		if (!verified.value.repairable) throw new Error(JSON.stringify(verified.value))
		const stats = packed.value
		const tapeAllocated = allocated(stats.tape_bytes)
		const speed = baseline.scanMs / scanMs
		const space = baseline.allocatedBytes / tapeAllocated
		const improvement = Math.round(100 * (Math.sqrt(speed * space) - 1))
		const p95 = values => [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1]
		return {
			case: name, configuration: variant.name, files: records.length,
			redundancy: stats.redundancy,
			im: 'IM' + (improvement >= 0 ? '+' : '') + improvement, im_points: improvement,
			input_bytes: scanBytes, raw_4k_bytes: baseline.allocatedBytes, raw_4k_padding_bytes: baseline.allocatedBytes - scanBytes,
			tape_bytes: stats.tape_bytes, tape_4k_bytes: tapeAllocated, allocated_bytes_saved: baseline.allocatedBytes - tapeAllocated,
			allocation_saved_pct: rounded(100 * (1 - tapeAllocated / baseline.allocatedBytes)),
			raw_file_header_bytes: 0, raw_fs_metadata_bytes: null, tape_frame_metadata_bytes: stats.frame_metadata_bytes,
			fixed_frame_header_bytes: 44, fixed_header_bytes_saved_vs_v7: 16 * records.length,
			packed_index_bytes: stats.packed_index_bytes, dictionary_bytes: stats.dictionary_bytes,
			packed_payload_bytes: stats.packed_payload_bytes, dedupe_saved_packed_bytes: stats.deduplicated_bytes,
			text_pages: stats.pages, page_uncompressed_bytes: stats.page_raw_bytes, page_stored_bytes: stats.page_packed_bytes,
			dedupe_blocks: stats.deduplicated_blocks, parity_packed_bytes: stats.parity_bytes, rows: stats.rows,
			raw_scan_ms: rounded(baseline.scanMs), tape_scan_ms: rounded(scanMs), tape_open_ms: rounded(opened.ms),
			tape_open_plus_scan_ms: rounded(opened.ms + scanMs), tape_pack_ms: rounded(packed.ms), tape_verify_ms: rounded(verified.ms),
			raw_write_buffered_ms: rounded(baseline.writeMs), raw_write_flushed_ms: rounded(baseline.flushMs),
			raw_write_buffered_files_per_s: Math.round(records.length * 1000 / baseline.writeMs),
			raw_write_flushed_files_per_s: Math.round(records.length * 1000 / baseline.flushMs),
			tape_pack_files_per_s: Math.round(records.length * 1000 / packed.ms),
			raw_files_per_s: Math.round(records.length * 1000 / baseline.scanMs),
			virtual_files_per_s: Math.round(records.length * 1000 / scanMs),
			raw_read_mib_per_s: rounded(scanBytes * 1000 / baseline.scanMs / 1048576), tape_read_mib_per_s: rounded(scanBytes * 1000 / scanMs / 1048576),
			read_speed_ratio: rounded(speed), space_ratio: rounded(space),
			read_speed_gain_pct: rounded(100 * (speed - 1)),
			raw_seek_p50_ms: rounded(median(baseline.seeks)), raw_seek_p95_ms: rounded(p95(baseline.seeks)),
			tape_seek_p50_ms: rounded(median(seeks)), tape_seek_p95_ms: rounded(p95(seeks)),
			tape_repeat_seek_p95_ms: rounded(p95(repeatedSeeks)), tape_first_seek_ms: rounded(seeks[0]),
			tape_seek_open_ms: rounded(seekOpened.ms), tape_open_plus_all_seeks_ms: rounded(seekOpened.ms + seeks.reduce((sum, n) => sum + n, 0)),
			on_demand_seek_p95_ms: onDemand ? rounded(p95(onDemand)) : null,
			on_demand_open_plus_all_seeks_ms: onDemand ? rounded(onDemandOpenMs + onDemand.reduce((sum, n) => sum + n, 0)) : null,
			raw_seek_total_ms: rounded(baseline.seeks.reduce((sum, n) => sum + n, 0)), tape_seek_total_ms: rounded(seeks.reduce((sum, n) => sum + n, 0)),
			read_only_extrapolation_200k_raw_s: rounded(200000 * baseline.scanMs / records.length / 1000),
			read_only_extrapolation_200k_tape_s: rounded(200000 * scanMs / records.length / 1000),
			estimated_raw_4k_200k_bytes: Math.round(200000 * baseline.allocatedBytes / records.length),
			estimated_tape_4k_200k_bytes: Math.round(200000 * tapeAllocated / records.length)
		}
	} finally {
		store.close(false)
		if (!keep) fs.unlinkSync(file)
	}
}

function seekOrder(records) {
	return records.map((record, i) => ({ record, order: Math.imul(i + 1, 0x9e3779b1) >>> 0 })).sort((a, b) => a.order - b.order).map(x => x.record)
}
function baseline(records) {
	const scan = () => {
		for (const { source, value } of records) if (!fs.readFileSync(source).equals(value)) throw new Error('raw file changed')
	}
	scan()
	const writeMs = rawWrite(records, false)
	const flushMs = rawWrite(records, true)
	return {
		writeMs, flushMs,
		scanMs: median(Array.from({ length: 3 }, () => timed(scan).ms)),
		allocatedBytes: records.reduce((sum, r) => sum + allocated(r.value.length), 0),
		seeks: seekOrder(records).map(record => timed(() => fs.readFileSync(record.source)).ms)
	}
}

function rawWrite(records, flush) {
	const directory = fs.mkdtempSync(path.join(out, 'write-'))
	const paths = records.map((_, i) => path.join(directory, i + '.bin'))
	let written = 0
	try {
		return timed(() => {
			for (let i = 0; i < records.length; i++) {
				written = i + 1
				fs.writeFileSync(paths[i], records[i].value, { flag: 'wx', flush })
			}
		}).ms
	} finally {
		for (let i = 0; i < written; i++) fs.rmSync(paths[i], { force: true })
		fs.rmdirSync(directory)
	}
}

function geometry(file) {
	const data = fs.readFileSync(file)
	if (!data.length || data.length % rowBytes) throw new Error('invalid 128-byte geometry')
	for (let offset = 0; offset < data.length; offset += rowBytes) {
		if (!TapeStore._parseRowMeta(data.subarray(offset, offset + rowBytes))) throw new Error('invalid row metadata at byte ' + offset)
	}
	return data
}
function checkRecovery(file, records) {
	const data = geometry(file)
	const rows = []
	for (let offset = 0; offset < data.length; offset += rowBytes) {
		const meta = TapeStore._parseRowMeta(data.subarray(offset, offset + rowBytes))
		if (meta) rows.push({ ...meta, offset })
	}
	const target = rows.filter(row => row.group === 0)
	const expected = new Map(records.map(r => [r.path, r.value]))
	const outcomes = []
	for (const [kind, recoverable, change] of [
		['one_data_cell', true, bytes => { bytes[target[0].offset] ^= 1; return bytes }],
		['sixteen_data_cells', true, bytes => { for (const row of target) bytes[row.offset] ^= 1; return bytes }],
		['seventeen_data_cells', false, bytes => { for (const row of target) bytes[row.offset] ^= 1; bytes[target[0].offset + 32] ^= 1; return bytes }],
		['bad_parity', true, bytes => { bytes[target[0].offset + 64] ^= 1; return bytes }],
		['bad_metadata', true, bytes => { bytes[target[0].offset + 96] ^= 1; return bytes }],
		['deleted_row', true, bytes => Buffer.concat([bytes.subarray(0, target[0].offset), bytes.subarray(target[0].offset + rowBytes)])],
		['deleted_32_consecutive_rows', true, bytes => Buffer.concat([bytes.subarray(0, rowBytes), bytes.subarray(33 * rowBytes)])]
	]) {
		const damaged = reset('damage-' + kind + '.tape')
		fs.writeFileSync(damaged, change(Buffer.from(data)))
		let store
		let result
		try {
			store = TapeStore.open(damaged, { readOnly: true })
			result = store.verify()
			if (result.repairable) {
				const actual = [...store.scan()]
				if (actual.length !== records.length || actual.some(r => !expected.get(r.path)?.equals(r.data))) throw new Error('recovered bytes differ')
			}
		} catch (error) {
			if (error.message === 'recovered bytes differ') throw error
			result = { repairable: false, error: error.message }
		} finally { store?.close(false) }
		if (result.repairable !== recoverable) throw new Error(kind + ': ' + JSON.stringify(result))
		outcomes.push({ case: kind, ...result })
	}
	return outcomes
}

function checkAppend(file, redundancy = true) {
	const target = reset(redundancy ? 'append-check.tape' : 'append-check-no-parity.tape')
	fs.copyFileSync(file, target)
	const prior = fs.readFileSync(target)
	const store = TapeStore.open(target)
	const removed = [...store.entries()][0].path
	store.delete(removed)
	store.add({ path: 'bench/addition.txt', value: 'appended record' })
	const appended = timed(() => store.commit())
	store.close(false)
	const updated = geometry(target)
	if (!updated.subarray(0, prior.length).equals(prior)) throw new Error('append modified existing bytes')
	const reopened = TapeStore.open(target)
	try {
		if (reopened.describe().redundancy !== (redundancy ? 'reed-solomon' : 'none')) throw new Error('append changed redundancy mode')
		if (reopened.get(removed) || reopened.get('bench/addition.txt')?.data.toString() !== 'appended record' || !reopened.verify().repairable) throw new Error('appended view failed')
		reopened.rebuildIndex()
		if (reopened.get(removed) || !reopened.verify().repairable) throw new Error('rebuild lost deletion marker')
	} finally { reopened.close(false) }
	return { ...appended.value, append_ms: rounded(appended.ms), prefix_preserved: true, rebuild_preserved_deletion: true }
}

function checkPageRecovery(file, records, redundancy = true) {
	const data = geometry(file)
	const original = TapeStore.open(file, { readOnly: true })
	const { groupBytes, rowDataBytes } = original.info
	const indexed = records.map(record => ({ record, item: original.stat(record.path) })).find(({ item }) => item?.pageOffset !== undefined && item.frameOffset >= groupBytes)
	if (!indexed) { original.close(false); return null }
	const group = Math.floor(indexed.item.frameOffset / groupBytes)
	const within = indexed.item.frameOffset % groupBytes
	const stripe = Math.floor(within / rowDataBytes)
	original.close(false)
	for (let offset = 0; offset < data.length; offset += rowBytes) {
		const meta = TapeStore._parseRowMeta(data.subarray(offset, offset + rowBytes))
		if (meta.group === group && meta.rowPosition === stripe) { data[offset + within % rowDataBytes] ^= 1; break }
	}
	const damaged = reset(redundancy ? 'page-recovery.tape' : 'page-no-parity.tape')
	fs.writeFileSync(damaged, data)
	const store = TapeStore.open(damaged, { readOnly: true, prefetchPages: false })
	try {
		let readError
		let record
		try { record = store.get(indexed.record.path) }
		catch (error) { readError = error.message }
		const report = store.verify()
		if (redundancy && (!record?.data.equals(indexed.record.value) || !report.repairable || report.damaged_cells !== 1)) throw new Error('packed page did not recover')
		if (!redundancy && (!readError?.includes('no recovery parity') || report.repairable || report.damaged_cells !== 1)) throw new Error('parity-free damage was not rejected')
		return { case: redundancy ? 'damaged_text_page_random_read' : 'damaged_text_page_without_parity', ...report }
	} finally { store.close(false) }
}

function checkIndexSalvage() {
	const file = reset('index-salvage.tape')
	const records = Array.from({ length: sampleCount }, (_, i) => ({ path: 'files/' + String(i).padStart(4, '0'), value: 'record ' + i }))
	records.push({ path: 'gone', kind: 'tombstone' })
	TapeStore.bulkLoad(file, records, { extraDirectories: ['empty'], maxTapeBytes: maxBytes })
	const data = geometry(file)
	const first = TapeStore._parseRowMeta(data.subarray(0, rowBytes))
	const last = first.groupCount - 1
	if (first.indexOffset > last * 1024) throw new Error('fixture has no index-only group')
	let damaged = 0
	for (let offset = 0; offset < data.length; offset += rowBytes) {
		if (TapeStore._parseRowMeta(data.subarray(offset, offset + rowBytes)).group !== last) continue
		data[offset] ^= 1
		if (!damaged++) data[offset + 32] ^= 1
	}
	fs.writeFileSync(file, data)
	let failed = false
	try { TapeStore.open(file, { readOnly: true }).close(false) } catch { failed = true }
	if (!failed) throw new Error('index damage was not detected')
	const salvage = TapeStore.open(file, { skipIndex: true })
	try {
		const result = timed(() => salvage.rebuildIndex())
		if (result.value.records !== sampleCount || !salvage.verify().repairable || salvage.stat('gone')?.kind !== 'tombstone' || salvage.stat('empty')?.kind !== 'directory') throw new Error('index salvage lost files or metadata')
		return { case: 'unrecoverable_index_only', rebuilt_records: sampleCount, preserved_directory_and_tombstone: true, rebuild_ms: rounded(result.ms) }
	} finally { salvage.close(false) }
}

const recoveryOnly = process.argv.includes('--recovery-only')
const real = recoveryOnly ? [] : datasetCases()
const identical = Buffer.concat(Array.from({ length: 32 }, (_, i) => crypto.createHash('sha256').update(String(i)).digest()))
const repeated = generated('repeated', sampleCount, () => identical)
const tiny = generated('tiny', sampleCount, i => 'entry ' + i + ': a compact note with a recurring sentence\n')
const unique = generated('unique', sampleCount, i => Buffer.concat(Array.from({ length: 32 }, (_, j) => crypto.createHash('sha256').update(i + ':' + j).digest())))
if (recoveryOnly) {
	const protectedPage = reset('recovery-only-pages.tape')
	const unprotectedPage = reset('recovery-only-pages-checksums.tape')
	const protectedRaw = reset('recovery-only-raw.tape')
	TapeStore.bulkLoad(protectedPage, tiny.records, { maxTapeBytes: maxBytes })
	TapeStore.bulkLoad(unprotectedPage, tiny.records, { redundancy: false, maxTapeBytes: maxBytes })
	TapeStore.bulkLoad(protectedRaw, unique.records, { compressionMethod: 'none', maxTapeBytes: maxBytes })
	const recovery = checkRecovery(protectedRaw, unique.records)
	recovery.push(checkIndexSalvage(), checkPageRecovery(protectedPage, tiny.records), checkPageRecovery(unprotectedPage, tiny.records, false))
	if (recovery.some(result => !result)) throw new Error('missing packed-page recovery fixture')
	checkAppend(protectedPage)
	checkAppend(unprotectedPage, false)
	console.log(`${recovery.length} damage checks and two append/rebuild cases passed with canonical rows.`)
	process.exit(0)
}
const cases = [...real, tiny, repeated, unique]
const variants = [
	{ name: 'raw-payload-no-parity', options: { compressionMethod: 'none', deduplicateBlocks: false, redundancy: false } },
	{ name: 'paged-text-no-parity', options: { redundancy: false } },
	{ name: 'raw-payload', options: { compressionMethod: 'none', deduplicateBlocks: false } },
	{ name: 'dedupe-only', options: { compressionMethod: 'none' } },
	{ name: 'deflate', options: { compressionMethod: 'deflate', dictionary: false, deduplicateBlocks: false, pagePacking: false } },
	{ name: 'brotli', options: { compressionMethod: 'brotli', dictionary: false, deduplicateBlocks: false, pagePacking: false } },
	{ name: 'brotli-dedupe', options: { compressionMethod: 'brotli', dictionary: false, pagePacking: false } },
	{ name: 'adaptive-dictionary', options: { compressionMethod: 'brotli', pagePacking: false } },
	{ name: 'deflate-dictionary-fast', options: { compressionMethod: 'deflate', compressionLevel: 1, pagePacking: false } },
	{ name: 'brotli-dictionary-dense', options: { compressionMethod: 'brotli', compressionLevel: 8, pagePacking: false } },
	{ name: 'paged-text', options: {} },
	{ name: 'paged-text-quality4', options: { compressionLevel: 4 } },
	{ name: 'paged-text-small', options: { pageRecords: 12 } },
	{ name: 'paged-deflate', options: { compressionMethod: 'deflate' } }
]
const results = []
for (const group of cases) {
	const raw = baseline(group.records)
	for (const variant of variants) {
		const row = benchmark(group, variant, raw)
		results.push(row)
		console.log(group.name, variant.name, row.im, 'seek p95 ms raw/tape:', row.raw_seek_p95_ms, '/', row.tape_seek_p95_ms,
			'full pass ms raw/tape including open:', row.raw_seek_total_ms, '/', row.tape_open_plus_all_seeks_ms)
	}
}
const exemplar = real[0] || tiny
const sample = path.join(out, 'benchmark-sample-v9.tape')
fs.copyFileSync(path.join(out, exemplar.name + '-paged-text.tape'), sample)
geometry(sample)
const recovery = checkRecovery(path.join(out, 'unique-raw-payload.tape'), unique.records)
recovery.push(checkIndexSalvage())
const pageRecovery = checkPageRecovery(sample, exemplar.records) || checkPageRecovery(path.join(out, 'tiny-paged-text.tape'), tiny.records)
if (!pageRecovery) throw new Error('no packed page recovery fixture')
recovery.push(pageRecovery)
const unprotectedSample = path.join(out, 'benchmark-sample-no-parity-v9.tape')
fs.copyFileSync(path.join(out, exemplar.name + '-paged-text-no-parity.tape'), unprotectedSample)
geometry(unprotectedSample)
const unprotectedDamage = checkPageRecovery(unprotectedSample, exemplar.records, false) ||
	checkPageRecovery(path.join(out, 'tiny-paged-text-no-parity.tape'), tiny.records, false)
if (!unprotectedDamage) throw new Error('no parity-free packed page damage fixture')
recovery.push(unprotectedDamage)
const append = checkAppend(sample)
const appendWithoutParity = checkAppend(unprotectedSample, false)
const modeLabel = {
	'raw-payload-no-parity': 'Tape / no compression or dedupe',
	'paged-text-no-parity': 'Tape / text pages',
	'raw-payload': 'Tape / no compression or dedupe',
	'dedupe-only': 'Tape / dedupe only',
	deflate: 'Tape / Deflate only',
	brotli: 'Tape / Brotli only',
	'brotli-dedupe': 'Tape / Brotli + dedupe',
	'adaptive-dictionary': 'Tape / Brotli + dictionary',
	'deflate-dictionary-fast': 'Tape / fast Deflate + dictionary',
	'brotli-dictionary-dense': 'Tape / dense Brotli + dictionary',
	'paged-text': 'Tape / text pages (default)',
	'paged-text-quality4': 'Tape / text pages at Brotli 4',
	'paged-text-small': 'Tape / smaller text pages',
	'paged-deflate': 'Tape / Deflate text pages'
}
const baselines = cases.map(group => {
	const same = results.find(row => row.case === group.name)
	return { case: same.case, configuration: 'raw-files-baseline', mode: 'RAW FILES (baseline)', files: same.files, im: 'IM+0', im_points: 0,
		redundancy: 'not-a-tape', raw_write_buffered_ms: same.raw_write_buffered_ms, raw_write_flushed_ms: same.raw_write_flushed_ms,
		raw_write_buffered_files_per_s: same.raw_write_buffered_files_per_s, raw_write_flushed_files_per_s: same.raw_write_flushed_files_per_s,
		input_bytes: same.input_bytes, raw_4k_bytes: same.raw_4k_bytes, raw_4k_padding_bytes: same.raw_4k_padding_bytes,
		raw_files_per_s: same.raw_files_per_s, raw_read_mib_per_s: same.raw_read_mib_per_s, raw_scan_ms: same.raw_scan_ms,
		raw_seek_p50_ms: same.raw_seek_p50_ms, raw_seek_p95_ms: same.raw_seek_p95_ms, raw_seek_total_ms: same.raw_seek_total_ms,
		read_speed_gain_pct: 0, allocation_saved_pct: 0, read_speed_ratio: 1, space_ratio: 1 }
})
const report = { format: 9, node: process.version, platform: process.platform, metric_specification: '../../README.md#benchmark-summary', benchmark_max_tape_bytes: maxBytes, elapsed_ms: rounded(performance.now() - started), sample: path.basename(sample), sample_without_parity: path.basename(unprotectedSample), baselines, results, recovery, append, append_without_parity: appendWithoutParity }
fs.writeFileSync(path.join(out, 'evaluation.json'), JSON.stringify(report, null, 2) + '\n')
const headline = ['case', 'redundancy', 'mode', 'configuration', 'files', 'im', 'raw_files_per_s', 'virtual_files_per_s', 'read_speed_gain_pct', 'raw_4k_bytes', 'tape_4k_bytes', 'allocated_bytes_saved', 'allocation_saved_pct', 'raw_seek_p95_ms', 'tape_seek_p95_ms', 'raw_write_buffered_ms', 'raw_write_flushed_ms', 'tape_pack_ms']
const columns = [...new Set([...headline, ...Object.keys(results[0])])]
function writeTsv(file, fields, rows) {
	const tsv = [fields.join('\t'), ...rows.map(row => fields.map(column => row[column] ?? 'NA').join('\t'))].join('\n') + '\n'
	fs.writeFileSync(path.join(__dirname, file), tsv)
}
const tapeRows = results.map(row => ({ ...row, mode: modeLabel[row.configuration] }))
const unprotectedRows = tapeRows.filter(row => row.redundancy === 'none')
const protectedRows = tapeRows.filter(row => row.redundancy === 'reed-solomon')
writeTsv('evaluation.tsv', columns, [...baselines, ...unprotectedRows, ...protectedRows])

function summaryRow(row, baseline = false) {
	return { workload: row.case, mode: row.mode, files: row.files, im: row.im,
		files_per_s: baseline ? row.raw_files_per_s : row.virtual_files_per_s,
		allocated_4k_bytes: baseline ? row.raw_4k_bytes : row.tape_4k_bytes,
		read_gain_pct: row.read_speed_gain_pct, space_saved_pct: row.allocation_saved_pct,
		seek_p95_ms: baseline ? row.raw_seek_p95_ms : row.tape_seek_p95_ms,
		all_seeks_ms: baseline ? row.raw_seek_total_ms : row.tape_open_plus_all_seeks_ms,
		write_ms: baseline ? row.raw_write_buffered_ms : row.tape_pack_ms,
		write_flushed_ms: baseline ? row.raw_write_flushed_ms : row.tape_pack_ms }
}

const rawSummary = baselines.map(row => summaryRow(row, true))

function box(headers, rows) {
	const values = rows.map(row => row.map(String))
	const widths = headers.map((header, i) => Math.max(header.length, ...values.map(row => row[i].length)))
	const edge = (left, join, right) => left + widths.map(width => '─'.repeat(width + 2)).join(join) + right
	const line = row => '│ ' + row.map((value, i) => value.padEnd(widths[i])).join(' │ ') + ' │'
	return [edge('┌', '┬', '┐'), line(headers), edge('├', '┼', '┤'), ...values.map(line), edge('└', '┴', '┘')].join('\n')
}

const headers = ['Workload', 'Mode', 'Files', 'IM', 'Read files/s', '4 KiB alloc.', 'Read gain', 'Space saved', 'Seek p95 ms', 'Open + seeks ms', 'Write ms', 'Flushed write ms']
const percent = value => (value > 0 ? '+' : '') + value.toFixed(1) + '%'
const cells = row => [row.workload, row.mode, row.files, row.im, row.files_per_s.toLocaleString('en-US'),
	row.allocated_4k_bytes.toLocaleString('en-US'), percent(row.read_gain_pct), percent(row.space_saved_pct), row.seek_p95_ms.toFixed(3), row.all_seeks_ms.toFixed(1),
	row.write_ms.toFixed(1), row.write_flushed_ms.toFixed(1)]
const nativeResults = path.join(__dirname, 'benchstats', 'native-binary.tsv')
const nativeSummary = fs.existsSync(nativeResults) ? [
	'RAW FILE PERFORMANCE AND PROTECTED TAPES — 2,000 ORIGINAL FILES FROM dataset/',
	'Read times include opening the tape. Raw writes are buffered. Tape writes include the final flush.',
	box(['Mode', 'IM', '4 KiB alloc.', 'Random pass ms', 'Random files/s', 'Write ms'],
		fs.readFileSync(nativeResults, 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
			const [mode, , allocation, , random, rate, write, , score] = line.split('\t')
			return [mode, score, Number(allocation).toLocaleString('en-US'), random, Number(rate).toLocaleString('en-US'), write]
		})), ''
] : []
const summaryText = [
	...nativeSummary,
	'RAW FILE PERFORMANCE — INDIVIDUAL FILES ON DISK (NoSQL-style baseline)',
	'Each workload contains 2,000 files. The raw rows are the IM+0 baseline.',
	'dataset-1 / dataset-2 / dataset-3: three disjoint sets of original files up to 4 KiB from dataset/.',
	'tiny: short text notes with a repeated sentence and a different entry number in each file.',
	'repeated: identical copies of one 1 KiB binary file. unique: different 1 KiB pseudorandom binary files.',
	'Writes start with input in memory. Raw Write ms is buffered. Flushed write ms flushes each raw file.',
	'Tape write times include encoding and the final flush. The two tape write columns show the same run.',
	box(headers, rawSummary.map(cells)), '',
	'TAPES WITHOUT REDUNDANCY — CHECKSUMS, NO PAYLOAD RECOVERY',
	'Same raw files and row width. The third cell holds data instead of parity.',
	box(headers, unprotectedRows.map(row => cells(summaryRow(row)))), '',
	'TAPES WITH REDUNDANCY — REED–SOLOMON PAYLOAD RECOVERY',
	'“Tape / no compression or dedupe” still has parity in this section. Each pass seeks all 2,000 paths.',
	'Lookups start after opening the tape. The detailed TSV includes tape open time and open plus all seeks.',
	box(headers, protectedRows.map(row => cells(summaryRow(row)))), '',
	`APPEND TEST — ONE ADD AND ONE DELETE ON THE 2,000-FILE ${exemplar.name} TAPE`,
	box(['Mode', 'Append ms', 'Bytes appended'], [
		['No parity', appendWithoutParity.append_ms.toFixed(1), appendWithoutParity.appended_bytes.toLocaleString('en-US')],
		['Reed–Solomon', append.append_ms.toFixed(1), append.appended_bytes.toLocaleString('en-US')]
	]), ''
].join('\n')
fs.writeFileSync(path.join(__dirname, 'tsv_summarised.tsv'), summaryText)
console.log(summaryText)
