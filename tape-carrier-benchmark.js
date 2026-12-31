'use strict'

const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { TapeStore } = require('./tape-store')

const source = process.argv[2] || path.join(__dirname, 'bench', 'matrix', 'matrix-sample.tape')
const name = path.basename(source, path.extname(source))
const output = path.join(__dirname, 'bench', 'carrier', name)
const physical = fs.readFileSync(source)
const store = TapeStore.open(source, { readOnly: true, prefetchPages: false })
const { encoding, bytes: rowBytes } = store.rowLayout
store.close(false)
assert.equal(physical.length % rowBytes, 0)
const count = physical.length / rowBytes
const symbols = Buffer.allocUnsafe(count * 128)
const { symbols: decodeSymbols } = TapeStore.rowGeometry()
for (let i = 0; i < count; i++) {
	const row = decodeSymbols(physical.subarray(i * rowBytes, (i + 1) * rowBytes))
	assert(row, 'input rows must have 128 intact display values')
	row.copy(symbols, i * 128)
}
const rows = Array.from({ length: count }, (_, i) =>
	Array.from(symbols.subarray(i * 128, (i + 1) * 128), byte => String.fromCharCode(0x2800 + byte)).join(''))
const text = rows.join('\n') + '\n'

fs.mkdirSync(output, { recursive: true })
const binaryPath = path.join(output, 'raw-rows.bin')
fs.writeFileSync(binaryPath, symbols)
const binary = fs.readFileSync(binaryPath)
assert(binary.equals(symbols), 'binary file changed the symbol stream')

const restored = Buffer.alloc(rows.length * 258)
for (let row = 0; row < rows.length; row++) {
	const offset = row * 258
	for (let j = 0; j < 128; j++) restored.writeUInt16LE(0x2800 + binary[row * 128 + j], offset + j * 2)
	restored[offset + 256] = 10
}
assert.equal(restored.toString('utf16le'), text)
if (encoding === 'utf16le') assert(restored.equals(physical), 'raw binary did not restore the original tape bytes')

const sample = binary.subarray(0, 10 * 128)
fs.writeFileSync(path.join(output, 'first-10-rows.bin'), sample)
const bitRows = []
for (let start = 0; start < sample.length; start += 128) {
	bitRows.push(Array.from(sample.subarray(start, start + 128), byte => byte.toString(2).padStart(8, '0')).join(' '))
}
fs.writeFileSync(path.join(output, 'first-10-rows-bits.txt'), bitRows.join('\n') + '\n')

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const sixBits = symbols.toString('base64').replace(/=+$/, '')
const wrap = (value, blank) => value.match(/.{1,128}/g).map(row => row.padEnd(128, blank)).join('\n') + '\n'
const asciiText = wrap(sixBits, 'A')
const sixDotText = wrap(sixBits.replace(/./g, char => String.fromCharCode(0x2800 + alphabet.indexOf(char))), '\u2800')

// Unicode orders U+1CD00–U+1CDE5 by the 2×4 mask, skipping patterns already encoded elsewhere.
const reusedBlocks = new Map([
	[0x00, 0x0020], [0x01, 0x1cea8], [0x02, 0x1ceab], [0x03, 0x1fb82], [0x05, 0x2598],
	[0x0a, 0x259d], [0x0f, 0x2580], [0x14, 0x1fbe6], [0x28, 0x1fbe7], [0x3f, 0x1fb85],
	[0x40, 0x1cea3], [0x50, 0x2596], [0x55, 0x258c], [0x5a, 0x259e], [0x5f, 0x259b],
	[0x80, 0x1cea0], [0xa0, 0x2597], [0xa5, 0x259a], [0xaa, 0x2590], [0xaf, 0x259c],
	[0xc0, 0x2582], [0xf0, 0x2584], [0xf5, 0x2599], [0xfa, 0x259f], [0xfc, 0x2586], [0xff, 0x2588]
])
let nextOctant = 0x1cd00
const octants = Array.from({ length: 256 }, (_, mask) => String.fromCodePoint(reusedBlocks.get(mask) ?? nextOctant++))
const octantValues = new Map(octants.map((glyph, value) => [glyph, value]))
assert.equal(nextOctant, 0x1cde6)
assert.equal(octantValues.size, 256)
const octantRows = rows.map((_, i) => Array.from(binary.subarray(i * 128, (i + 1) * 128), byte => octants[byte]).join(''))
const octantText = octantRows.join('\n') + '\n'
fs.writeFileSync(path.join(output, 'first-10-rows-octants.txt'), octantRows.slice(0, 10).join('\n') + '\n', 'utf8')

const cases = [
	['Eight-dot Braille UTF-16LE', 8, 'utf16le', text],
	['Eight-dot Braille UTF-8', 8, 'utf8', text],
	['Six-dot Braille UTF-16LE', 6, 'utf16le', sixDotText],
	['Six-dot Braille UTF-8', 6, 'utf8', sixDotText],
	['ASCII Base64', 6, 'ascii', asciiText]
]
const table = [['carrier', 'bits_per_symbol', 'mean_row_bytes', 'rows', 'file_bytes', 'change_vs_current_pct']]
for (const [name, bits, encoding, rendered] of cases) {
	const byteLength = Buffer.byteLength(rendered, encoding)
	const rowCount = rendered.length / 129
	const decodedText = Buffer.from(rendered, encoding).toString(encoding).replaceAll('\n', '')
	const data = bits === 8 ? Buffer.from(decodedText, 'latin1') : Buffer.from((encoding === 'ascii' ? decodedText :
		decodedText.replace(/[\u2800-\u283f]/g, glyph => alphabet[glyph.charCodeAt(0) - 0x2800])).slice(0, sixBits.length), 'base64')
	assert(data.equals(symbols), `${name} changed the tape's symbol stream`)
	table.push([name, bits, byteLength / rowCount, rowCount, byteLength, (100 * (byteLength / restored.length - 1)).toFixed(2)])
}
for (const encoding of ['utf16le', 'utf8']) {
	const target = path.join(output, `octant-rows-${encoding}.txt`)
	fs.writeFileSync(target, octantText, encoding)
	const encoded = fs.readFileSync(target)
	const decoded = encoded.toString(encoding).split('\n')
	assert.equal(decoded.pop(), '')
	assert.equal(decoded.length, rows.length)
	const values = Buffer.allocUnsafe(binary.length)
	for (const [i, row] of decoded.entries()) {
		const glyphs = [...row]
		assert.equal(glyphs.length, 128)
		for (const [j, glyph] of glyphs.entries()) {
			const value = octantValues.get(glyph)
			assert(value !== undefined, 'unknown octant glyph')
			values[i * 128 + j] = value
		}
	}
	assert(values.equals(binary), 'octants did not preserve the tape symbol stream')
	const meanRowBytes = Number((encoded.length / rows.length).toFixed(3))
	table.push([`Octant blocks ${encoding === 'utf8' ? 'UTF-8' : 'UTF-16LE'}`, 8, meanRowBytes, rows.length, encoded.length,
		(100 * (encoded.length / restored.length - 1)).toFixed(2)])
}
table.push(['Raw binary', 8, 128, rows.length, binary.length, (100 * (binary.length / restored.length - 1)).toFixed(2)])
const report = table.map(row => row.join('\t')).join('\n') + '\n'
const destination = path.join(process.argv[2] ? output : path.join(__dirname, 'benchstats'), 'carrier-density.tsv')
fs.mkdirSync(path.dirname(destination), { recursive: true })
fs.writeFileSync(destination, report)
process.stdout.write(report)
