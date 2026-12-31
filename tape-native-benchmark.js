'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')

const source = path.resolve(process.argv[2] || 'bench/density-2000/dataset-default-utf16le-parity.tape')
const dataset = path.resolve(process.argv[3] || 'dataset')
const output = path.resolve(process.argv[4] || 'bench/density-2000/dataset-default-native-binary.tape')

function readTape(file, read) {
	const tape = TapeStore.open(file, { readOnly: true })
	try { return read(tape) }
	finally { tape.close(false) }
}

function medianTime(action, expected, rounds = 5) {
	const timings = []
	for (let i = 0; i < rounds; i++) {
		const start = performance.now()
		assert.equal(action(), expected)
		timings.push(performance.now() - start)
	}
	return timings.sort((a, b) => a - b)[Math.floor(rounds / 2)]
}

function medianWrite(write) {
	const scratch = fs.mkdtempSync(path.join(path.dirname(output), 'native-write-bench-'))
	try {
		let run = 0
		return medianTime(() => write(path.join(scratch, String(run++))), 2000, 3)
	} finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}

const records = readTape(source, tape => Array.from(tape.scan(), record => {
	assert.ok(record.data.equals(fs.readFileSync(path.join(dataset, record.path))), record.path)
	return { path: record.path, value: record.data, contentType: record.contentType }
}))
assert.equal(records.length, 2000)
if (!fs.existsSync(output)) TapeStore.migrateBinary(source, output)
const bytes = records.reduce((sum, record) => sum + record.value.length, 0)
const allocation = records.reduce((sum, record) => sum + Math.ceil(record.value.length / 4096) * 4096, 0)
const sequential = records.map(record => record.path).sort()
const random = [...sequential]
let seed = 42
for (let i = random.length - 1; i > 0; i--) {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
	const j = seed % (i + 1)
	;[random[i], random[j]] = [random[j], random[i]]
}
const rawRead = keys => keys.reduce((sum, key) => sum + fs.readFileSync(path.join(dataset, key)).length, 0)
const writeRaw = directory => {
	const directories = new Set()
	for (const record of records) {
		const destination = path.join(directory, record.path)
		const parent = path.dirname(destination)
		if (!directories.has(parent)) { fs.mkdirSync(parent, { recursive: true }); directories.add(parent) }
		fs.writeFileSync(destination, record.value, { flag: 'wx' })
	}
	return records.length
}
const scenarios = [{ name: 'Raw files', bytes, allocation, read: rawRead, write: writeRaw }]
for (const [name, file] of [['UTF-16LE Braille with parity', source], ['Native binary with parity', output]]) {
	readTape(file, tape => {
		assert.equal(tape.describe().redundancy, 'reed-solomon')
		for (const record of records) assert.ok(record.value.equals(tape.get(record.path).data))
	})
	const size = fs.statSync(file).size
	const layout = readTape(file, tape => tape.rowLayout)
	scenarios.push({ name, bytes: size, allocation: Math.ceil(size / 4096) * 4096,
		read: keys => readTape(file, tape => keys.reduce((sum, key) => sum + tape.get(key).data.length, 0)),
		verify: () => readTape(file, tape => { const report = tape.verify(); assert.ok(report.repairable); return report.verified_records }),
		write: destination => TapeStore._writeTape(destination, records, {}, layout).records })
}
console.log('Mode\tBytes\tModeled 4 KiB allocation (B)\tSorted lookup incl. open (ms)\tRandom lookup incl. open (ms)\tRandom files/s\tPack or buffered write (ms)\tFull verify (ms)\tIM')
let baseline
for (const scenario of scenarios) {
	const sorted = medianTime(() => scenario.read(sequential), bytes)
	const shuffled = medianTime(() => scenario.read(random), bytes)
	const throughput = Math.round(records.length * 1000 / shuffled)
	baseline ??= { sorted, allocation: scenario.allocation }
	const im = Math.round(100 * (Math.sqrt(baseline.sorted / sorted * baseline.allocation / scenario.allocation) - 1))
	const verify = scenario.verify ? medianTime(scenario.verify, records.length, 3).toFixed(1) : '—'
	const write = medianWrite(scenario.write)
	console.log([scenario.name, scenario.bytes, scenario.allocation, sorted.toFixed(1), shuffled.toFixed(1), throughput, write.toFixed(1), verify,
		'IM' + (im >= 0 ? '+' : '') + im].join('\t'))
}
