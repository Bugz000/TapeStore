'use strict'

// Headerless tape. Rows carry the source cells, their MDS repair cell,
// and repeated position/integrity bytes. The file begins directly with rows.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')
const { isUtf8 } = require('node:buffer')

const DATA_SHARDS = 32
const PARITY_SHARDS = 16
const TOTAL_SHARDS = DATA_SHARDS + PARITY_SHARDS
const TAPE_SYMBOL_BYTES = 32
const TAPE_ROW_CHARS = 128
const ROW_METADATA_BYTES = TAPE_ROW_CHARS - 3 * TAPE_SYMBOL_BYTES
const TAPE_ROW_BYTES = TAPE_ROW_CHARS * 3 + 1
const ROW_DECODED_BYTES = TAPE_ROW_CHARS + 1
const TAPE_NEWLINE = 10
const UTF16_ROW_BYTES = ROW_DECODED_BYTES * 2
const ROW_METADATA_OFFSET = 3 * TAPE_SYMBOL_BYTES
const ROW_LAYOUTS = {
	binary: { encoding: 'binary', bytes: TAPE_ROW_CHARS, newlineOffset: TAPE_ROW_CHARS, write: writeBinary },
	utf8: { encoding: 'utf8', bytes: TAPE_ROW_BYTES, newlineOffset: TAPE_ROW_BYTES - 1, write: writeLegacyBraille8 },
	utf16le: { encoding: 'utf16le', bytes: UTF16_ROW_BYTES, newlineOffset: UTF16_ROW_BYTES - 2, write: writeBraille16 }
}
const TAPE_FORMAT_VERSION = 9
const MAX_SOURCE_BYTES = 2 ** 40 - 1
const FRAME_FORMAT_VERSION = 9
const FRAME_BLOCK_REFERENCES = 0x80
const FRAME_MAGIC = Buffer.from('TREC')
const PAYLOAD_REFERENCE_MAGIC = Buffer.from('TREF')
const DICTIONARY_MAGIC = Buffer.from('TDIC')
const PAGE_MAGIC = Buffer.from('TPAG')
const DIRECTORY_PAGE_MAGIC = Buffer.from('TDPG')
const FRAME_HEADER_BYTES = 44
const PAGE_RECORD_HEADER_BYTES = 28
const PAGE_COMPACT_RECORDS = 4
const PAGE_BINARY_HEX = 8
const PAGE_FULL_DIGEST = 16
const PAGE_JSON_COLUMNS = 32
const MAX_PAGE_BYTES = 64 * 1024
const MAX_PAGE_RECORDS = 24
const MAX_DIRECTORY_PAGE_RECORDS = 48
const PAGE_CACHE_LIMIT = 8
const PAGE_PREFETCH_LIMIT = 192
const COMMON_CONTENT_TYPES = ['application/octet-stream', 'text/plain; charset=utf-8', 'application/json']
const SMALL_TAPE_READ_LIMIT = 8 * 1024 * 1024
const DEDUPE_BLOCK_BYTES = 128
const DEFAULT_DEDUPE_INDEX_ENTRIES = 500000
const GROUP_BYTES = DATA_SHARDS * TAPE_SYMBOL_BYTES
const ROW_DATA_BYTES = 2 * TAPE_SYMBOL_BYTES
const NO_PARITY_ROW_BYTES = 3 * TAPE_SYMBOL_BYTES
const NO_PARITY_FLAG = 0x80000000
const JOURNAL_FLAG = 0x40000000
const JOURNAL_REDO = 0xfffe
const JOURNAL_SEAL = 0xffff
const DEFAULT_MAINTENANCE_WORKSPACE = 64 * 1024 * 1024
const MAX_MAINTENANCE_WORKSPACE = 256 * 1024 * 1024
const MAINTENANCE_PATH = '@tapestore/settings.json'
const MAINTENANCE_ID = 'TapeStore maintenance settings v1'
const MAINTENANCE_CONTENT_TYPE = 'application/vnd.tapestore.settings+json'
const FILE_CHUNK_BYTES = 16 * 1024 * 1024
const FILE_CHUNK_PREFIX = '@tapestore/chunks/v1/'
const FILE_CHUNK_ID = 'TapeStore file chunk v1'
const FILE_MANIFEST_ID = 'TapeStore chunked file v1'
const FILE_MANIFEST_TYPE = 'application/vnd.tapestore.chunked-file+json'
const DEFAULT_BROTLI_QUALITY = 6
const MAINTENANCE_DEFAULTS = Object.freeze({ compressionMethod: 'brotli', compressionLevel: DEFAULT_BROTLI_QUALITY, pageRecords: 24,
	deduplicateRecords: true, deltaRecords: false, deduplicateBlocks: true, jsonColumnPages: true, binaryHexPages: true, pagePathReferences: true,
	pagePacking: true, dictionary: true, implicitIndex: true, redundancy: true })

function validateMaintenanceSettings(changes) {
	if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('maintenance settings must be an object')
	for (const [key, value] of Object.entries(changes)) {
		if (!Object.hasOwn(MAINTENANCE_DEFAULTS, key)) throw new Error('unsupported maintenance setting ' + key)
		if (typeof MAINTENANCE_DEFAULTS[key] === 'boolean' && typeof value !== 'boolean' ||
			key === 'compressionMethod' && !['none', 'deflate', 'brotli', 'best'].includes(value) ||
			key === 'compressionLevel' && (!Number.isInteger(value) || value < 0 || value > 9) ||
			key === 'pageRecords' && (!Number.isInteger(value) || value < 2 || value > MAX_DIRECTORY_PAGE_RECORDS)) {
			throw new Error('invalid maintenance setting ' + key)
		}
	}
	return changes
}
const WINDOW_GROUPS = 16

function writeBinary(row, cells) {
	let offset = 0
	for (const cell of cells) offset += cell.copy(row, offset)
}

function writeBraille16(row, cells) {
	let offset = 0
	for (const cell of cells) for (const value of cell) {
		row[offset++] = value
		row[offset++] = 0x28
	}
	row.writeUInt16LE(TAPE_NEWLINE, offset)
}

function writeLegacyBraille8(row, cells) {
	let offset = 0
	for (const cell of cells) for (const value of cell) {
		row[offset++] = 0xe2
		row[offset++] = 0xa0 | (value >> 6)
		row[offset++] = 0x80 | (value & 63)
	}
	row[offset] = TAPE_NEWLINE
}

function physicalAccounting(layout, rows, sourceBytes, indexBytes, redundant, physicalBytes = rows * layout.bytes) {
	const padding = rows * (redundant ? ROW_DATA_BYTES : NO_PARITY_ROW_BYTES) - sourceBytes
	return { packed_frames: sourceBytes - indexBytes, packed_index: indexBytes, padding,
		parity: redundant ? rows * TAPE_SYMBOL_BYTES : 0, row_metadata: rows * ROW_METADATA_BYTES,
		unicode_expansion: rows * (layout.newlineOffset - TAPE_ROW_CHARS), newlines: rows * (layout.bytes - layout.newlineOffset),
		physical_byte_delta: physicalBytes - rows * layout.bytes }
}

function physicalGroup(group, groupCount) { return (group + Math.floor(groupCount / 2)) % groupCount }

function rowSequence(group, stripe, groupCount) {
	const physical = physicalGroup(group, groupCount)
	const first = Math.floor(physical / WINDOW_GROUPS) * WINDOW_GROUPS
	return first * PARITY_SHARDS + stripe * Math.min(WINDOW_GROUPS, groupCount - first) + physical - first
}

function rowPosition(sequence, groupCount) {
	const first = Math.floor(sequence / (WINDOW_GROUPS * PARITY_SHARDS)) * WINDOW_GROUPS
	const count = Math.min(WINDOW_GROUPS, groupCount - first)
	const local = sequence - first * PARITY_SHARDS
	const physical = first + local % count
	return { group: (physical + groupCount - Math.floor(groupCount / 2)) % groupCount, stripe: Math.floor(local / count) }
}

function brailleByte(row, index, layout) {
	if (layout ? layout === ROW_LAYOUTS.utf16le : row.length === UTF16_ROW_BYTES) return row[index * 2 + 1] === 0x28 ? row[index * 2] : -1
	const offset = index * 3
	if (row[offset] !== 0xe2 || (row[offset + 1] & 0xfc) !== 0xa0 || (row[offset + 2] & 0xc0) !== 0x80) return -1
	return ((row[offset + 1] & 3) << 6) | (row[offset + 2] & 63)
}

function rowSymbols(row) {
	if (row.length === TAPE_ROW_CHARS) return row
	const layout = row.length === TAPE_ROW_BYTES ? ROW_LAYOUTS.utf8 : row.length === UTF16_ROW_BYTES ? ROW_LAYOUTS.utf16le : null
	if (!layout || row[layout.newlineOffset] !== TAPE_NEWLINE || layout === ROW_LAYOUTS.utf16le && row.at(-1) !== 0) return null
	const symbols = Buffer.allocUnsafe(TAPE_ROW_CHARS)
	for (let index = 0; index < symbols.length; index++) {
		const byte = brailleByte(row, index, layout)
		if (byte < 0) return null
		symbols[index] = byte
	}
	return symbols
}

function binaryRowCandidate(chunk, offset) {
	return chunk[offset + ROW_METADATA_OFFSET] >>> 4 === TAPE_FORMAT_VERSION
}

function walkPhysicalChunk(chunk, layout, base, scanEnd, visit) {
	const { bytes, newlineOffset } = layout
	if (layout === ROW_LAYOUTS.binary) {
		for (let offset = 0; offset < scanEnd;) {
			if (!binaryRowCandidate(chunk, offset)) { offset++; continue }
			const row = chunk.subarray(offset, offset + bytes)
			const meta = TapeStore._parseRowMeta(row, base + offset)
			if (meta && visit(row, meta)) return true
			offset += meta ? bytes : 1
		}
		return false
	}
	for (let newline = chunk.indexOf(TAPE_NEWLINE, newlineOffset); newline >= 0 && newline < scanEnd + newlineOffset;
		newline = chunk.indexOf(TAPE_NEWLINE, newline + 1)) {
		const offset = newline - newlineOffset
		const row = chunk.subarray(offset, offset + bytes)
		const meta = TapeStore._parseRowMeta(row, base + offset)
		if (meta && visit(row, meta)) return true
	}
	return false
}

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex') }

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
	for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
	return value
})

const crc32 = zlib.crc32 || function (value) {
	let crc = 0xffffffff
	for (const byte of value) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
	return (crc ^ 0xffffffff) >>> 0
}

const gfExp = new Uint8Array(510)
const gfLog = new Uint8Array(256)
let gfValue = 1
for (let index = 0; index < 255; index++) {
	gfExp[index] = gfValue
	gfLog[gfValue] = index
	gfValue <<= 1
	if (gfValue & 0x100) gfValue ^= 0x11d
}
for (let index = 255; index < gfExp.length; index++) gfExp[index] = gfExp[index - 255]

function gfMul(a, b) { return !a || !b ? 0 : gfExp[gfLog[a] + gfLog[b]] }
function gfDiv(a, b) {
	if (!b) throw new Error('division by zero in Reed-Solomon matrix')
	if (!a) return 0
	let exponent = gfLog[a] - gfLog[b]
	if (exponent < 0) exponent += 255
	return gfExp[exponent]
}

const parityCoefficients = Array.from({ length: PARITY_SHARDS }, function (_, parity) {
	const y = DATA_SHARDS + parity
	return Uint8Array.from({ length: DATA_SHARDS }, function (_, data) { return gfDiv(1, data ^ y) })
})
const multiplyPairTables = new Map()

function multiplyPairTable(coefficient) {
	let table = multiplyPairTables.get(coefficient)
	if (!table) {
		table = new Uint16Array(65536)
		for (let high = 0; high < 256; high++) for (let low = 0; low < 256; low++)
			table[low | high << 8] = gfMul(coefficient, low) | gfMul(coefficient, high) << 8
		multiplyPairTables.set(coefficient, table)
	}
	return table
}

function makeParity(data, shardSize) {
	const parity = Array.from({ length: PARITY_SHARDS }, function () { return Buffer.alloc(shardSize) })
	if (shardSize % 2 === 0 && data.every(source => source.byteOffset % 2 === 0) && parity.every(target => target.byteOffset % 2 === 0)) {
		const wordCount = shardSize / 2
		const sourceWords = data.map(function (source) { return new Uint16Array(source.buffer, source.byteOffset, wordCount) })
		const parityWords = parity.map(function (target) { return new Uint16Array(target.buffer, target.byteOffset, wordCount) })
		for (let parityIndex = 0; parityIndex < PARITY_SHARDS; parityIndex++) {
			const target = parityWords[parityIndex]
			const coefficients = parityCoefficients[parityIndex]
			for (let dataIndex = 0; dataIndex < DATA_SHARDS; dataIndex++) {
				const source = sourceWords[dataIndex]
				const coefficient = coefficients[dataIndex]
				if (coefficient === 1) {
					for (let word = 0; word < wordCount; word++) target[word] ^= source[word]
				} else {
					const table = multiplyPairTable(coefficient)
					for (let word = 0; word < wordCount; word++) target[word] ^= table[source[word]]
				}
			}
		}
		return parity
	}
	for (let parityIndex = 0; parityIndex < PARITY_SHARDS; parityIndex++) {
		const target = parity[parityIndex]
		const coefficients = parityCoefficients[parityIndex]
		for (let dataIndex = 0; dataIndex < DATA_SHARDS; dataIndex++) {
			const source = data[dataIndex]
			const coefficient = coefficients[dataIndex]
			const table = multiplyPairTable(coefficient)
			for (let byte = 0; byte < shardSize; byte += 2) {
				const word = source[byte] | (source[byte + 1] || 0) << 8
				const coded = table[word]
				target[byte] ^= coded & 255
				if (byte + 1 < shardSize) target[byte + 1] ^= coded >>> 8
			}
		}
	}
	return parity
}

function invertMatrix(input) {
	const size = input.length
	const rows = input.map(function (row, index) {
		const result = new Uint8Array(size * 2)
		result.set(row, 0)
		result[size + index] = 1
		return result
	})
	for (let column = 0; column < size; column++) {
		let pivot = column
		while (pivot < size && !rows[pivot][column]) pivot++
		if (pivot === size) throw new Error('Reed-Solomon erasure matrix is singular')
		if (pivot !== column) [rows[pivot], rows[column]] = [rows[column], rows[pivot]]
		const pivotValue = rows[column][column]
		for (let index = 0; index < size * 2; index++) rows[column][index] = gfDiv(rows[column][index], pivotValue)
		for (let row = 0; row < size; row++) {
			if (row === column) continue
			const factor = rows[row][column]
			if (!factor) continue
			for (let index = 0; index < size * 2; index++) rows[row][index] ^= gfMul(factor, rows[column][index])
		}
	}
	return rows.map(function (row) { return row.slice(size) })
}

function recoverShards(shards, badIndices, shardSize, parityUsed) {
	const bad = [...new Set(badIndices)].sort(function (a, b) { return a - b })
	if (bad.length > PARITY_SHARDS) throw new Error('group exceeds its 16-cell Reed-Solomon repair capacity')
	const missingData = bad.filter(function (index) { return index < DATA_SHARDS })
	if (missingData.length) {
		const goodParity = []
		for (let index = 0; index < PARITY_SHARDS && goodParity.length < missingData.length; index++)
			if (!bad.includes(DATA_SHARDS + index)) goodParity.push(index)
		parityUsed?.push(...goodParity)
		if (goodParity.length < missingData.length) throw new Error('not enough intact repair cells to reconstruct source cells')
		const matrix = goodParity.map(function (parityIndex) {
			return Uint8Array.from(missingData, function (dataIndex) { return parityCoefficients[parityIndex][dataIndex] })
		})
		const inverse = invertMatrix(matrix)
		const outputs = missingData.map(function () { return Buffer.alloc(shardSize) })
		for (let byte = 0; byte < shardSize; byte++) {
			const residuals = goodParity.map(function (parityIndex) {
				let value = shards[DATA_SHARDS + parityIndex][byte]
				const coefficients = parityCoefficients[parityIndex]
				for (let dataIndex = 0; dataIndex < DATA_SHARDS; dataIndex++)
					if (!missingData.includes(dataIndex)) value ^= gfMul(coefficients[dataIndex], shards[dataIndex][byte])
				return value
			})
			for (let missing = 0; missing < missingData.length; missing++) {
				let value = 0
				for (let equation = 0; equation < missingData.length; equation++) value ^= gfMul(inverse[missing][equation], residuals[equation])
				outputs[missing][byte] = value
			}
		}
		for (let index = 0; index < missingData.length; index++) shards[missingData[index]] = outputs[index]
	}
	const parity = makeParity(shards.slice(0, DATA_SHARDS), shardSize)
	for (let index = 0; index < PARITY_SHARDS; index++)
		if (bad.includes(DATA_SHARDS + index)) shards[DATA_SHARDS + index] = parity[index]
	return shards
}

function safeVirtualPath(value) {
	const input = String(value || '').replace(/\\/g, '/')
	if (!input || input.startsWith('/') || input.includes('\0')) throw new Error('virtual path must be relative and nonempty')
	const parts = input.split('/')
	if (parts.some(function (part) { return !part || part === '.' || part === '..' || /[\x00-\x1f]/.test(part) })) throw new Error('virtual path contains an unsafe segment')
	return parts.join('/')
}

function writeAll(fd, buffer, position) {
	let written = 0
	while (written < buffer.length) {
		const count = fs.writeSync(fd, buffer, written, buffer.length - written, position == null ? null : position + written)
		if (!count) throw new Error('short tape write')
		written += count
	}
}

function regionDigest(fd, start, end) {
	const hash = crypto.createHash('sha256')
	const buffer = Buffer.allocUnsafe(64 * 1024)
	for (let offset = start; offset < end;) {
		const count = Math.min(buffer.length, end - offset)
		if (readInto(fd, buffer, count, offset) !== count) throw new Error('maintenance region is truncated')
		hash.update(buffer.subarray(0, count))
		offset += count
	}
	return hash.digest('hex')
}

function acquireTapeLock(file) {
	const name = file + '.lock'
	let fd
	try { fd = fs.openSync(name, 'wx') }
	catch (error) {
		if (error.code !== 'EEXIST') throw error
		const guard = name + '.reap'
		const reaper = fs.openSync(guard, 'wx')
		try {
			const pid = Number(fs.readFileSync(name, 'utf8'))
			if (!Number.isInteger(pid) || pid < 1) throw error
			try { process.kill(pid, 0); throw error }
			catch (probe) { if (probe.code !== 'ESRCH') throw probe }
			fs.unlinkSync(name)
			fd = fs.openSync(name, 'wx')
		} finally {
			fs.closeSync(reaper)
			fs.unlinkSync(guard)
		}
	}
	const release = () => {
		fs.closeSync(fd)
		fs.unlinkSync(name)
	}
	try { writeAll(fd, Buffer.from(String(process.pid)), null) }
	catch (error) { release(); throw error }
	return release
}

function tapeLock(file, action) {
	const release = acquireTapeLock(file)
	try { return action() }
	finally { release() }
}

function fileWriteJournal(file) { return file + '.streaming-upload.tmp' }

function beginFileWrite(file, fd, start) {
	const journal = fileWriteJournal(file)
	const stage = journal + '-' + crypto.randomUUID() + '.tmp'
	try {
		const { dev, ino } = fs.fstatSync(fd, { bigint: true })
		const tail = regionDigest(fd, Math.max(0, start - 128), start)
		fs.writeFileSync(stage, JSON.stringify({ dev: String(dev), ino: String(ino), start, tail }), { flag: 'wx', flush: true })
		fs.renameSync(stage, journal)
	} finally { fs.rmSync(stage, { force: true }) }
}

function recoverFileWrite(file, fd, readOnly) {
	const journal = fileWriteJournal(file)
	if (!fs.existsSync(journal)) return
	if (readOnly) throw new Error('open the tape writable to finish an interrupted large upload')
	tapeLock(file, () => {
		if (!fs.existsSync(journal)) return
		const { dev, ino, start, tail } = JSON.parse(fs.readFileSync(journal, 'utf8'))
		const opened = fs.fstatSync(fd, { bigint: true })
		const current = fs.statSync(file, { bigint: true })
		if (dev !== String(opened.dev) || ino !== String(opened.ino) || opened.dev !== current.dev || opened.ino !== current.ino ||
			!Number.isSafeInteger(start) || start < 0 || BigInt(start) > opened.size ||
			tail !== regionDigest(fd, Math.max(0, start - 128), start)) throw new Error('large upload journal does not match this tape')
		fs.ftruncateSync(fd, start)
		fs.fsyncSync(fd)
		fs.unlinkSync(journal)
	})
}

function fileChunkPath(id, index) { return FILE_CHUNK_PREFIX + id + '/' + index.toString(36) }

function isFileChunk(entry) { return entry?.id === FILE_CHUNK_ID && entry.path.startsWith(FILE_CHUNK_PREFIX) }

function hiddenRecord(entry) {
	return isFileChunk(entry) || entry?.id === MAINTENANCE_ID && entry.path === MAINTENANCE_PATH
}

function checkFileRange(start, end, size) {
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > size)
		throw new Error('file byte range is out of bounds')
}

async function* fileChunks(source, chunkBytes) {
	let buffer
	let used = 0
	for await (const input of source) {
		const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
		for (let offset = 0; offset < bytes.length;) {
			buffer ??= Buffer.allocUnsafe(chunkBytes)
			const count = Math.min(bytes.length - offset, chunkBytes - used)
			bytes.copy(buffer, used, offset, offset + count)
			used += count
			offset += count
			if (used === chunkBytes) {
				yield buffer
				buffer = undefined
				used = 0
			}
		}
	}
	if (used) yield buffer.subarray(0, used)
}

function checkTapeSize(options, size) {
	const limit = options.maxTapeBytes == null ? Infinity : options.maxTapeBytes
	if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('maxTapeBytes must be a nonnegative safe integer or Infinity')
	if (size > limit) throw new Error('maxTapeBytes exceeded (limit ' + limit + ', need ' + size + ' bytes)')
}

function checkSpool(context, bytes) {
	if (context.frameOffset + bytes > (context.options.maxSourceSpoolBytes ?? Infinity)) {
		const error = new Error('replacement exceeds the maintenance source spool budget')
		error.code = 'TAPE_WORKSPACE'
		throw error
	}
}

function compressRaw(buffer, level = 6, method = 'deflate', dictionary) {
	if (!buffer.length) return { codec: 0, stored: buffer }
	let best = { codec: 0, stored: buffer }
	if (method === 'deflate' || method === 'best') {
		const compressed = zlib.deflateRawSync(buffer, { level })
		if (compressed.length < best.stored.length) best = { codec: 1, stored: compressed }
	}
	if (method === 'brotli' || method === 'best') {
		const quality = Math.max(1, Math.min(11, level))
		const compressed = zlib.brotliCompressSync(buffer, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } })
		if (compressed.length < best.stored.length) best = { codec: 2, stored: compressed }
	}
	if (dictionary && method !== 'none') {
		const compressed = zlib.deflateRawSync(buffer, { level: Math.min(9, level), dictionary })
		if (compressed.length < best.stored.length) best = { codec: 3, stored: compressed }
	}
	if (!['deflate', 'brotli', 'best', 'none'].includes(method)) throw new Error('compressionMethod must be deflate, brotli, best or none')
	return best
}

function trainDictionary(records) {
	const phrases = new Map()
	for (const [i, record] of records.entries()) {
		const data = record.value
		const text = Buffer.isBuffer(data) ? data.subarray(0, 4096).toString('utf8') : typeof data === 'string' ? data.slice(0, 4096) : ''
		if (text.includes('\ufffd')) continue
		for (const phrase of text.matchAll(/[\x20-\x7e]{4,64}/g)) {
			for (let start = 0; start + 12 <= phrase[0].length; start += 3) {
				const key = phrase[0].slice(start, start + 12)
				const prior = phrases.get(key)
				if (!prior) phrases.set(key, { count: 1, record: i })
				else if (prior.record !== i) { prior.count++; prior.record = i }
			}
		}
	}
	return Buffer.from([...phrases].filter(([, value]) => value.count >= 3).sort((a, b) => b[1].count - a[1].count).slice(0, 384).reverse().map(([key]) => key).join(''), 'ascii')
}

function dedupeBlockHash(value) {
	return crypto.createHash('sha256').update(Buffer.from([value.length])).update(value).digest('hex')
}

function pruneDedupeMap(state, currentOffset) {
	for (const [key, offset] of state.map) {
		if (currentOffset - offset <= state.maxBackrefBytes) break
		state.map.delete(key)
	}
}

function findDedupeOffset(state, key, currentOffset) {
	const offset = state.map.get(key)
	if (offset == null) return undefined
	if (currentOffset - offset > state.maxBackrefBytes) {
		state.map.delete(key)
		return undefined
	}
	return offset
}

function indexPackedBlocks(packed, frameOffset, metadataLength, state) {
	if (!state.maxEntries) return
	for (let start = 0; start < packed.length; start += DEDUPE_BLOCK_BYTES) {
		const chunk = packed.subarray(start, Math.min(start + DEDUPE_BLOCK_BYTES, packed.length))
		if (chunk.length <= 8) continue
		const offset = frameOffset + FRAME_HEADER_BYTES + metadataLength + start
		pruneDedupeMap(state, offset)
		const key = dedupeBlockHash(chunk)
		if (findDedupeOffset(state, key, offset) != null || state.map.size >= state.maxEntries) continue
		state.map.set(key, offset)
	}
}

function decodeFramePath(frame, headerBytes = FRAME_HEADER_BYTES) {
	const idLength = frame.readUInt16BE(14)
	const pathLength = frame.readUInt16BE(16)
	const start = headerBytes + idLength
	const bytes = frame.subarray(start, start + pathLength)
	if (!(frame[5] & 8)) return bytes.toString('utf8')
	return decodeHexPath(bytes)
}

function decodeHexPath(bytes, hash) {
	const hashBytes = hash === undefined ? 32 : 0
	if (bytes.length < 2 + hashBytes) throw new Error('compact path is truncated')
	const prefixLength = bytes.readUInt16BE(0)
	const start = 2 + prefixLength
	const end = start + hashBytes
	if (end > bytes.length) throw new Error('compact path prefix is invalid')
	return bytes.toString('utf8', 2, start) + (hash ?? bytes.toString('hex', start, end)) + bytes.toString('utf8', end)
}

function packHexPath(value, payload) {
	const hash = value.match(/^(.*\/)?([0-9a-f]{64})(\.[a-zA-Z0-9_-]+)?$/)
	if (!hash) return null
	const prefix = Buffer.from(hash[1] || '', 'utf8')
	const length = Buffer.alloc(2)
	length.writeUInt16BE(prefix.length)
	const payloadOffset = payload?.indexOf(hash[2], 0, 'ascii') ?? -1
	const suffix = Buffer.from(hash[3] || '', 'utf8')
	const parts = payloadOffset < 0 ? [length, prefix, Buffer.from(hash[2], 'hex'), suffix] : [length, prefix, suffix]
	return { bytes: Buffer.concat(parts), payloadOffset }
}

function encodeRecord(record, sequence, compressionLevel, compressionMethod, dedupeState = null) {
	const data = Buffer.isBuffer(record.value) ? record.value : Buffer.from(typeof record.value === 'string' ? record.value : JSON.stringify(record.value))
	if (data.length > 0xffffffff) throw new Error('file exceeds the tape format’s 32-bit record length')
	const id = Buffer.from(String(record.id == null ? record.path : record.id), 'utf8')
	const virtualPath = Buffer.from(safeVirtualPath(record.path), 'utf8')
	const contentType = Buffer.from(String(record.contentType || (Buffer.isBuffer(record.value) ? 'application/octet-stream' : typeof record.value === 'string' ? 'text/plain; charset=utf-8' : 'application/json')), 'utf8')
	if (id.length > 65535 || virtualPath.length > 65535 || contentType.length > 65535) throw new Error('record metadata field is too long')
	const idIsPath = id.equals(virtualPath)
	const typeCode = COMMON_CONTENT_TYPES.indexOf(contentType.toString('utf8')) + 1
	const storedId = idIsPath ? Buffer.alloc(0) : id
	const storedType = typeCode ? Buffer.alloc(0) : contentType
	const hashPath = dedupeState?.compactPaths === false ? null : packHexPath(virtualPath.toString('utf8'))
	const storedPath = hashPath?.bytes ?? virtualPath
	const packed = compressRaw(data, compressionLevel, compressionMethod, dedupeState?.dictionary)
	const metadataLength = storedId.length + storedPath.length + storedType.length
	let stored = packed.stored
	let usesBlockReferences = false
	let deduplicatedBlocks = 0
	let deduplicatedBytes = 0
	if (dedupeState && dedupeState.maxEntries && packed.stored.length) {
		pruneDedupeMap(dedupeState, dedupeState.frameOffset)
		if (packed.stored.length <= dedupeState.maxRecordBytes) {
			const blockCount = Math.ceil(packed.stored.length / DEDUPE_BLOCK_BYTES)
			const body = Buffer.allocUnsafe(packed.stored.length + blockCount * 2)
			const local = new Map()
			let bodyLength = 0
			for (let start = 0; start < packed.stored.length; start += DEDUPE_BLOCK_BYTES) {
				const chunk = packed.stored.subarray(start, Math.min(start + DEDUPE_BLOCK_BYTES, packed.stored.length))
				const key = chunk.length > 8 ? dedupeBlockHash(chunk) : null
				const descriptorOffset = dedupeState.frameOffset + FRAME_HEADER_BYTES + metadataLength + bodyLength
				const globalOffset = key == null ? undefined : findDedupeOffset(dedupeState, key, descriptorOffset)
				let localOffset = key == null ? undefined : local.get(key)
				if (localOffset != null && descriptorOffset - localOffset > dedupeState.maxBackrefBytes) {
					local.delete(key)
					localOffset = undefined
				}
				const previous = globalOffset ?? localOffset
				if (previous != null && chunk.length > 8) {
					body.writeUInt8(1, bodyLength)
					body.writeUInt8(chunk.length, bodyLength + 1)
					body.writeBigUInt64BE(BigInt(previous), bodyLength + 2)
					bodyLength += 10
					deduplicatedBlocks++
					deduplicatedBytes += chunk.length - 8
				} else {
					body.writeUInt8(0, bodyLength)
					body.writeUInt8(chunk.length, bodyLength + 1)
					chunk.copy(body, bodyLength + 2)
					const chunkOffset = descriptorOffset + 2
					bodyLength += chunk.length + 2
					if (key != null && globalOffset == null && localOffset == null) local.set(key, chunkOffset)
				}
			}
			if (bodyLength < packed.stored.length) {
				stored = body.subarray(0, bodyLength)
				usesBlockReferences = true
				for (const [key, offset] of local) {
					if (dedupeState.map.size >= dedupeState.maxEntries) break
					dedupeState.map.set(key, offset)
				}
			} else {
				indexPackedBlocks(packed.stored, dedupeState.frameOffset, metadataLength, dedupeState)
				deduplicatedBlocks = 0
				deduplicatedBytes = 0
			}
		} else {
			dedupeState.skippedLargeRecords++
			indexPackedBlocks(packed.stored, dedupeState.frameOffset, metadataLength, dedupeState)
		}
	}
	const header = Buffer.alloc(FRAME_HEADER_BYTES)
	FRAME_MAGIC.copy(header, 0)
	header.writeUInt8(FRAME_FORMAT_VERSION, 4)
	header.writeUInt8(packed.codec | (usesBlockReferences ? FRAME_BLOCK_REFERENCES : 0) | (idIsPath ? 0x40 : 0) | (typeCode << 4) | (hashPath ? 8 : 0) | (record.kind && record.kind !== 'record' ? 4 : 0), 5)
	header.writeBigUInt64BE(BigInt(sequence), 6)
	header.writeUInt16BE(storedId.length, 14)
	header.writeUInt16BE(storedPath.length, 16)
	header.writeUInt16BE(storedType.length, 18)
	header.writeUInt32BE(data.length, 20)
	header.writeUInt32BE(stored.length, 24)
	crypto.createHash('sha256').update(data).digest().copy(header, 28, 0, 16)
	const frame = Buffer.concat([header, storedId, storedPath, storedType, stored])
	return { frame, data, id: id.toString('utf8'), path: virtualPath.toString('utf8'), contentType: contentType.toString('utf8'), sequence: Number(sequence), rawLength: data.length,
		blocksSeen: Math.ceil(packed.stored.length / DEDUPE_BLOCK_BYTES), deduplicatedBlocks, deduplicatedBytes }
}

function decodeRecord(frame, manifestItem, readBlock, cacheBlock, dictionary, headerBytes = FRAME_HEADER_BYTES, readPayload) {
	const reference = frame.subarray(0, 4).equals(PAYLOAD_REFERENCE_MAGIC)
	if (frame.length < headerBytes || (!reference && !frame.subarray(0, 4).equals(FRAME_MAGIC))) throw new Error('record frame magic is damaged')
	if (frame.readUInt8(4) !== FRAME_FORMAT_VERSION) throw new Error('unsupported record frame version')
	const frameMode = frame.readUInt8(5)
	const usesBlockReferences = Boolean(frameMode & FRAME_BLOCK_REFERENCES)
	const codec = frameMode & 3
	const idIsPath = Boolean(frameMode & 0x40)
	const typeCode = (frameMode >> 4) & 3
	if (codec === 3 && !dictionary) throw new Error('record compression dictionary is missing')
	const sequence = Number(frame.readBigUInt64BE(6))
	const idLength = frame.readUInt16BE(14)
	const pathLength = frame.readUInt16BE(16)
	const contentTypeLength = frame.readUInt16BE(18)
	const rawLength = frame.readUInt32BE(20)
	const storedLength = frame.readUInt32BE(24)
	const expectedPayloadHash = frame.subarray(PAGE_RECORD_HEADER_BYTES, headerBytes).toString('hex')
	const bodyStart = headerBytes + idLength + pathLength + contentTypeLength
	if (bodyStart + storedLength !== frame.length) throw new Error('record frame length is inconsistent')
	const virtualPath = decodeFramePath(frame, headerBytes)
	if ((idIsPath && idLength) || (typeCode && contentTypeLength)) throw new Error('record metadata flags are inconsistent')
	const id = idIsPath ? virtualPath : frame.toString('utf8', headerBytes, headerBytes + idLength)
	const contentType = typeCode ? COMMON_CONTENT_TYPES[typeCode - 1] : frame.toString('utf8', headerBytes + idLength + pathLength, bodyStart)
	let stored = frame.subarray(bodyStart)
	if (reference) {
		if (codec || usesBlockReferences || frameMode & 4 || !readPayload || headerBytes !== FRAME_HEADER_BYTES) throw new Error('invalid payload reference')
		const reader = pageReader(stored)
		const offset = reader.number()
		const length = reader.number()
		const pageOffset = reader.number() - 1
		if (length < FRAME_HEADER_BYTES || offset + length > manifestItem.frameOffset) throw new Error('payload reference points outside preceding frames')
		const target = readPayload(offset, length, pageOffset)
		if (reader.offset() === stored.length) stored = target
		else {
			const prefix = reader.number()
			const suffix = reader.number()
			const middle = reader.bytes(stored.length - reader.offset())
			if (!prefix && !suffix || prefix + suffix > target.length || prefix + suffix + middle.length !== rawLength) throw new Error('invalid payload delta bounds')
			stored = Buffer.concat([target.subarray(0, prefix), middle, target.subarray(target.length - suffix)])
		}
	}
	if (usesBlockReferences) {
		const chunks = []
		let cursor = bodyStart
		let packedLength = 0
		const frameOffset = manifestItem && Number.isSafeInteger(manifestItem.frameOffset) ? manifestItem.frameOffset : 0
		while (cursor < frame.length) {
			if (cursor + 2 > frame.length) throw new Error('deduplicated record block header is truncated')
			const kind = frame.readUInt8(cursor++)
			const length = frame.readUInt8(cursor++)
			if (!length || length > DEDUPE_BLOCK_BYTES) throw new Error('deduplicated record block length is invalid')
			let chunk
			if (kind === 0) {
				if (cursor + length > frame.length) throw new Error('deduplicated inline record block is truncated')
				chunk = frame.subarray(cursor, cursor + length)
				if (cacheBlock) cacheBlock(frameOffset + cursor, chunk)
				cursor += length
			} else if (kind === 1) {
				if (cursor + 8 > frame.length) throw new Error('deduplicated record block reference is truncated')
				const reference = Number(frame.readBigUInt64BE(cursor))
				if (!Number.isSafeInteger(reference) || reference < 0 || reference + length > frameOffset + cursor - 2) throw new Error('deduplicated record block reference is invalid')
				if (typeof readBlock !== 'function') throw new Error('deduplicated record block reader is unavailable')
				chunk = readBlock(reference, length)
				if (chunk.length !== length) throw new Error('deduplicated record block length mismatch')
				cursor += 8
			} else throw new Error('deduplicated record block kind is invalid')
			chunks.push(chunk)
			packedLength += chunk.length
			if (packedLength > rawLength) throw new Error('deduplicated record payload exceeds its raw length')
		}
		stored = Buffer.concat(chunks, packedLength)
	} else if (!reference && cacheBlock) {
		const frameOffset = manifestItem && Number.isSafeInteger(manifestItem.frameOffset) ? manifestItem.frameOffset : 0
		for (let start = 0; start < stored.length; start += DEDUPE_BLOCK_BYTES)
			cacheBlock(frameOffset + bodyStart + start, stored.subarray(start, Math.min(start + DEDUPE_BLOCK_BYTES, stored.length)))
	}
	const maxOutputLength = Math.max(rawLength, 1)
	const data = codec === 2 ? zlib.brotliDecompressSync(stored, { maxOutputLength })
		: codec ? zlib.inflateRawSync(stored, { maxOutputLength, dictionary: codec === 3 ? dictionary : undefined }) : Buffer.from(stored)
	const payloadSha256 = sha256(data)
	if (data.length !== rawLength || !payloadSha256.startsWith(expectedPayloadHash)) throw new Error('record payload checksum failed')
	if (manifestItem && ((manifestItem.id != null && manifestItem.id !== id) || (manifestItem.path != null && manifestItem.path !== virtualPath) || (manifestItem.sequence != null && manifestItem.sequence !== sequence))) throw new Error('record metadata disagrees with tape index')
	const kind = frameMode & 4 ? (data.length === 1 && data[0] === 68 ? 'directory' : data.length === 0 ? 'tombstone' : null) : 'record'
	if (!kind) throw new Error('invalid directory or deletion frame')
	return { id, path: virtualPath, contentType, sequence, data, rawLength, payloadSha256, kind }
}

function frameLengthFromHeader(header, headerBytes = FRAME_HEADER_BYTES) {
	const magic = header.subarray(0, 4)
	if (magic.equals(DIRECTORY_PAGE_MAGIC)) return FRAME_HEADER_BYTES + header.readUIntBE(8, 3)
	if (!magic.equals(FRAME_MAGIC) && !magic.equals(PAYLOAD_REFERENCE_MAGIC) && !magic.equals(DICTIONARY_MAGIC) && !magic.equals(PAGE_MAGIC)) throw new Error('record frame header is damaged')
	if (header.readUInt8(4) !== FRAME_FORMAT_VERSION) throw new Error('unsupported record frame version')
	return headerBytes + header.readUInt16BE(14) + header.readUInt16BE(16) + header.readUInt16BE(18) + header.readUInt32BE(24)
}

function textPageBytes(item) {
	if (item.kind && item.kind !== 'record') return 0
	const value = item.value
	if (typeof value === 'string') {
		const bytes = Buffer.byteLength(value)
		return bytes <= 4096 ? bytes : 0
	}
	if (!Buffer.isBuffer(value) || value.length > 4096 || !isUtf8(value)) return 0
	for (const byte of value) if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) return 0
	return value.length
}

function packQuotedHex(raw) {
	const matches = [...raw.toString('latin1').matchAll(/"([a-f0-9]{32,})"/g)].filter(match => match[1].length % 2 === 0)
	if (!matches.length) return null
	const table = Buffer.allocUnsafe(2 + matches.length * 4)
	table.writeUInt16BE(matches.length, 0)
	const parts = [table]
	let consumed = 0
	let packedOffset = 0
	for (const [i, match] of matches.entries()) {
		const start = match.index + 1
		const literal = raw.subarray(consumed, start)
		const compact = Buffer.from(match[1], 'hex')
		packedOffset += literal.length
		table.writeUInt16BE(packedOffset, 2 + i * 4)
		table.writeUInt16BE(compact.length, 4 + i * 4)
		parts.push(literal, compact)
		packedOffset += compact.length
		consumed = start + match[1].length
	}
	parts.push(raw.subarray(consumed))
	return Buffer.concat(parts)
}

function unpackQuotedHex(packed, length) {
	if (packed.length < 2) throw new Error('packed hex table is missing')
	const count = packed.readUInt16BE(0)
	const start = 2 + count * 4
	if (!count || start >= packed.length) throw new Error('packed hex table is invalid')
	const body = packed.subarray(start)
	const raw = Buffer.allocUnsafe(length)
	let read = 0
	let written = 0
	for (let i = 0; i < count; i++) {
		const offset = packed.readUInt16BE(2 + i * 4)
		const bytes = packed.readUInt16BE(4 + i * 4)
		const unchanged = offset - read
		if (!bytes || unchanged < 0 || offset + bytes > body.length || written + unchanged + bytes * 2 > length) throw new Error('packed hex range is invalid')
		body.copy(raw, written, read, offset)
		written += unchanged
		const hex = body.toString('hex', offset, offset + bytes)
		written += raw.write(hex, written, bytes * 2, 'ascii')
		read = offset + bytes
	}
	if (written + body.length - read !== length) throw new Error('packed hex output length is inconsistent')
	body.copy(raw, written, read)
	return raw
}

function varUInt(value) {
	const bytes = []
	while (value >= 128) {
		bytes.push(value % 128 | 128)
		value = Math.floor(value / 128)
	}
	bytes.push(value)
	return Buffer.from(bytes)
}

function pageReader(data) {
	let position = 0
	function number() {
		let result = 0
		for (let scale = 1; scale <= 2 ** 49 && position < data.length; scale *= 128) {
			const byte = data[position++]
			result += (byte & 127) * scale
			if (byte < 128 && Number.isSafeInteger(result)) return result
		}
		throw new Error('invalid page directory integer')
	}
	function bytes(length) {
		if (length > data.length - position) throw new Error('page directory extends past its payload')
		const value = data.subarray(position, position + length)
		position += length
		return value
	}
	return { number, bytes, string: () => bytes(number()).toString('utf8'), offset: () => position }
}

function pagePathRun(records) {
	const match = /^(.*?)(\d{1,15})(\.[A-Za-z0-9_.-]+)$/.exec(records[0].path)
	if (!match) return null
	const [, prefix, digits, suffix] = match
	const first = Number(digits)
	const width = digits.length
	if (first + records.length > 10 ** width) return null
	return records.every((record, i) => record.path === prefix + String(first + i).padStart(width, '0') + suffix) ? { prefix, suffix, first, width } : null
}

function buildPageDirectory(records, compactPaths, pathReferences) {
	const directory = []
	const number = value => directory.push(varUInt(value))
	const literal = value => {
		const data = typeof value === 'string' ? Buffer.from(value) : value
		number(data.length)
		directory.push(data)
	}
	const media = type => {
		const code = COMMON_CONTENT_TYPES.indexOf(type) + 1
		number(code)
		if (!code) literal(type)
	}
	const first = records[0]
	const run = pagePathRun(records)
	number(records.length)
	number(first.sequence)
	media(first.contentType)
	number(run ? 1 : 0)
	if (run) {
		literal(run.prefix)
		literal(run.suffix)
		number(run.first)
		number(run.width)
	}
	let sequence = first.sequence
	let previous = Buffer.alloc(0)
	let references = 0
	for (const record of records) {
		const compactPath = !run && compactPaths && packHexPath(record.path, pathReferences ? record.data : undefined)
		const reference = compactPath?.payloadOffset >= 0
		const hasId = record.id !== record.path
		const otherType = record.contentType !== first.contentType
		const override = record.sequence !== sequence
		number((hasId ? 1 : 0) | (otherType ? 2 : 0) | (override ? 4 : 0) | (compactPath ? 8 : 0) | (reference ? 16 : 0))
		if (!run) {
			const path = compactPath?.bytes ?? Buffer.from(record.path)
			let prefix = 0
			while (prefix < path.length && prefix < previous.length && path[prefix] === previous[prefix]) prefix++
			number(prefix)
			literal(path.subarray(prefix))
			previous = path
		}
		if (hasId) literal(record.id)
		if (otherType) media(record.contentType)
		if (override) number(record.sequence)
		number(record.data.length)
		if (reference) {
			number(compactPath.payloadOffset)
			references++
		}
		sequence = record.sequence + 1
	}
	return { directory: Buffer.concat(directory), references }
}

function openPageDirectory(raw) {
	const reader = pageReader(raw)
	const count = reader.number()
	if (count < 2 || count >= 128) throw new Error('invalid page directory count')
	let sequence = reader.number()
	const media = () => {
		const code = reader.number()
		if (code > COMMON_CONTENT_TYPES.length) throw new Error('invalid page content type')
		return code ? COMMON_CONTENT_TYPES[code - 1] : reader.string()
	}
	const defaultType = media()
	const pathMode = reader.number()
	if (pathMode > 1) throw new Error('invalid page path mode')
	const run = pathMode ? { prefix: reader.string(), suffix: reader.string(), first: reader.number(), width: reader.number() } : null
	if (run && (run.width < 1 || run.width > 15 || run.first + count > 10 ** run.width)) throw new Error('invalid page path run')
	const records = []
	let previous = Buffer.alloc(0)
	for (let i = 0; i < count; i++) {
		const flags = reader.number()
		if (flags > 31 || (run && flags & 8) || (flags & 16 && !(flags & 8))) throw new Error('invalid page record flags')
		const reference = Boolean(flags & 16)
		let path
		if (run) path = run.prefix + String(run.first + i).padStart(run.width, '0') + run.suffix
		else {
			const prefix = reader.number()
			if (prefix > previous.length) throw new Error('invalid page path prefix')
			previous = Buffer.concat([previous.subarray(0, prefix), reader.bytes(reader.number())])
			if (!reference) path = flags & 8 ? decodeHexPath(previous) : previous.toString('utf8')
		}
		const id = flags & 1 ? reader.string() : path
		const contentType = flags & 2 ? media() : defaultType
		if (flags & 4) sequence = reader.number()
		const rawLength = reader.number()
		if (rawLength < 1 || rawLength > 4096 || !Number.isSafeInteger(sequence)) throw new Error('invalid page record length or sequence')
		const record = { path, id, contentType, sequence: sequence++, rawLength, kind: 'record' }
		if (reference) {
			const at = reader.number()
			if (at + 64 > rawLength) throw new Error('page path reference exceeds its record')
			record.pathReference = { bytes: previous, at }
		}
		records.push(record)
	}
	let offset = reader.offset()
	const directoryBytes = offset
	const byOffset = new Map()
	for (const record of records) {
		if (offset + record.rawLength > raw.length) throw new Error('page record extends beyond its payload')
		record.offset = offset
		record.view = raw.subarray(offset, offset + record.rawLength)
		if (record.pathReference) {
			const { bytes, at } = record.pathReference
			const hash = record.view.toString('latin1', at, at + 64)
			if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('page path reference is invalid')
			record.path = decodeHexPath(bytes, hash)
			record.id ??= record.path
		}
		byOffset.set(offset, record)
		offset += record.rawLength
	}
	if (offset !== raw.length) throw new Error('extra bytes after page payloads')
	return { records, byOffset, directoryBytes }
}

function packJsonColumns(directory, records, rawLength) {
	if (records.length < 4 || records.some(record => record.data[0] !== 123)) return null
	const items = []
	let keys
	for (const { data } of records) {
		const text = data.toString('utf8')
		let item
		try { item = JSON.parse(text) } catch { return null }
		if (!item || Array.isArray(item) || JSON.stringify(item) !== text) return null
		const current = Object.keys(item)
		if (!keys) {
			if (!current.length || current.length > 64) return null
			keys = current
		} else if (current.length !== keys.length || current.some((key, i) => key !== keys[i])) return null
		items.push(item)
	}
	const binary = []
	const columns = keys.map(key => {
		const values = items.map(item => item[key])
		const first = values[0]
		const firstLiteral = JSON.stringify(first)
		if (values.every(item => item === first || (item && typeof item === 'object' && JSON.stringify(item) === firstLiteral))) return [1, first]
		if (values.every(Number.isSafeInteger)) {
			const step = values[1] - first
			if (Number.isSafeInteger(step) && values.every((value, i) => value === first + i * step)) return [2, first, step]
		}
		if (values.every(value => typeof value === 'string' && value.length >= 32 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value))) {
			const lengths = values.map(value => value.length / 2)
			for (const value of values) binary.push(Buffer.from(value, 'hex'))
			return [3, lengths]
		}
		return [0, values]
	})
	const schema = Buffer.from(JSON.stringify([keys, columns]))
	const length = 4 + directory.length + schema.length + binary.reduce((sum, item) => sum + item.length, 0)
	if (length >= rawLength || schema.length > 65535 || directory.length > 65535) return null
	const header = Buffer.alloc(4)
	header.writeUInt16BE(directory.length, 0)
	header.writeUInt16BE(schema.length, 2)
	return Buffer.concat([header, directory, schema, ...binary], length)
}

function unpackJsonColumns(packed, length) {
	if (packed.length < 5) throw new Error('invalid JSON column header')
	const dirBytes = packed.readUInt16BE(0)
	const schemaBytes = packed.readUInt16BE(2)
	const end = 4 + dirBytes + schemaBytes
	const count = packed[4]
	if (!dirBytes || !schemaBytes || dirBytes > length || end > packed.length || count < 4 || count >= 128) throw new Error('invalid JSON column bounds')
	const [keys, columns] = JSON.parse(packed.toString('utf8', 4 + dirBytes, end))
	if (!Array.isArray(keys) || !Array.isArray(columns) || !keys.length || keys.length > 64 || keys.length !== columns.length ||
		keys.some(key => typeof key !== 'string') || new Set(keys).size !== keys.length) throw new Error('invalid JSON column schema')
	let cursor = end
	const rows = Array(count).fill('{')
	for (const [i, column] of columns.entries()) {
		if (!Array.isArray(column) || !Number.isInteger(column[0])) throw new Error('invalid JSON column')
		const [kind, a, b] = column
		let values
		if (kind === 0 && Array.isArray(a) && a.length === count) values = a.map(value => JSON.stringify(value))
		else if (kind === 1 && column.length === 2) values = Array(count).fill(JSON.stringify(a))
		else if (kind === 2 && Number.isSafeInteger(a) && Number.isSafeInteger(b)) {
			values = Array.from({ length: count }, (_, j) => a + j * b)
			if (values.some(value => !Number.isSafeInteger(value))) throw new Error('invalid JSON numeric run')
		} else if (kind === 3 && Array.isArray(a) && a.length === count) {
			values = a.map(bytes => {
				if (!Number.isInteger(bytes) || bytes < 16 || cursor + bytes > packed.length) throw new Error('invalid JSON hex column')
				const value = packed.toString('hex', cursor, cursor + bytes)
				cursor += bytes
				return '"' + value + '"'
			})
		} else throw new Error('invalid JSON column encoding')
		const key = (i ? ',' : '') + JSON.stringify(keys[i]) + ':'
		for (let j = 0; j < count; j++) rows[j] += key + values[j]
	}
	const raw = Buffer.allocUnsafe(length)
	packed.copy(raw, 0, 4, 4 + dirBytes)
	let written = dirBytes
	for (const row of rows) {
		const record = Buffer.from(row + '}')
		if (record.length > length - written) throw new Error('JSON columns exceed page length')
		record.copy(raw, written)
		written += record.length
	}
	if (written !== length || cursor !== packed.length) throw new Error('JSON column lengths do not match page')
	return raw
}

function decodeDirectoryPage(frame) {
	if (frameLengthFromHeader(frame) !== frame.length) throw new Error('invalid directory page length')
	const mode = frame[4]
	const codec = mode & 3
	const length = frame.readUIntBE(5, 3)
	if (frame[11] || (mode & ~43) || (codec !== 1 && codec !== 2) || !length || length > MAX_PAGE_BYTES ||
		(mode & PAGE_BINARY_HEX && mode & PAGE_JSON_COLUMNS)) throw new Error('invalid directory page dimensions')
	const payload = frame.subarray(FRAME_HEADER_BYTES)
	const options = { maxOutputLength: length }
	const inflated = codec === 1 ? zlib.inflateRawSync(payload, options) : zlib.brotliDecompressSync(payload, options)
	const raw = mode & PAGE_BINARY_HEX ? unpackQuotedHex(inflated, length) : mode & PAGE_JSON_COLUMNS ? unpackJsonColumns(inflated, length) : inflated
	if (raw.length !== length || !crypto.createHash('sha256').update(raw).digest().equals(frame.subarray(12, 44))) throw new Error('directory page checksum failed')
	return { raw, ...openPageDirectory(raw) }
}

function decodePage(frame) {
	if (frame.subarray(0, 4).equals(DIRECTORY_PAGE_MAGIC)) return decodeDirectoryPage(frame)
	if (!frame.subarray(0, 4).equals(PAGE_MAGIC) || frame[4] !== FRAME_FORMAT_VERSION || frameLengthFromHeader(frame) !== frame.length) throw new Error('invalid packed page')
	const length = frame.readUInt32BE(20)
	const mode = frame[5]
	const codec = mode & 3
	if (!length || length > MAX_PAGE_BYTES || mode & ~31 || (codec !== 1 && codec !== 2)) throw new Error('invalid packed page dimensions')
	const fullDigest = Boolean(mode & PAGE_FULL_DIGEST)
	if (fullDigest && frame.length <= FRAME_HEADER_BYTES + 16) throw new Error('packed page digest is truncated')
	const payload = frame.subarray(FRAME_HEADER_BYTES + (fullDigest ? 16 : 0))
	const options = { maxOutputLength: length }
	const inflated = codec === 1 ? zlib.inflateRawSync(payload, options) : zlib.brotliDecompressSync(payload, options)
	const raw = mode & PAGE_BINARY_HEX ? unpackQuotedHex(inflated, length) : inflated
	const digest = crypto.createHash('sha256').update(raw).digest()
	if (raw.length !== length || !digest.subarray(0, 16).equals(frame.subarray(28, 44)) ||
		(fullDigest && !digest.subarray(16).equals(frame.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + 16)))) throw new Error('packed page checksum failed')
	return { raw, headerBytes: mode & PAGE_COMPACT_RECORDS ? PAGE_RECORD_HEADER_BYTES : FRAME_HEADER_BYTES }
}

function pagePayload(page, offset) {
	if (page.byOffset) {
		const record = page.byOffset.get(offset)
		if (!record) throw new Error('payload reference does not point to a page record')
		return record.view
	}
	const { raw, headerBytes } = page
	if (offset + headerBytes > raw.length) throw new Error('payload reference points beyond the page')
	const length = frameLengthFromHeader(raw.subarray(offset, offset + headerBytes), headerBytes)
	if (offset + length > raw.length) throw new Error('referenced page record is truncated')
	return decodeRecord(raw.subarray(offset, offset + length), undefined, undefined, undefined, undefined, headerBytes).data
}

const INDEX_KIND = ['record', 'directory', 'tombstone']

function encodeImplicitIndex(entries) {
	let output = Buffer.allocUnsafe(4096)
	let used = 0
	function reserve(count) {
		if (used + count <= output.length) return
		const next = Buffer.allocUnsafe(Math.max(used + count, output.length * 2))
		output.copy(next, 0, 0, used)
		output = next
	}
	function number(value) {
		reserve(8)
		while (value >= 128) {
			output[used++] = value % 128 | 128
			value = Math.floor(value / 128)
		}
		output[used++] = value
	}
	function bytes(value) {
		reserve(value.length)
		value.copy(output, used)
		used += value.length
	}
	number(entries.length)
	let previous = null
	let previousPath = Buffer.alloc(0)
	for (const entry of entries) {
		const { id, path, kind, sequence, frameOffset, frameLength, pageOffset, pageLength } = entry
		if (!Number.isSafeInteger(sequence) || sequence < 0) return null
		const encodedPath = Buffer.from(path, 'utf8')
		let common = 0
		while (common < previousPath.length && common < encodedPath.length && previousPath[common] === encodedPath[common]) common++
		const hasPage = pageOffset !== undefined
		const samePage = hasPage && previous?.pageOffset !== undefined && previous.frameOffset === frameOffset &&
			previous.frameLength === frameLength && previous.pageOffset + previous.pageLength === pageOffset
		const nextFrame = !samePage && frameOffset === (previous ? previous.frameOffset + previous.frameLength : 0)
		const nextSequence = sequence === (previous ? previous.sequence + 1 : 0)
		const explicitId = id !== (kind === 'directory' ? path.slice(0, -1) : path)
		const flags = (nextSequence ? 1 : 0) | (samePage ? 2 : 0) | (nextFrame ? 4 : 0) | (explicitId ? 8 : 0) |
			(hasPage ? 16 : 0) | INDEX_KIND.indexOf(kind) << 5
		number(flags)
		number(common)
		number(encodedPath.length - common)
		bytes(encodedPath.subarray(common))
		if (explicitId) {
			const encodedId = Buffer.from(id, 'utf8')
			number(encodedId.length)
			bytes(encodedId)
		}
		if (!nextSequence) number(sequence)
		if (!samePage) {
			if (!nextFrame) number(frameOffset)
			number(frameLength)
		}
		if (hasPage) {
			if (!samePage) number(pageOffset)
			number(pageLength)
		}
		previous = entry
		previousPath = encodedPath
	}
	return output.subarray(0, used)
}

function decodeImplicitIndex(data) {
	let offset = 0
	function number() {
		let value = 0
		for (let place = 1; place <= 2 ** 49 && offset < data.length; place *= 128) {
			const byte = data[offset++]
			value += (byte & 127) * place
			if (byte < 128 && Number.isSafeInteger(value)) return value
		}
		throw new Error('invalid implicit index integer')
	}
	function bytes(length) {
		if (length > data.length - offset) throw new Error('truncated implicit index')
		const value = data.subarray(offset, offset + length)
		offset += length
		return value
	}
	const count = number()
	if (count > data.length - offset) throw new Error('invalid implicit index count')
	const entries = []
	let previousPath = Buffer.alloc(0)
	for (let i = 0; i < count; i++) {
		const previous = entries.at(-1)
		const flags = number()
		const common = number()
		const suffix = number()
		const kind = INDEX_KIND[flags >> 5]
		const samePage = Boolean(flags & 2)
		if (flags > 95 || !kind || common > previousPath.length || common + suffix > 65536 ||
			(samePage && (!(flags & 16) || previous?.pageOffset === undefined))) throw new Error('invalid implicit index row')
		const encodedPath = Buffer.concat([previousPath.subarray(0, common), bytes(suffix)])
		const path = encodedPath.toString('utf8')
		const id = flags & 8 ? bytes(number()).toString('utf8') : kind === 'directory' ? path.slice(0, -1) : path
		const sequence = flags & 1 ? (previous ? previous.sequence + 1 : 0) : number()
		const frameOffset = samePage ? previous.frameOffset : flags & 4 ? (previous ? previous.frameOffset + previous.frameLength : 0) : number()
		const frameLength = samePage ? previous.frameLength : number()
		const pageOffset = flags & 16 ? (samePage ? previous.pageOffset + previous.pageLength : number()) : undefined
		const pageLength = flags & 16 ? number() : undefined
		entries.push({ path, id, kind, sequence, frameOffset, frameLength, pageOffset, pageLength })
		previousPath = encodedPath
	}
	if (offset !== data.length) throw new Error('unexpected bytes after implicit index')
	return entries
}

function readInto(fd, buffer, length, position) {
	let received = 0
	while (received < length) {
		const count = fs.readSync(fd, buffer, received, length - received, position + received)
		if (!count) break
		received += count
	}
	return received
}

function repairGroup(group, shards, bad, report, parityUsed) {
	report.damaged_cells += bad.length
	if (bad.length > PARITY_SHARDS) {
		report.unrecoverable_groups++
		report.error ??= 'group ' + group + ' has ' + bad.length + ' invalid cells and exceeds its 16-cell Reed-Solomon repair capacity'
		return false
	}
	recoverShards(shards, bad, TAPE_SYMBOL_BYTES, parityUsed)
	report.repaired_groups++
	return true
}

function unreadableGroup(message) {
	const error = new Error(message)
	error.code = 'TAPE_GROUP'
	return error
}

function repairStatus(audit) {
	return { missing_rows: audit.missing_rows, remaining_damaged_rows: audit.damaged_rows, remaining_damaged_cells: audit.damaged_cells,
		unrecoverable_groups: audit.unrecoverable_groups, unreadable_records: audit.unreadable_records ?? 0,
		first_affected_row: audit.first_affected_row, verified: audit.repairable,
		recovery_required: !audit.repairable || audit.affected_rows > 0 || audit.geometry_issues > 0 }
}

class TapeStore {
	constructor(filePath, fd, options = {}) {
		this.filePath = path.resolve(filePath)
		this.fd = fd
		this.options = options
		this.rowLayout = ROW_LAYOUTS.binary
		this.readOnly = options.readOnly === true
		this.closed = false
		this.pending = new Map()
		this.rows = null
		this.segments = null
		this.groupCache = new Map()
		this.pageCache = new Map()
		this.pageCacheLimit = PAGE_CACHE_LIMIT
		this.windows = new Map()
		this.windowCacheCount = Math.max(1, Math.min(64, Math.floor(Number(options.windowCacheCount) || 8)))
		this.dictionary = null
		this.rebuiltRecoveryIndex = false
		this.start = undefined
		this.end = undefined
		this.info = null
		this.indexEntries = []
		this.index = { find: (_, key) => this._find(key) }
		this.rootOffset = 0
		this.generation = 0n
		this.nextSequence = 0
		this.formatVersion = TAPE_FORMAT_VERSION
		this.blockCache = new Map()
		this.blockCacheBytes = Math.max(0, Number(options.blockCacheBytes == null ? 16 * 1024 * 1024 : options.blockCacheBytes) || 0)
		this.blockCacheUsed = 0

		this.stats = { rows: 0, damaged_cells: 0, repaired_groups: 0, parity_bytes_written: 0 }
	}

	static _makeMeta(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, thirdCell, redundant = true, journal = false) {
		const meta = Buffer.alloc(ROW_METADATA_BYTES)
		meta[0] = TAPE_FORMAT_VERSION << 4 | rowPosition
		meta.writeUInt16BE(archiveId, 1)
		meta.writeUInt32BE(group + (redundant ? 0 : NO_PARITY_FLAG) + (journal ? JOURNAL_FLAG : 0), 3)
		meta.writeUIntBE(sourceLength, 7, 5)
		meta.writeUInt32BE(sourceLength - indexOffset, 12)
		meta.writeUInt32BE(crc32(firstData), 16)
		meta.writeUInt32BE(crc32(secondData), 20)
		meta.writeUInt32BE(crc32(thirdCell), 24)
		meta.writeUInt32BE(crc32(meta.subarray(0, 28)), 28)
		return meta
	}

	static _parseRowMeta(row, fileOffset = 0) {
		let metadata
		if (row.length === TAPE_ROW_CHARS) metadata = row.subarray(ROW_METADATA_OFFSET)
		else {
			if (row.length === TAPE_ROW_BYTES ? row[TAPE_ROW_BYTES - 1] !== TAPE_NEWLINE :
				row.length !== UTF16_ROW_BYTES || row.readUInt16LE(UTF16_ROW_BYTES - 2) !== TAPE_NEWLINE) return null
			metadata = Buffer.allocUnsafe(ROW_METADATA_BYTES)
			for (let index = 0; index < metadata.length; index++) {
				const value = brailleByte(row, ROW_METADATA_OFFSET + index)
				if (value < 0) return null
				metadata[index] = value
			}
		}
		if (metadata[0] >>> 4 !== TAPE_FORMAT_VERSION || crc32(metadata.subarray(0, 28)) !== metadata.readUInt32BE(28)) return null
		const archiveId = metadata.readUInt16BE(1)
		const groupMarker = metadata.readUInt32BE(3)
		const redundant = groupMarker < NO_PARITY_FLAG
		const group = groupMarker & (JOURNAL_FLAG - 1)
		const journal = Boolean(groupMarker & JOURNAL_FLAG)
		const rowDataBytes = redundant ? ROW_DATA_BYTES : NO_PARITY_ROW_BYTES
		const groupBytes = redundant ? GROUP_BYTES : NO_PARITY_ROW_BYTES * PARITY_SHARDS
		const rowPosition = metadata[0] & 15
		const sourceLength = metadata.readUIntBE(7, 5)
		const groupCount = Math.ceil(sourceLength / groupBytes)
		const indexLength = metadata.readUInt32BE(12)
		const indexOffset = sourceLength - indexLength
		if (group >= groupCount || indexLength < 44 || indexOffset < 0) return null
		return {
			archiveId, group, rowPosition, groupCount, sourceLength, indexOffset, redundant, journal, rowDataBytes, groupBytes,
			rowSequence: rowSequence(group, rowPosition, groupCount),
			cellHashes: [metadata.readUInt32BE(16), metadata.readUInt32BE(20), metadata.readUInt32BE(24)],
			fileOffset,
		}
	}

	static _decodeCell(row, characterOffset, expectedHash) {
		if (row.length === TAPE_ROW_CHARS) {
			const cell = row.subarray(characterOffset, characterOffset + TAPE_SYMBOL_BYTES)
			return crc32(cell) === expectedHash ? Buffer.from(cell) : null
		}
		const output = Buffer.allocUnsafe(TAPE_SYMBOL_BYTES)
		for (let index = 0; index < TAPE_SYMBOL_BYTES; index++) {
			const value = brailleByte(row, characterOffset + index)
			if (value < 0) return null
			output[index] = value
		}
		return crc32(output) === expectedHash ? output : null
	}

	static _parseRow(row, fileOffset = 0, checkParity = true) {
		const meta = TapeStore._parseRowMeta(row, fileOffset)
		if (!meta) return null
		meta.data = [
			TapeStore._decodeCell(row, 0, meta.cellHashes[0]),
			TapeStore._decodeCell(row, TAPE_SYMBOL_BYTES, meta.cellHashes[1]),
		]
		if (!meta.redundant || checkParity) meta.thirdCell = TapeStore._decodeCell(row, 2 * TAPE_SYMBOL_BYTES, meta.cellHashes[2])
		return meta
	}

	static _rowBuffer(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, thirdCell, redundant, layout, journal) {
		const metadata = TapeStore._makeMeta(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, thirdCell, redundant, journal)
		const row = Buffer.allocUnsafe(layout.bytes)
		layout.write(row, [firstData, secondData, thirdCell, metadata])
		return row
	}

	static _beginWriter(filePath, options) {
		const absolute = path.resolve(filePath)
		if (fs.existsSync(absolute)) throw new Error('tape output already exists; choose another path')
		fs.mkdirSync(path.dirname(absolute), { recursive: true })
		const sourceSpool = absolute + '.source-spool-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.tmp'
		const sourceFd = fs.openSync(sourceSpool, 'wx+')
		const maxDedupeEntries = options.deduplicateBlocks === false ? 0 : options.maxDedupeEntries == null ? DEFAULT_DEDUPE_INDEX_ENTRIES : Number(options.maxDedupeEntries)
		const maxDedupeRecordBytes = options.maxDedupeRecordBytes == null ? 16 * 1024 * 1024 : Number(options.maxDedupeRecordBytes)
		const maxBackrefBytes = options.maxBackrefBytes == null ? 8 * 1024 * 1024 : Number(options.maxBackrefBytes)
		if (!Number.isSafeInteger(maxDedupeEntries) || maxDedupeEntries < 0 || !Number.isSafeInteger(maxDedupeRecordBytes) || maxDedupeRecordBytes < 0 || !Number.isSafeInteger(maxBackrefBytes) || maxBackrefBytes < 0) {
			fs.closeSync(sourceFd)
			fs.rmSync(sourceSpool, { force: true })
			throw new Error('dedupe limits must be nonnegative safe integers')
		}
		const dedupe = { map: new Map(), maxEntries: maxDedupeEntries, maxRecordBytes: maxDedupeRecordBytes, maxBackrefBytes, compactPaths: options.compactPaths !== false, frameOffset: 0, skippedLargeRecords: 0 }
		const compressionMethod = options.compressionMethod || 'brotli'
		const compressionLevel = options.compressionLevel ?? (compressionMethod === 'brotli' ? DEFAULT_BROTLI_QUALITY : 4)
		const pagePacking = options.pagePacking !== false && compressionMethod !== 'none'
		const directoryPages = options.pageDirectory !== false && options.compactPageRecords !== false
		const maxPageRecords = directoryPages ? MAX_DIRECTORY_PAGE_RECORDS : MAX_PAGE_RECORDS
		const pageRecordLimit = Math.max(2, Math.min(maxPageRecords, Math.floor(Number(options.pageRecords) || MAX_PAGE_RECORDS)))
		return { absolute, sourceSpool, sourceFd, options, compressionMethod, compressionLevel, entries: [], frameOffset: 0, sequence: 0, rawBytes: 0, recordCount: 0, previousPath: null,
			maxRecordBytes: options.maxRecordBytes || Infinity,
			dedupe, frameMetadataBytes: 0, standaloneMetadataBytes: 0, dictionaryBytes: 0, staging: pagePacking ? null : [],
			pagePacking, directoryPages, pageRecordLimit, page: [], pageBytes: 0, pagesWritten: 0, pageRawBytes: 0, pagePackedBytes: 0,
			directoryPagesWritten: 0, jsonColumnPages: 0, pagePathReferences: 0,
			dedupeBlocksSeen: 0, deduplicatedBlocks: 0, deduplicatedBytes: 0,
			whole: options.deduplicateRecords || options.deltaRecords ? new Map() : null, duplicateRecords: 0, deltaRecords: 0, referenceSavedBytes: 0 }
	}

	static _queueRecord(context, item) {
		if (context.whole && (!item.kind || item.kind === 'record')) {
			const data = Buffer.isBuffer(item.value) ? item.value : Buffer.from(typeof item.value === 'string' ? item.value : JSON.stringify(item.value))
			const keys = []
			if (context.options.deduplicateRecords && data.length >= 128) keys.push(sha256(data))
			if (context.options.deltaRecords && data.length >= 512 && data.length <= 64 * 1024) {
				keys.push('p' + crc32(data.subarray(0, 128)), 's' + crc32(data.subarray(-128)))
			}
			item = { ...item, payloadKeys: keys }
			if (context.pagePacking && TapeStore._encodeAlias(context, item, item.sequence ?? context.sequence)) {
				TapeStore._flushPage(context)
				return TapeStore._appendWriterRecord(context, item)
			}
		}
		if (context.pagePacking) {
			const size = textPageBytes(item)
			if (!size) {
				TapeStore._flushPage(context)
				return TapeStore._appendWriterRecord(context, item)
			}
			if (context.pageBytes + size > MAX_PAGE_BYTES - 4096 || context.page.length >= context.pageRecordLimit) TapeStore._flushPage(context)
			context.page.push({ ...item, value: Buffer.isBuffer(item.value) ? Buffer.from(item.value) : item.value })
			context.pageBytes += size
			return
		}
		if (!context.staging) return TapeStore._appendWriterRecord(context, item)
		context.staging.push(item)
		if (context.staging.length >= 40 || Buffer.isBuffer(item.value) && item.value.length > 16384) TapeStore._flushTraining(context)
	}

	static _flushPage(context) {
		const items = context.page
		if (!items.length) return
		context.page = []
		context.pageBytes = 0
		const fallback = () => { for (const item of items) TapeStore._appendWriterRecord(context, item) }
		if (items.length < 2) return fallback()
		if (context.directoryPages && TapeStore._flushDirectoryPage(context, items)) return
		let sequence = context.sequence
		const records = items.map(item => encodeRecord(item, item.sequence ?? sequence++, 0, 'none', { maxEntries: 0, compactPaths: context.options.compactPaths }))
		if (records.some(record => record.frame.length > context.maxRecordBytes)) return fallback()
		const hashes = new Set(records.map(record => record.frame.subarray(28, FRAME_HEADER_BYTES).toString('hex')))
		if (context.dedupe.maxEntries && hashes.size < items.length * 0.75) return fallback()
		const compact = context.options.compactPageRecords !== false
		const removed = compact ? FRAME_HEADER_BYTES - PAGE_RECORD_HEADER_BYTES : 0
		const pieces = compact ? records.flatMap(({ frame }) => [frame.subarray(0, PAGE_RECORD_HEADER_BYTES), frame.subarray(FRAME_HEADER_BYTES)]) : records.map(record => record.frame)
		const raw = Buffer.concat(pieces)
		const rawLength = raw.length
		if (rawLength > MAX_PAGE_BYTES) return fallback()
		const { compressionLevel: level, compressionMethod: method } = context
		let packed = compressRaw(raw, level, method)
		let flags = compact ? PAGE_COMPACT_RECORDS | PAGE_FULL_DIGEST : 0
		const binary = context.options.binaryHexPages === false ? null : packQuotedHex(raw)
		if (binary) {
			const alternate = compressRaw(binary, level, method)
			if (alternate.codec && alternate.stored.length < packed.stored.length) {
				packed = alternate
				flags |= PAGE_BINARY_HEX
			}
		}
		const extraDigestBytes = compact ? 16 : 0
		const frameLength = FRAME_HEADER_BYTES + extraDigestBytes + packed.stored.length
		if (!packed.codec || frameLength > rawLength * 0.85) return fallback()
		checkSpool(context, frameLength)
		const header = Buffer.alloc(FRAME_HEADER_BYTES)
		PAGE_MAGIC.copy(header)
		header[4] = FRAME_FORMAT_VERSION
		header[5] = packed.codec | flags
		header.writeUInt32BE(rawLength, 20)
		header.writeUInt32BE(packed.stored.length + extraDigestBytes, 24)
		const digest = crypto.createHash('sha256').update(raw).digest()
		digest.copy(header, 28, 0, 16)
		writeAll(context.sourceFd, header, null)
		if (compact) writeAll(context.sourceFd, digest.subarray(16), null)
		writeAll(context.sourceFd, packed.stored, null)
		let pageOffset = 0
		for (const [i, record] of records.entries()) {
			TapeStore._checkRecordOrder(context, record.path)
			const pageLength = record.frame.length - removed
			context.entries.push({ kind: 'record', id: record.id, path: record.path, sequence: record.sequence,
				frameOffset: context.frameOffset, frameLength, pageOffset, pageLength })
			TapeStore._rememberPayload(context, items[i].payloadKeys)
			pageOffset += pageLength
			context.frameMetadataBytes += pageLength - record.rawLength
			TapeStore._countRecord(context, record)
		}
		context.sequence = sequence
		context.frameOffset += frameLength
		context.pagesWritten++
		context.pageRawBytes += rawLength
		context.pagePackedBytes += frameLength
	}

	static _flushDirectoryPage(context, items) {
		let sequence = context.sequence
		const records = items.map(item => ({
			path: safeVirtualPath(item.path).toWellFormed(), id: String(item.id ?? item.path).toWellFormed(), sequence: Number(item.sequence ?? sequence++),
			contentType: String(item.contentType || COMMON_CONTENT_TYPES[Buffer.isBuffer(item.value) ? 0 : 1]).toWellFormed(),
			data: Buffer.isBuffer(item.value) ? item.value : Buffer.from(item.value)
		}))
		if (records.some(record => !Number.isSafeInteger(record.sequence) || record.sequence < 0 ||
			[record.path, record.id, record.contentType].some(value => Buffer.byteLength(value) > 65535) ||
			record.data.length + FRAME_HEADER_BYTES + Buffer.byteLength(record.path + record.id + record.contentType) > context.maxRecordBytes)) return false
		if (context.dedupe.maxEntries) {
			const seen = new Map()
			let unique = 0
			for (const { data } of records) {
				const key = crc32(data)
				const candidates = seen.get(key) || []
				if (candidates.some(prior => prior.equals(data))) continue
				candidates.push(data)
				seen.set(key, candidates)
				unique++
			}
			if (unique < records.length * 0.75) return false
		}
		const { directory, references } = buildPageDirectory(records, context.options.compactPaths !== false, context.options.pagePathReferences !== false)
		const rawLength = directory.length + records.reduce((sum, { data }) => sum + data.length, 0)
		if (rawLength > MAX_PAGE_BYTES) return false
		const raw = Buffer.concat([directory, ...records.map(record => record.data)], rawLength)
		const { compressionLevel: level, compressionMethod: method } = context
		const compress = bytes => compressRaw(bytes, level, method)
		let packed = compress(raw)
		let flags = 0
		function consider(bytes, flag) {
			if (!bytes) return
			const candidate = compress(bytes)
			if (candidate.codec && candidate.stored.length < packed.stored.length) {
				packed = candidate
				flags = flag
			}
		}
		if (context.options.binaryHexPages !== false) consider(packQuotedHex(raw), PAGE_BINARY_HEX)
		if (context.options.jsonColumnPages !== false) consider(packJsonColumns(directory, records, rawLength), PAGE_JSON_COLUMNS)
		const frameLength = FRAME_HEADER_BYTES + packed.stored.length
		if (!packed.codec || frameLength > rawLength * 0.85) return false
		checkSpool(context, frameLength)
		const header = Buffer.alloc(FRAME_HEADER_BYTES)
		DIRECTORY_PAGE_MAGIC.copy(header)
		header[4] = flags | packed.codec
		header.writeUIntBE(rawLength, 5, 3)
		header.writeUIntBE(packed.stored.length, 8, 3)
		crypto.createHash('sha256').update(raw).digest().copy(header, 12)
		writeAll(context.sourceFd, header, null)
		writeAll(context.sourceFd, packed.stored, null)
		let pageOffset = directory.length
		for (const [i, { path, id, sequence, data }] of records.entries()) {
			TapeStore._checkRecordOrder(context, path)
			context.entries.push({ kind: 'record', path, id, sequence, frameOffset: context.frameOffset, frameLength, pageOffset, pageLength: data.length })
			TapeStore._rememberPayload(context, items[i].payloadKeys)
			pageOffset += data.length
			TapeStore._countRecord(context, { rawLength: data.length, blocksSeen: Math.ceil(data.length / DEDUPE_BLOCK_BYTES), deduplicatedBlocks: 0, deduplicatedBytes: 0 })
		}
		context.sequence = sequence
		context.frameOffset += frameLength
		context.frameMetadataBytes += directory.length
		context.pagesWritten++
		context.directoryPagesWritten++
		context.jsonColumnPages += Number(flags === PAGE_JSON_COLUMNS)
		context.pagePathReferences += references
		context.pageRawBytes += rawLength
		context.pagePackedBytes += frameLength
		return true
	}

	static _flushTraining(context) {
		if (!context.staging) return
		const records = context.staging
		context.staging = null
		const { options, compressionLevel: level, compressionMethod: method } = context
		if (options.dictionary !== false && method !== 'none' && records.length >= 8) {
			const dictionary = trainDictionary(records)
			if (dictionary.length) {
				const encoded = encodeRecord({ path: '_', value: dictionary }, 0, 4, 'deflate')
				let savings = 0
				for (const { value } of records) {
					if (!Buffer.isBuffer(value) && typeof value !== 'string') continue
					const data = Buffer.from(value)
					if (data.length > 16384) continue
					savings += Math.max(0, compressRaw(data, level, method).stored.length - zlib.deflateRawSync(data, { level: Math.min(9, level), dictionary }).length)
				}
				if (savings > encoded.frame.length) {
					checkSpool(context, encoded.frame.length)
					DICTIONARY_MAGIC.copy(encoded.frame)
					writeAll(context.sourceFd, encoded.frame, null)
					context.dedupe.dictionary = dictionary
					context.dictionaryBytes = context.frameOffset = encoded.frame.length
				}
			}
		}
		for (const item of records) TapeStore._appendWriterRecord(context, item)
	}

	static _appendWriterRecord(context, item) {
		const virtualPath = safeVirtualPath(item.path)
		TapeStore._checkRecordOrder(context, virtualPath)
		TapeStore._writeFrame(context, { ...item, path: virtualPath })
	}

	static _checkRecordOrder(context, virtualPath) {
		if (context.previousPath != null && virtualPath <= context.previousPath) throw new Error('bulkLoad requires records in unique ascending virtual-path order')
		context.previousPath = virtualPath
	}

	static _writeFrame(context, item) {
		const kind = item.kind || 'record'
		const value = kind === 'directory' ? Buffer.from('D') : kind === 'tombstone' ? Buffer.alloc(0) : item.value
		context.dedupe.frameOffset = context.frameOffset
		const sequence = item.sequence == null ? context.sequence++ : item.sequence
		const encoded = TapeStore._encodeAlias(context, item, sequence) || encodeRecord({ ...item, value }, sequence,
			context.compressionLevel, context.compressionMethod, context.dedupe)
		if (encoded.frame.length > context.maxRecordBytes) throw new Error('record exceeds maxRecordBytes')
		checkSpool(context, encoded.frame.length)
		writeAll(context.sourceFd, encoded.frame, null)
		context.entries.push({ kind, id: encoded.id, path: encoded.path + (kind === 'directory' ? '/' : ''), sequence: encoded.sequence, frameOffset: context.frameOffset, frameLength: encoded.frame.length })
		if (encoded.referenceSaved) {
			if (encoded.delta) context.deltaRecords++
			else context.duplicateRecords++
			context.referenceSavedBytes += encoded.referenceSaved
		} else TapeStore._rememberPayload(context, item.payloadKeys)
		context.frameOffset += encoded.frame.length
		const metadataBytes = FRAME_HEADER_BYTES + encoded.frame.readUInt16BE(14) + encoded.frame.readUInt16BE(16) + encoded.frame.readUInt16BE(18)
		context.frameMetadataBytes += metadataBytes
		context.standaloneMetadataBytes += metadataBytes
		if (kind !== 'record') return
		TapeStore._countRecord(context, encoded)
	}

	static _rememberPayload(context, keys) {
		for (const key of keys ?? []) if (!context.whole.has(key) && context.whole.size < 65_536) context.whole.set(key, context.entries.at(-1))
	}

	static _encodeAlias(context, item, sequence) {
		if (!item.payloadKeys?.length) return null
		const candidates = [...new Set(item.payloadKeys.map(key => context.whole.get(key)).filter(Boolean))]
		if (!candidates.length) return null
		const alias = encodeRecord(item, sequence, 0, 'none', { compactPaths: context.options.compactPaths })
		const alternative = compressRaw(alias.data, context.compressionLevel, context.compressionMethod, context.dedupe.dictionary)
		if (alternative.stored.length <= 11) return null
		const read = (offset, length) => {
			const bytes = Buffer.allocUnsafe(length)
			if (readInto(context.sourceFd, bytes, length, offset) !== length) throw new Error('canonical payload was truncated during maintenance')
			return bytes
		}
		let descriptor
		let delta = false
		for (const prior of candidates) {
			if (context.lastCanonical?.entry !== prior) {
				const source = read(prior.frameOffset, prior.frameLength)
				const data = prior.pageOffset === undefined ? decodeRecord(source, prior, read, undefined, context.dedupe.dictionary).data : pagePayload(decodePage(source), prior.pageOffset)
				context.lastCanonical = { entry: prior, data }
			}
			const target = context.lastCanonical.data
			const locator = [varUInt(prior.frameOffset), varUInt(prior.frameLength), varUInt((prior.pageOffset ?? -1) + 1)]
			const exact = target.equals(alias.data)
			if (exact && !context.options.deduplicateRecords || !exact && !context.options.deltaRecords) continue
			if (!exact) {
				let prefix = 0
				let suffix = 0
				const end = Math.min(target.length, alias.data.length)
				while (prefix < end && target[prefix] === alias.data[prefix]) prefix++
				while (suffix < end - prefix && target[target.length - suffix - 1] === alias.data[alias.data.length - suffix - 1]) suffix++
				if (prefix + suffix < 128) continue
				locator.push(varUInt(prefix), varUInt(suffix), alias.data.subarray(prefix, alias.data.length - suffix))
			}
			const candidate = Buffer.concat(locator)
			if (candidate.length + 8 >= (descriptor?.length ?? alternative.stored.length)) continue
			descriptor = candidate
			delta = !exact
		}
		if (!descriptor) return null
		const header = alias.frame.subarray(0, alias.frame.length - alias.rawLength)
		PAYLOAD_REFERENCE_MAGIC.copy(header)
		header.writeUInt32BE(descriptor.length, 24)
		return { ...alias, frame: Buffer.concat([header, descriptor]), referenceSaved: alternative.stored.length - descriptor.length, delta }
	}

	static _countRecord(context, encoded) {
		context.rawBytes += encoded.rawLength
		context.recordCount++
		context.dedupeBlocksSeen += encoded.blocksSeen
		context.deduplicatedBlocks += encoded.deduplicatedBlocks
		context.deduplicatedBytes += encoded.deduplicatedBytes
		const every = Math.max(1, Number(context.options.progressEvery) || 10000)
		if (typeof context.options.progress === 'function' && context.recordCount % every === 0)
			context.options.progress({ records: context.recordCount, raw_bytes: context.rawBytes, stripes_written: 0, tape_bytes: 0 })
	}

	static _abortWriter(context) {
		if (context.sourceFd != null) { try { fs.closeSync(context.sourceFd) } catch {}; context.sourceFd = null }
		try { fs.rmSync(context.sourceSpool, { force: true }) } catch {}
	}

	static _finishWriter(context, layout = ROW_LAYOUTS.binary) {
		const { absolute, options } = context
		const rowBytes = layout.bytes
		let outputFd = null
		let outputCreated = false
		let success = false
		try {
			TapeStore._flushPage(context)
			TapeStore._flushTraining(context)
			for (const value of options.extraDirectories || []) {
				const trimmed = String(value).replace(/[\\/]+$/, '')
				if (trimmed) TapeStore._writeFrame(context, { kind: 'directory', path: safeVirtualPath(trimmed) })
			}
			context.entries.sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0 })
			for (let index = 1; index < context.entries.length; index++)
				if (context.entries[index - 1].path === context.entries[index].path) throw new Error('bulkLoad requires unique virtual paths')
			const indexOffset = context.frameOffset
			let indexRaw = Buffer.from(JSON.stringify(context.entries.map(({ kind, id, path, sequence, frameOffset, frameLength, pageOffset, pageLength }) => {
				const entry = [path, id === path ? null : id, sequence, frameOffset, frameLength, kind === 'record' ? 0 : kind === 'directory' ? 1 : 2]
				if (pageOffset !== undefined) entry.push(pageOffset, pageLength)
				return entry
			})), 'utf8')
			const indexCompression = { level: options.indexCompressionLevel ?? 6 }
			let packedIndex = zlib.deflateRawSync(indexRaw, indexCompression)
			let indexMarker = 'IDX9'
			const implicit = options.implicitIndex === false ? null : encodeImplicitIndex(context.entries)
			if (implicit) {
				const candidate = zlib.deflateRawSync(implicit, indexCompression)
				if (candidate.length < packedIndex.length) {
					indexRaw = implicit
					packedIndex = candidate
					indexMarker = 'IDXI'
				}
			}
			const indexHeader = Buffer.alloc(44)
			Buffer.from(indexMarker).copy(indexHeader, 0)
			indexHeader.writeUInt32BE(indexRaw.length, 4)
			indexHeader.writeUInt32BE(packedIndex.length, 8)
			Buffer.from(sha256(indexRaw), 'hex').copy(indexHeader, 12)
			const indexBlock = Buffer.concat([indexHeader, packedIndex])
			checkSpool(context, indexBlock.length)
			const sourceLength = context.frameOffset + indexBlock.length
			if (sourceLength > MAX_SOURCE_BYTES || indexBlock.length > 0xffffffff) throw new Error('tape exceeds v9 format limits')
			writeAll(context.sourceFd, indexBlock, context.frameOffset)
			const redundant = options.redundancy !== false
			const cellsPerRow = redundant ? 2 : 3
			const groupBytes = cellsPerRow * TAPE_SYMBOL_BYTES * PARITY_SHARDS
			const groupCount = Math.max(1, Math.ceil(sourceLength / groupBytes))
			const rowCount = groupCount * PARITY_SHARDS
			const rowDataBytes = rowCount * rowBytes
			const tapeBytes = rowDataBytes
			checkTapeSize(options, tapeBytes)
			if (!Number.isSafeInteger(tapeBytes)) throw new Error('tape exceeds the safe file offset range')
			outputFd = fs.openSync(absolute, 'wx')
			outputCreated = true
			const archiveId = options.segmentId ?? crypto.randomBytes(2).readUInt16BE(0)
			const rotation = Math.floor(groupCount / 2)
			const window = Buffer.allocUnsafe(WINDOW_GROUPS * PARITY_SHARDS * rowBytes)
			const groupSource = Buffer.alloc(groupBytes)
			for (let first = 0; first < groupCount; first += WINDOW_GROUPS) {
				const count = Math.min(WINDOW_GROUPS, groupCount - first)
				for (let i = 0; i < count; i++) {
					const group = (first + i + groupCount - rotation) % groupCount
					const sourceOffset = group * groupBytes
					const wanted = Math.min(groupBytes, sourceLength - sourceOffset)
					if (readInto(context.sourceFd, groupSource, wanted, sourceOffset) !== wanted) throw new Error('tape source spool was truncated')
					groupSource.fill(0, wanted)
					const data = Array.from({ length: cellsPerRow * PARITY_SHARDS }, (_, cell) => groupSource.subarray(cell * TAPE_SYMBOL_BYTES, (cell + 1) * TAPE_SYMBOL_BYTES))
					const parity = redundant ? makeParity(data, TAPE_SYMBOL_BYTES) : null
					for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
						const cell = stripe * cellsPerRow
						TapeStore._rowBuffer(archiveId, group, stripe, sourceLength, indexOffset, data[cell], data[cell + 1], redundant ? parity[stripe] : data[cell + 2], redundant, layout, options.journal)
							.copy(window, (stripe * count + i) * rowBytes)
					}
				}
				writeAll(outputFd, window.subarray(0, count * PARITY_SHARDS * rowBytes), null)
				options.progress?.({ phase: redundant ? 'parity' : 'rows', groups: first + count, total_groups: groupCount })
			}
			fs.fsyncSync(outputFd)
			fs.closeSync(outputFd)
			outputFd = null
			fs.closeSync(context.sourceFd)
			context.sourceFd = null
			const result = {
				records: context.recordCount, raw_bytes: context.rawBytes, tape_bytes: tapeBytes, rows: rowCount, groups: groupCount,
				compression_method: context.compressionMethod, compression_level: context.compressionLevel,
				frame_metadata_bytes: context.frameMetadataBytes, packed_index_bytes: indexBlock.length, dictionary_bytes: context.dictionaryBytes,
				packed_payload_bytes: indexOffset - context.standaloneMetadataBytes - context.dictionaryBytes - context.pagesWritten * FRAME_HEADER_BYTES,
				row_encoding: layout.encoding, row_bytes: rowBytes,
				physical_accounting: physicalAccounting(layout, rowCount, sourceLength, indexBlock.length, redundant),
				index_layout: indexMarker === 'IDXI' ? 'implicit' : 'classic',
				pages: context.pagesWritten, directory_pages: context.directoryPagesWritten, json_column_pages: context.jsonColumnPages,
				page_path_references: context.pagePathReferences,
				page_raw_bytes: context.pageRawBytes, page_packed_bytes: context.pagePackedBytes,
				redundancy: redundant ? 'reed-solomon' : 'none', parity_bytes: redundant ? groupCount * PARITY_SHARDS * TAPE_SYMBOL_BYTES : 0, format_version: TAPE_FORMAT_VERSION,
				dedupe_blocks_seen: context.dedupeBlocksSeen, deduplicated_blocks: context.deduplicatedBlocks,
				deduplicated_bytes: context.deduplicatedBytes, dedupe_index_entries: context.dedupe.map.size,
				dedupe_index_limit_reached: context.dedupe.maxEntries > 0 && context.dedupe.map.size >= context.dedupe.maxEntries,
				dedupe_skipped_large_records: context.dedupe.skippedLargeRecords,
				duplicate_records: context.duplicateRecords, delta_records: context.deltaRecords, reference_saved_bytes: context.referenceSavedBytes,
			}
			success = true
			return result
		} finally {
			if (outputFd != null) try { fs.closeSync(outputFd) } catch {}
			if (context.sourceFd != null) { try { fs.closeSync(context.sourceFd) } catch {}; context.sourceFd = null }
			try { fs.rmSync(context.sourceSpool, { force: true }) } catch {}
			if (!success && outputCreated) try { fs.rmSync(absolute, { force: true }) } catch {}
		}
	}

	static _writeTape(filePath, records, options = {}, layout = ROW_LAYOUTS.binary) {
		const context = TapeStore._beginWriter(filePath, options)
		try {
			for (const item of records) TapeStore._queueRecord(context, item)
			return TapeStore._finishWriter(context, layout)
		} catch (error) {
			TapeStore._abortWriter(context)
			throw error
		}
	}

	static create(filePath, options = {}) {
		const absolute = path.resolve(filePath)
		fs.mkdirSync(path.dirname(absolute), { recursive: true })
		const fd = fs.openSync(absolute, 'wx+')
		return new TapeStore(absolute, fd, options)
	}

	static rowGeometry() {
		return { rowSequence, rowPosition, symbols: rowSymbols, physicalGroup, windowGroups: WINDOW_GROUPS, stripes: PARITY_SHARDS, cellBytes: TAPE_SYMBOL_BYTES,
			columns: { firstData: [0, 32], secondData: [32, 64], thirdCell: [64, 96], metadata: [96, 128],
				versionAndStripe: [96, 97], archiveId: [97, 99], groupFlags: [99, 103], sourceLength: [103, 108], indexLength: [108, 112],
				firstChecksum: [112, 116], secondChecksum: [116, 120], thirdChecksum: [120, 124], metadataChecksum: [124, 128] } }
	}

	static open(filePath, options = {}) {
		const absolute = path.resolve(filePath)
		const fd = fs.openSync(absolute, options.readOnly ? 'r' : 'r+')
		try {
			recoverFileWrite(absolute, fd, options.readOnly)
			const store = new TapeStore(absolute, fd, options)
			store._openSegments()
			return store
		} catch (error) {
			fs.closeSync(fd)
			throw error
		}
	}

	static _identifyRows(fd, size) {
		const probe = Buffer.allocUnsafe(TAPE_ROW_BYTES)
		const loaded = readInto(fd, probe, Math.min(probe.length, size), 0)
		for (const layout of Object.values(ROW_LAYOUTS)) {
			const first = loaded >= layout.bytes && TapeStore._parseRowMeta(probe.subarray(0, layout.bytes))
			if (first) return { layout, first }
		}
		const chunkSize = 64 * 1024
		const chunk = Buffer.allocUnsafe(Math.min(size, chunkSize + TAPE_ROW_BYTES))
		for (let base = 0; base < size; base += chunkSize) {
			const read = readInto(fd, chunk, Math.min(chunk.length, size - base), base)
			const physical = chunk.subarray(0, read)
			for (const layout of Object.values(ROW_LAYOUTS)) {
				const scanEnd = Math.min(chunkSize, read - layout.bytes + 1)
				if (walkPhysicalChunk(physical, layout, base, scanEnd, () => true)) return { layout, first: null }
			}
		}
		throw new Error('no valid v9 tape rows were found')
	}

	static preview(filePath, count = 8, format = 'braille') {
		if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error('preview row count must be between 1 and 200')
		if (format !== 'braille' && format !== 'hex') throw new Error('preview format must be braille or hex')
		const fd = fs.openSync(filePath, 'r')
		try {
			const { layout } = TapeStore._identifyRows(fd, fs.fstatSync(fd).size)
			const buffer = Buffer.allocUnsafe(count * layout.bytes)
			const length = readInto(fd, buffer, buffer.length, 0)
			if (layout !== ROW_LAYOUTS.binary && format === 'braille') return buffer.toString(layout.encoding, 0, length)
			const rows = []
			for (let start = 0; start < length; start += layout.bytes) {
				const row = buffer.subarray(start, Math.min(start + layout.bytes, length))
				if (format === 'braille') rows.push(Array.from(row, byte => String.fromCharCode(0x2800 + byte)).join(''))
				else if (layout === ROW_LAYOUTS.binary) rows.push(row.toString('hex').match(/../g).join(' '))
				else {
					const width = layout.newlineOffset / TAPE_ROW_CHARS
					const cells = Math.min(TAPE_ROW_CHARS, Math.floor(row.length / width))
					rows.push(Array.from({ length: cells }, (_, index) => {
						const byte = brailleByte(row, index, layout)
						return byte < 0 ? '??' : byte.toString(16).padStart(2, '0')
					}).join(' '))
				}
			}
			return rows.length ? rows.join('\n') + '\n' : ''
		} finally { fs.closeSync(fd) }
	}

	static migrateLegacy(source, destination) {
		return TapeStore._migrateRows(source, destination, ROW_LAYOUTS.utf16le)
	}

	static migrateBinary(source, destination) {
		return TapeStore._migrateRows(source, destination, ROW_LAYOUTS.binary)
	}

	static _migrateRows(source, destination, layout) {
		const target = path.resolve(destination)
		const stage = target + '.migrate-' + crypto.randomUUID() + '.tmp'
		const input = TapeStore.open(source, { readOnly: true, prefetchPages: false })
		let output
		let created = false
		try {
			if (input.rowLayout === layout) throw new Error('source already uses ' + (layout === ROW_LAYOUTS.utf16le ? 'UTF-16LE' : layout.encoding))
			if (layout === ROW_LAYOUTS.utf16le && input.rowLayout !== ROW_LAYOUTS.utf8) throw new Error('legacy migration requires a UTF-8 source tape')
			if (fs.existsSync(target)) throw new Error('migration destination already exists')
			const { bytes: rowBytes } = input.rowLayout
			const audit = input.verify()
			if (!audit.repairable || audit.damaged_cells || audit.missing_rows || input.openSize !== audit.rows * rowBytes) {
				throw new Error('repair the legacy tape before migrating')
			}
			output = fs.openSync(stage, 'wx')
			created = true
			const rowsPerBatch = 256
			const bytes = Buffer.allocUnsafe(rowBytes * rowsPerBatch)
			const converted = Buffer.allocUnsafe(layout.bytes * rowsPerBatch)
			for (let offset = 0; offset < input.openSize;) {
				const size = Math.min(bytes.length, input.openSize - offset)
				if (readInto(input.fd, bytes, size, offset) !== size) throw new Error('legacy tape ended during migration')
				for (let start = 0, out = 0; start < size; start += rowBytes, out += layout.bytes) {
					const decoded = rowSymbols(bytes.subarray(start, start + rowBytes))
					if (!decoded) throw new Error('legacy tape has invalid row text')
					layout.write(converted.subarray(out, out + layout.bytes), [decoded])
				}
				writeAll(output, converted.subarray(0, size / rowBytes * layout.bytes), null)
				offset += size
			}
			fs.fsyncSync(output)
			fs.closeSync(output)
			output = undefined
			const check = TapeStore.open(stage, { readOnly: true, prefetchPages: false })
			try {
				const result = check.verify()
				const oldParts = input.segments || [input]
				const newParts = check.segments || [check]
				if (!result.repairable || result.damaged_cells || result.missing_rows || check.rowLayout !== layout ||
					newParts.length !== oldParts.length || newParts.some((part, i) => part.indexDigest !== oldParts[i].indexDigest)) {
					throw new Error('migration output failed verification')
				}
				input._checkWriteSnapshot()
				fs.linkSync(stage, target)
				return { source_bytes: input.openSize, tape_bytes: check.openSize, rows: result.rows, segments: newParts.length }
			} finally { check.close(false) }
		} finally {
			if (output !== undefined) fs.closeSync(output)
			if (created) fs.rmSync(stage, { force: true })
			input.close(false)
		}
	}

	_openSegments() {
		let file = fs.fstatSync(this.fd)
		let size = file.size
		const { layout, first: firstRow } = TapeStore._identifyRows(this.fd, size)
		this.rowLayout = layout
		const rowBytes = layout.bytes
		if (!firstRow || firstRow.journal || size !== firstRow.groupCount * PARITY_SHARDS * rowBytes) {
			const transaction = this._maintenanceTail(size)
			if (transaction) {
				if (this.readOnly) {
					if (transaction.seal) throw new Error('interrupted maintenance needs a writable open to finish recovery')
					size = transaction.start
				} else {
					tapeLock(this.filePath, () => {
						const current = fs.fstatSync(this.fd)
						if (current.size !== file.size || current.mtimeMs !== file.mtimeMs || fs.statSync(this.filePath).ino !== current.ino) throw new Error('tape changed during maintenance recovery')
						this._finishMaintenance(transaction)
					})
					file = fs.fstatSync(this.fd)
					return this._openSegments()
				}
			}
		}
		const row = Buffer.allocUnsafe(rowBytes)
		let readAhead = null
		if (firstRow?.rowSequence === 0 && size === firstRow.groupCount * PARITY_SHARDS * rowBytes &&
			size <= SMALL_TAPE_READ_LIMIT && !this.options.skipIndex && this.options.prefetchPages !== false) {
			const bytes = Buffer.allocUnsafe(size)
			if (readInto(this.fd, bytes, size, 0) === size) readAhead = bytes
		}
		const segments = []
		const readMeta = position => {
			if (!position) return firstRow
			if (readAhead) return TapeStore._parseRowMeta(readAhead.subarray(position, position + rowBytes), position)
			return readInto(this.fd, row, row.length, position) === row.length ? TapeStore._parseRowMeta(row, position) : null
		}
		for (let start = 0; start < size;) {
			const first = readMeta(start)
			if (!first || first.rowSequence !== 0 || first.journal) break
			const end = start + first.groupCount * PARITY_SHARDS * rowBytes
			if (end > size) break
			const last = readMeta(end - rowBytes)
			if (!last || !this._sameSegment(last, first) || last.rowSequence !== first.groupCount * PARITY_SHARDS - 1) break
			segments.push({ start, end, first })
			start = end
		}
		if (segments.at(-1)?.end !== size) {
			readAhead = null
			segments.length = 0
			this.end = size
			this._walkPhysicalRows((_, meta) => {
				const prior = segments.at(-1)
				if (prior && this._sameSegment(meta, prior.first)) return
				if (prior) prior.end = meta.fileOffset
				if (meta.journal) throw new Error('unresolved maintenance journal rows')
				segments.push({ start: prior ? meta.fileOffset : 0, end: size })
				segments.at(-1).first = meta
			})
			for (const segment of segments) segment.rescan = true
		}
		if (!segments.length) throw new Error('no valid v9 tape rows were found')
		this.openSize = size
		this.openMtime = file.mtimeMs
		for (const [i, { start, end, first, rescan }] of segments.entries()) {
			const part = segments.length === 1 ? this : new TapeStore(this.filePath, this.fd, this.options)
			part.rowLayout = layout
			part.start = start
			part.end = end
			part.aligned = !rescan
			if (rescan) part._scanRows()
			else {
				part._initRows(first)
				part.rows.runs.push({ first: 0, last: part.rows.length - 1, offset: start })
				part.stats.rows = part.rows.length
			}
			if (!this.options.skipIndex) {
				part.openReadAhead = readAhead
				try {
					try { part._loadIndex() }
					catch (error) {
						if (!this.options.recoverIndex) throw error
						part._recoverIndexFromFrames()
					}
					if (readAhead && segments.length === 1) part._primePages()
				} finally {
					part.openReadAhead = null
					if (readAhead) part.windows.clear()
				}
			}
			segments[i] = part
		}
		if (segments.length === 1) return
		this.segments = segments
		this.generation = segments.at(-1).generation
		this._setIndex([...new Map(segments.flatMap((part, segment) => part.indexEntries.map(item => [item.path, { ...item, segment }]))).values()]
			.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
	}

	_tailRow(end) {
		const { bytes, newlineOffset } = this.rowLayout
		if (end < bytes) return null
		const last = Buffer.allocUnsafe(bytes)
		if (readInto(this.fd, last, bytes, end - bytes) === bytes) {
			const meta = TapeStore._parseRowMeta(last, end - bytes)
			if (meta) return meta
		}
		const sample = Buffer.allocUnsafe(Math.min(end, 128 * 1024))
		const start = end - sample.length
		if (readInto(this.fd, sample, sample.length, start) !== sample.length) return null
		if (this.rowLayout === ROW_LAYOUTS.binary) {
			for (let offset = sample.length - bytes - 1; offset >= 0; offset--) {
				if (!binaryRowCandidate(sample, offset)) continue
				const meta = TapeStore._parseRowMeta(sample.subarray(offset, offset + bytes), start + offset)
				if (meta) return meta
			}
			return null
		}
		for (let at = sample.lastIndexOf(TAPE_NEWLINE); at >= newlineOffset; at = sample.lastIndexOf(TAPE_NEWLINE, at - 1)) {
			const offset = at - newlineOffset
			if (offset + bytes > sample.length) continue
			const meta = TapeStore._parseRowMeta(sample.subarray(offset, offset + bytes), start + offset)
			if (meta) return meta
		}
		return null
	}

	_maintenanceTail(size) {
		const tail = this._tailRow(size)
		if (!tail?.journal) return null
		const bytes = this.rowLayout.bytes
		const start = tail.fileOffset - tail.rowSequence * bytes
		if (!tail.redundant || start < 0) throw new Error('invalid maintenance journal location')
		if (tail.archiveId === JOURNAL_REDO) return { start, end: size, redo: tail }
		if (tail.archiveId !== JOURNAL_SEAL) throw new Error('unknown maintenance journal type')
		const redo = this._tailRow(start)
		if (!redo?.journal || redo.archiveId !== JOURNAL_REDO) throw new Error('maintenance seal has no redo region')
		const redoStart = redo.fileOffset - redo.rowSequence * bytes
		if (redoStart < 0 || redoStart + redo.groupCount * PARITY_SHARDS * bytes !== start) throw new Error('invalid maintenance redo region')
		return { start: redoStart, end: start, redo, seal: { start, end: size, meta: tail } }
	}

	_readJournal(start, end, meta) {
		const part = new TapeStore(this.filePath, this.fd, { readOnly: true })
		part.rowLayout = this.rowLayout
		part.start = start
		part.end = end
		part._scanRows()
		if (!part._sameSegment(meta) || meta.sourceLength > MAX_MAINTENANCE_WORKSPACE) throw new Error('invalid maintenance journal region')
		part._loadIndex()
		const report = part.verify()
		if (!report.repairable || part.indexEntries.length !== 1) throw new Error('maintenance journal failed verification')
		return part.get('journal')?.data ?? Buffer.alloc(0)
	}

	_finishMaintenance(transaction, progress, trace = false) {
		if (!transaction.seal) {
			const expectedLength = transaction.redo.groupCount * PARITY_SHARDS * this.rowLayout.bytes
			if (transaction.end - transaction.start >= expectedLength) {
				const redo = this._readJournal(transaction.start, transaction.start + expectedLength, transaction.redo)
				if (redo.length < 52 || redo.toString('ascii', 0, 4) !== 'TMR1') throw new Error('invalid maintenance redo record')
				const start = Number(redo.readBigUInt64BE(4))
				if (!Number.isSafeInteger(start) || start + redo.length - 52 > transaction.start || Number(redo.readBigUInt64BE(44)) !== transaction.start ||
					regionDigest(this.fd, start, transaction.start) !== redo.subarray(12, 44).toString('hex')) throw new Error('maintenance seal missing after the source changed')
			} else {
				const before = this._tailRow(transaction.start)
				if (!before || before.journal || before.fileOffset + this.rowLayout.bytes !== transaction.start ||
					before.rowSequence + 1 !== before.groupCount * PARITY_SHARDS) throw new Error('cannot locate the committed source before incomplete maintenance')
			}
			fs.ftruncateSync(this.fd, transaction.start)
			fs.fsyncSync(this.fd)
			return
		}
		const redo = this._readJournal(transaction.start, transaction.end, transaction.redo)
		if (redo.length < 52 || redo.toString('ascii', 0, 4) !== 'TMR1') throw new Error('invalid maintenance redo record')
		const start = Number(redo.readBigUInt64BE(4))
		const image = redo.subarray(52)
		if (!Number.isSafeInteger(start) || !image.length || image.length % this.rowLayout.bytes || start + image.length > transaction.start ||
			Number(redo.readBigUInt64BE(44)) !== transaction.start) throw new Error('invalid maintenance replacement bounds')
		const { seal } = transaction
		let marker
		try { marker = this._readJournal(seal.start, seal.end, seal.meta).toString('ascii') }
		catch (error) {
			if (seal.end - seal.start >= seal.meta.groupCount * PARITY_SHARDS * this.rowLayout.bytes ||
				regionDigest(this.fd, start, transaction.start) !== redo.subarray(12, 44).toString('hex')) throw error
			fs.ftruncateSync(this.fd, transaction.start)
			fs.fsyncSync(this.fd)
			return
		}
		if (marker !== sha256(redo)) throw new Error('maintenance seal disagrees with redo')
		for (let offset = 0; offset < image.length; offset += 64 * 1024) {
			const chunk = image.subarray(offset, offset + 64 * 1024)
			writeAll(this.fd, chunk, start + offset)
			progress?.({ phase: 'relocate', bytes: offset + chunk.length, total: image.length,
				...(trace && { journal_offset: transaction.start, destination: start + offset, chunk_bytes: chunk.length,
					fingerprint: sha256(chunk.subarray(0, this.rowLayout.bytes)), hex: chunk.subarray(0, 32).toString('hex') }) })
		}
		fs.fsyncSync(this.fd)
		if (regionDigest(this.fd, start, start + image.length) !== sha256(image)) throw new Error('maintenance destination failed verification')
		if (trace) progress?.({ phase: 'destination-verified', destination: start, bytes: image.length })
		progress?.({ phase: 'truncate', tape_bytes: start + image.length })
		fs.ftruncateSync(this.fd, start + image.length)
		fs.fsyncSync(this.fd)
		if (trace) progress?.({ phase: 'commit-durable', tape_bytes: start + image.length, reclaimed_bytes: transaction.start - start - image.length })
	}

	_sameSegment(row, info = this.info) {
		return row.archiveId === info.archiveId && row.sourceLength === info.sourceLength && row.indexOffset === info.indexOffset && row.redundant === info.redundant && row.journal === info.journal
	}

	_initRows(meta) {
		const { archiveId, groupCount, sourceLength, indexOffset, redundant, journal, rowDataBytes, groupBytes } = meta
		const rows = groupCount * PARITY_SHARDS
		if (!Number.isSafeInteger(rows) || rows > (this.options.maxRows ?? Infinity)) throw new Error('tape row count exceeds maxRows')
		this.info = { archiveId, groupCount, sourceLength, indexOffset, redundant, journal, rowDataBytes, groupBytes }
		this.rows = { length: rows, runs: [], reordered: new Map() }
		this.generation = BigInt(archiveId)
		this.rootOffset = indexOffset
	}

	assertOpen() {
		if (this.closed) throw new Error('tape is closed')
	}

	_walkPhysicalRows(visit, onChunk) {
		const start = this.start ?? 0
		const end = this.end ?? fs.fstatSync(this.fd).size
		const size = end - start
		if (!size) throw new Error('tape contains no complete rows')
		const chunkSize = 4 * 1024 * 1024
		const { bytes: rowBytes } = this.rowLayout
		const bytes = Buffer.allocUnsafe(Math.min(size, chunkSize + rowBytes))
		for (let base = start; base < end; base += chunkSize) {
			const read = readInto(this.fd, bytes, Math.min(bytes.length, end - base), base)
			const scanEnd = Math.min(chunkSize, read - rowBytes + 1)
			walkPhysicalChunk(bytes.subarray(0, read), this.rowLayout, base, scanEnd, visit)
			if (onChunk) onChunk(Math.min(base - start + chunkSize, size), size)
		}
	}

	_scanRows() {
		const scanProgressEvery = Math.max(4 * 1024 * 1024, Number(this.options.scanProgressBytes) || 256 * 1024 * 1024)
		let nextScanProgress = scanProgressEvery
		let info = null
		let found = 0
		let lastRun = null
		this._walkPhysicalRows((_, meta) => {
			if (!info) {
				this._initRows(meta)
				info = this.info
			}
			if (!this._sameSegment(meta, info)) return
			const { rowSequence, fileOffset } = meta
			if (lastRun && rowSequence <= lastRun.last) {
				if (this._rowOffset(rowSequence) >= 0) return
				this.rows.reordered.set(rowSequence, fileOffset)
			} else if (lastRun && rowSequence === lastRun.last + 1 && fileOffset === lastRun.offset + (rowSequence - lastRun.first) * this.rowLayout.bytes) {
				lastRun.last = rowSequence
			} else {
				lastRun = { first: rowSequence, last: rowSequence, offset: fileOffset }
				this.rows.runs.push(lastRun)
			}
			found++
		}, (scanned, size) => {
			if (typeof this.options.progress === 'function' && (scanned >= nextScanProgress || scanned === size)) {
				this.options.progress({ phase: 'row-scan', bytes_scanned: scanned, total_bytes: size, completion_percent: Number((scanned * 100 / size).toFixed(2)) })
				nextScanProgress = scanned + scanProgressEvery
			}
		})
		if (!info || !found) throw new Error('no valid self-synchronizing tape rows were found')
		this.info = info
		this.stats.rows = found
		this.generation = BigInt(info.archiveId)
		this.rootOffset = info.indexOffset
	}

	_rowOffset(sequence) {
		const { runs, reordered } = this.rows
		let first = 0
		let end = runs.length
		while (first < end) {
			const middle = Math.floor((first + end) / 2)
			const run = runs[middle]
			if (sequence < run.first) end = middle
			else if (sequence > run.last) first = middle + 1
			else return run.offset + (sequence - run.first) * this.rowLayout.bytes
		}
		return reordered.get(sequence) ?? -1
	}

	_loadWindow(first) {
		const reads = this.options.readSummary?.()
		const cached = this.windows.get(first)
		if (cached) {
			if (reads) reads.window_cache.hits++
			this.windows.delete(first)
			this.windows.set(first, cached)
			return cached
		}
		if (reads) reads.window_cache.misses++
		const count = Math.min(WINDOW_GROUPS, this.info.groupCount - first)
		const rowCount = count * PARITY_SHARDS
		const sequence = first * PARITY_SHARDS
		const start = this._rowOffset(sequence)
		const end = this._rowOffset(sequence + rowCount - 1)
		const rowBytes = this.rowLayout.bytes
		let data = null
		if (start >= 0 && end === start + (rowCount - 1) * rowBytes) {
			const length = rowCount * rowBytes
			if (this.openReadAhead) {
				if (reads) reads.window_cache.read_ahead_hits++
				data = this.openReadAhead.subarray(start, start + length)
			}
			else {
				const buffer = Buffer.allocUnsafe(length)
				if (this._readTapeBytes(buffer, length, start, reads) === length) data = buffer
			}
		}
		const window = { count, sequence, data }
		this.windows.set(first, window)
		if (this.windows.size > this.windowCacheCount) this.windows.delete(this.windows.keys().next().value)
		return window
	}

	_readTapeBytes(buffer, length, offset, reads) {
		if (!reads) return readInto(this.fd, buffer, length, offset)
		const start = performance.now()
		const count = readInto(this.fd, buffer, length, offset)
		const { file_io: io } = reads
		io.reads++
		io.bytes += count
		io.read_ms += performance.now() - start
		if (io.sample.length < 8) io.sample.push({ offset, bytes: count })
		return count
	}

	_readGroup(group, report, checkParity = false, repair, trace = false) {
		const reads = this.options.readSummary?.()
		const { redundant, groupCount, groupBytes } = this.info
		const cellsPerRow = redundant ? 2 : 3
		const physical = physicalGroup(group, groupCount)
		const first = Math.floor(physical / WINDOW_GROUPS) * WINDOW_GROUPS
		const window = this._loadWindow(first)
		const shards = new Array(TOTAL_SHARDS)
		const rowBytes = this.rowLayout.bytes
		const buffer = Buffer.allocUnsafe(rowBytes)
		let present = 0
		const audit = report.present_rows !== undefined
		const markAffected = sequence => {
			report.first_affected_sequence = Math.min(report.first_affected_sequence ?? sequence, sequence)
		}
		for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
			const sequence = window.sequence + stripe * window.count + physical - first
			const local = (sequence - window.sequence) * rowBytes
			const location = this._rowOffset(sequence)
			let row = window.data && TapeStore._parseRow(window.data.subarray(local, local + rowBytes), 0, checkParity)
			if ((!row || row.rowSequence !== sequence) && location >= 0 && this._readTapeBytes(buffer, buffer.length, location, reads) === buffer.length) {
				row = TapeStore._parseRow(buffer, 0, checkParity)
			}
			if (!row || row.rowSequence !== sequence || !this._sameSegment(row)) {
				if (this.aligned) {
					this.aligned = false
					this._scanRows()
					this.windows.clear()
					return this._readGroup(group, report, checkParity, repair, trace)
				}
				if (audit) markAffected(sequence)
				continue
			}
			present++
			if (audit && (!row.data[0] || !row.data[1] || !row.thirdCell)) {
				report.damaged_rows++
				markAffected(sequence)
			}
			shards[stripe * cellsPerRow] = row.data[0]
			shards[stripe * cellsPerRow + 1] = row.data[1]
			shards[redundant ? DATA_SHARDS + stripe : stripe * cellsPerRow + 2] = row.thirdCell
		}
		const bad = []
		if (audit) report.present_rows += present
		const targetCells = redundant && !checkParity ? DATA_SHARDS : TOTAL_SHARDS
		for (let i = 0; i < targetCells; i++) if (!shards[i]) bad.push(i)
		if (bad.length && !redundant) {
			report.damaged_cells += bad.length
			report.unrecoverable_groups++
			throw unreadableGroup('group ' + group + ' has ' + bad.length + ' invalid data cells and no recovery parity')
		}
		if (bad.length && !checkParity) return this._readGroup(group, report, true)
		const parityUsed = trace && bad.length ? [] : undefined
		if (bad.length) {
			if (!repairGroup(group, shards, bad, report, parityUsed)) throw unreadableGroup(report.error)
			if (reads) {
				reads.recovered_groups++
				reads.recovered_cells += bad.length
			}
		}
		repair?.(shards, bad, parityUsed)
		return Buffer.concat(redundant ? shards.slice(0, DATA_SHARDS) : shards, groupBytes)
	}

	_readRange(offset, length) {
		const end = offset + length
		const { groupBytes } = this.info
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || end > this.info.sourceLength) throw new Error('tape source range is out of bounds')
		const reads = this.options.readSummary?.()
		if (reads) {
			reads.logical_reads++
			reads.logical_bytes += length
		}
		const output = Buffer.allocUnsafe(length)
		const cache = this.groupCache ??= new Map()
		const report = { damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
		for (let position = offset; position < end;) {
			const group = Math.floor(position / groupBytes)
			const withinGroup = position % groupBytes
			let data = cache.get(group)
			if (reads) reads.group_cache[data ? 'hits' : 'misses']++
			if (!data) {
				data = this._readGroup(group, report)
				cache.set(group, data)
				if (cache.size > 256) cache.delete(cache.keys().next().value)
			}
			const count = Math.min(end - position, groupBytes - withinGroup)
			data.copy(output, position - offset, withinGroup, withinGroup + count)
			position += count
		}
		return output
	}

	*_sourceBatches(report, options, groupLimit) {
		const every = Math.max(1, Number(options?.progressEvery) || Math.ceil(groupLimit / 100))
		for (let group = 0; group < groupLimit; group++) {
			if (options) report.next_group = group + 1
			const data = this._readGroup(group, report, Boolean(options))
			if ((group + 1) % every === 0 || group + 1 === groupLimit) {
				options?.progress?.({ phase: this.info.redundant ? 'verify-parity' : 'verify-cells', groups: group + 1, total_groups: groupLimit })
			}
			yield data
		}
	}

	*_scanFrames(report = { damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }, verifyOptions) {
		const limit = verifyOptions ? this.info.groupCount : Math.ceil(this.info.indexOffset / this.info.groupBytes)
		const batches = this._sourceBatches(report, verifyOptions, limit)
		let batch = Buffer.alloc(0)
		let used = 0
		const read = (target, start = 0) => {
			while (start < target.length) {
				if (used === batch.length) {
					const next = batches.next()
					if (next.done) throw new Error('record frame extends past its data source')
					batch = next.value
					used = 0
				}
				const count = Math.min(target.length - start, batch.length - used)
				batch.copy(target, start, used, used + count)
				start += count
				used += count
			}
		}
		try {
			const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES)
			for (let offset = 0; offset < this.info.indexOffset;) {
				if (offset + header.length > this.info.indexOffset) throw new Error('record frame extends into the tape index')
				read(header)
				const length = frameLengthFromHeader(header)
				if (offset + length > this.info.indexOffset) throw new Error('record frame extends into the tape index')
				const frame = Buffer.allocUnsafe(length)
				header.copy(frame)
				read(frame, header.length)
				if (frame.subarray(0, 4).equals(DICTIONARY_MAGIC)) {
					if (offset !== 0) throw new Error('unexpected compression dictionary frame')
					this._decodeDictionary(frame)
				} else if (frame.subarray(0, 4).equals(DIRECTORY_PAGE_MAGIC)) {
					for (const record of decodeDirectoryPage(frame).records) yield { record, offset, length, pageOffset: record.offset }
				} else if (frame.subarray(0, 4).equals(PAGE_MAGIC)) {
					const { raw: page, headerBytes } = decodePage(frame)
					for (let pageOffset = 0; pageOffset < page.length;) {
						const head = page.subarray(pageOffset, pageOffset + headerBytes)
						if (head.length !== headerBytes || !head.subarray(0, 4).equals(FRAME_MAGIC) || (head[5] & 0x87)) throw new Error('invalid record in packed page')
						const innerLength = frameLengthFromHeader(head, headerBytes)
						if (pageOffset + innerLength > page.length) throw new Error('record extends beyond packed page')
						yield { frame: page.subarray(pageOffset, pageOffset + innerLength), offset, length, pageOffset, headerBytes }
						pageOffset += innerLength
					}
				} else yield { frame, offset, length }
				offset += length
			}
			if (verifyOptions) for (const ignored of batches) { void ignored }
		} finally {
			try { batches.return() }
			finally {
				this.stats.damaged_cells = report.damaged_cells
				this.stats.repaired_groups = report.repaired_groups
			}
		}
	}

	_loadIndex() {
		const { indexOffset, sourceLength } = this.info
		const length = sourceLength - indexOffset
		const aligned = this.aligned ? this._readAlignedBytes(indexOffset, length) : null
		let entries
		if (aligned) {
			try { entries = this._decodeIndex(aligned) }
			catch { /* Retry with per-cell checks and parity reconstruction. */ }
		}
		if (!entries) entries = this._decodeIndex(this._readRange(indexOffset, length))
		this._setIndex(entries)
		if (typeof this.options.progress === 'function') this.options.progress({ phase: 'index-load', stage: 'complete', records: this.records.size, completion_percent: 100 })
	}

	_recoverIndexFromFrames() {
		const entries = []
		for (const { frame, record, offset, length, pageOffset, headerBytes } of this._scanFrames()) {
			const decoded = record ? this._checkDirectoryRecord(record) : this._decodeFrame(frame, { frameOffset: offset, pageOffset }, headerBytes)
			const { id, sequence, kind } = decoded
			entries.push({ id, sequence, kind, path: decoded.path + (kind === 'directory' ? '/' : ''), frameOffset: offset, frameLength: length,
				pageOffset, pageLength: pageOffset === undefined ? undefined : record?.rawLength ?? frame.length })
		}
		this._setIndex(entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
		this.rebuiltRecoveryIndex = true
	}

	_decodeIndex(block) {
		if (typeof this.options.progress === 'function') this.options.progress({ phase: 'index-load', stage: 'start', index_bytes: block.length })
		const marker = block.toString('ascii', 0, 4)
		if (block.length < 44 || (marker !== 'IDX9' && marker !== 'IDXI')) throw new Error('tape index frame is damaged or unsupported')
		this.formatVersion = TAPE_FORMAT_VERSION
		const rawLength = block.readUInt32BE(4)
		const packedLength = block.readUInt32BE(8)
		if (44 + packedLength !== block.length) throw new Error('tape index frame length is inconsistent')
		const expected = block.subarray(12, 44).toString('hex')
		const raw = zlib.inflateRawSync(block.subarray(44), { maxOutputLength: Math.max(1, rawLength) })
		if (raw.length !== rawLength || sha256(raw) !== expected) throw new Error('tape index integrity check failed')
		this.indexDigest = expected
		if (marker === 'IDXI') return decodeImplicitIndex(raw)
		return JSON.parse(raw.toString('utf8')).map(([path, id, sequence, frameOffset, frameLength, type, pageOffset, pageLength]) => ({
			path, id: id ?? path, sequence, frameOffset, frameLength, kind: ['record', 'directory', 'tombstone'][type], pageOffset, pageLength
		}))
	}

	_loadDictionary() {
		const header = this._readRange(0, FRAME_HEADER_BYTES)
		if (!header.subarray(0, 4).equals(DICTIONARY_MAGIC)) throw new Error('record compression dictionary is missing')
		const length = frameLengthFromHeader(header)
		if (length > Math.min(this.info.indexOffset, 8192)) throw new Error('invalid compression dictionary frame length')
		this._decodeDictionary(this._readRange(0, length))
	}

	_decodeDictionary(frame) {
		FRAME_MAGIC.copy(frame)
		const { data } = decodeRecord(frame)
		if (!data.length || data.length > 4608) throw new Error('invalid compression dictionary')
		this.dictionary = data
	}

	_setIndex(entries) {
		this.indexEntries = entries
		this.records = new Map()
		this.nextSequence = 0
		for (const item of this.indexEntries) {
			this.records.set(item.path, item)
			this.nextSequence = Math.max(this.nextSequence, Number(item.sequence || 0) + 1)
		}
	}

	_find(key) {
		const item = this.records?.get(key) ?? null
		const reads = this.options.readSummary?.()
		if (reads) {
			reads.index.lookups++
			if (item) reads.index.hits++
		}
		return item
	}

	_lowerBound(key) {
		const reads = this.options.readSummary?.()
		if (reads) reads.index.ordered_seeks++
		let first = 0
		let end = this.indexEntries.length
		while (first < end) {
			const middle = Math.floor((first + end) / 2)
			if (this.indexEntries[middle].path < key) first = middle + 1
			else end = middle
		}
		return first
	}

	stat(virtualPath) {
		this.assertOpen()
		const key = safeVirtualPath(String(virtualPath).replace(/[\\/]+$/, ''))
		const item = this._find(key) || this._find(key + '/')
		return item && !isFileChunk(item) ? { ...item } : null
	}

	describe() {
		this.assertOpen()
		const parts = this.segments || [this]
		const modes = new Set(parts.map(part => part._redundant() ? 'reed-solomon' : 'none'))
		const accounting = {}
		for (const part of parts) if (part.info) {
			const { sourceLength, indexOffset, redundant } = part.info
			const values = physicalAccounting(part.rowLayout, part.rows.length, sourceLength, sourceLength - indexOffset, redundant, part.end - part.start)
			for (const [key, value] of Object.entries(values)) accounting[key] = (accounting[key] || 0) + value
		}
		return { format_version: this.formatVersion, tape_bytes: this.openSize || 0, row_glyphs: TAPE_ROW_CHARS, physical_accounting: accounting,
			row_encoding: this.rowLayout.encoding, row_bytes: this.rowLayout.bytes,
			redundancy: modes.size === 1 ? modes.values().next().value : 'mixed',
			segments: this.info || this.segments ? parts.length : 0, rows: parts.reduce((count, part) => count + (part.rows?.length || 0), 0),
			records: this.indexEntries.filter(item => item.kind === 'record' && !hiddenRecord(item)).length }
	}

	_redundant() {
		return (this.segments?.at(-1)?.info ?? this.info)?.redundant ?? (this.options.redundancy !== false)
	}

	_cacheDedupeBlock(offset, value) {
		if (!this.blockCacheBytes || value.length > this.blockCacheBytes) return
		const key = String(offset) + ':' + value.length
		if (this.blockCache.has(key)) {
			const prior = this.blockCache.get(key)
			this.blockCache.delete(key)
			this.blockCacheUsed -= prior.length
		}
		const copy = Buffer.from(value)
		this.blockCache.set(key, copy)
		this.blockCacheUsed += copy.length
		while (this.blockCacheUsed > this.blockCacheBytes && this.blockCache.size) {
			const oldest = this.blockCache.keys().next().value
			const removed = this.blockCache.get(oldest)
			this.blockCache.delete(oldest)
			this.blockCacheUsed -= removed.length
		}
	}

	_readDedupeBlock(offset, length) {
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > DEDUPE_BLOCK_BYTES || offset + length > this.info.indexOffset)
			throw new Error('deduplicated record block is out of bounds')
		const key = String(offset) + ':' + length
		const reads = this.options.readSummary?.()
		if (this.blockCache.has(key)) {
			if (reads) reads.block_cache.hits++
			const cached = this.blockCache.get(key)
			this.blockCache.delete(key)
			this.blockCache.set(key, cached)
			return cached
		}
		if (reads) reads.block_cache.misses++
		const value = this._readRange(offset, length)
		this._cacheDedupeBlock(offset, value)
		return value
	}

	_getRecord(virtualPath) {
		this.assertOpen()
		const key = safeVirtualPath(virtualPath)
		const meta = this._find(key)
		if (!meta || meta.kind !== 'record') return null
		if (this.segments) return this.segments[meta.segment]._getRecord(key)
		let decoded
		if (meta.pageOffset !== undefined) {
			const { frame, headerBytes, record } = this._getPageFrame(meta)
			decoded = record ? this._readDirectoryRecord(record, meta) : this._decodeFrame(frame, meta, headerBytes)
		} else {
			const frame = this._readRange(meta.frameOffset, meta.frameLength)
			decoded = this._decodeFrame(frame, meta)
		}
		const reads = this.options.readSummary?.()
		if (reads) {
			reads.records++
			reads.decoded_record_bytes += decoded.rawLength
		}
		return decoded
	}

	_fileManifest(record) {
		if (record?.id !== FILE_MANIFEST_ID || record.contentType !== FILE_MANIFEST_TYPE) return null
		let manifest
		try { manifest = JSON.parse(record.data) }
		catch { throw new Error('invalid chunked file manifest') }
		const { id, size, chunkBytes, digests, sha256: hash, contentType } = manifest ?? {}
		if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || !Number.isSafeInteger(size) ||
			!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > FILE_CHUNK_BYTES || size <= chunkBytes ||
			!Array.isArray(digests) || digests.length !== Math.ceil(size / chunkBytes) ||
			!digests.every(digest => typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)) ||
			typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || typeof contentType !== 'string')
			throw new Error('invalid chunked file manifest')
		return manifest
	}

	_readFileChunk(manifest, index) {
		const key = fileChunkPath(manifest.id, index)
		const entry = this._find(key)
		if (!isFileChunk(entry) || entry.kind !== 'record') throw new Error('file chunk ' + index + ' is missing')
		const part = this.segments?.[entry.segment] ?? this
		try {
			const chunk = part._getRecord(key)
			const size = Math.min(manifest.chunkBytes, manifest.size - index * manifest.chunkBytes)
			if (chunk.rawLength !== size || chunk.payloadSha256 !== manifest.digests[index]) throw new Error('file chunk ' + index + ' failed verification')
			const reads = this.options.readSummary?.()
			if (reads) reads.file_chunks++
			return chunk.data
		} finally {
			// A streaming scan should not retain a read window for every chunk's segment.
			part.windows.clear()
			part.groupCache?.clear()
		}
	}

	_fileView(record) {
		const manifest = this._fileManifest(record)
		if (!manifest) return { ...record, *read(start = 0, end = record.rawLength) {
			checkFileRange(start, end, record.rawLength)
			if (start < end) yield record.data.subarray(start, end)
		} }
		const store = this
		return { path: record.path, id: record.path, sequence: record.sequence, kind: 'record', chunked: true,
			contentType: manifest.contentType, rawLength: manifest.size, payloadSha256: manifest.sha256,
			*read(start = 0, end = manifest.size) {
				checkFileRange(start, end, manifest.size)
				for (let at = start; at < end;) {
					const index = Math.floor(at / manifest.chunkBytes)
					const offset = index * manifest.chunkBytes
					const bytes = store._readFileChunk(manifest, index)
					const stop = Math.min(end, offset + bytes.length)
					yield bytes.subarray(at - offset, stop - offset)
					at = stop
				}
			}
		}
	}

	openFile(virtualPath) {
		const key = safeVirtualPath(virtualPath)
		if (isFileChunk(this._find(key))) return null
		const record = this._getRecord(key)
		return record ? this._fileView(record) : null
	}

	*fileParts(entry) {
		yield entry
		if (entry.id !== FILE_MANIFEST_ID) return
		let manifest
		try { manifest = this._fileManifest(this._getRecord(entry.path)) }
		catch { return }
		if (!manifest) return
		for (let index = 0; index < manifest.digests.length; index++) {
			const part = this._find(fileChunkPath(manifest.id, index))
			if (isFileChunk(part) && part.kind === 'record') yield part
		}
	}

	filePartOwner(entry) {
		if (!isFileChunk(entry)) return entry.path
		const id = entry.path.slice(FILE_CHUNK_PREFIX.length).split('/')[0]
		for (const file of this.indexEntries) {
			if (file.kind !== 'record' || file.id !== FILE_MANIFEST_ID) continue
			try { if (this._fileManifest(this._getRecord(file.path))?.id === id) return file.path }
			catch { /* An unreadable manifest cannot identify this part. */ }
		}
		return null
	}

	get(virtualPath) {
		const key = safeVirtualPath(virtualPath)
		if (isFileChunk(this._find(key))) return null
		const record = this._getRecord(key)
		return record?.id === FILE_MANIFEST_ID && record.contentType === FILE_MANIFEST_TYPE ? this._collectFile(this._fileView(record)) : record
	}

	_collectFile({ read, ...file }) {
		if (file.rawLength > 0xffffffff) throw new Error('use openFile().read() to stream this file')
		return { ...file, data: Buffer.concat([...read()], file.rawLength) }
	}

	_getPageFrame(meta) {
		const page = this._cachedPage(meta.frameOffset, meta.frameLength)
		if (page.byOffset) {
			const record = page.byOffset.get(meta.pageOffset)
			if (!record || record.rawLength !== meta.pageLength) throw new Error('record range is outside its directory page')
			return { record }
		}
		const { raw, headerBytes } = page
		if (!Number.isSafeInteger(meta.pageOffset) || !Number.isSafeInteger(meta.pageLength) || meta.pageOffset < 0 ||
			meta.pageLength < headerBytes || meta.pageOffset + meta.pageLength > raw.length) throw new Error('record range is outside its packed page')
		return { frame: raw.subarray(meta.pageOffset, meta.pageOffset + meta.pageLength), headerBytes }
	}

	_mapFrame(entry, budget, dependency = false) {
		const { frameOffset: start, frameLength: length, pageOffset, kind } = entry
		const end = start + length
		const span = (start, end, kind) => ({ start, end, kind: dependency ? 'dependency' : kind })
		if (pageOffset !== undefined) return [span(start, end, 'page')]
		if (length < FRAME_HEADER_BYTES || budget.bytes < FRAME_HEADER_BYTES) {
			budget.limited = true
			return [span(start, end, 'selected')]
		}
		const header = this._readRange(start, FRAME_HEADER_BYTES)
		budget.bytes -= header.length
		const reference = header.subarray(0, 4).equals(PAYLOAD_REFERENCE_MAGIC)
		if (!reference && !header.subarray(0, 4).equals(FRAME_MAGIC)) return [span(start, end, 'selected')]
		const bodyStart = start + FRAME_HEADER_BYTES + header.readUInt16BE(14) + header.readUInt16BE(16) + header.readUInt16BE(18)
		if (bodyStart > end) return [span(start, end, 'selected')]
		const spans = [span(start, bodyStart, 'frame')]
		if (bodyStart < end) spans.push(span(bodyStart, end, reference ? 'reference' : kind === 'directory' ? 'frame' : 'selected'))
		const mode = header[5]
		if ((mode & 3) === 3 && start && budget.bytes >= FRAME_HEADER_BYTES) {
			const dictionary = this._readRange(0, FRAME_HEADER_BYTES)
			budget.bytes -= dictionary.length
			if (dictionary.subarray(0, 4).equals(DICTIONARY_MAGIC)) {
				const dictionaryEnd = frameLengthFromHeader(dictionary)
				if (dictionaryEnd <= start) spans.push({ start: 0, end: dictionaryEnd, kind: 'dependency' })
			}
		}
		if (!reference && !(mode & FRAME_BLOCK_REFERENCES)) return spans
		const bytesToRead = reference ? Math.min(24, end - bodyStart) : end - bodyStart
		if (bytesToRead > budget.bytes || dependency && reference) {
			budget.limited = true
			return spans
		}
		budget.bytes -= bytesToRead
		if (reference) {
			const reader = pageReader(this._readRange(bodyStart, bytesToRead))
			const offset = reader.number()
			const length = reader.number()
			const pageOffset = reader.number() - 1
			if (length >= FRAME_HEADER_BYTES && offset + length <= start) {
				for (const child of this._mapFrame({ frameOffset: offset, frameLength: length, pageOffset: pageOffset < 0 ? undefined : pageOffset }, budget, true)) spans.push(child)
			}
		} else {
			let block = Buffer.alloc(0)
			let base = bodyStart
			const seen = new Set()
			for (let cursor = bodyStart; cursor + 2 <= end;) {
				if (cursor + Math.min(10, end - cursor) > base + block.length) {
					base = cursor
					block = this._readRange(base, Math.min(64 * 1024, end - base))
				}
				const type = block[cursor++ - base]
				const length = block[cursor++ - base]
				if (type === 0) cursor += length
				else if (type === 1 && cursor + 8 <= end) {
					const offset = Number(block.readBigUInt64BE(cursor - base))
					const key = offset + ':' + length
					if (offset + length <= cursor - 2 && !seen.has(key)) {
						seen.add(key)
						spans.push({ start: offset, end: offset + length, kind: 'dependency' })
					}
					cursor += 8
				} else break
			}
		}
		return spans
	}

	_cachedPage(offset, length) {
		const reads = this.options.readSummary?.()
		let page = this.pageCache.get(offset)
		if (page) {
			if (reads) reads.page_cache.hits++
			this.pageCache.delete(offset)
		} else {
			const start = reads && performance.now()
			if (reads) reads.page_cache.misses++
			page = this._readPage(offset, length)
			if (reads) reads.page_cache.load_ms += performance.now() - start
		}
		this.pageCache.set(offset, page)
		if (this.pageCache.size > this.pageCacheLimit) this.pageCache.delete(this.pageCache.keys().next().value)
		return page
	}

	_primePages() {
		const pages = new Map()
		for (const { frameOffset, frameLength, pageOffset, pageLength } of this.indexEntries) {
			if (pageOffset === undefined) continue
			const previous = pages.get(frameOffset)
			const end = pageOffset + pageLength
			if (!previous || end > previous.end) pages.set(frameOffset, { frameLength, end })
			if (pages.size > PAGE_PREFETCH_LIMIT) return
		}
		const decodedBytes = [...pages.values()].reduce((total, { end }) => total + end, 0)
		if (decodedBytes > SMALL_TAPE_READ_LIMIT) return
		this.pageCacheLimit = Math.max(PAGE_CACHE_LIMIT, pages.size)
		for (const [offset, { frameLength }] of [...pages].sort((a, b) => a[0] - b[0])) {
			try { this.pageCache.set(offset, this._readPage(offset, frameLength)) }
			catch { /* Leave unreadable pages for get() and verify() to report. */ }
		}
	}

	_readPage(offset, length) {
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < FRAME_HEADER_BYTES ||
			length > FRAME_HEADER_BYTES + MAX_PAGE_BYTES || offset + length > this.info.indexOffset) throw new Error('packed page range is invalid')
		if (this.aligned) {
			// The page digest covers every record, including metadata. Read only its
			// data symbols on healthy tapes and use the full parity path on error.
			const frame = this._readAlignedBytes(offset, length)
			if (frame) {
				try { return decodePage(frame) }
				catch { /* Retry with per-cell checks and parity reconstruction. */ }
			}
		}
		return decodePage(this._readRange(offset, length))
	}

	_readAlignedBytes(offset, length) {
		const output = Buffer.allocUnsafe(length)
		const { groupBytes, rowDataBytes, groupCount } = this.info
		const binary = this.rowLayout === ROW_LAYOUTS.binary
		const stride = binary ? TAPE_ROW_CHARS : ROW_DECODED_BYTES
		let currentFirst = -1
		let window
		for (let written = 0; written < length;) {
			const position = offset + written
			const group = Math.floor(position / groupBytes)
			const physical = physicalGroup(group, groupCount)
			const first = Math.floor(physical / WINDOW_GROUPS) * WINDOW_GROUPS
			if (first !== currentFirst) {
				window = this._loadWindow(first)
				if (!window.data) return null
				if (binary) window.symbols = window.data
				else if (window.symbols === undefined) {
					// Each Braille glyph encodes the low byte of its Unicode code point.
					// Callers validate a digest before trusting bytes from this shortcut.
					const decoded = window.data.toString(this.rowLayout.encoding)
					window.symbols = decoded.length === window.count * PARITY_SHARDS * ROW_DECODED_BYTES ? Buffer.from(decoded, 'latin1') : null
				}
				if (!window.symbols) return null
				currentFirst = first
			}
			const stripe = Math.floor(position % groupBytes / rowDataBytes)
			const row = (stripe * window.count + physical - first) * stride
			const within = position % rowDataBytes
			const count = Math.min(length - written, rowDataBytes - within)
			window.symbols.copy(output, written, row + within, row + within + count)
			written += count
		}
		return output
	}

	*entries(options = {}) {
		this.assertOpen()
		const prefix = options.prefix ? safeVirtualPath(options.prefix).replace(/\/?$/, '/') : ''
		const after = prefix + String(options.after || '')
		for (let i = this._lowerBound(after); i < this.indexEntries.length; i++) {
			const item = this.indexEntries[i]
			if (hiddenRecord(item)) continue
			if (prefix && !item.path.startsWith(prefix)) break
			if (item.kind !== 'record' || item.path === after) continue
			yield { ...item }
		}
	}

	*scan(options = {}) {
		for (const record of this._scanRecords(options)) {
			if (record.id !== FILE_MANIFEST_ID || record.contentType !== FILE_MANIFEST_TYPE) yield record
			else {
				const file = this._fileView(record)
				yield options.streamFiles ? file : this._collectFile(file)
			}
		}
	}

	*_scanRecords(options) {
		this.assertOpen()
		if (this.segments) {
			for (const [index, part] of this.segments.entries()) {
				if (part.indexEntries.every(hiddenRecord)) continue
				for (const record of part._scanRecords(options)) if (this._find(record.path)?.segment === index) yield record
			}
			return
		}
		const prefix = options.prefix ? safeVirtualPath(options.prefix).replace(/\/?$/, '/') : ''
		const after = prefix + String(options.after || '')
		for (const item of this._scanFrames()) {
			const { frame, record, headerBytes } = item
			if (!record && frame[5] & 4) continue
			const key = record?.path ?? decodeFramePath(frame, headerBytes)
			if (key <= after || (prefix && !key.startsWith(prefix))) continue
			const meta = this._find(key)
			if (hiddenRecord(meta)) continue
			if (!meta || meta.kind !== 'record' || !this._matchesFrame(meta, item)) throw new Error('record metadata disagrees with tape index')
			yield record ? this._readDirectoryRecord(record, meta) : this._decodeFrame(frame, meta, headerBytes)
		}
	}

	list(directory = '', options = {}) {
		this.assertOpen()
		const prefix = directory ? safeVirtualPath(directory).replace(/\/?$/, '/') : ''
		const after = String(options.after || '')
		const limit = Math.max(1, Math.min(10000, Number(options.limit) || 100))
		const found = new Map()
		for (let i = this._lowerBound(prefix + after); i < this.indexEntries.length; i++) {
			const item = this.indexEntries[i]
			if (hiddenRecord(item)) continue
			if (!item.path.startsWith(prefix)) break
			const rest = item.path.slice(prefix.length)
			if (!rest) continue
			const slash = rest.indexOf('/')
			if (slash >= 0) {
				const name = rest.slice(0, slash)
				if (name > after && !found.has(name)) found.set(name, { name, type: 'directory', path: prefix + name })
			} else if (rest > after) {
				found.set(rest, { name: rest, type: item.kind === 'directory' ? 'directory' : 'file', path: item.path, deleted: item.kind === 'tombstone', metadata: item })
			}
		}
		return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).slice(0, limit)
	}

	readEntry(meta) { return this.get(meta.path) }

	verify(options = {}) {
		const chunks = new Map()
		const report = this._verifyRecords(options, chunks)
		const unreadableFiles = []
		for (const { path: key, kind, id } of this.indexEntries) {
			if (kind !== 'record' || id !== FILE_MANIFEST_ID) continue
			try {
				const manifest = this._fileManifest(this._getRecord(key))
				if (!manifest) continue
				for (const [index, hash] of manifest.digests.entries()) {
					const name = fileChunkPath(manifest.id, index)
					const expectedBytes = Math.min(manifest.chunkBytes, manifest.size - index * manifest.chunkBytes)
					const chunk = chunks.get(name)
					if (this._find(name)?.kind !== 'record' || chunk?.hash !== hash || chunk.bytes !== expectedBytes)
						throw new Error('file chunk ' + index + ' is missing or damaged')
				}
			} catch (error) { unreadableFiles.push({ path: key, reason: error.message }) }
		}
		if (unreadableFiles.length) {
			report.unreadable_files = unreadableFiles
			report.unreadable_records = (report.unreadable_records ?? 0) + unreadableFiles.length
			report.repairable = false
		}
		return report
	}

	_verifyRecords(options = {}, chunks) {
		this.assertOpen()
		if (this.segments) {
			const segments = this.segments.map((part, index) => part._verifyRecords(options.progress ? {
				...options, progress: event => options.progress({ ...event, segment: index + 1, total_segments: this.segments.length })
			} : options, chunks))
			return { ...segments.reduce((total, part) => {
				const { first_affected_sequence } = part
				if (total.first_affected_row === undefined && first_affected_sequence !== undefined)
					total.first_affected_row = (total.rows ?? 0) + first_affected_sequence
				for (const key of ['rows', 'missing_rows', 'damaged_rows', 'affected_rows', 'damaged_cells', 'repaired_groups', 'unrecoverable_groups',
					'verified_records', 'unreadable_records', 'physical_byte_delta', 'geometry_issues']) total[key] = (total[key] || 0) + (part[key] || 0)
				return total
			}, {}), redundancy: this.describe().redundancy, payload_recovery: segments.every(part => part.payload_recovery),
				repairable: segments.every(part => part.repairable), segments }
		}
		const report = { present_rows: 0, damaged_rows: 0, damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0, verified_records: 0, next_group: 0 }
		const rememberChunk = record => {
			if (chunks && record.kind === 'record' && isFileChunk(record))
				chunks.set(record.path, { bytes: record.rawLength, hash: record.payloadSha256 ?? sha256(record.view) })
		}
		try {
			this.groupCache?.clear()
			this.blockCache.clear()
			this.pageCache.clear()
			this.blockCacheUsed = 0
			this.windows.clear()
			let frames = 0
			for (const item of this._scanFrames(report, options)) {
				const { frame, record, headerBytes } = item
				const key = record?.path ?? decodeFramePath(frame, headerBytes) + ((frame[5] & 4) && frame.readUInt32BE(20) === 1 ? '/' : '')
				const meta = this._find(key)
				if (!meta || !this._matchesFrame(meta, item)) throw new Error('record frame disagrees with tape index')
				const decoded = record ? this._checkDirectoryRecord(record, meta) : this._decodeFrame(frame, { ...meta, path: key.replace(/\/$/, '') }, headerBytes)
				if (decoded.kind !== meta.kind) throw new Error('record kind disagrees with tape index')
				rememberChunk(decoded)
				if (decoded.kind === 'record') report.verified_records++
				frames++
			}
			if (frames !== this.indexEntries.length) throw new Error('frame count disagrees with tape index')
		} catch (error) {
			report.error ??= error.message
			// An unreadable frame or group can stop the record scanner. Still audit every remaining stripe.
			for (let group = report.next_group; group < this.info.groupCount; group++) {
				try { this._readGroup(group, report, true) }
				catch (failure) { if (failure.code !== 'TAPE_GROUP') throw failure }
			}
			report.verified_records = 0
			report.unreadable_records = 0
			for (const { kind, path } of this.indexEntries) {
				if (kind !== 'record') continue
				try { rememberChunk(this._getRecord(path)); report.verified_records++ }
				catch { report.unreadable_records++ }
			}
		}
		this.stats.damaged_cells = report.damaged_cells
		this.stats.repaired_groups = report.repaired_groups
		const missing = this.rows.length - report.present_rows
		const physicalDelta = this.end - this.start - this.rows.length * this.rowLayout.bytes
		const { next_group, ...details } = report
		return { rows: this.rows.length, missing_rows: missing, affected_rows: missing + report.damaged_rows,
			first_affected_row: report.first_affected_sequence,
			redundancy: this.info.redundant ? 'reed-solomon' : 'none', payload_recovery: this.info.redundant,
			physical_byte_delta: physicalDelta, geometry_issues: Number(physicalDelta !== 0 || this.rows.reordered.size > 0), ...details, repairable: !report.error }
	}

	repair(options = {}) {
		this.assertOpen()
		if (this.readOnly || this.pending.size) throw new Error('repair requires a writable tape with no staged writes')
		return this._withWriteLock(() => this._repairAndRestore(options), true)
	}

	_repairAndRestore(options, formatUpgrade = null) {
		const audit = this.verify(options)
		const repair = audit.damaged_cells && !formatUpgrade ? this._repairSlots(audit, options) :
			{ ...repairStatus(audit), repaired_rows: 0, repaired_cells: 0, reconstructed_rows: 0, reconstructed_cells: 0 }
		if (!formatUpgrade && !repair.recovery_required && !(this.segments || [this]).some(part => part.rebuiltRecoveryIndex)) return repair

		// A row-width change or insertion shifts the rest of the tape. Install a
		// verified candidate atomically and retain the prior file through a hard link.
		const stage = this.filePath + '.restore-' + crypto.randomUUID() + '.tmp'
		try {
			if (formatUpgrade) options.progress?.({ phase: 'format-upgrade', ...formatUpgrade })
			const remaining = repair.repaired_rows ? { ...audit, repairable: repair.verified, missing_rows: repair.missing_rows,
				damaged_rows: repair.remaining_damaged_rows, affected_rows: repair.missing_rows + repair.remaining_damaged_rows } : audit
			const result = this._buildRecovery(stage, formatUpgrade ? ROW_LAYOUTS.binary : this.rowLayout, remaining, options)
			if (formatUpgrade) options.progress?.({ phase: 'format-upgrade-ready', tape_bytes: result.tape_bytes })
			this._checkWriteSnapshot()
			const previous = this.filePath + (formatUpgrade ? '.before-upgrade-' : '.before-recovery-') + crypto.randomUUID() + '.bak'
			fs.linkSync(this.filePath, previous)
			this.close(false)
			let installed = false
			try {
				fs.renameSync(stage, this.filePath)
				installed = true
			} finally {
				if (!installed) fs.rmSync(previous, { force: true })
				this._reload()
			}
			options.progress?.({ phase: formatUpgrade ? 'format-upgrade-installed' : 'recovery-installed',
				records: result.records, omitted_records: result.omitted_records })
			return { ...repair, ...result, previous, layout_restored: true,
				...(formatUpgrade && { format_upgrade: { ...formatUpgrade, candidate_bytes: result.tape_bytes } }),
				repaired_rows: result.exact_rows ? audit.affected_rows : repair.repaired_rows,
				missing_rows: 0, remaining_damaged_rows: 0, remaining_damaged_cells: 0,
				unreadable_records: 0, unrecoverable_groups: 0, first_affected_row: undefined, recovery_required: false }
		} finally { fs.rmSync(stage, { force: true }) }
	}

	recoverBinary(destination, options = {}) {
		this.assertOpen()
		if (this.pending.size) throw new Error('commit or discard staged writes before recovering a copy')
		const target = path.resolve(destination)
		if (fs.existsSync(target)) throw new Error('recovery output already exists; choose another path')
		this._checkWriteSnapshot()
		const stage = target + '.recover-' + crypto.randomUUID() + '.tmp'
		try {
			const result = this._buildRecovery(stage, ROW_LAYOUTS.binary, this.verify(options), options)
			this._checkWriteSnapshot()
			fs.linkSync(stage, target)
			return result
		} finally { fs.rmSync(stage, { force: true }) }
	}

	_buildRecovery(stage, layout, audit, options) {
		const oldParts = this.segments || [this]
		const rebuiltIndexes = oldParts.filter(part => part.rebuiltRecoveryIndex).length
		const exact = audit.repairable && !rebuiltIndexes
		const omitted = [...(audit.unreadable_files ?? [])]
		let records = 0
		let storedRecords = 0
		let check
		try {
			if (exact) {
				this._writeRecoveredRows(stage, layout, options)
				for (const entry of this.indexEntries) if (entry.kind === 'record') {
					storedRecords++
					if (!hiddenRecord(entry)) records++
				}
			} else {
				const source = this
				const directories = source.indexEntries.filter(entry => entry.kind === 'directory').map(entry => entry.path)
				const skipped = new Set(omitted.map(entry => entry.path))
				const retained = new Set()
				for (const entry of source.indexEntries) {
					if (entry.id !== FILE_MANIFEST_ID || entry.kind !== 'record' || skipped.has(entry.path)) continue
					const manifest = source._fileManifest(source._getRecord(entry.path))
					if (manifest) retained.add(manifest.id)
				}
				function* readableFiles() {
					let examined = 0
					for (const entry of source.indexEntries) {
						if (entry.kind !== 'record' || skipped.has(entry.path) || isFileChunk(entry) &&
							!retained.has(entry.path.slice(FILE_CHUNK_PREFIX.length).split('/')[0])) continue
						let record
						try { record = source._getRecord(entry.path) }
						catch (error) { omitted.push({ path: entry.path, reason: error.message }) }
						if (++examined % 128 === 0) options.progress?.({ phase: 'recover-files', records: examined })
						if (!record) continue
						storedRecords++
						if (!hiddenRecord(entry)) records++
						yield { ...record, value: record.data }
					}
				}
				TapeStore._writeTape(stage, readableFiles(), { extraDirectories: directories, compressionMethod: 'brotli',
					compressionLevel: DEFAULT_BROTLI_QUALITY, redundancy: true }, layout)
			}
			options.progress?.({ phase: 'recover-verifying', records })
			check = TapeStore.open(stage, { readOnly: true, prefetchPages: false })
			const verified = check.verify()
			const newParts = check.segments || [check]
			const liveRecords = check.indexEntries.filter(entry => entry.kind === 'record').length
			if (check.rowLayout !== layout || !verified.repairable || verified.affected_rows || verified.geometry_issues || liveRecords !== storedRecords ||
				exact && (oldParts.length !== newParts.length || newParts.some((part, i) => part.indexDigest !== oldParts[i].indexDigest))) {
				throw new Error('recovery output failed verification')
			}
			return { records, omitted_records: omitted.length, omitted, source_bytes: this.openSize, tape_bytes: check.openSize,
				exact_rows: exact, rebuilt_indexes: rebuiltIndexes, recovered_rows: exact ? audit.affected_rows : 0,
				source_missing_rows: audit.missing_rows, source_damaged_rows: audit.damaged_rows, verified: true }
		} finally { check?.close(false) }
	}

	_writeRecoveredRows(target, layout, options) {
		const fd = fs.openSync(target, 'wx')
		const parts = this.segments || [this]
		const total = parts.reduce((sum, part) => sum + part.info.groupCount, 0)
		let completed = 0
		try {
			for (const part of parts) {
				const { archiveId, groupCount, sourceLength, indexOffset, redundant } = part.info
				const cellsPerRow = redundant ? 2 : 3
				const report = { damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
				for (let first = 0; first < groupCount; first += WINDOW_GROUPS) {
					const count = Math.min(WINDOW_GROUPS, groupCount - first)
					const window = Buffer.allocUnsafe(count * PARITY_SHARDS * layout.bytes)
					for (let local = 0; local < count; local++) {
						const group = (first + local + groupCount - Math.floor(groupCount / 2)) % groupCount
						part._readGroup(group, report, true, shards => {
							for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
								const cell = stripe * cellsPerRow
								const row = TapeStore._rowBuffer(archiveId, group, stripe, sourceLength, indexOffset, shards[cell], shards[cell + 1],
									shards[redundant ? DATA_SHARDS + stripe : cell + 2], redundant, layout, false)
								row.copy(window, (stripe * count + local) * layout.bytes)
							}
						})
					}
					writeAll(fd, window, null)
					completed += count
					options.progress?.({ phase: 'recover-rows', groups: completed, total_groups: total })
				}
			}
			fs.fsyncSync(fd)
		} finally { fs.closeSync(fd) }
	}

	_repairSlots(audit, options) {
		let repairedRows = 0
		let repairedCells = 0
		let reconstructedRows = 0
		let reconstructedCells = 0
		let tracedGroups = 0
		let remainingGroups = 0
		const parts = this.segments || [this]
		try {
			for (const [i, part] of parts.entries()) {
				if (!(audit.segments?.[i] ?? audit).damaged_cells) continue
				const { archiveId, groupCount, sourceLength, indexOffset } = part.info
				const layout = part.rowLayout
				const fixedOffsets = part.end - part.start === part.rows.length * layout.bytes && !part.rows.reordered.size &&
					part.rows.runs.every(run => run.offset === part.start + run.first * layout.bytes)
				const original = Buffer.allocUnsafe(layout.bytes)
				const report = { damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
				for (let group = 0; group < groupCount; group++) {
					const trace = options.trace && tracedGroups < 64
					const writeRecovered = (shards, bad, parityUsed) => {
						if (!bad.length) return
						const byStripe = new Map()
						const targets = []
						for (const cell of bad) {
							const stripe = cell < DATA_SHARDS ? cell >>> 1 : cell - DATA_SHARDS
							const existing = byStripe.get(stripe)
							if (existing) existing.push(cell)
							else byStripe.set(stripe, [cell])
						}
						for (const [stripe, cells] of byStripe) {
							const sequence = rowSequence(group, stripe, groupCount)
							const found = part._rowOffset(sequence)
							const offset = found >= 0 ? found : fixedOffsets ? part.start + sequence * layout.bytes : -1
							if (trace) for (const cell of cells) {
								const column = cell < DATA_SHARDS ? (cell % 2) * TAPE_SYMBOL_BYTES : 2 * TAPE_SYMBOL_BYTES
								targets.push({ cell, stripe, column, row_offset: offset < 0 ? null : offset, hex: shards[cell].toString('hex') })
							}
							if (offset < 0) {
								reconstructedRows++
								reconstructedCells += cells.length
								continue
							}
							if (readInto(this.fd, original, layout.bytes, offset) !== layout.bytes) throw new Error('tape changed during physical repair')
							const restored = TapeStore._rowBuffer(archiveId, group, stripe, sourceLength, indexOffset,
								shards[2 * stripe], shards[2 * stripe + 1], shards[DATA_SHARDS + stripe], true, layout)
							// Only change erased bytes. An interrupted write cannot damage a healthy cell.
							for (let at = 0; at < layout.bytes;) {
								if (original[at] === restored[at]) { at++; continue }
								const start = at++
								while (at < layout.bytes && original[at] !== restored[at]) at++
								writeAll(this.fd, restored.subarray(start, at), offset + start)
							}
							repairedRows++
							repairedCells += cells.length
						}
						if (trace) {
							tracedGroups++
							const sources = parityUsed.map(stripe => ({ cell: DATA_SHARDS + stripe, stripe, column: 2 * TAPE_SYMBOL_BYTES,
								row_offset: part._rowOffset(rowSequence(group, stripe, groupCount)), hex: shards[DATA_SHARDS + stripe].toString('hex') }))
							const intact = Array.from({ length: DATA_SHARDS }, (_, cell) => cell).find(cell => !bad.includes(cell))
							options.progress?.({ phase: 'repair-group', segment: i + 1, group, sources, targets,
								data_sample: { cell: intact, hex: shards[intact].toString('hex') },
								surviving_data_cells: DATA_SHARDS - bad.filter(cell => cell < DATA_SHARDS).length })
						} else if (options.trace) remainingGroups++
					}
					try { part._readGroup(group, report, true, writeRecovered, trace) }
					catch (error) { if (error.code !== 'TAPE_GROUP') throw error }
					if ((group + 1) % 1024 === 0 || group + 1 === groupCount) options.progress?.({ phase: 'repair', segment: i + 1, groups: group + 1, total_groups: groupCount })
				}
			}
		} finally {
			if (repairedRows) { fs.fsyncSync(this.fd); this._reload() }
		}
		if (options.trace) options.progress?.({ phase: 'repair-durable', repaired_rows: repairedRows, repaired_cells: repairedCells,
			reconstructed_rows: reconstructedRows, omitted_groups: remainingGroups })
		const remaining = repairedRows ? this.verify(options) : audit
		return { ...repairStatus(remaining), repaired_rows: repairedRows, repaired_cells: repairedCells,
			reconstructed_rows: reconstructedRows, reconstructed_cells: reconstructedCells }
	}

	_matchesFrame(meta, { offset, length, pageOffset, frame, record }) {
		return meta.frameOffset === offset && meta.frameLength === length && meta.pageOffset === pageOffset &&
			(pageOffset === undefined || meta.pageLength === (record?.rawLength ?? frame.length))
	}

	_checkDirectoryRecord(record, meta) {
		if (meta && (meta.path !== record.path || meta.id !== record.id || meta.sequence !== record.sequence)) throw new Error('page record disagrees with tape index')
		return record
	}

	_readDirectoryRecord(record, meta) {
		this._checkDirectoryRecord(record, meta)
		const { id, path, contentType, sequence, rawLength, kind, view } = record
		const payloadSha256 = record.payloadSha256 ??= sha256(view)
		return { id, path, contentType, sequence, rawLength, kind, payloadSha256, data: Buffer.from(view) }
	}

	_decodeFrame(frame, meta, headerBytes = FRAME_HEADER_BYTES) {
		if (meta.pageOffset !== undefined) {
			if (frame[5] & 0x87) throw new Error('invalid record in packed page')
			return decodeRecord(frame, meta, undefined, undefined, undefined, headerBytes)
		}
		if ((frame[5] & 3) === 3 && !this.dictionary) this._loadDictionary()
		const readBlock = (offset, length) => this._readDedupeBlock(offset, length)
		// Frames larger than the cache would evict their own blocks while warming it.
		// Later references can still load the exact blocks they need from the tape.
		const cacheBlock = frame.length <= this.blockCacheBytes ? (offset, block) => this._cacheDedupeBlock(offset, block) : undefined
		const readPayload = frame.subarray(0, 4).equals(PAYLOAD_REFERENCE_MAGIC) ? (offset, length, pageOffset) => {
			if (pageOffset >= 0) return pagePayload(this._cachedPage(offset, length), pageOffset)
			const source = this._readRange(offset, length)
			if (!source.subarray(0, 4).equals(FRAME_MAGIC) || source[5] & 4) throw new Error('payload reference target is not a canonical record')
			if ((source[5] & 3) === 3 && !this.dictionary) this._loadDictionary()
			return decodeRecord(source, { frameOffset: offset }, readBlock, undefined, this.dictionary).data
		} : undefined
		return decodeRecord(frame, meta, readBlock, cacheBlock, this.dictionary, headerBytes, readPayload)
	}

	rebuildIndex() {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		const records = new Map()
		const directories = new Set()
		for (const part of this.segments || [this]) {
			for (const { frame, record, offset, pageOffset, headerBytes } of part._scanFrames()) {
				const { data, ...decoded } = record ? part._readDirectoryRecord(record) : part._decodeFrame(frame, { frameOffset: offset, pageOffset }, headerBytes)
				if (decoded.kind === 'directory') directories.add(decoded.path)
				else records.set(decoded.path, { ...decoded, value: data })
			}
		}
		const pathEntries = [...records.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		const result = this._replace(pathEntries, directories)
		return { records: pathEntries.filter(item => item.kind === 'record').length, rebuilt: true, previous: result.previous, tape_bytes: result.tape_bytes }
	}

	_replace(records, extraDirectories = []) {
		return this._withWriteLock(() => this._replaceLocked(records, extraDirectories))
	}

	_replaceLocked(records, extraDirectories) {
		const temp = this.filePath + '.rewrite-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
		const backup = this.filePath + '.previous-' + Date.now()
		const result = TapeStore._writeTape(temp, records, { ...this.options, extraDirectories, redundancy: this._redundant() }, this.rowLayout)
		try { this._checkWriteSnapshot() }
		catch (error) {
			fs.rmSync(temp, { force: true })
			throw error
		}
		fs.closeSync(this.fd)
		this.closed = true
		try {
			fs.renameSync(this.filePath, backup)
			fs.renameSync(temp, this.filePath)
		} catch (error) {
			if (!fs.existsSync(this.filePath) && fs.existsSync(backup)) fs.renameSync(backup, this.filePath)
			try { fs.rmSync(temp, { force: true }) } catch {}
			throw error
		}
		this._reload()
		return { ...result, previous: backup }
	}

	add(record) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (this.writingFile) throw new Error('a streaming file write is in progress')
		const virtualPath = safeVirtualPath(record && record.path)
		if (virtualPath === MAINTENANCE_PATH || isFileChunk(this._find(virtualPath))) throw new Error('reserved tape path')
		if (!record || typeof record !== 'object') throw new Error('add expects {id, path, value, contentType}')
		const sequence = this.pending.get(virtualPath)?.sequence ?? this.nextSequence + this.pending.size
		this.pending.set(virtualPath, { ...record, path: virtualPath, kind: 'record', sequence })
		return sequence
	}

	delete(virtualPath, id) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (this.writingFile) throw new Error('a streaming file write is in progress')
		const key = safeVirtualPath(virtualPath)
		if (key === MAINTENANCE_PATH || isFileChunk(this._find(key))) throw new Error('reserved tape path')
		const sequence = this.pending.get(key)?.sequence ?? this.nextSequence + this.pending.size
		this.pending.set(key, { kind: 'tombstone', id: String(id == null ? key : id), path: key, sequence })
		return sequence
	}

	_checkWriteSnapshot(allowRecovery = false) {
		const current = fs.statSync(this.filePath)
		const opened = fs.fstatSync(this.fd)
		const changed = () => new Error('tape changed since it was opened')
		const sameFile = current.dev === opened.dev && current.ino === opened.ino
		if (sameFile && current.size === (this.openSize ?? 0) &&
			(this.openMtime === undefined || current.mtimeMs === this.openMtime)) return
		if (!allowRecovery) throw changed()
		const transaction = sameFile && this._maintenanceTail(current.size)
		if (transaction) {
			this._finishMaintenance(transaction)
			this._reload()
			return
		}
		// Compaction can use fresh physical row positions when the logical tape is identical.
		const previous = this.segments || [this]
		this._reload(reopened => {
			const snapshot = fs.fstatSync(reopened.fd)
			const parts = reopened.segments || [reopened]
			if (snapshot.dev !== current.dev || snapshot.ino !== current.ino || snapshot.size !== current.size ||
				snapshot.mtimeMs !== current.mtimeMs || reopened.openMtime !== snapshot.mtimeMs ||
				reopened.rowLayout.encoding !== this.rowLayout.encoding || parts.length !== previous.length ||
				parts.some((part, i) => !part._sameSegment(previous[i].info) || part.indexDigest !== previous[i].indexDigest)) throw changed()
		})
	}

	_withWriteLock(action, allowRecovery = false) {
		this.options.activity?.('Acquiring write lock', { generation: Number(this.generation) })
		return tapeLock(this.filePath, () => {
			this.options.activity?.('Write lock acquired', { generation: Number(this.generation) })
			this._checkWriteSnapshot(allowRecovery)
			return action()
		})
	}

	commit({ skipIdenticalFiles = false } = {}) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (this.writingFile) throw new Error('a streaming file write is in progress')
		if (!this.pending.size) return { generation: Number(this.generation), changed: 0 }
		return this._withWriteLock(() => {
			const pending = [...this.pending.values()]
			const records = skipIdenticalFiles ? pending.filter(record => !this._matchesFileContents(record)) : pending
			this.options.activity?.('Commit prepared', { staged_records: pending.length, changed_records: records.length,
				identical_files: pending.length - records.length })
			if (records.length) return this._appendLocked(records)
			this.pending.clear()
			return { generation: Number(this.generation), changed: 0, appended_bytes: 0, tape_bytes: this.openSize }
		})
	}

	_matchesFileContents({ path, value, contentType, kind }) {
		if (kind !== 'record' || !Buffer.isBuffer(value)) return false
		const entry = this._find(path)
		if (entry?.kind !== 'record') return false
		try {
			if (entry.pageOffset === undefined && entry.id !== FILE_MANIFEST_ID) {
				const part = this.segments?.[entry.segment] ?? this
				const header = part._readRange(entry.frameOffset, FRAME_HEADER_BYTES)
				if (header.readUInt32BE(20) !== value.length) return false
			}
			const file = this.openFile(path)
			if (file.contentType !== contentType || file.rawLength !== value.length) return false
			let offset = 0
			for (const bytes of file.read()) {
				if (!bytes.equals(value.subarray(offset, offset + bytes.length))) return false
				offset += bytes.length
			}
			return offset === value.length
		} catch {
			// A bad prior record must not count as a successful replay.
			return false
		}
	}

	_appendLocked(records) {
		const changed = records.length
		const start = this.openSize ?? 0
		const part = this._appendSegment(this._retireFileChunks(records), start, this.generation)
		this._publishSegments([part])
		this.options.activity?.('Index published', { generation: Number(this.generation), segments_written: 1,
			changed_records: changed, tape_bytes: this.openSize })
		return { generation: Number(this.generation), changed, appended_bytes: part.end - start, tape_bytes: this.openSize }
	}

	_appendSegment(records, start, generation, options) {
		records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		const temp = this.filePath + '.append-' + crypto.randomUUID() + '.tmp'
		const segmentId = (Number(generation) + 1) & 0xffff
		const pack = { ...this.options, ...options, deduplicateRecords: false, deltaRecords: false,
			extraDirectories: [], segmentId, redundancy: this._redundant() }
		const activity = this.options.activity
		if (activity) {
			const progress = pack.progress
			activity('Packing segment', { segment_id: segmentId, destination_offset: start, records: records.length,
				paths: records.slice(0, 16).map(record => record.path), compression: pack.compressionMethod ?? 'brotli',
				redundant: pack.redundancy })
			pack.progress = event => {
				progress?.(event)
				if (event.groups === undefined) activity('Records packed', { segment_id: segmentId, ...event })
				else activity('Candidate rows encoded', { segment_id: segmentId, phase: event.phase, groups: event.groups,
					total_groups: event.total_groups, rows_encoded: event.groups * PARITY_SHARDS })
			}
		}
		try {
			const result = TapeStore._writeTape(temp, records, pack, this.rowLayout)
			activity?.('Segment packed', { segment_id: segmentId, destination_offset: start, ...result })
			checkTapeSize(this.options, start + result.tape_bytes)
			const input = fs.openSync(temp, 'r')
			try {
				const buffer = Buffer.allocUnsafe(1024 * 1024)
				for (let offset = 0; offset < result.tape_bytes;) {
					const read = fs.readSync(input, buffer, 0, buffer.length, offset)
					if (!read) throw new Error('staged tape is truncated')
					writeAll(this.fd, buffer.subarray(0, read), start + offset)
					if (activity) {
						const rows = Math.floor((offset + read) / result.row_bytes)
						activity('Writing tape rows', { segment_id: segmentId, byte_offset: start + offset, bytes_written: read,
							segment_bytes_written: offset + read, segment_bytes: result.tape_bytes, rows_written: rows,
							rows_total: result.rows, cells_written: rows * 3,
							parity_cells_written: result.redundancy === 'none' ? 0 : rows })
					}
					offset += read
				}
				fs.fsyncSync(this.fd)
				activity?.('Tape rows synced to disk', { segment_id: segmentId, byte_offset: start, bytes: result.tape_bytes,
					rows: result.rows, cells: result.rows * 3 })
				return this._readAppendedSegment(start, start + result.tape_bytes)
			} catch (error) {
				fs.ftruncateSync(this.fd, start)
				fs.fsyncSync(this.fd)
				this.openMtime = fs.fstatSync(this.fd).mtimeMs
				activity?.('Segment write rolled back', { segment_id: segmentId, restored_bytes: start, message: error.message }, 'error')
				throw error
			} finally { fs.closeSync(input) }
		} finally { fs.rmSync(temp, { force: true }) }
	}

	_retireFileChunks(records) {
		const replaced = records.filter(record => this._find(record.path)?.id === FILE_MANIFEST_ID)
		if (!replaced.length) return records
		const retained = new Set(records.map(({ id, contentType, value }) => this._fileManifest({ id, contentType, data: value })?.id))
		let sequence = records.reduce((next, record) => Math.max(next, record.sequence + 1), this.nextSequence)
		for (const record of replaced) {
			const prior = this._fileManifest(this._getRecord(record.path))
			if (!prior || retained.has(prior.id)) continue
			for (let index = 0; index < prior.digests.length; index++) {
				const key = fileChunkPath(prior.id, index)
				if (isFileChunk(this._find(key))) records.push({ path: key, id: FILE_CHUNK_ID, sequence: sequence++, kind: 'tombstone' })
			}
		}
		return records
	}

	async writeFile(virtualPath, source, { size, chunkBytes = FILE_CHUNK_BYTES, contentType = 'application/octet-stream' } = {}) {
		this.assertOpen()
		if (this.readOnly || this.pending.size || this.writingFile) throw new Error('streaming writes need a writable tape with no pending writes')
		const key = safeVirtualPath(virtualPath)
		if (key === MAINTENANCE_PATH || isFileChunk(this._find(key))) throw new Error('reserved tape path')
		if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > FILE_CHUNK_BYTES ||
			size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new Error('invalid streaming file size')
		if (Buffer.byteLength(key) > 65535 || typeof contentType !== 'string' || Buffer.byteLength(contentType) > 65535)
			throw new Error('record metadata field is too long')
		const activity = this.options.activity
		activity?.('Acquiring streaming write lock', { path: key, expected_bytes: size ?? null, chunk_bytes: chunkBytes, content_type: contentType })
		const release = acquireTapeLock(this.filePath)
		activity?.('Streaming write lock acquired', { path: key })
		this.writingFile = true
		const start = this.openSize ?? 0
		let started = false
		let journal = false
		let publishing = false
		try {
			this._checkWriteSnapshot()
			started = true
			const id = crypto.randomUUID().replaceAll('-', '')
			const digests = []
			const hash = crypto.createHash('sha256')
			const parts = []
			const nextSequence = () => parts.at(-1)?.nextSequence ?? this.nextSequence
			// The staged file is invisible until its manifest and chunk indexes publish together.
			const append = (records, options) => {
				const previous = parts.at(-1)
				parts.push(this._appendSegment(records, previous?.end ?? start, previous?.generation ?? this.generation, options))
			}
			const appendChunk = data => {
				const chunk = fileChunkPath(id, digests.length)
				if (this._find(chunk)) throw new Error('file chunk ID is already in use')
				const sample = data.subarray(0, 32 * 1024)
				const compressionMethod = compressRaw(sample, 1, 'deflate').stored.length < sample.length * 0.9 ? 'deflate' : 'none'
				append([{ path: chunk, id: FILE_CHUNK_ID, sequence: nextSequence(), value: data }],
					{ compressionMethod, compressionLevel: 1, pagePacking: false, deduplicateBlocks: false })
				hash.update(data)
				digests.push(sha256(data))
			}
			let first
			let bytes = 0
			const readBytes = size === undefined ? chunkBytes : Math.max(1, Math.min(size, chunkBytes))
			for await (const data of fileChunks(source, readBytes)) {
				bytes += data.length
				if (!Number.isSafeInteger(bytes) || size !== undefined && bytes > size) throw new Error('upload exceeds its declared size')
				if (bytes === data.length) { first = data; continue }
				if (first) {
					beginFileWrite(this.filePath, this.fd, start)
					journal = true
					activity?.('Upload rollback journal synced', { path: key, byte_offset: start })
					appendChunk(first)
					first = null
				}
				appendChunk(data)
			}
			if (size !== undefined && bytes !== size) throw new Error('upload ended before its declared size')
			const record = { path: key, sequence: nextSequence(), contentType, value: first ?? Buffer.alloc(0) }
			if (digests.length) {
				record.id = FILE_MANIFEST_ID
				record.contentType = FILE_MANIFEST_TYPE
				record.value = Buffer.from(JSON.stringify({ id, size: bytes, chunkBytes, digests, sha256: hash.digest('hex'), contentType }))
			}
			append(this._retireFileChunks([record]))
			publishing = true
			this._publishSegments(parts)
			if (journal) fs.unlinkSync(fileWriteJournal(this.filePath))
			activity?.('File and indexes published', { path: key, bytes, chunks: digests.length, segments_written: parts.length,
				generation: Number(this.generation), tape_bytes: this.openSize })
			return { generation: Number(this.generation), changed: 1, appended_bytes: this.openSize - start,
				tape_bytes: this.openSize, raw_bytes: bytes, chunked: digests.length > 0 }
		} catch (error) {
			if (started && fs.fstatSync(this.fd).size !== start) {
				fs.ftruncateSync(this.fd, start)
				fs.fsyncSync(this.fd)
				if (journal) fs.rmSync(fileWriteJournal(this.filePath), { force: true })
				if (publishing) this._reload()
				else this.openMtime = fs.fstatSync(this.fd).mtimeMs
			} else if (journal) fs.rmSync(fileWriteJournal(this.filePath), { force: true })
			throw error
		} finally {
			this.writingFile = false
			release()
			activity?.('Streaming write lock released', { path: key })
		}
	}

	_readAppendedSegment(start, end) {
		const part = new TapeStore(this.filePath, this.fd, this.options)
		part.rowLayout = this.rowLayout
		const row = Buffer.allocUnsafe(this.rowLayout.bytes)
		if (readInto(this.fd, row, row.length, start) !== row.length) throw new Error('appended tape row is missing')
		part._initRows(TapeStore._parseRowMeta(row))
		part.start = start
		part.end = end
		part.aligned = true
		part.stats.rows = part.rows.length
		part.rows.runs.push({ first: 0, last: part.rows.length - 1, offset: start })
		part._loadIndex()
		return part
	}

	_publishSegments(parts) {
		const last = parts.at(-1)
		if (last.start === 0 && parts.length === 1) {
			const part = last
			part.openSize = part.end
			part.openMtime = fs.fstatSync(this.fd).mtimeMs
			Object.assign(this, part)
			this.index = { find: (_, key) => this._find(key) }
			return
		}
		if (!this.segments) {
			this.segments = this.info ? [Object.assign(new TapeStore(this.filePath, this.fd, this.options), this)] : []
			this._setIndex(this.indexEntries.map(item => ({ ...item, segment: 0 })))
		}
		const updates = new Map()
		for (const part of parts) {
			const segment = this.segments.length
			this.segments.push(part)
			for (const item of part.indexEntries) updates.set(item.path, { ...item, segment })
			this.nextSequence = Math.max(this.nextSequence, part.nextSequence)
		}
		const ordered = [...updates.values()]
		if (parts.length > 1) ordered.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		const merged = []
		let previous = 0
		for (const item of ordered) {
			while (previous < this.indexEntries.length && this.indexEntries[previous].path < item.path) merged.push(this.indexEntries[previous++])
			if (this.indexEntries[previous]?.path === item.path) previous++
			this.records.set(item.path, item)
			merged.push(item)
		}
		while (previous < this.indexEntries.length) merged.push(this.indexEntries[previous++])
		this.indexEntries = merged
		this.generation = last.generation
		this.openSize = last.end
		this.openMtime = fs.fstatSync(this.fd).mtimeMs
		this.pending.clear()
	}

	_reload(validate) {
		const reopened = TapeStore.open(this.filePath, { ...this.options, skipIndex: false })
		try { validate?.(reopened) }
		catch (error) {
			reopened.close(false)
			throw error
		}
		if (!this.closed) fs.closeSync(this.fd)
		Object.assign(this, reopened)
		this.index = { find: (_, key) => this._find(key) }
	}

	maintain(options = {}) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (this.pending.size) throw new Error('commit staged writes before compacting')
		this.maintenancePlan(options.workspaceBytes)
		return this._withWriteLock(() => {
			if (!this.info && !this.segments) return { changed: false, tape_bytes: 0 }
			const before = this.openSize
			const repair = this._repairAndRestore(options, this._formatUpgrade())
			if (repair.layout_restored && !repair.exact_rows)
				return { ...repair, changed: true, before_bytes: before, reclaimed_bytes: Math.max(0, before - this.openSize) }
			const compacted = this._compactSuffix(options, repair)
			return { ...compacted, changed: Boolean(compacted.changed || repair.layout_restored || repair.repaired_rows),
				before_bytes: before, reclaimed_bytes: Math.max(0, before - this.openSize) }
		}, true)
	}

	maintenanceSettings() {
		const record = this.get(MAINTENANCE_PATH)
		const defaults = { ...MAINTENANCE_DEFAULTS, redundancy: this._redundant() }
		if (!record) return { applied: null, desired: defaults, pending: false }
		if (record.id !== MAINTENANCE_ID || record.contentType !== MAINTENANCE_CONTENT_TYPE) throw new Error('reserved maintenance path is occupied')
		const { applied, desired, pending } = JSON.parse(record.data.toString('utf8'))
		return { applied: applied === null ? null : { ...defaults, ...validateMaintenanceSettings(applied) },
			desired: { ...defaults, ...validateMaintenanceSettings(desired) }, pending: pending === true }
	}

	queueMaintenance(changes) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (this.pending.size) throw new Error('commit staged writes before queuing maintenance')
		const state = this.maintenanceSettings()
		const applied = state.applied ?? { ...MAINTENANCE_DEFAULTS, redundancy: this._redundant() }
		const desired = changes === null ? applied : { ...state.desired, ...validateMaintenanceSettings(changes) }
		const pending = Object.keys(desired).some(key => desired[key] !== applied[key])
		if (pending === state.pending && Object.keys(desired).every(key => desired[key] === state.desired[key])) return state
		this.pending.set(MAINTENANCE_PATH, { path: MAINTENANCE_PATH, id: MAINTENANCE_ID, sequence: this.nextSequence,
			contentType: MAINTENANCE_CONTENT_TYPE, value: { applied: state.applied, desired, pending } })
		try { this.commit() }
		catch (error) { this.pending.delete(MAINTENANCE_PATH); throw error }
		return this.maintenanceSettings()
	}

	maintenancePlan(workspace = DEFAULT_MAINTENANCE_WORKSPACE) {
		this.assertOpen()
		if (!Number.isSafeInteger(workspace) || workspace < 256 * 1024 || workspace > MAX_MAINTENANCE_WORKSPACE) throw new Error('workspaceBytes must be between 256 KiB and 256 MiB')
		const regionLimit = Math.floor(workspace / 8)
		const parts = this.segments || (this.info ? [this] : [])
		const first = parts.findIndex(part => this.openSize - part.start <= regionLimit)
		return { workspace_bytes: workspace, region_limit: regionLimit, prefix_segments: first < 0 ? parts.length : first,
			eligible_segments: first < 0 ? 0 : parts.length - first, region_bytes: first < 0 ? 0 : this.openSize - parts[first].start,
			maximum_tape_growth: Math.floor(workspace / 2), format_upgrade: this._formatUpgrade() }
	}

	_formatUpgrade() {
		if (this.rowLayout === ROW_LAYOUTS.binary) return null
		return { from_version: this.formatVersion, to_version: TAPE_FORMAT_VERSION,
			from_encoding: this.rowLayout.encoding, to_encoding: ROW_LAYOUTS.binary.encoding,
			estimated_candidate_bytes: (this.segments || [this]).reduce((total, part) => total + part.rows.length, 0) * ROW_LAYOUTS.binary.bytes }
	}

	_compactSuffix(options, repair) {
		const plan = this.maintenancePlan(options.workspaceBytes)
		const { workspace_bytes: workspace, region_limit: regionLimit, prefix_segments: first } = plan
		const parts = this.segments || [this]
		const size = this.openSize
		const unchanged = { changed: false, tape_bytes: size, workspace_bytes: workspace, ...repair }
		if (!plan.eligible_segments) return { ...unchanged, deferred: 'trailing segment exceeds the maintenance workspace' }
		const start = parts[first].start
		const oldBytes = size - start
		if (options.trace) options.progress?.({ phase: 'plan', tape_bytes: size, destination: start, region_bytes: oldBytes,
			workspace_bytes: workspace, maximum_tape_growth: plan.maximum_tape_growth })
		const settings = this.maintenanceSettings()
		const effective = { ...settings.desired, ...options }
		const applied = settings.pending && first === 0 && Object.keys(settings.desired).every(key => effective[key] === settings.desired[key])
		const directories = this.indexEntries.filter(item => item.kind === 'directory' && (item.segment ?? 0) >= first).map(item => item.path)
		let segmentId = (Number(this.generation) + 1) & 0xffff
		if (segmentId === parts[first - 1]?.info.archiveId) segmentId = (segmentId + 1) & 0xffff
		const store = this
		function* records() {
			let count = 0
			for (const item of store.indexEntries) {
				if ((item.segment ?? 0) < first || item.kind === 'directory') continue
				if (item.kind === 'tombstone') { if (first) yield item; continue }
				if (item.path === MAINTENANCE_PATH && applied) {
					yield { ...item, contentType: MAINTENANCE_CONTENT_TYPE, value: { desired: settings.desired, applied: settings.desired, pending: false } }
					continue
				}
				if (item.pageOffset === undefined) {
					const part = parts[item.segment ?? 0]
					const header = part._readRange(item.frameOffset, FRAME_HEADER_BYTES)
					if (item.frameLength > regionLimit || header.readUInt32BE(20) > regionLimit) {
						const error = new Error('record exceeds the maintenance workspace')
						error.code = 'TAPE_WORKSPACE'
						throw error
					}
				}
				const { data, ...record } = store._getRecord(item.path)
				yield { ...record, value: data }
				if (++count % 1000 === 0) options.progress?.({ phase: 'repack', records: count })
			}
		}
		const temp = this.filePath + '.maintenance-' + crypto.randomUUID() + '.tmp'
		const redoFile = temp + '.redo.tmp'
		const sealFile = temp + '.seal.tmp'
		try {
			options.progress?.({ phase: 'repack', records: 0 })
			const result = TapeStore._writeTape(temp, records(), { ...this.options, ...effective, extraDirectories: directories, maxTapeBytes: regionLimit, segmentId,
				maxSourceSpoolBytes: regionLimit }, this.rowLayout)
			if (result.tape_bytes > oldBytes) return { ...unchanged, deferred: repair.recovery_required
				? 'Restoring this region requires more tape space. Recover a binary copy to restore its missing rows.'
				: 'optimized region would expand' }
			if (result.tape_bytes === oldBytes && parts.length - first === 1 && !repair.recovery_required && !applied && !options.force) return unchanged
			const staged = TapeStore.open(temp, { readOnly: true, prefetchPages: false })
			try {
				const report = staged._verifyRecords()
				if (!report.repairable || report.damaged_cells || report.missing_rows) throw new Error('maintenance candidate did not verify')
			} finally { staged.close(false) }
			this._checkWriteSnapshot()
			const header = Buffer.alloc(52)
			header.write('TMR1', 'ascii')
			header.writeBigUInt64BE(BigInt(start), 4)
			Buffer.from(regionDigest(this.fd, start, size), 'hex').copy(header, 12)
			header.writeBigUInt64BE(BigInt(size), 44)
			const redo = Buffer.concat([header, fs.readFileSync(temp)])
			const marker = sha256(redo)
			const journal = { journal: true, maxTapeBytes: Math.floor((workspace - result.tape_bytes) / 2) - PARITY_SHARDS * this.rowLayout.bytes, compressionMethod: 'deflate', compressionLevel: 1,
				pagePacking: false, deduplicateBlocks: false, redundancy: true }
			const redoStats = TapeStore._writeTape(redoFile, [{ path: 'journal', value: redo }], { ...journal, segmentId: JOURNAL_REDO }, this.rowLayout)
			const sealStats = TapeStore._writeTape(sealFile, [{ path: 'journal', value: marker }], { ...journal, segmentId: JOURNAL_SEAL }, this.rowLayout)
			const growth = redoStats.tape_bytes + sealStats.tape_bytes
			if (result.tape_bytes + 2 * growth > workspace) return { ...unchanged, deferred: 'maintenance journal exceeds workspace' }
			const free = fs.statfsSync(path.dirname(this.filePath))
			if (free.bavail * free.bsize < growth) return { ...unchanged, deferred: 'insufficient space to stage maintenance', required_headroom: growth }
			checkTapeSize(this.options, size + growth)
			this._checkWriteSnapshot()
			if (options.trace) options.progress?.({ phase: 'reserve', tape_bytes: size, destination: start, replacement_bytes: result.tape_bytes,
				journal_offset: size, redo_bytes: redoStats.tape_bytes, seal_bytes: sealStats.tape_bytes, temporary_bytes: growth,
				reclaimed_bytes: oldBytes - result.tape_bytes })
			let offset = size
			for (const [phase, file] of [['stage', redoFile], ['seal', sealFile]]) {
				const source = fs.openSync(file, 'r')
				try {
					const buffer = Buffer.allocUnsafe(64 * 1024)
					let count
					while ((count = fs.readSync(source, buffer, 0, buffer.length, null))) {
						writeAll(this.fd, buffer.subarray(0, count), offset)
						offset += count
						options.progress?.({ phase, bytes: offset - size, total: growth })
					}
				} finally { fs.closeSync(source) }
				fs.fsyncSync(this.fd)
				if (phase === 'stage') {
					const tx = this._maintenanceTail(offset)
					if (!tx || sha256(this._readJournal(tx.start, tx.end, tx.redo)) !== marker) throw new Error('maintenance redo failed on-tape verification')
					if (regionDigest(this.fd, start, size) !== header.subarray(12, 44).toString('hex')) throw new Error('maintenance source changed while staging')
					options.progress?.({ phase: 'verified', bytes: offset - size, total: growth })
				}
			}
			const transaction = this._maintenanceTail(offset)
			if (!transaction?.seal) throw new Error('maintenance seal is missing')
			if (options.trace) options.progress?.({ phase: 'seal-durable', bytes: growth, journal_offset: size,
				seal_offset: transaction.seal.start, seal_bytes: transaction.seal.end - transaction.seal.start })
			this._finishMaintenance(transaction, options.progress, options.trace)
			this._reload()
			const finalDamage = repair.recovery_required ? repairStatus(this.verify(options)) : {}
			return { ...result, ...repair, ...finalDamage, changed: true, before_bytes: size, tape_bytes: this.openSize, reclaimed_bytes: size - this.openSize,
				workspace_bytes: workspace, temporary_tape_growth: growth, optimized_segments: parts.length - first, prefix_segments: first,
				settings_applied: applied, verified: true }
		} catch (error) {
			if (error.code === 'TAPE_WORKSPACE' || error.message.startsWith('maxTapeBytes exceeded') && fs.fstatSync(this.fd).size === size) {
				return { ...unchanged, deferred: error.message }
			}
			throw error
		} finally {
			for (const file of [temp, redoFile, sealFile]) fs.rmSync(file, { force: true })
		}
	}

	close(commit = true) {
		if (this.closed) return
		if (this.writingFile) throw new Error('a streaming file write is in progress')
		if (commit && !this.readOnly) this.commit()
		fs.closeSync(this.fd)
		this.closed = true
	}

	extractToDirectory(destinationDir, options = {}) {
		this.assertOpen()
		const destination = path.resolve(destinationDir)
		fs.mkdirSync(destination, { recursive: true })
		let records = 0
		let rawBytes = 0
		for (const item of this.indexEntries) if (item.kind === 'directory') {
			const target = path.resolve(destination, ...item.path.replace(/\/$/, '').split('/'))
			if (target !== destination && !target.startsWith(destination + path.sep)) throw new Error('unsafe extraction path')
			fs.mkdirSync(target, { recursive: true })
		}
		for (const record of this.scan({ streamFiles: true })) {
			const virtualPath = safeVirtualPath(record.path)
			const target = path.resolve(destination, ...virtualPath.split('/'))
			if (target !== destination && !target.startsWith(destination + path.sep)) throw new Error('unsafe extraction path')
			fs.mkdirSync(path.dirname(target), { recursive: true })
			if (record.chunked) {
				const output = options.overwrite ? target + '.extract-' + crypto.randomUUID() + '.tmp' : target
				const fd = fs.openSync(output, 'wx')
				let complete = false
				try {
					try { for (const bytes of record.read()) writeAll(fd, bytes, null) }
					finally { fs.closeSync(fd) }
					if (options.overwrite) fs.renameSync(output, target)
					complete = true
				} finally {
					if (!complete) fs.rmSync(output, { force: true })
				}
			} else fs.writeFileSync(target, record.data, { flag: options.overwrite ? 'w' : 'wx' })
			records++
			rawBytes += record.rawLength
		}
		return { records, raw_bytes: rawBytes }
	}

	static bulkLoad(filePath, records, options = {}) {
		const absolute = path.resolve(filePath)
		if (fs.existsSync(absolute)) throw new Error('benchmark output already exists; choose another path')
		return TapeStore._writeTape(absolute, records, options)
	}

	static async bulkLoadAsync(filePath, records, options = {}) {
		const context = TapeStore._beginWriter(filePath, options)
		try {
			for await (const record of records) TapeStore._queueRecord(context, record)
			return TapeStore._finishWriter(context)
		} catch (error) {
			TapeStore._abortWriter(context)
			throw error
		}
	}

	static async ingestDirectory(sourceDir, tapePath, options = {}) {
		const source = await fs.promises.realpath(sourceDir)
		const files = []
		const directories = []
		const pending = [{ absolute: source, relative: '' }]
		const progress = typeof options.progress === 'function' ? options.progress : null
		const inventoryProgressEvery = Math.max(10000, Number(options.inventoryProgressEvery) || 100000)
		const excludePaths = (options.excludePaths || []).map(function (value) { return safeVirtualPath(value).replace(/\/$/, '') })
		function isExcluded(relative) { return excludePaths.some(function (prefix) { return relative === prefix || relative.startsWith(prefix + '/') }) }
		let pathsSeen = 0
		while (pending.length) {
			const directory = pending.pop()
			for (const entry of await fs.promises.readdir(directory.absolute, { withFileTypes: true })) {
				const absolute = path.join(directory.absolute, entry.name)
				const relative = directory.relative + entry.name
				pathsSeen++
				if (isExcluded(relative)) {
					if (progress && pathsSeen % inventoryProgressEvery === 0)
						progress({ phase: 'inventory', paths_seen: pathsSeen, files: files.length, directories: directories.length, completion_percent: null })
					continue
				}
				if (entry.isDirectory()) {
					directories.push(relative)
					pending.push({ absolute, relative: relative + '/' })
				} else if (entry.isFile()) files.push(relative)
				if (progress && pathsSeen % inventoryProgressEvery === 0)
					progress({ phase: 'inventory', paths_seen: pathsSeen, files: files.length, directories: directories.length, completion_percent: null })
			}
		}
		files.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
		if (progress) progress({ phase: 'inventory-done', total_records: files.length, total_directories: directories.length, completion_percent: 5 })
		const readAhead = Math.max(1, Math.min(128, Number(options.readAhead) || 64))
		async function* records() {
			for (let offset = 0; offset < files.length; offset += readAhead) {
				const batch = files.slice(offset, offset + readAhead)
				const loaded = await Promise.all(batch.map(async function (relative) {
					const absolute = path.join(source, ...relative.split('/'))
					return { relative, value: await fs.promises.readFile(absolute) }
				}))
				for (const item of loaded) yield { id: item.relative, path: item.relative, value: item.value }
			}
		}
		const reportProgress = progress ? function (state) {
			if (state.phase === 'parity' || state.phase === 'rows') {
				const percent = 85 + 12 * state.groups / Math.max(state.total_groups, 1)
				progress(Object.assign({}, state, { total_records: files.length, completion_percent: Number(percent.toFixed(2)) }))
			} else if (state.phase === 'finalize') {
				const percent = 97 + 3 * state.tape_bytes_written / Math.max(state.tape_bytes_total, 1)
				progress(Object.assign({}, state, { total_records: files.length, completion_percent: Number(percent.toFixed(2)) }))
			} else {
				const percent = 5 + 80 * state.records / Math.max(files.length, 1)
				progress(Object.assign({}, state, { phase: 'pack', total_records: files.length, completion_percent: Number(percent.toFixed(2)) }))
			}
		} : undefined
		return TapeStore.bulkLoadAsync(tapePath, records(), Object.assign({}, options, {
			extraDirectories: directories,
			progress: reportProgress,
			progressEvery: options.progressEvery || 10000
		}))
	}
}

module.exports = { TapeStore }
