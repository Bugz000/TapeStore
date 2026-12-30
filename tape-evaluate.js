'use strict'

// Small, bounded comparisons and recovery checks. Outputs only under bench/.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { TapeStore } = require('./tape-store')
const out = path.join(__dirname, 'bench')
fs.mkdirSync(out, { recursive: true })
const deterministic = i => crypto.createHash('sha256').update(String(i)).digest()
const shared = Buffer.concat(Array.from({ length: 32 }, (_, i) => deterministic(i)))
const cases = {
  repeated: Array.from({ length: 80 }, (_, i) => ({ path: `repeated/${i}.bin`, value: shared })),
  similar: Array.from({ length: 80 }, (_, i) => ({ path: `similar/${i}.bin`, value: Buffer.concat([shared, deterministic(i)]) })),
  unique: Array.from({ length: 80 }, (_, i) => ({ path: `unique/${i}.bin`, value: Buffer.concat(Array.from({ length: 32 }, (_, j) => deterministic(i * 32 + j))) })),
  tiny: Array.from({ length: 200 }, (_, i) => ({ path: `notes/${i}.txt`, value: `Entry ${i}: a short archival record with shared text.` }))
}
function collectFiles(directory, output) {
  if (!fs.existsSync(directory)) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (output.length >= 40) break
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) collectFiles(absolute, output)
    else if (entry.isFile()) {
      const size = fs.statSync(absolute).size
      if (size <= 4096) output.push(absolute)
    }
  }
}
const datasetFiles = []
collectFiles(path.join(__dirname, 'dataset'), datasetFiles)
if (datasetFiles.length) cases.dataset = datasetFiles.map(file => ({ path: path.relative(path.join(__dirname, 'dataset'), file).replace(/\\/g, '/'), value: fs.readFileSync(file) }))
const results = []
for (const [name, records] of Object.entries(cases)) for (const method of ['none', 'deflate', 'brotli']) for (const dedupe of [false, true]) {
  records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const file = path.join(out, `eval-${name}-${method}-${dedupe}.tape`)
  if (fs.existsSync(file)) fs.unlinkSync(file)
  const start = performance.now()
  const written = TapeStore.bulkLoad(file, records, { compressionMethod: method, compressionLevel: 4, deduplicateBlocks: dedupe, maxTapeBytes: 5 * 1024 * 1024 })
  const writeMs = performance.now() - start
  const store = TapeStore.open(file, { readOnly: true })
  const readStart = performance.now()
  const actual = [...store.scan()]
  const readMs = performance.now() - readStart
  const expected = new Map(records.map(r => [r.path, Buffer.from(r.value)]))
  if (actual.length !== records.length || actual.some(r => !expected.get(r.path)?.equals(r.data))) throw new Error('round trip failed: ' + file)
  const verification = store.verify()
  store.close(false)
  if (!verification.repairable) throw new Error('verify failed: ' + JSON.stringify(verification))
  results.push({ name, method, dedupe, input_bytes: records.reduce((n, r) => n + Buffer.byteLength(r.value), 0), tape_bytes: fs.statSync(file).size, write_ms: Math.round(writeMs), scan_ms: Math.round(readMs), saved_bytes: written.deduplicated_bytes })
}
// Damage one data cell in each stripe of group zero; 16 cells is the limit.
const original = path.join(out, 'eval-repeated-none-true.tape')
const source = fs.readFileSync(original)
const rowBytes = 258
const groups = (source.length - 2) / (rowBytes * 16)
for (const count of [1, 16, 17]) {
  const damaged = Buffer.from(source)
  for (let i = 0; i < count; i++) {
    const stripe = i % 16
    const cell = i < 16 ? 0 : 1
    const offset = 2 + stripe * groups * rowBytes + cell * 64
    damaged[offset] ^= 1
  }
  const file = path.join(out, `damage-${count}.tape`)
  fs.writeFileSync(file, damaged, { flag: 'w' })
  let outcome
  try {
    const store = TapeStore.open(file, { readOnly: true })
    const report = store.verify()
    outcome = { repairable: report.repairable, error: report.error || null, damaged_cells: report.damaged_cells }
    store.close(false)
  } catch (error) { outcome = { repairable: false, error: error.message } }
  if (outcome.repairable !== (count <= 16)) throw new Error(`unexpected damage result ${count}: ${JSON.stringify(outcome)}`)
  results.push({ damage_cells: count, ...outcome })
}
for (const [kind, stripes, position, expected] of [
  ['parity', 1, 128, true], ['metadata', 1, 192, true],
  ['five_missing_rows', 5, -1, true], ['six_missing_rows', 6, -1, false]
]) {
  let damaged = Buffer.from(source)
  for (let i = stripes - 1; i >= 0; i--) {
    const offset = 2 + i * groups * rowBytes
    if (position < 0) damaged = Buffer.concat([damaged.subarray(0, offset), damaged.subarray(offset + rowBytes)])
    else damaged[offset + position] ^= 1
  }
  const file = path.join(out, `damage-${kind}.tape`)
  fs.writeFileSync(file, damaged)
  let repairable = false
  let error = null
  try {
    const store = TapeStore.open(file, { readOnly: true })
    const report = store.verify()
    repairable = report.repairable
    error = report.error || null
    store.close(false)
  } catch (e) { error = e.message }
  if (repairable !== expected) throw new Error(`unexpected ${kind} result: ${error}`)
  results.push({ damage: kind, repairable, error })
}
fs.copyFileSync(path.join(out, datasetFiles.length ? 'eval-dataset-brotli-true.tape' : 'eval-repeated-none-true.tape'), path.join(out, 'benchmark-sample-v6.tape'))
fs.writeFileSync(path.join(out, 'evaluation.json'), JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
