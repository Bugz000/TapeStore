'use strict'

process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '64'

const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')

const projectDir = __dirname
const cloudDir = path.join(projectDir, 'dataset')
const benchDir = path.join(projectDir, 'bench')
const outputArg = process.argv.slice(2).find(function (value) { return !value.startsWith('--') })
const tapePath = path.resolve(outputArg || path.join(benchDir, 'dataset-benchmark.tape'))
const MAX_BENCHMARK_TAPE_BYTES = 52_000_000
const DEFAULT_BENCHMARK_RECORDS = 2000
const skipPack = process.argv.includes('--skip-pack')
const skipScan = process.argv.includes('--skip-scan')
const inventoryOnly = process.argv.includes('--inventory-only')
const maxArgument = process.argv.find(function (value) { return value.startsWith('--max-records=') })
const maxRecords = maxArgument ? Math.max(1, Number(maxArgument.slice('--max-records='.length)) || 1) : DEFAULT_BENCHMARK_RECORDS
const compressionArgument = process.argv.find(function (value) { return value.startsWith('--compression-level=') })
const compressionLevel = compressionArgument ? Math.max(1, Math.min(9, Number(compressionArgument.slice('--compression-level='.length)) || 9)) : undefined
const methodArgument = process.argv.find(function (value) { return value.startsWith('--compression-method=') })
const compressionMethod = methodArgument ? methodArgument.slice('--compression-method='.length) : 'brotli'
const reportArgument = process.argv.find(function (value) { return value.startsWith('--report=') })
const reportPath = path.resolve(reportArgument ? reportArgument.slice('--report='.length) : path.join(benchDir, 'tape-benchmark-report.json'))
const readAheadArgument = process.argv.find(function (value) { return value.startsWith('--read-ahead=') })
const readAhead = readAheadArgument ? Math.max(1, Math.min(128, Number(readAheadArgument.slice('--read-ahead='.length)) || 64)) : 64
const progress = (phase, details) => console.log(JSON.stringify({ phase, ...details }))

function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0 }

function* sortedJsonFiles(directory, relative = '') {
	let entries
	try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return }
	entries = entries.filter(function (entry) {
		const rel = relative ? relative + '/' + entry.name : entry.name
		if (!relative && (entry.name === '.locks' || entry.name === '.work')) return false
		if ((rel === 'recovery/parity' || rel.startsWith('recovery/parity/'))) return false
		return true
	}).sort(function (a, b) {
		const left = a.name + (a.isDirectory() ? '/' : '')
		const right = b.name + (b.isDirectory() ? '/' : '')
		return compareText(left, right)
	})
	for (const entry of entries) {
		const childRelative = relative ? relative + '/' + entry.name : entry.name
		const childPath = path.join(directory, entry.name)
		if (entry.isDirectory()) yield* sortedJsonFiles(childPath, childRelative)
		else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) yield { absolute: childPath, relative: childRelative.replace(/\\/g, '/') }
	}
}

function inventory(limit = Infinity) {
	let files = 0
	const started = performance.now()
	for (const ignored of sortedJsonFiles(cloudDir)) {
		void ignored
		files++
		if (files % 50000 === 0) progress('inventory', { files, completion_percent: null })
		if (files >= limit) break
	}
	return { files, seconds: Number(((performance.now() - started) / 1000).toFixed(2)) }
}

async function* cloudRecords(limit = Infinity) {
	const entries = sortedJsonFiles(cloudDir)
	let scheduled = 0
	const scheduleBatch = function () {
		const batch = []
		while (batch.length < readAhead && scheduled < limit) {
			const next = entries.next()
			if (next.done) break
			batch.push(next.value)
			scheduled++
		}
		if (!batch.length) return null
		return Promise.all(batch.map(async function (entry) {
			return { entry, value: await fs.promises.readFile(entry.absolute) }
		})).then(function (items) { return { items } }, function (error) { return { error } })
	}
	let pending = scheduleBatch()
	while (pending) {
		const loaded = await pending
		if (loaded.error) throw loaded.error
		pending = scheduleBatch()
		for (const item of loaded.items) {
			yield { id: item.entry.relative, path: 'cloud/' + item.entry.relative, value: item.value, contentType: 'application/json' }
		}
	}
}

function percentile(values, percent) {
	if (!values.length) return 0
	const sorted = values.slice().sort(function (a, b) { return a - b })
	return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * percent))]
}

async function run() {
	if (!fs.existsSync(cloudDir)) throw new Error('dataset directory is missing')
	fs.mkdirSync(benchDir, { recursive: true })
	progress('benchmark-limits', { max_tape_bytes: MAX_BENCHMARK_TAPE_BYTES, max_records: maxRecords })
	let inventoryResult = null
	let packResult = null
	let packSeconds = null
	if (inventoryOnly) {
		progress('inventory-start', { directory: cloudDir })
		const report = inventory(maxRecords)
		progress('inventory-done', { ...report, completion_percent: 100 })
		return
	}
	if (!skipPack) {
		if (fs.existsSync(tapePath)) throw new Error('benchmark output already exists; choose another path or use --skip-pack')
		progress('inventory-start', { directory: cloudDir })
		inventoryResult = inventory(maxRecords)
		progress('inventory-done', { ...inventoryResult, completion_percent: 5 })
		const started = performance.now()
		packResult = await TapeStore.bulkLoadAsync(tapePath, cloudRecords(maxRecords), {
			maxIndexPageBytes: 32768,
			maxTapeBytes: MAX_BENCHMARK_TAPE_BYTES,
			compressionLevel,
			compressionMethod,
			readAhead,
			progressEvery: Math.max(1000, Math.min(10000, Math.floor(inventoryResult.files / 20))),
			progress: function (state) {
				if (state.phase === 'parity') {
					progress('parity', { groups: state.groups, total_groups: state.total_groups, completion_percent: Number((85 + 12 * state.groups / Math.max(state.total_groups, 1)).toFixed(2)) })
				} else if (state.phase === 'finalize') {
					progress('finalize', { tape_bytes_written: state.tape_bytes_written, tape_bytes_total: state.tape_bytes_total, completion_percent: Number((97 + 3 * state.tape_bytes_written / Math.max(state.tape_bytes_total, 1)).toFixed(2)) })
				} else {
					progress('pack', {
						records: state.records,
						total_records: inventoryResult.files,
						completion_percent: Number((5 + state.records * 80 / Math.max(inventoryResult.files, 1)).toFixed(2)),
						raw_bytes: state.raw_bytes,
						stripes_written: state.stripes_written,
						tape_bytes: state.tape_bytes
					})
				}
			},
			indexProgressEvery: 10000,
			indexProgress: function (state) { progress('index-build', state) }
		})
		packSeconds = Number(((performance.now() - started) / 1000).toFixed(2))
		packResult.pack_seconds = packSeconds
		packResult.inventory_seconds = inventoryResult.seconds
		progress('pack-done', packResult)
	}
	if (!fs.existsSync(tapePath)) throw new Error('tape output is missing')
	if (fs.statSync(tapePath).size > MAX_BENCHMARK_TAPE_BYTES) throw new Error('benchmark refuses tape output larger than 52 MB')
	const tape = TapeStore.open(tapePath, { readOnly: true })
	const report = {
		format: 'Headerless Braille Tape v' + tape.formatVersion,
		tape_path: tapePath,
		benchmark_limits: { max_tape_bytes: MAX_BENCHMARK_TAPE_BYTES, max_records: maxRecords },
		compression_level: packResult?.compression_level ?? null,
		compression_method: packResult?.compression_method ?? null,
		inventory: inventoryResult,
		pack: packResult,
		tape_bytes: fs.statSync(tapePath).size,
		index_generation: Number(tape.generation),
		verification: null,
		sequential_read: null,
		random_access: null,
		directory_listing: null
	}
	if (report.pack && report.pack.raw_bytes) {
		report.size_comparison = {
			cloud_logical_bytes: report.pack.raw_bytes,
			tape_bytes: report.tape_bytes,
			tape_to_cloud_ratio: Number((report.tape_bytes / report.pack.raw_bytes).toFixed(4)),
			cloud_allocated_gib_user_reported: Number.isFinite(maxRecords) ? null : 11.3,
			tape_allocated_gib_estimate: Number((Math.ceil(report.tape_bytes / 4096) * 4096 / 1073741824).toFixed(3)),
			potential_allocated_saving_gib_vs_user_report: Number.isFinite(maxRecords) ? null : Number((11.3 - Math.ceil(report.tape_bytes / 4096) * 4096 / 1073741824).toFixed(3))
		}
	}
	if (!skipScan) {
		progress('sequential-read-start', { total_records: report.inventory && report.inventory.files })
		const started = performance.now()
		const sampled = []
		let records = 0
		let bytes = 0
		for (const entry of tape.entries()) {
			records++
			if (sampled.length < 1000) sampled.push(entry.path)
			else if (records % 997 === 0) sampled[(records / 997 | 0) % sampled.length] = entry.path
			const record = tape.readEntry(entry)
			bytes += record.data.length
			const readEvery = Math.max(1000, Math.min(100000, Math.floor((report.inventory && report.inventory.files || 100000) / 20)))
			if (records % readEvery === 0) progress('sequential-read', { records, bytes, completion_percent: report.inventory ? Number((records * 100 / Math.max(report.inventory.files, 1)).toFixed(2)) : null })
		}
		const seconds = (performance.now() - started) / 1000
		report.sequential_read = { records, raw_bytes: bytes, seconds: Number(seconds.toFixed(2)), mib_per_second: Number((bytes / 1048576 / Math.max(seconds, 0.001)).toFixed(2)), records_per_second: Number((records / Math.max(seconds, 0.001)).toFixed(2)) }
		const latencies = []
		progress('random-access-start', { samples: sampled.length })
		for (const key of sampled) {
			const one = performance.now()
			if (!tape.get(key)) throw new Error('random-access lookup failed for ' + key)
			latencies.push(performance.now() - one)
		}
		latencies.sort(function (a, b) { return a - b })
		report.random_access = { samples: latencies.length, mean_ms: Number((latencies.reduce(function (sum, value) { return sum + value }, 0) / Math.max(latencies.length, 1)).toFixed(3)), p50_ms: Number(percentile(latencies, 0.50).toFixed(3)), p95_ms: Number(percentile(latencies, 0.95).toFixed(3)), p99_ms: Number(percentile(latencies, 0.99).toFixed(3)) }
		const browseStarted = performance.now()
		const browse = tape.list('cloud/entities', { limit: 100 })
		report.directory_listing = { entries: browse.length, seconds: Number(((performance.now() - browseStarted) / 1000).toFixed(4)), first_names: browse.slice(0, 12).map(function (item) { return item.name }) }
	}
	const verifyStarted = performance.now()
	progress('verify-start', { tape_bytes: report.tape_bytes })
	report.verification = tape.verify({
		progressEvery: 10000,
		progress: function (state) { progress('verify', { stripes: state.stripes, completion_percent: state.completion_percent }) }
	})
	report.verification.seconds = Number(((performance.now() - verifyStarted) / 1000).toFixed(2))
	tape.close(false)
	fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n')
	progress('complete', { report: reportPath, tape_bytes: report.tape_bytes, verification: report.verification, sequential_read: report.sequential_read, random_access: report.random_access, directory_listing: report.directory_listing })
}

run().catch(function (error) { console.error(error); process.exitCode = 1 })
