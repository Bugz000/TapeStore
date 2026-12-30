'use strict'

// Headerless Braille tape. Rows carry the source cells, their MDS repair cell,
// and repeated position/integrity bytes. The file begins directly with rows.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const zlib = require('node:zlib')

const DATA_SHARDS = 32
const PARITY_SHARDS = 16
const TOTAL_SHARDS = DATA_SHARDS + PARITY_SHARDS
const TAPE_SYMBOL_BYTES = 32
const TAPE_ROW_CHARS = 128
const ROW_METADATA_BYTES = TAPE_ROW_CHARS - 3 * TAPE_SYMBOL_BYTES
const TAPE_BOM_BYTES = 2
const TAPE_ROW_BYTES = (TAPE_ROW_CHARS + 1) * 2
const TAPE_NEWLINE = Buffer.from([0x0a, 0x00])
const TAPE_BOM = Buffer.from([0xff, 0xfe])
const TAPE_FORMAT_VERSION = 7
const MAX_SOURCE_BYTES = 2 ** 40 - 1
const FRAME_FORMAT_VERSION = 7
const FRAME_BLOCK_REFERENCES = 0x80
const FRAME_MAGIC = Buffer.from('TREC')
const FRAME_HEADER_BYTES = 60
const DEDUPE_BLOCK_BYTES = 128
const DEFAULT_DEDUPE_INDEX_ENTRIES = 500000
const GROUP_BYTES = DATA_SHARDS * TAPE_SYMBOL_BYTES
const ROW_DATA_BYTES = 2 * TAPE_SYMBOL_BYTES
const SPOOL_ROW_BYTES = 3 * TAPE_SYMBOL_BYTES + 1
const READ_BATCH_GROUPS = 2048

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex') }

function crc32(value) {
	let crc = 0xffffffff
	for (const byte of value) {
		crc ^= byte
		for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
	}
	return (crc ^ 0xffffffff) >>> 0
}

function brailleEnc(bytes) {
	let output = ''
	for (let offset = 0; offset < bytes.length; offset += 8192) {
		const end = Math.min(bytes.length, offset + 8192)
		const codes = new Array(end - offset)
		for (let index = offset; index < end; index++) codes[index - offset] = String.fromCharCode(0x2800 + bytes[index])
		output += codes.join('')
	}
	return output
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

function recoverShards(shards, badIndices, shardSize) {
	const bad = [...new Set(badIndices)].sort(function (a, b) { return a - b })
	if (bad.length > PARITY_SHARDS) throw new Error('group exceeds its 16-cell Reed-Solomon repair capacity')
	const missingData = bad.filter(function (index) { return index < DATA_SHARDS })
	if (missingData.length) {
		const goodParity = []
		for (let index = 0; index < PARITY_SHARDS && goodParity.length < missingData.length; index++)
			if (!bad.includes(DATA_SHARDS + index)) goodParity.push(index)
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

function checkTapeSize(options, size) {
	const limit = options.maxTapeBytes == null ? Infinity : options.maxTapeBytes
	if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('maxTapeBytes must be a nonnegative safe integer or Infinity')
	if (size > limit) throw new Error('maxTapeBytes exceeded (limit ' + limit + ', need ' + size + ' bytes)')
}

function compressRaw(buffer, level = 6, method = 'deflate') {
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
	if (!['deflate', 'brotli', 'best', 'none'].includes(method)) throw new Error('compressionMethod must be deflate, brotli, best or none')
	return best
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

function decodeFramePath(frame) {
	const idLength = frame.readUInt16BE(14)
	const pathLength = frame.readUInt16BE(16)
	const start = FRAME_HEADER_BYTES + idLength
	const bytes = frame.subarray(start, start + pathLength)
	if (!(frame[5] & 8)) return bytes.toString('utf8')
	if (bytes.length < 34) throw new Error('compact path is truncated')
	const prefixLength = bytes.readUInt16BE(0)
	if (prefixLength + 34 > bytes.length) throw new Error('compact path prefix is invalid')
	return bytes.toString('utf8', 2, 2 + prefixLength) + bytes.subarray(2 + prefixLength, 34 + prefixLength).toString('hex') + bytes.toString('utf8', 34 + prefixLength)
}

function encodeRecord(record, sequence, compressionLevel = 9, compressionMethod = 'brotli', dedupeState = null) {
	const data = Buffer.isBuffer(record.value) ? record.value : Buffer.from(typeof record.value === 'string' ? record.value : JSON.stringify(record.value))
	const id = Buffer.from(String(record.id == null ? record.path : record.id), 'utf8')
	const virtualPath = Buffer.from(safeVirtualPath(record.path), 'utf8')
	const contentType = Buffer.from(String(record.contentType || (Buffer.isBuffer(record.value) ? 'application/octet-stream' : typeof record.value === 'string' ? 'text/plain; charset=utf-8' : 'application/json')), 'utf8')
	if (id.length > 65535 || virtualPath.length > 65535 || contentType.length > 65535) throw new Error('record metadata field is too long')
	const idIsPath = id.equals(virtualPath)
	const types = ['application/octet-stream', 'text/plain; charset=utf-8', 'application/json']
	const typeCode = types.indexOf(contentType.toString('utf8')) + 1
	const storedId = idIsPath ? Buffer.alloc(0) : id
	const storedType = typeCode ? Buffer.alloc(0) : contentType
	const hashPath = (!dedupeState || dedupeState.compactPaths !== false) && virtualPath.toString('utf8').match(/^(.*\/)?([0-9a-f]{64})(\.[a-zA-Z0-9_-]+)?$/)
	let storedPath = virtualPath
	if (hashPath) {
		const prefix = Buffer.from(hashPath[1] || '', 'utf8')
		const prefixLength = Buffer.alloc(2)
		prefixLength.writeUInt16BE(prefix.length)
		storedPath = Buffer.concat([prefixLength, prefix, Buffer.from(hashPath[2], 'hex'), Buffer.from(hashPath[3] || '', 'utf8')])
	}
	const packed = compressRaw(data, compressionLevel, compressionMethod)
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
	const header = Buffer.alloc(60)
	FRAME_MAGIC.copy(header, 0)
	header.writeUInt8(FRAME_FORMAT_VERSION, 4)
	header.writeUInt8(packed.codec | (usesBlockReferences ? FRAME_BLOCK_REFERENCES : 0) | (idIsPath ? 0x40 : 0) | (typeCode << 4) | (hashPath ? 8 : 0), 5)
	header.writeBigUInt64BE(BigInt(sequence), 6)
	header.writeUInt16BE(storedId.length, 14)
	header.writeUInt16BE(storedPath.length, 16)
	header.writeUInt16BE(storedType.length, 18)
	header.writeUInt32BE(data.length, 20)
	header.writeUInt32BE(stored.length, 24)
	Buffer.from(sha256(data), 'hex').copy(header, 28)
	const frame = Buffer.concat([header, storedId, storedPath, storedType, stored])
	return { frame, data, id: id.toString('utf8'), path: virtualPath.toString('utf8'), contentType: contentType.toString('utf8'), sequence: Number(sequence), rawLength: data.length,
		blocksSeen: Math.ceil(packed.stored.length / DEDUPE_BLOCK_BYTES), deduplicatedBlocks, deduplicatedBytes }
}

function decodeRecord(frame, manifestItem, readBlock, cacheBlock) {
	if (frame.length < 60 || !frame.subarray(0, 4).equals(FRAME_MAGIC)) throw new Error('record frame magic is damaged')
	if (frame.readUInt8(4) !== FRAME_FORMAT_VERSION) throw new Error('unsupported record frame version')
	const frameMode = frame.readUInt8(5)
	const usesBlockReferences = Boolean(frameMode & FRAME_BLOCK_REFERENCES)
	const codec = frameMode & 0x07
	const idIsPath = Boolean(frameMode & 0x40)
	const typeCode = (frameMode >> 4) & 3
	if (codec > 2) throw new Error('unsupported record compression codec')
	const sequence = Number(frame.readBigUInt64BE(6))
	const idLength = frame.readUInt16BE(14)
	const pathLength = frame.readUInt16BE(16)
	const contentTypeLength = frame.readUInt16BE(18)
	const rawLength = frame.readUInt32BE(20)
	const storedLength = frame.readUInt32BE(24)
	const expectedPayloadHash = frame.subarray(28, 60).toString('hex')
	const bodyStart = 60 + idLength + pathLength + contentTypeLength
	if (bodyStart + storedLength !== frame.length) throw new Error('record frame length is inconsistent')
	const virtualPath = decodeFramePath(frame)
	if ((idIsPath && idLength) || (typeCode && contentTypeLength)) throw new Error('record metadata flags are inconsistent')
	const id = idIsPath ? virtualPath : frame.toString('utf8', 60, 60 + idLength)
	const contentType = typeCode ? ['application/octet-stream', 'text/plain; charset=utf-8', 'application/json'][typeCode - 1] : frame.toString('utf8', 60 + idLength + pathLength, bodyStart)
	let stored = frame.subarray(bodyStart)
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
	} else if (cacheBlock) {
		const frameOffset = manifestItem && Number.isSafeInteger(manifestItem.frameOffset) ? manifestItem.frameOffset : 0
		for (let start = 0; start < stored.length; start += DEDUPE_BLOCK_BYTES)
			cacheBlock(frameOffset + bodyStart + start, stored.subarray(start, Math.min(start + DEDUPE_BLOCK_BYTES, stored.length)))
	}
	const data = codec === 1 ? zlib.inflateRawSync(stored, { maxOutputLength: Math.max(rawLength, 1) }) : codec === 2 ? zlib.brotliDecompressSync(stored, { maxOutputLength: Math.max(rawLength, 1) }) : Buffer.from(stored)
	if (data.length !== rawLength || sha256(data) !== expectedPayloadHash) throw new Error('record payload checksum failed')
	if (manifestItem && ((manifestItem.id != null && manifestItem.id !== id) || (manifestItem.path != null && manifestItem.path !== virtualPath) || (manifestItem.sequence != null && manifestItem.sequence !== sequence))) throw new Error('record metadata disagrees with tape index')
	return { id, path: virtualPath, contentType, sequence, data, rawLength, payloadSha256: expectedPayloadHash }
}

function frameLengthFromHeader(header) {
	if (!header.subarray(0, 4).equals(FRAME_MAGIC)) throw new Error('record frame header is damaged')
	if (header.readUInt8(4) !== FRAME_FORMAT_VERSION) throw new Error('unsupported record frame version')
	return FRAME_HEADER_BYTES + header.readUInt16BE(14) + header.readUInt16BE(16) + header.readUInt16BE(18) + header.readUInt32BE(24)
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

function repairGroup(group, shards, bad, report) {
	report.damaged_cells += bad.length
	if (bad.length > PARITY_SHARDS) {
		report.unrecoverable_groups++
		report.error ??= 'group ' + group + ' has ' + bad.length + ' invalid cells and exceeds its 16-cell Reed-Solomon repair capacity'
		return false
	}
	recoverShards(shards, bad, TAPE_SYMBOL_BYTES)
	report.repaired_groups++
	return true
}

class TapeStore {
	constructor(filePath, fd, options = {}) {
		this.filePath = path.resolve(filePath)
		this.fd = fd
		this.options = options
		this.readOnly = options.readOnly === true
		this.closed = false
		this.pending = new Map()
		this.rows = null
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

	static _makeMeta(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, parity) {
		const meta = Buffer.alloc(ROW_METADATA_BYTES)
		meta[0] = TAPE_FORMAT_VERSION << 4 | rowPosition
		meta.writeUInt16BE(archiveId, 1)
		meta.writeUInt32BE(group, 3)
		meta.writeUIntBE(sourceLength, 7, 5)
		meta.writeUInt32BE(sourceLength - indexOffset, 12)
		crypto.createHash('sha256').update(firstData).digest().copy(meta, 16, 0, 4)
		crypto.createHash('sha256').update(secondData).digest().copy(meta, 20, 0, 4)
		crypto.createHash('sha256').update(parity).digest().copy(meta, 24, 0, 4)
		meta.writeUInt32BE(crc32(meta.subarray(0, 28)), 28)
		return meta
	}

	static _parseRowMeta(row, fileOffset = 0) {
		if (row.length !== TAPE_ROW_BYTES || row.readUInt16LE(TAPE_ROW_BYTES - 2) !== 10) return null
		const metadata = Buffer.alloc(ROW_METADATA_BYTES)
		for (let index = 0; index < metadata.length; index++) {
			const codepoint = row.readUInt16LE((3 * TAPE_SYMBOL_BYTES + index) * 2)
			const value = codepoint - 0x2800
			if (value < 0 || value > 255) return null
			metadata[index] = value
		}
		if (metadata[0] >>> 4 !== TAPE_FORMAT_VERSION || crc32(metadata.subarray(0, 28)) !== metadata.readUInt32BE(28)) return null
		const archiveId = metadata.readUInt16BE(1)
		const group = metadata.readUInt32BE(3)
		const rowPosition = metadata[0] & 15
		const sourceLength = metadata.readUIntBE(7, 5)
		const groupCount = Math.ceil(sourceLength / GROUP_BYTES)
		const indexLength = metadata.readUInt32BE(12)
		const indexOffset = sourceLength - indexLength
		const rowSequence = rowPosition * groupCount + group
		if (group >= groupCount || indexLength < 44 || indexOffset < 0) return null
		return {
			archiveId, group, rowPosition, groupCount, sourceLength, indexOffset, rowSequence,
			cellHashes: [metadata.subarray(16, 20), metadata.subarray(20, 24), metadata.subarray(24, 28)],
			fileOffset,
		}
	}

	static _decodeCell(row, characterOffset, expectedHash) {
		const output = Buffer.allocUnsafe(TAPE_SYMBOL_BYTES)
		for (let index = 0; index < TAPE_SYMBOL_BYTES; index++) {
			const codepoint = row.readUInt16LE((characterOffset + index) * 2)
			const value = codepoint - 0x2800
			if (value < 0 || value > 255) return null
			output[index] = value
		}
		const hash = crypto.createHash('sha256').update(output).digest()
		return hash.subarray(0, expectedHash.length).equals(expectedHash) ? output : null
	}

	static _parseRow(row, fileOffset = 0) {
		const meta = TapeStore._parseRowMeta(row, fileOffset)
		if (!meta) return null
		meta.data = [
			TapeStore._decodeCell(row, 0, meta.cellHashes[0]),
			TapeStore._decodeCell(row, TAPE_SYMBOL_BYTES, meta.cellHashes[1]),
		]
		meta.parity = TapeStore._decodeCell(row, 2 * TAPE_SYMBOL_BYTES, meta.cellHashes[2])
		return meta
	}

	static _rowBuffer(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, parity) {
		const metadata = TapeStore._makeMeta(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, parity)
		const bytes = Buffer.concat([firstData, secondData, parity, metadata])
		if (bytes.length !== TAPE_ROW_CHARS) throw new Error('encoded tape row is not exactly 128 characters')
		return Buffer.from(brailleEnc(bytes) + '\n', 'utf16le')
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
		return { absolute, sourceSpool, sourceFd, options, entries: [], frameOffset: 0, sequence: 0, rawBytes: 0, recordCount: 0, previousPath: null,
			dedupe, dedupeBlocksSeen: 0, deduplicatedBlocks: 0, deduplicatedBytes: 0 }
	}

	static _appendWriterRecord(context, item) {
		const virtualPath = safeVirtualPath(item.path)
		if (context.previousPath != null && virtualPath <= context.previousPath) throw new Error('bulkLoad requires records in unique ascending virtual-path order')
		context.previousPath = virtualPath
		if (item.kind === 'tombstone') {
			context.entries.push({ kind: 'tombstone', id: String(item.id || virtualPath), path: virtualPath, sequence: item.sequence == null ? context.sequence++ : item.sequence })
			return
		}
		context.dedupe.frameOffset = context.frameOffset
		const encoded = encodeRecord(Object.assign({}, item, { path: virtualPath }), item.sequence == null ? context.sequence++ : item.sequence,
			context.options.compressionLevel == null ? 9 : context.options.compressionLevel, context.options.compressionMethod || 'brotli', context.dedupe)
		if (encoded.frame.length > (context.options.maxRecordBytes || 256 * 1024 * 1024)) throw new Error('record exceeds maxRecordBytes')
		writeAll(context.sourceFd, encoded.frame, null)
		context.entries.push({ kind: 'record', id: encoded.id, path: encoded.path, sequence: encoded.sequence, frameOffset: context.frameOffset, frameLength: encoded.frame.length })
		context.frameOffset += encoded.frame.length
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

	static _finishWriter(context) {
		const { absolute, options } = context
		let outputFd = null
		let outputCreated = false
		let success = false
		const spoolPaths = Array.from({ length: PARITY_SHARDS }, function (_, rowPosition) {
			return absolute + '.row-' + rowPosition + '-' + process.pid + '-' + crypto.randomBytes(3).toString('hex') + '.tmp'
		})
		const spoolFds = []
		try {
			for (const value of options.extraDirectories || []) {
				const trimmed = String(value).replace(/[\\/]+$/, '')
				if (trimmed) context.entries.push({ kind: 'directory', path: safeVirtualPath(trimmed) + '/' })
			}
			context.entries.sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0 })
			for (let index = 1; index < context.entries.length; index++)
				if (context.entries[index - 1].path === context.entries[index].path) throw new Error('bulkLoad requires unique virtual paths')
			const indexOffset = context.frameOffset
			const indexRaw = Buffer.from(JSON.stringify(context.entries), 'utf8')
			const packedIndex = zlib.deflateRawSync(indexRaw, { level: options.indexCompressionLevel == null ? 6 : options.indexCompressionLevel })
			const indexHeader = Buffer.alloc(44)
			Buffer.from('IDX7').copy(indexHeader, 0)
			indexHeader.writeUInt32BE(indexRaw.length, 4)
			indexHeader.writeUInt32BE(packedIndex.length, 8)
			Buffer.from(sha256(indexRaw), 'hex').copy(indexHeader, 12)
			const indexBlock = Buffer.concat([indexHeader, packedIndex])
			const sourceLength = context.frameOffset + indexBlock.length
			if (sourceLength > MAX_SOURCE_BYTES || indexBlock.length > 0xffffffff) throw new Error('tape exceeds v7 format limits')
			writeAll(context.sourceFd, indexBlock, context.frameOffset)
			const groupCount = Math.max(1, Math.ceil(sourceLength / (TAPE_SYMBOL_BYTES * DATA_SHARDS)))
			const sourceCells = groupCount * DATA_SHARDS
			const rowCount = groupCount * PARITY_SHARDS
			const rowDataBytes = rowCount * TAPE_ROW_BYTES
			const tapeBytes = rowDataBytes + TAPE_BOM_BYTES
			checkTapeSize(options, tapeBytes)
			if (!Number.isSafeInteger(tapeBytes)) throw new Error('tape exceeds the safe file offset range')
			outputFd = fs.openSync(absolute, 'wx+')
			outputCreated = true
			fs.ftruncateSync(outputFd, tapeBytes)
			writeAll(outputFd, TAPE_BOM, 0)
			for (const spoolPath of spoolPaths) spoolFds.push(fs.openSync(spoolPath, 'wx+'))
			const groupSize = DATA_SHARDS * TAPE_SYMBOL_BYTES
			const archiveId = crypto.randomBytes(2).readUInt16BE(0)
			for (let group = 0; group < groupCount; group++) {
				const groupSource = Buffer.alloc(groupSize)
				const sourceOffset = group * groupSize
				const wanted = Math.min(groupSize, sourceLength - sourceOffset)
				let loaded = 0
				while (loaded < wanted) {
					const read = fs.readSync(context.sourceFd, groupSource, loaded, wanted - loaded, sourceOffset + loaded)
					if (!read) throw new Error('tape source spool was truncated')
					loaded += read
				}
				const data = Array.from({ length: DATA_SHARDS }, function (_, cell) {
					const offset = cell * TAPE_SYMBOL_BYTES
					return groupSource.subarray(offset, offset + TAPE_SYMBOL_BYTES)
				})
				const parity = makeParity(data, TAPE_SYMBOL_BYTES)
				for (let rowPosition = 0; rowPosition < PARITY_SHARDS; rowPosition++) {
					const firstData = data[rowPosition * 2]
					const secondData = data[rowPosition * 2 + 1]
					const row = TapeStore._rowBuffer(archiveId, group, rowPosition, sourceLength, indexOffset, firstData, secondData, parity[rowPosition])
					writeAll(spoolFds[rowPosition], row, null)
				}
				const groupProgressEvery = Math.max(1, Math.ceil(groupCount / 100))
				if (typeof options.progress === 'function' && ((group + 1) % groupProgressEvery === 0 || group + 1 === groupCount))
					options.progress({ phase: 'parity', groups: group + 1, total_groups: groupCount })
			}
			let tapeBytesCopied = 0
			let nextCopyProgress = 256 * 1024 * 1024
			for (let rowPosition = 0; rowPosition < PARITY_SHARDS; rowPosition++) {
				const base = TAPE_BOM_BYTES + rowPosition * groupCount * TAPE_ROW_BYTES
				const spoolSize = fs.fstatSync(spoolFds[rowPosition]).size
				let readPosition = 0
				const chunk = Buffer.allocUnsafe(1024 * 1024)
				while (readPosition < spoolSize) {
					const read = fs.readSync(spoolFds[rowPosition], chunk, 0, Math.min(chunk.length, spoolSize - readPosition), readPosition)
					if (!read) throw new Error('tape row spool was truncated')
					writeAll(outputFd, chunk.subarray(0, read), base + readPosition)
					readPosition += read
					tapeBytesCopied += read
					if (typeof options.progress === 'function' && (tapeBytesCopied >= nextCopyProgress || tapeBytesCopied === rowDataBytes)) {
						options.progress({ phase: 'finalize', tape_bytes_written: tapeBytesCopied, tape_bytes_total: rowDataBytes })
						nextCopyProgress += 256 * 1024 * 1024
					}
				}
			}
			fs.fsyncSync(outputFd)
			fs.closeSync(outputFd)
			outputFd = null
			fs.closeSync(context.sourceFd)
			context.sourceFd = null
			const result = {
				records: context.recordCount, raw_bytes: context.rawBytes, tape_bytes: tapeBytes, rows: rowCount, groups: groupCount,
				parity_bytes: sourceCells * TAPE_SYMBOL_BYTES / 2, format_version: TAPE_FORMAT_VERSION,
				dedupe_blocks_seen: context.dedupeBlocksSeen, deduplicated_blocks: context.deduplicatedBlocks,
				deduplicated_bytes: context.deduplicatedBytes, dedupe_index_entries: context.dedupe.map.size,
				dedupe_index_limit_reached: context.dedupe.maxEntries > 0 && context.dedupe.map.size >= context.dedupe.maxEntries,
				dedupe_skipped_large_records: context.dedupe.skippedLargeRecords,
			}
			success = true
			return result
		} finally {
			if (outputFd != null) try { fs.closeSync(outputFd) } catch {}
			for (const spoolFd of spoolFds) try { fs.closeSync(spoolFd) } catch {}
			for (const spoolPath of spoolPaths) try { fs.rmSync(spoolPath, { force: true }) } catch {}
			if (context.sourceFd != null) { try { fs.closeSync(context.sourceFd) } catch {}; context.sourceFd = null }
			try { fs.rmSync(context.sourceSpool, { force: true }) } catch {}
			if (!success && outputCreated) try { fs.rmSync(absolute, { force: true }) } catch {}
		}
	}

	static _writeTape(filePath, records, options = {}) {
		const context = TapeStore._beginWriter(filePath, options)
		try {
			for (const item of records) TapeStore._appendWriterRecord(context, item)
			return TapeStore._finishWriter(context)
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

	static open(filePath, options = {}) {
		const absolute = path.resolve(filePath)
		const fd = fs.openSync(absolute, options.readOnly ? 'r' : 'r+')
		try {
			const store = new TapeStore(absolute, fd, options)
			store._scanRows()
			if (!options.skipIndex) store._loadIndex()
			return store
		} catch (error) {
			fs.closeSync(fd)
			throw error
		}
	}

	assertOpen() {
		if (this.closed) throw new Error('tape is closed')
	}

	_walkPhysicalRows(visit, onChunk) {
		const size = fs.fstatSync(this.fd).size
		if (!size) throw new Error('tape contains no complete rows')
		const chunkSize = 4 * 1024 * 1024
		const bytes = Buffer.allocUnsafe(Math.min(size, chunkSize + TAPE_ROW_BYTES))
		for (let base = 0; base < size; base += chunkSize) {
			const read = readInto(this.fd, bytes, Math.min(bytes.length, size - base), base)
			const scanEnd = Math.min(chunkSize, read - TAPE_ROW_BYTES + 1)
			const chunk = bytes.subarray(0, read)
			let newline = chunk.indexOf(TAPE_NEWLINE, TAPE_ROW_BYTES - 2)
			while (newline >= 0 && newline < scanEnd + TAPE_ROW_BYTES - 2) {
				const local = newline - (TAPE_ROW_BYTES - 2)
				const row = chunk.subarray(local, local + TAPE_ROW_BYTES)
				const meta = TapeStore._parseRowMeta(row, base + local)
				if (meta) visit(row, meta)
				newline = chunk.indexOf(TAPE_NEWLINE, newline + 1)
			}
			if (onChunk) onChunk(Math.min(base + chunkSize, size), size)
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
				info = { archiveId: meta.archiveId, groupCount: meta.groupCount, sourceLength: meta.sourceLength, indexOffset: meta.indexOffset }
				const rows = info.groupCount * PARITY_SHARDS
				if (!Number.isSafeInteger(rows) || rows > (this.options.maxRows ?? Infinity)) throw new Error('tape row count exceeds maxRows')
				this.rows = { length: rows, runs: [], reordered: new Map() }
			}
			if (meta.archiveId !== info.archiveId || meta.sourceLength !== info.sourceLength || meta.indexOffset !== info.indexOffset) return
			const { rowSequence, fileOffset } = meta
			if (lastRun && rowSequence <= lastRun.last) {
				if (this._rowOffset(rowSequence) >= 0) return
				this.rows.reordered.set(rowSequence, fileOffset)
			} else if (lastRun && rowSequence === lastRun.last + 1 && fileOffset === lastRun.offset + (rowSequence - lastRun.first) * TAPE_ROW_BYTES) {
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
			else return run.offset + (sequence - run.first) * TAPE_ROW_BYTES
		}
		return reordered.get(sequence) ?? -1
	}

	_readStripeRows(first, end, buffer, visit) {
		let windowStart = -1
		let windowEnd = -1
		for (let sequence = first; sequence < end; sequence++) {
			const offset = this._rowOffset(sequence)
			let parsed = null
			if (offset >= 0) {
				if (offset < windowStart || offset + TAPE_ROW_BYTES > windowEnd) {
					windowStart = offset
					windowEnd = offset + readInto(this.fd, buffer, Math.min(buffer.length, (end - sequence) * TAPE_ROW_BYTES), offset)
				}
				if (offset + TAPE_ROW_BYTES <= windowEnd) {
					const local = offset - windowStart
					const row = TapeStore._parseRow(buffer.subarray(local, local + TAPE_ROW_BYTES), offset)
					if (row && row.archiveId === this.info.archiveId && row.rowSequence === sequence) parsed = row
				}
			}
			visit(sequence - first, parsed)
		}
	}

	_readRange(offset, length) {
		const end = offset + length
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || end > this.info.sourceLength) throw new Error('tape source range is out of bounds')
		const output = Buffer.allocUnsafe(length)
		if (!length) return output
		const firstGroup = Math.floor(offset / GROUP_BYTES)
		const endGroup = Math.ceil(end / GROUP_BYTES)
		const rowBuffer = Buffer.allocUnsafe(Math.min(endGroup - firstGroup, READ_BATCH_GROUPS) * TAPE_ROW_BYTES)
		const copyCell = (cell, position) => {
			const start = Math.max(position, offset)
			const stop = Math.min(position + TAPE_SYMBOL_BYTES, end)
			if (start < stop) cell.copy(output, start - offset, start - position, stop - position)
		}
		for (let batch = firstGroup; batch < endGroup; batch += READ_BATCH_GROUPS) {
			const batchEnd = Math.min(batch + READ_BATCH_GROUPS, endGroup)
			const needsRepair = new Uint8Array(batchEnd - batch)
			for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
				const withinGroup = stripe * ROW_DATA_BYTES
				const first = Math.max(batch, Math.floor((offset - withinGroup - ROW_DATA_BYTES) / GROUP_BYTES) + 1)
				const last = Math.min(batchEnd, Math.ceil((end - withinGroup) / GROUP_BYTES))
				if (first >= last) continue
				const stripeStart = stripe * this.info.groupCount
				this._readStripeRows(stripeStart + first, stripeStart + last, rowBuffer, (index, row) => {
					const group = first + index
					for (let pair = 0; pair < 2; pair++) {
						const position = group * GROUP_BYTES + withinGroup + pair * TAPE_SYMBOL_BYTES
						if (position >= end || position + TAPE_SYMBOL_BYTES <= offset) continue
						if (row && row.data[pair]) copyCell(row.data[pair], position)
						else needsRepair[group - batch] = 1
					}
				})
			}
			for (let index = 0; index < needsRepair.length; index++) {
				if (!needsRepair[index]) continue
				const group = batch + index
				const shards = new Array(TOTAL_SHARDS)
				for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
					const sequence = stripe * this.info.groupCount + group
					this._readStripeRows(sequence, sequence + 1, rowBuffer, (_, row) => {
						shards[stripe * 2] = row?.data[0]
						shards[stripe * 2 + 1] = row?.data[1]
						shards[DATA_SHARDS + stripe] = row?.parity
					})
				}
				const bad = []
				for (let cell = 0; cell < TOTAL_SHARDS; cell++) if (!shards[cell]) bad.push(cell)
				const report = { damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
				if (!repairGroup(group, shards, bad, report)) throw new Error(report.error)
				this.stats.repaired_groups += report.repaired_groups
				this.stats.damaged_cells += report.damaged_cells
				for (let cell = 0; cell < DATA_SHARDS; cell++) copyCell(shards[cell], group * GROUP_BYTES + cell * TAPE_SYMBOL_BYTES)
			}
		}
		return output
	}

	// Scratch is indexed by row sequence. Missing rows read back with a zero validity mask.
	_spoolRows(fd, report, progress, progressEvery) {
		const buffer = Buffer.allocUnsafe(READ_BATCH_GROUPS * SPOOL_ROW_BYTES)
		let first = 0
		let count = 0
		let nextProgress = progressEvery
		let present = 0
		const flush = () => {
			if (count) writeAll(fd, buffer.subarray(0, count * SPOOL_ROW_BYTES), first * SPOOL_ROW_BYTES)
			count = 0
		}
		this._walkPhysicalRows((row, meta) => {
			const sequence = meta.rowSequence
			if (meta.archiveId !== this.info.archiveId || meta.groupCount !== this.info.groupCount ||
				meta.sourceLength !== this.info.sourceLength || meta.indexOffset !== this.info.indexOffset ||
				this._rowOffset(sequence) !== meta.fileOffset) return
			if (count && (sequence !== first + count || count === READ_BATCH_GROUPS)) flush()
			if (!count) first = sequence
			const start = count * SPOOL_ROW_BYTES
			let mask = 0
			for (let cell = 0; cell < 3; cell++) {
				const decoded = TapeStore._decodeCell(row, cell * TAPE_SYMBOL_BYTES, meta.cellHashes[cell])
				const offset = start + cell * TAPE_SYMBOL_BYTES
				if (decoded) {
					decoded.copy(buffer, offset)
					mask |= 1 << cell
				} else buffer.fill(0, offset, offset + TAPE_SYMBOL_BYTES)
			}
			buffer[start + SPOOL_ROW_BYTES - 1] = mask
			count++
			present++
		}, progress && ((scanned, size) => {
			const rows = Math.floor(scanned / size * this.rows.length)
			if (rows >= nextProgress || scanned === size) {
				progress({ phase: 'verify-rows', rows, total_rows: this.rows.length, completion_percent: Number((scanned / size * 70).toFixed(2)) })
				nextProgress = rows + progressEvery
			}
		}))
		flush()
		fs.ftruncateSync(fd, this.rows.length * SPOOL_ROW_BYTES)
		report.present_rows = present
	}

	// Read contiguous stripe slices and transpose one batch at a time into logical group order.
	*_sourceBatches(report, verifyOptions, sourceGroupLimit = this.info.groupCount) {
		const directory = fs.mkdtempSync(path.join(path.dirname(this.filePath), '.tape-read-'))
		let fd
		try {
			fd = fs.openSync(path.join(directory, 'rows'), 'wx+')
			const { groupCount } = this.info
			const progress = typeof verifyOptions?.progress === 'function' ? verifyOptions.progress : null
			const every = Number(verifyOptions?.progressEvery)
			this._spoolRows(fd, report, progress, Math.max(1, every || Math.ceil(this.rows.length / 100)))
			const groupProgressEvery = Math.max(1, every || Math.ceil(groupCount / 100))
			let nextProgress = groupProgressEvery
			const groupLimit = Math.min(groupCount, sourceGroupLimit)
			const batchGroups = Math.min(groupLimit, READ_BATCH_GROUPS)
			if (!batchGroups) return
			const stripes = Buffer.allocUnsafe(batchGroups * SPOOL_ROW_BYTES * PARITY_SHARDS)
			const source = verifyOptions ? null : Buffer.allocUnsafe(batchGroups * GROUP_BYTES)
			for (let first = 0; first < groupLimit; first += batchGroups) {
				const count = Math.min(batchGroups, groupLimit - first)
				const stripeBytes = count * SPOOL_ROW_BYTES
				for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
					const target = stripes.subarray(stripe * stripeBytes, (stripe + 1) * stripeBytes)
					const position = (stripe * groupCount + first) * SPOOL_ROW_BYTES
					if (readInto(fd, target, target.length, position) !== target.length) throw new Error('short read from tape scratch')
				}
				for (let index = 0; index < count; index++) {
					let bad = null
					for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
						const offset = stripe * stripeBytes + index * SPOOL_ROW_BYTES
						const mask = stripes[offset + SPOOL_ROW_BYTES - 1]
						if (mask !== 7) {
							bad ??= []
							if (!(mask & 1)) bad.push(stripe * 2)
							if (!(mask & 2)) bad.push(stripe * 2 + 1)
							if (!(mask & 4)) bad.push(DATA_SHARDS + stripe)
						}
						if (source) stripes.copy(source, index * GROUP_BYTES + stripe * ROW_DATA_BYTES, offset, offset + ROW_DATA_BYTES)
					}
					if (bad) {
						const shards = new Array(TOTAL_SHARDS)
						for (let stripe = 0; stripe < PARITY_SHARDS; stripe++) {
							const offset = stripe * stripeBytes + index * SPOOL_ROW_BYTES
							shards[stripe * 2] = stripes.subarray(offset, offset + TAPE_SYMBOL_BYTES)
							shards[stripe * 2 + 1] = stripes.subarray(offset + TAPE_SYMBOL_BYTES, offset + ROW_DATA_BYTES)
							shards[DATA_SHARDS + stripe] = stripes.subarray(offset + ROW_DATA_BYTES, offset + 3 * TAPE_SYMBOL_BYTES)
						}
						if (repairGroup(first + index, shards, bad, report)) {
							if (source) for (const cell of bad) {
								if (cell < DATA_SHARDS) shards[cell].copy(source, index * GROUP_BYTES + cell * TAPE_SYMBOL_BYTES)
							}
						} else if (source) throw new Error(report.error)
					}
					const groups = first + index + 1
					if (progress && (groups >= nextProgress || groups === groupCount)) {
						progress({ phase: 'verify-parity', groups, total_groups: groupCount, completion_percent: Number((70 + groups * 30 / groupCount).toFixed(2)) })
						nextProgress = groups + groupProgressEvery
					}
				}
				if (source) yield source.subarray(0, count * GROUP_BYTES)
			}
		} finally {
			try { if (fd !== undefined) fs.closeSync(fd) }
			finally { fs.rmSync(directory, { recursive: true, force: true }) }
		}
	}

	*_scanFrames() {
		const report = { present_rows: 0, damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
		const batches = this._sourceBatches(report, undefined, Math.ceil(this.info.indexOffset / GROUP_BYTES))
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
				yield { frame, offset }
				offset += length
			}
		} finally {
			try { batches.return() }
			finally {
				this.stats.damaged_cells = report.damaged_cells
				this.stats.repaired_groups = report.repaired_groups
			}
		}
	}

	_loadIndex() {
		const block = this._readRange(this.info.indexOffset, this.info.sourceLength - this.info.indexOffset)
		if (typeof this.options.progress === 'function') this.options.progress({ phase: 'index-load', stage: 'start', index_bytes: block.length })
		if (block.length < 44 || block.toString('ascii', 0, 4) !== 'IDX7') throw new Error('tape index frame is damaged or unsupported')
		this.formatVersion = TAPE_FORMAT_VERSION
		const rawLength = block.readUInt32BE(4)
		const packedLength = block.readUInt32BE(8)
		if (44 + packedLength !== block.length) throw new Error('tape index frame length is inconsistent')
		const expected = block.subarray(12, 44).toString('hex')
		const raw = zlib.inflateRawSync(block.subarray(44))
		if (raw.length !== rawLength || sha256(raw) !== expected) throw new Error('tape index integrity check failed')
		this.indexEntries = JSON.parse(raw.toString('utf8'))
		this.records = new Map()
		this.nextSequence = 0
		for (const item of this.indexEntries) {
			this.records.set(item.path, item)
			this.nextSequence = Math.max(this.nextSequence, Number(item.sequence || 0) + 1)
		}
		if (typeof this.options.progress === 'function') this.options.progress({ phase: 'index-load', stage: 'complete', records: this.records.size, completion_percent: 100 })
	}

	_find(key) {
		return this.records ? this.records.get(key) || null : null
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
		if (this.blockCache.has(key)) {
			const cached = this.blockCache.get(key)
			this.blockCache.delete(key)
			this.blockCache.set(key, cached)
			return cached
		}
		const value = this._readRange(offset, length)
		this._cacheDedupeBlock(offset, value)
		return value
	}

	get(virtualPath) {
		this.assertOpen()
		const key = safeVirtualPath(virtualPath)
		const meta = this._find(key)
		if (!meta || meta.kind !== 'record') return null
		const frame = this._readRange(meta.frameOffset, meta.frameLength)
		return decodeRecord(frame, meta, (offset, length) => this._readDedupeBlock(offset, length), (offset, block) => this._cacheDedupeBlock(offset, block))
	}

	*entries(options = {}) {
		this.assertOpen()
		const prefix = options.prefix ? safeVirtualPath(options.prefix).replace(/\/?$/, '/') : ''
		const after = String(options.after || '')
		for (const item of this.indexEntries) {
			if (item.kind !== 'record' || item.path < prefix + after || prefix && !item.path.startsWith(prefix)) continue
			yield { ...item }
		}
	}

	*scan(options = {}) {
		this.assertOpen()
		const prefix = options.prefix ? safeVirtualPath(options.prefix).replace(/\/?$/, '/') : ''
		const after = prefix + String(options.after || '')
		for (const { frame, offset } of this._scanFrames()) {
			const key = decodeFramePath(frame)
			if (key < after || (prefix && !key.startsWith(prefix))) continue
			const meta = this._find(key)
			if (!meta || meta.kind !== 'record' || meta.frameOffset !== offset || meta.frameLength !== frame.length) throw new Error('record metadata disagrees with tape index')
			yield decodeRecord(frame, meta, (blockOffset, length) => this._readDedupeBlock(blockOffset, length), (blockOffset, block) => this._cacheDedupeBlock(blockOffset, block))
		}
	}

	list(directory = '', options = {}) {
		this.assertOpen()
		const prefix = directory ? safeVirtualPath(directory).replace(/\/?$/, '/') : ''
		const after = String(options.after || '')
		const limit = Math.max(1, Math.min(10000, Number(options.limit) || 100))
		const found = new Map()
		for (const item of this.indexEntries) {
			if (item.path < prefix || prefix && !item.path.startsWith(prefix)) continue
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
		this.assertOpen()
		const report = { present_rows: this.stats.rows, damaged_cells: 0, repaired_groups: 0, unrecoverable_groups: 0 }
		try {
			const batches = this._sourceBatches(report, options || {})
			try { batches.next() }
			finally { batches.return() }
			if (!report.error) {
				let records = 0
				for (const record of this.scan()) { void record; records++ }
				const indexed = this.indexEntries.filter(item => item.kind === 'record').length
				if (records !== indexed) throw new Error('record count disagrees with tape index')
				report.verified_records = records
			}
		} catch (error) {
			report.error = error.message
		}
		this.stats.damaged_cells = report.damaged_cells
		this.stats.repaired_groups = report.repaired_groups
		const { repaired_groups, ...result } = report
		return { rows: this.rows.length, missing_rows: this.rows.length - report.present_rows, ...result, repairable: !report.error }
	}

	rebuildIndex() {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		const records = []
		for (const { frame, offset } of this._scanFrames()) {
			const decoded = decodeRecord(frame, { frameOffset: offset }, (blockOffset, length) => this._readDedupeBlock(blockOffset, length), (blockOffset, block) => this._cacheDedupeBlock(blockOffset, block))
			records.push({ id: decoded.id, path: decoded.path, value: decoded.data, contentType: decoded.contentType, sequence: decoded.sequence })
		}
		const tombstones = this.indexEntries.filter(item => item.kind === 'tombstone')
		const directories = this.indexEntries.filter(item => item.kind === 'directory').map(item => item.path)
		const pathEntries = [...records, ...tombstones].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		this._replace(pathEntries, directories)
		return { records: records.length, rebuilt: true }
	}

	_replace(records, extraDirectories = []) {
		const temp = this.filePath + '.rewrite-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
		const backup = this.filePath + '.previous-' + Date.now()
		const result = TapeStore._writeTape(temp, records, Object.assign({}, this.options, { extraDirectories }))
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
		const reopened = TapeStore.open(this.filePath, { ...this.options, skipIndex: false })
		this.fd = reopened.fd
		this.closed = false
		this.rows = reopened.rows
		this.info = reopened.info
		this.indexEntries = reopened.indexEntries
		this.records = reopened.records
		this.rootOffset = reopened.rootOffset
		this.generation = reopened.generation
		this.nextSequence = reopened.nextSequence
		this.formatVersion = reopened.formatVersion
		this.blockCache = reopened.blockCache
		this.blockCacheBytes = reopened.blockCacheBytes
		this.blockCacheUsed = reopened.blockCacheUsed

		reopened.closed = true
		this.pending.clear()
		return { ...result, previous: backup }
	}

	add(record) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		const virtualPath = safeVirtualPath(record && record.path)
		if (!record || typeof record !== 'object') throw new Error('add expects {id, path, value, contentType}')
		this.pending.set(virtualPath, { ...record, path: virtualPath, kind: 'record', sequence: this.nextSequence + this.pending.size })
		return this.nextSequence + this.pending.size - 1
	}

	delete(virtualPath, id) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		const key = safeVirtualPath(virtualPath)
		const sequence = this.nextSequence + this.pending.size
		this.pending.set(key, { kind: 'tombstone', id: String(id == null ? key : id), path: key, sequence })
		return sequence
	}

	commit() {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		if (!this.pending.size) return { generation: Number(this.generation), changed: 0 }
		const changed = this.pending.size
		const merged = new Map()
		for (const item of this.indexEntries) {
			const pending = this.pending.get(item.path)
			if (pending) merged.set(item.path, pending)
			else if (item.kind === 'tombstone' || item.kind === 'directory') merged.set(item.path, item)
		}
		for (const record of this.scan()) if (!this.pending.has(record.path))
			merged.set(record.path, { id: record.id, path: record.path, value: record.data, contentType: record.contentType, sequence: record.sequence })
		for (const [key, item] of this.pending) if (!merged.has(key)) merged.set(key, item)
		const directories = this.indexEntries.filter(item => item.kind === 'directory').map(item => item.path)
		const result = this._replace([...merged.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), directories)
		return { generation: Number(this.generation), changed, previous: result.previous, tape_bytes: result.tape_bytes }
	}

	maintain(options = {}) {
		this.assertOpen()
		if (this.readOnly) throw new Error('tape was opened read-only')
		const live = []
		const directories = this.indexEntries.filter(item => item.kind === 'directory').map(item => item.path)
		for (const record of this.scan()) {
			live.push({ id: record.id, path: record.path, value: record.data, contentType: record.contentType, sequence: record.sequence })
			if (options.progress && live.length % 1000 === 0) options.progress({ records: live.length })
		}
		const result = this._replace(live, directories)
		return { records: live.length, ...result }
	}

	close(commit = true) {
		if (this.closed) return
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
		for (const record of this.scan()) {
			const virtualPath = safeVirtualPath(record.path)
			const target = path.resolve(destination, ...virtualPath.split('/'))
			if (target !== destination && !target.startsWith(destination + path.sep)) throw new Error('unsafe extraction path')
			fs.mkdirSync(path.dirname(target), { recursive: true })
			if (options.overwrite) fs.writeFileSync(target, record.data)
			else fs.writeFileSync(target, record.data, { flag: 'wx' })
			records++
			rawBytes += record.data.length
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
			for await (const record of records) TapeStore._appendWriterRecord(context, record)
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
			if (state.phase === 'parity') {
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
