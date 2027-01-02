'use strict'

const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const { createInterface } = require('node:readline')
const { TapeStore } = require('./tape-store')

const ROOT = '@tapedb'
const MAX_DOCUMENT = 8 * 1024 * 1024
const MAX_PENDING = 64 * 1024 * 1024
const has = (value, key) => value != null && Object.hasOwn(value, key)

function invalid(message) { return new TapeDBError(message, 400) }

class TapeDBError extends Error {
	constructor(message, status = 400) {
		super(message)
		this.status = status
	}
}

function collectionPath(collection) {
	if (typeof collection !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(collection)) throw invalid('collection names use 1–64 letters, digits, dots, underscores or hyphens')
	return `${ROOT}/${collection}`
}

function idHex(id, allowEmpty = false) {
	if (typeof id !== 'string' || (!id && !allowEmpty)) throw invalid('document ID must be a nonempty string')
	const bytes = Buffer.from(id, 'utf8')
	if (bytes.length > 512 || bytes.toString('utf8') !== id) throw invalid('document ID must be valid Unicode and at most 512 UTF-8 bytes')
	return bytes.toString('hex')
}

function documentPath(collection, id) { return collectionPath(collection) + '/' + idHex(id) + '.json' }

function normalizeDocument(document) {
	if (!document || typeof document !== 'object' || Array.isArray(document)) throw invalid('document must be a JSON object')
	let json
	try { json = JSON.stringify(document) }
	catch { throw invalid('document cannot be serialized as JSON') }
	if (typeof json !== 'string' || json[0] !== '{') throw invalid('serialized document must be a JSON object')
	const bytes = Buffer.byteLength(json)
	if (bytes > MAX_DOCUMENT) throw new TapeDBError('document exceeds 8 MiB', 413)
	return { json, bytes }
}

function archivePath(input) {
	if (typeof input !== 'string') throw invalid('file path must be a string')
	const value = input.replace(/\\/g, '/')
	if (!value || value.split('/').some(part => !part || part === '.' || part === '..' || /[\x00-\x1f:]/.test(part)) || value.split('/')[0].toLowerCase() === ROOT) {
		throw invalid('use a relative archive path outside the reserved @tapedb directory')
	}
	return value
}

function fieldParts(field) {
	if (typeof field !== 'string' || field.length > 200 || field.split('.').some(part => !part)) throw invalid('use a nonempty field name or dot path')
	return field.split('.')
}

function fieldValue(value, parts) {
	for (const part of parts) {
		if (!has(value, part)) return undefined
		value = value[part]
	}
	return value
}

function scalar(value) { return value === null || ['string', 'number', 'boolean'].includes(typeof value) && (typeof value !== 'number' || Number.isFinite(value)) }

function filters(where) {
	if (where === undefined) return []
	const clauses = Array.isArray(where) ? where : where && typeof where === 'object' ? Object.entries(where).map(([field, value]) => ({ field, op: 'eq', value })) : null
	if (!clauses || clauses.length > 32) throw invalid('where must be an object or an array of up to 32 clauses')
	return clauses.map(clause => {
		if (!clause || typeof clause !== 'object') throw invalid('invalid filter clause')
		const { field, op = 'eq', value } = clause
		if (!['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'prefix', 'exists'].includes(op)) throw invalid('unknown filter operator ' + op)
		if (op === 'in' ? !Array.isArray(value) || value.length > 100 || value.some(item => !scalar(item))
			: op === 'prefix' ? typeof value !== 'string' : op === 'exists' ? typeof value !== 'boolean' : !scalar(value)) throw invalid('invalid operand for ' + op)
		return { field, parts: fieldParts(field), op, value }
	})
}

function matches(document, clauses) {
	return clauses.every(({ parts, op, value }) => {
		const found = fieldValue(document, parts)
		switch (op) {
			case 'eq': return found === value
			case 'ne': return found !== undefined && found !== value
			case 'in': return value.includes(found)
			case 'exists': return (found !== undefined) === value
			case 'prefix': return typeof found === 'string' && found.startsWith(value)
			default:
				if (typeof found !== typeof value || (typeof found !== 'number' && typeof found !== 'string')) return false
				if (op === 'lt') return found < value
				if (op === 'lte') return found <= value
				if (op === 'gt') return found > value
				return found >= value
		}
	})
}

function orderValues(left, right) {
	const rank = value => value === null ? 0 : typeof value === 'boolean' ? 1 : typeof value === 'number' ? 2 : typeof value === 'string' ? 3 : 4
	const a = rank(left)
	const b = rank(right)
	if (a !== b) return a - b
	if (a === 0 || a === 4 || left === right) return 0
	return left < right ? -1 : 1
}

class TapeDB {
	constructor(store) {
		this.store = store
		this.pending = new Map()
		this.pendingBytes = 0
		this.indexes = new Map()
	}

	static open(file, { create = false, readOnly = false, ...options } = {}) {
		if (create && !readOnly && !fs.existsSync(file)) TapeStore.bulkLoad(file, [], options)
		return new TapeDB(TapeStore.open(file, { readOnly, ...options }))
	}

	get(collection, id, { where } = {}) {
		const path = documentPath(collection, id)
		const item = this._get(path)
		if (!item) return null
		const document = JSON.parse(item.data.toString('utf8'))
		return matches(document, filters(where)) ? { id, document } : null
	}

	getMany(collection, ids) {
		if (!Array.isArray(ids) || ids.length > 1000) throw invalid('getMany accepts up to 1,000 IDs')
		return ids.map(id => this.get(collection, id))
	}

	_get(path) {
		this.store.assertOpen()
		const pending = this.pending.get(path)
		if (!pending) return this.store.get(path)
		if (pending.deleted) return null
		return { path, data: Buffer.from(pending.value), contentType: pending.contentType }
	}

	put(collection, id, document) { return this.batch(collection, [{ op: 'put', id, document }])[0] }
	push(collection, document) { return this.batch(collection, [{ op: 'push', document }])[0] }
	delete(collection, id) { return this.batch(collection, [{ op: 'delete', id }])[0] }
	saveDocument(collection, id = randomUUID(), document) {
		const key = documentPath(collection, id)
		const { json } = normalizeDocument(document)
		const commit = this._commitChanges(new Map([[key, { value: json, contentType: 'application/json' }]]))
		return { id, commit }
	}
	deleteDocument(collection, id) {
		return { id, ...this._deleteCommitted(documentPath(collection, id)) }
	}

	patch(collection, id, changes) {
		return this.put(collection, id, this._mergeDocument(collection, id, changes))
	}
	mergeDocument(collection, id, changes) {
		return this.saveDocument(collection, id, this._mergeDocument(collection, id, changes))
	}
	_mergeDocument(collection, id, changes) {
		const existing = this.get(collection, id)
		if (!existing) throw new TapeDBError('document not found', 404)
		return { ...existing.document, ...JSON.parse(normalizeDocument(changes).json) }
	}

	_commitChanges(changes, options) {
		this.store.assertOpen()
		if (this.store.readOnly) throw new TapeDBError('database is read-only', 403)
		if (this.store.pending.size) throw new TapeDBError('the tape has pending writes outside this workspace', 409)
		let result
		try {
			for (const [key, entry] of changes) {
				if (entry.deleted) this.store.delete(key)
				else this.store.add({ path: key, id: entry.id, value: entry.value, contentType: entry.contentType })
			}
			result = this.store.commit(options)
		} catch (error) {
			this.store.pending.clear()
			throw error
		}
		for (const key of changes.keys()) this._removeDraft(key)
		return result
	}

	_deleteCommitted(key) {
		if (this.store.readOnly) throw new TapeDBError('database is read-only', 403)
		if (this.store.stat(key)?.kind === 'record') {
			return { deleted: true, commit: this._commitChanges(new Map([[key, { deleted: true }]])) }
		}
		return { deleted: this._removeDraft(key) }
	}

	_removeDraft(key) {
		const entry = this.pending.get(key)
		if (entry) {
			this.pending.delete(key)
			this.pendingBytes -= entry.bytes
		}
		const collection = key.startsWith(ROOT + '/') ? key.split('/')[1] : null
		for (const index of this.indexes.get(collection)?.values() ?? []) index.dirty = true
		return Boolean(entry)
	}

	stagedChanges({ offset = 0, limit = 100 } = {}) {
		const max = Math.min(1000, Math.max(1, Number(limit) || 100))
		const start = Math.max(0, Math.floor(Number(offset) || 0))
		const results = [...this.pending.entries()].slice(start, start + max).map(([key, entry]) => {
			const action = entry.deleted ? 'delete' : 'save'
			if (!key.startsWith(ROOT + '/')) return { path: key, action }
			const [, collection, filename] = key.split('/')
			return { collection, id: Buffer.from(filename.slice(0, -5), 'hex').toString('utf8'), action }
		})
		return { results, total: this.pending.size, next: start + results.length < this.pending.size ? start + results.length : null }
	}

	unstage({ collection, id, path } = {}) {
		if (this.store.readOnly) throw new TapeDBError('database is read-only', 403)
		const key = path === undefined ? documentPath(collection, id) : archivePath(path)
		return { removed: this._removeDraft(key) }
	}

	batch(collection, operations) {
		collectionPath(collection)
		if (!Array.isArray(operations) || !operations.length || operations.length > 10000) throw invalid('batch must contain 1–10,000 operations')
		const staged = new Map()
		const results = []
		let bytes = this.pendingBytes
		for (const operation of operations) {
			if (!operation || !['put', 'push', 'delete'].includes(operation.op)) throw invalid('batch operations are put, push or delete')
			const id = operation.op === 'push' ? randomUUID() : operation.id
			const path = documentPath(collection, id)
			const entry = operation.op === 'delete' ? { deleted: true, bytes: 0 } : (() => {
				const { json, bytes } = normalizeDocument(operation.document)
				return { value: json, bytes, contentType: 'application/json' }
			})()
			bytes += entry.bytes - (staged.get(path)?.bytes ?? this.pending.get(path)?.bytes ?? 0)
			if (bytes > MAX_PENDING) throw new TapeDBError('staged data exceeds 64 MiB; flush a smaller batch', 413)
			staged.set(path, entry)
			results.push({ id, op: operation.op })
		}
		this._stage(staged, bytes)
		for (const index of this.indexes.get(collection)?.values() ?? []) index.dirty = true
		return results
	}

	transact(collection, operations) {
		if (this.pending.size) throw new TapeDBError('flush or discard staged writes before starting a transaction', 409)
		const results = this.batch(collection, operations)
		try { return { results, commit: this.flush() } }
		catch (error) { this.discard(); throw error }
	}

	_stage(staged, bytes) {
		this.store.assertOpen()
		if (this.store.readOnly) throw new TapeDBError('database is read-only', 403)
		if (bytes > MAX_PENDING || this.pending.size + [...staged.keys()].filter(key => !this.pending.has(key)).length > 10000) {
			throw new TapeDBError('staged writes exceed 64 MiB or 10,000 keys; flush a smaller batch', 413)
		}
		for (const [key, value] of staged) this.pending.set(key, value)
		this.pendingBytes = bytes
		this.store.options.activity?.('Drafts staged', { records: staged.size, staged_records: this.pending.size, staged_bytes: bytes })
	}

	flush() {
		this.store.assertOpen()
		if (!this.pending.size) return { changed: 0 }
		for (const [path, entry] of this.pending) {
			if (entry.deleted) this.store.delete(path)
			else this.store.add({ path, value: entry.value, contentType: entry.contentType })
		}
		try {
			const result = this.store.commit({ skipIdenticalFiles: true })
			this.discard()
			return result
		} catch (error) {
			this.store.pending.clear()
			throw error
		}
	}

	discard() {
		const discarded = this.pending.size
		this.pending.clear()
		this.pendingBytes = 0
		if (discarded) for (const indexes of this.indexes.values()) for (const index of indexes.values()) index.dirty = true
		return { discarded }
	}

	close({ flush = false } = {}) {
		if (flush) this.flush()
		else this.discard()
		this.store.close(false)
	}

	*_paths(prefix, after = '') {
		const staged = [...this.pending.keys()].filter(path => path.startsWith(prefix + '/') && path > prefix + '/' + after).sort()
		let i = 0
		for (const item of this.store.entries({ prefix, after })) {
			while (i < staged.length && staged[i] < item.path) yield staged[i++]
			if (staged[i] === item.path) i++
			yield item.path
		}
		while (i < staged.length) yield staged[i++]
	}

	*_documents(collection, { after, idPrefix, clauses = [] } = {}) {
		const prefix = collectionPath(collection)
		const encodedAfter = after === undefined ? '' : idHex(after) + '.json'
		const starts = idPrefix === undefined ? '' : idHex(idPrefix, true)
		let paths = this._paths(prefix, encodedAfter)
		const indexes = this.indexes.get(collection)
		for (const clause of clauses) {
			const index = indexes?.get(clause.field)
			if (clause.op !== 'eq' || !index) continue
			if (index.dirty) this._buildIndex(collection, index)
			paths = [...(index.values.get(clause.value) ?? [])].sort()
			break
		}
		for (const path of paths) {
			const relative = path.slice(prefix.length + 1)
			if (relative <= encodedAfter || !relative.startsWith(starts) || !/^(?:[0-9a-f]{2})+\.json$/.test(relative)) continue
			const row = this._get(path)
			if (!row) continue
			const document = JSON.parse(row.data.toString('utf8'))
			if (matches(document, clauses)) yield { path, id: Buffer.from(relative.slice(0, -5), 'hex').toString('utf8'), document }
		}
	}

	find(collection, { where, after, prefix, limit = 50, select, sort } = {}) {
		if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw invalid('limit must be between 1 and 1,000')
		if (select !== undefined && (!Array.isArray(select) || select.length > 100 || select.some(key => typeof key !== 'string'))) throw invalid('select must be an array of up to 100 top-level keys')
		const clauses = filters(where)
		const page = []
		if (sort === undefined) {
			for (const row of this._documents(collection, { after, idPrefix: prefix, clauses })) {
				page.push(row)
				if (page.length > limit) break
			}
		} else {
			const parts = fieldParts(typeof sort === 'string' ? sort : sort?.field)
			const direction = typeof sort === 'string' ? 'asc' : sort.direction ?? 'asc'
			if (direction !== 'asc' && direction !== 'desc') throw invalid('sort direction must be asc or desc')
			const compare = (a, b) => (direction === 'asc' ? 1 : -1) * orderValues(a.order, b.order) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
			let cursor
			if (after !== undefined) {
				const row = this.get(collection, after)
				if (!row) throw new TapeDBError('sort cursor no longer exists; restart the query', 409)
				cursor = { path: documentPath(collection, row.id), order: fieldValue(row.document, parts) }
			}
			for (const row of this._documents(collection, { idPrefix: prefix, clauses })) {
				row.order = fieldValue(row.document, parts)
				if (cursor && compare(row, cursor) <= 0) continue
				let low = 0
				let high = page.length
				while (low < high) {
					const middle = Math.floor((low + high) / 2)
					if (compare(page[middle], row) < 0) low = middle + 1
					else high = middle
				}
				if (low <= limit) {
					page.splice(low, 0, row)
					if (page.length > limit + 1) page.pop()
				}
			}
		}
		const hasNext = page.length > limit
		if (hasNext) page.pop()
		const results = page.map(({ id, document }) => ({ id, document: select ? Object.fromEntries(select.filter(key => has(document, key)).map(key => [key, document[key]])) : document }))
		return { results, next: hasNext ? results.at(-1).id : null }
	}

	aggregate(collection, { where, groupBy, field } = {}) {
		const groups = new Map()
		const groupParts = groupBy === undefined ? null : fieldParts(groupBy)
		const valueParts = field === undefined ? null : fieldParts(field)
		if (!groupParts) groups.set(null, { group: null, count: 0, numericCount: 0, sum: 0, min: null, max: null })
		for (const { document } of this._documents(collection, { clauses: filters(where) })) {
			const key = groupParts ? fieldValue(document, groupParts) : null
			if (groupParts && !scalar(key)) continue
			if (!groups.has(key)) {
				if (groups.size >= 10000) throw new TapeDBError('aggregation exceeds 10,000 groups', 413)
				groups.set(key, { group: key, count: 0, numericCount: 0, sum: 0, min: null, max: null })
			}
			const result = groups.get(key)
			result.count++
			const value = valueParts ? fieldValue(document, valueParts) : null
			if (typeof value === 'number' && Number.isFinite(value)) {
				result.numericCount++
				result.sum += value
				result.min = result.min === null ? value : Math.min(result.min, value)
				result.max = result.max === null ? value : Math.max(result.max, value)
			}
		}
		return [...groups.values()].map(result => ({ ...result, avg: result.numericCount ? result.sum / result.numericCount : null }))
	}

	index(collection, field) {
		collectionPath(collection)
		const parts = fieldParts(field)
		const indexes = this.indexes.get(collection) ?? new Map()
		if (indexes.size >= 8 && !indexes.has(field)) throw invalid('a collection can have up to eight session indexes')
		const index = { parts, dirty: true, values: new Map() }
		this._buildIndex(collection, index)
		indexes.set(field, index)
		this.indexes.set(collection, indexes)
		return { field, distinctValues: index.values.size }
	}

	_buildIndex(collection, index) {
		const values = new Map()
		let count = 0
		for (const { path, document } of this._documents(collection)) {
			const value = fieldValue(document, index.parts)
			if (!scalar(value)) continue
			if (++count > 100000) throw new TapeDBError('session index exceeds 100,000 keys', 413)
			if (!values.has(value)) values.set(value, new Set())
			values.get(value).add(path)
		}
		index.values = values
		index.dirty = false
	}

	collections() {
		const names = new Set()
		for (const path of this._paths(ROOT)) {
			if (this.pending.get(path)?.deleted) continue
			const [collection, name] = path.slice(ROOT.length + 1).split('/')
			if (name && /^(?:[0-9a-f]{2})+\.json$/.test(name)) names.add(collection)
		}
		return [...names].sort()
	}

	*exportJSONL(collection, { where } = {}) {
		for (const { id, document } of this._documents(collection, { clauses: filters(where) })) yield JSON.stringify({ id, document }) + '\n'
	}

	async importJSONL(collection, input, { batchSize = 500, onProgress } = {}) {
		if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10000) throw invalid('batchSize must be between 1 and 10,000')
		if (this.pending.size) throw new TapeDBError('flush or discard staged writes before importing', 409)
		let batch = []
		let lineNumber = 0
		let imported = 0
		let buffered = 0
		const commit = () => {
			if (!batch.length) return
			this.batch(collection, batch)
			this.flush()
			imported += batch.length
			batch = []
			buffered = 0
			return onProgress?.(imported)
		}
		const lines = createInterface({ input, crlfDelay: Infinity })
		try {
			for await (const line of lines) {
				lineNumber++
				if (!line.trim()) continue
				const size = Buffer.byteLength(line)
				if (size > MAX_DOCUMENT) throw new TapeDBError('NDJSON line exceeds 8 MiB', 413)
				const value = JSON.parse(line)
				const operation = has(value, 'id') && has(value, 'document') ? { op: 'put', id: value.id, document: value.document } : { op: 'push', document: value }
				if (buffered + size > MAX_PENDING) await commit()
				batch.push(operation)
				buffered += size
				if (batch.length >= batchSize) await commit()
			}
			await commit()
		} catch (error) {
			this.discard()
			throw new TapeDBError(`NDJSON line ${lineNumber}: ${error.message} (${imported} records already flushed)`, error.status || 400)
		} finally { lines.close() }
		return { imported }
	}

	getFile(path) { return this._get(archivePath(path)) }

	openFile(path) {
		const key = archivePath(path)
		if (!this.pending.has(key)) return this.store.openFile(key)
		const record = this._get(key)
		return record ? this.store._fileView({ ...record, rawLength: record.data.length }) : null
	}

	async writeFile(path, source, options) {
		const key = archivePath(path)
		if (this.store.readOnly) throw new TapeDBError('database is read-only', 403)
		const commit = await this.store.writeFile(key, source, options)
		this._removeDraft(key)
		return { files: 1, bytes: commit.raw_bytes, commit }
	}

	fileMap(path, options = {}) {
		const { inspectTape } = require('./tape-map')
		const key = path === undefined ? undefined : archivePath(path)
		if (key && !options.directory && options.lens === 'decoded') {
			return this.fileMapDecoded(key, options)
		}
		return inspectTape(this.store, { ...options, path: key })
	}

	fileMapDecoded(path, { page, maxRows }) {
		const record = this.store.openFile(archivePath(path))
		if (!record) return null
		const rows = []
		const pageBytes = maxRows * 128
		const start = page * pageBytes
		const end = Math.min(record.rawLength, start + pageBytes)
		if (start < end) {
			const data = Buffer.concat([...record.read(start, end)], end - start)
			for (let offset = 0; offset < data.length; offset += 128)
				rows.push({ offset: start + offset, hex: data.subarray(offset, offset + 128).toString('hex') })
		}
		return { path: record.path, decoded: true, bytes: record.rawLength, rows, page, pages: Math.ceil(record.rawLength / pageBytes) }
	}

	fileMapRange(options) {
		const { inspectTapeRange } = require('./tape-map')
		return inspectTapeRange(this.store, options)
	}

	async fileMapCell(options) {
		const { inspectTapeCell } = require('./tape-map')
		const result = await inspectTapeCell(this.store, options)
		if (!result || result.stale) return result
		for (const owner of result.owners) {
			const match = /^@tapedb\/([^/]+)\/([0-9a-f]+)\.json$/.exec(owner.path)
			if (match) owner.document = { collection: match[1], id: Buffer.from(match[2], 'hex').toString('utf8') }
		}
		return result
	}

	availableFileDraftBytes(path) {
		return MAX_PENDING - this.pendingBytes + (this.pending.get(archivePath(path))?.bytes ?? 0)
	}

	putFile(path, data) {
		path = archivePath(path)
		if (!Buffer.isBuffer(data)) throw invalid('file data must be a Buffer')
		const bytes = this.pendingBytes - (this.pending.get(path)?.bytes ?? 0) + data.length
		if (bytes > MAX_PENDING) throw new TapeDBError('staged data exceeds 64 MiB; flush first', 413)
		this._stage(new Map([[path, { value: Buffer.from(data), bytes: data.length, contentType: 'application/octet-stream' }]]), bytes)
		return { path, bytes: data.length }
	}

	deleteFile(path) {
		path = archivePath(path)
		this._stage(new Map([[path, { deleted: true, bytes: 0 }]]), this.pendingBytes - (this.pending.get(path)?.bytes ?? 0))
		return { path }
	}
	removeFile(path) {
		path = archivePath(path)
		return { path, ...this._deleteCommitted(path) }
	}
	storeFiles(files) {
		if (!Array.isArray(files) || !files.length) throw invalid('upload must contain files')
		const changes = new Map()
		let bytes = 0
		for (const { path, data } of files) {
			const key = archivePath(path)
			if (changes.has(key)) throw invalid('duplicate upload path ' + key)
			if (!Buffer.isBuffer(data)) throw invalid('file data must be a Buffer')
			bytes += data.length
			changes.set(key, { value: data, contentType: 'application/octet-stream' })
		}
		return { files: changes.size, bytes, commit: this._commitChanges(changes, { skipIdenticalFiles: true }) }
	}

	moveFile(from, to) {
		from = archivePath(from)
		to = archivePath(to)
		const source = this.store.stat(from)?.kind === 'record' ? this.store._getRecord(from) : null
		if (!source) throw new TapeDBError('file not found', 404)
		if (from === to) return { path: to, changed: 0 }
		const target = this.store.stat(to)
		if (target && target.kind !== 'tombstone' || this.pending.has(from) || this.pending.has(to)) throw new TapeDBError('destination exists or a path has a staged change', 409)
		return { path: to, commit: this._commitChanges(new Map([[from, { deleted: true }],
			[to, { value: source.data, id: this.store._fileManifest(source) ? source.id : undefined, contentType: source.contentType }]])) }
	}

	listFiles(directory = '', { after, limit = 100 } = {}) {
		if (directory) archivePath(directory)
		return this.store.list(directory, { after, limit: 10000 }).filter(item => item.name.toLowerCase() !== ROOT && !item.deleted).slice(0, limit)
	}
	searchFiles(query, { directory = '', after = '' } = {}) {
		if (typeof query !== 'string' || !query.trim() || query.length > 512) throw invalid('enter a filename or path to search')
		const prefix = directory ? archivePath(directory) : ''
		const needle = query.toLowerCase()
		const results = []
		for (const entry of this.store.entries({ prefix, after })) {
			if (entry.path.toLowerCase().startsWith(ROOT + '/') || !entry.path.toLowerCase().includes(needle)) continue
			results.push({ path: entry.path, name: entry.path, type: 'file' })
			if (results.length > 200) break
		}
		const more = results.length > 200
		if (more) results.pop()
		const next = more ? results.at(-1).path.slice(prefix ? prefix.length + 1 : 0) : null
		return { results, next }
	}

	info() { return { ...this.store.describe(), readOnly: this.store.readOnly, staged: this.pending.size, stagedBytes: this.pendingBytes } }
	verify() { return this.store.verify() }
	repair() { return this.store.repair() }
	maintenance(workspace) { return { ...this.store.maintenanceSettings(), plan: this.store.maintenancePlan(workspace) } }
	queueMaintenance(changes) {
		if (this.pending.size) throw new TapeDBError('flush or discard staged writes before queuing maintenance', 409)
		return this.store.queueMaintenance(changes)
	}
	compact(options) {
		if (this.pending.size) throw new TapeDBError('flush or discard staged writes before compacting', 409)
		return this.store.maintain(options)
	}
}

module.exports = { TapeDB, TapeDBError }
