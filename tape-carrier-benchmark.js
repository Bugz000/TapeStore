'use strict'

const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

const source = process.argv[2] || path.join(__dirname, 'bench', 'matrix', 'matrix-sample.tape')
const physical = fs.readFileSync(source)
const text = physical.toString('utf16le')
assert(text.endsWith('\n'), 'input must be a UTF-16LE tape')
const rows = text.slice(0, -1).split('\n')
const symbols = Buffer.allocUnsafe(rows.length * 128)
for (const [i, row] of rows.entries()) {
	assert(/^[\u2800-\u28ff]{128}$/.test(row), 'input rows must have 128 Braille glyphs')
	for (let j = 0; j < row.length; j++) symbols[i * 128 + j] = row.charCodeAt(j) - 0x2800
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const sixBits = symbols.toString('base64').replace(/=+$/, '')
const wrap = (value, blank) => value.match(/.{1,128}/g).map(row => row.padEnd(128, blank)).join('\n') + '\n'
const asciiText = wrap(sixBits, 'A')
const sixDotText = wrap(sixBits.replace(/./g, char => String.fromCharCode(0x2800 + alphabet.indexOf(char))), '\u2800')
const cases = [
	['Eight-dot Braille UTF-16LE', 8, 'utf16le', text],
	['Eight-dot Braille UTF-8', 8, 'utf8', text],
	['Six-dot Braille UTF-16LE', 6, 'utf16le', sixDotText],
	['Six-dot Braille UTF-8', 6, 'utf8', sixDotText],
	['ASCII Base64', 6, 'ascii', asciiText]
]
const table = [['carrier', 'bits_per_glyph', 'row_bytes', 'rows', 'file_bytes', 'change_vs_current_pct']]
for (const [name, bits, encoding, rendered] of cases) {
	const byteLength = Buffer.byteLength(rendered, encoding)
	const rowCount = rendered.length / 129
	const decodedText = Buffer.from(rendered, encoding).toString(encoding).replaceAll('\n', '')
	const data = bits === 8 ? Buffer.from(decodedText, 'latin1') : Buffer.from((encoding === 'ascii' ? decodedText :
		decodedText.replace(/[\u2800-\u283f]/g, glyph => alphabet[glyph.charCodeAt(0) - 0x2800])).slice(0, sixBits.length), 'base64')
	assert(data.equals(symbols), `${name} changed the tape's symbol stream`)
	table.push([name, bits, byteLength / rowCount, rowCount, byteLength, (100 * (byteLength / physical.length - 1)).toFixed(2)])
}
const report = table.map(row => row.join('\t')).join('\n') + '\n'
const destination = path.join(__dirname, 'benchstats', 'carrier-density.tsv')
fs.mkdirSync(path.dirname(destination), { recursive: true })
fs.writeFileSync(destination, report)
process.stdout.write(report)
