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
    if (output.length >= 120) break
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
for (let offset = 0; offset < datasetFiles.length; offset += 40) {
  cases['dataset' + (offset / 40 + 1)] = datasetFiles.slice(offset, offset + 40).map(file => ({ path: path.relative(path.join(__dirname, 'dataset'), file).replace(/\\/g, '/'), value: fs.readFileSync(file) }))
}
const results = []
// Exercise metadata above the former 16 GiB boundary without large files.
for (const sourceLength of [2 ** 34 + 2048, 2 ** 40 - 1]) {
  const cell = Buffer.alloc(32, 17)
  const group = Math.ceil(sourceLength / 1024) - 1
  const row = TapeStore._rowBuffer(123, group, 15, sourceLength, sourceLength - 44, cell, cell, cell)
  const meta = TapeStore._parseRowMeta(row)
  if (!meta || meta.group !== group || meta.sourceLength !== sourceLength) throw new Error('large source metadata round trip failed')
  results.push({ large_source_metadata_bytes: sourceLength, passed: true })
}
const metadataFile = path.join(out, 'metadata-roundtrip.tape')
if (fs.existsSync(metadataFile)) fs.unlinkSync(metadataFile)
const metadataRecords = [
  { path: 'folder/' + 'a'.repeat(64) + '.json', id: 'custom-id', contentType: 'custom/type', value: 'one' },
  { path: 'é/' + 'b'.repeat(64), id: '', contentType: 'application/json', value: '{}' },
  { path: 'é/' + 'c'.repeat(64) + '.bin', value: Buffer.from([0, 255, 17]) }
].sort((a, b) => a.path < b.path ? -1 : 1)
TapeStore.bulkLoad(metadataFile, metadataRecords)
const metadataStore = TapeStore.open(metadataFile, { readOnly: true })
for (const record of metadataRecords) {
  const read = metadataStore.get(record.path)
  if (!read || read.id !== (record.id === undefined ? record.path : record.id) || (record.contentType && read.contentType !== record.contentType) || !read.data.equals(Buffer.from(record.value))) throw new Error('metadata round trip failed: ' + record.path)
}
if ([...metadataStore.scan()].length !== metadataRecords.length || !metadataStore.verify().repairable) throw new Error('metadata scan failed')
metadataStore.close(false)
const rebuildFile = path.join(out, 'rebuild-preserve.tape')
if (fs.existsSync(rebuildFile)) fs.unlinkSync(rebuildFile)
TapeStore.bulkLoad(rebuildFile, [{ path: 'gone', kind: 'tombstone' }, { path: 'live', value: 'value' }], { extraDirectories: ['empty'] })
const rebuildStore = TapeStore.open(rebuildFile)
rebuildStore.rebuildIndex()
if (!rebuildStore.list().some(item => item.name === 'empty' && item.type === 'directory') || !rebuildStore.list().some(item => item.name === 'gone' && item.deleted)) throw new Error('index rebuild lost directory or tombstone')
rebuildStore.close(false)
for (const [name, records] of Object.entries(cases)) for (const method of ['none', 'deflate', 'brotli']) for (const dedupe of [false, true]) for (const compactPaths of (name.startsWith('dataset') ? [false, true] : [true])) {
  records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const file = path.join(out, `eval-${name}-${method}-${dedupe}${compactPaths ? '' : '-unpacked-paths'}.tape`)
  if (fs.existsSync(file)) fs.unlinkSync(file)
  const start = performance.now()
  const written = TapeStore.bulkLoad(file, records, { compressionMethod: method, compressionLevel: 4, deduplicateBlocks: dedupe, compactPaths, maxTapeBytes: 5 * 1024 * 1024 })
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
  results.push({ name, method, dedupe, compact_paths: compactPaths, input_bytes: records.reduce((n, r) => n + Buffer.byteLength(r.value), 0), tape_bytes: fs.statSync(file).size, write_ms: Math.round(writeMs), scan_ms: Math.round(readMs), saved_bytes: written.deduplicated_bytes })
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
// Corrupt an index-only group beyond parity capacity, then rebuild from frames.
const salvageFile = path.join(out, 'index-salvage.tape')
if (fs.existsSync(salvageFile)) fs.unlinkSync(salvageFile)
const salvageRecords = Array.from({ length: 1000 }, (_, i) => ({ path: `records/${String(i).padStart(4, '0')}.txt`, value: `record ${i}` }))
TapeStore.bulkLoad(salvageFile, salvageRecords, { maxTapeBytes: 5 * 1024 * 1024 })
const initial = TapeStore.open(salvageFile, { readOnly: true })
const lastGroup = initial.info.groupCount - 1
if (Math.ceil(initial.info.indexOffset / 1024) > lastGroup) throw new Error('salvage fixture lacks an index-only final group')
const salvageGroups = initial.info.groupCount
initial.close(false)
const damagedIndex = fs.readFileSync(salvageFile)
for (let i = 0; i < 17; i++) damagedIndex[2 + ((i % 16) * salvageGroups + lastGroup) * rowBytes + (i < 16 ? 0 : 64)] ^= 1
fs.writeFileSync(salvageFile, damagedIndex)
let failedNormally = false
try { const s = TapeStore.open(salvageFile); s.close(false) } catch { failedNormally = true }
if (!failedNormally) throw new Error('index damage was not detected')
const salvage = TapeStore.open(salvageFile, { skipIndex: true })
const rebuilt = salvage.rebuildIndex()
if (rebuilt.records !== salvageRecords.length || !salvage.verify().repairable) throw new Error('index salvage failed')
salvage.close(false)
results.push({ damage: 'unrecoverable_index_only', rebuilt_records: rebuilt.records })
fs.copyFileSync(path.join(out, datasetFiles.length ? 'eval-dataset1-brotli-true.tape' : 'eval-repeated-none-true.tape'), path.join(out, 'benchmark-sample-v7.tape'))
fs.writeFileSync(path.join(out, 'evaluation.json'), JSON.stringify(results, null, 2) + '\n')
console.log(JSON.stringify(results, null, 2))
