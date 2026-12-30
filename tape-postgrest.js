'use strict'

const { randomUUID } = require('node:crypto')
const { TapeDBError } = require('./tape-db')

const bad = text => new TapeDBError(text, 400)
const reserved = new Set(['select', 'limit', 'offset', 'order', 'on_conflict'])

function value(text) {
	try {
		const parsed = JSON.parse(text)
		if (parsed === null || ['string', 'boolean', 'number'].includes(typeof parsed)) return parsed
	} catch { /* A bare value is a string. */ }
	return text
}

function natural(raw, fallback, max, field) {
	if (raw === null || raw === undefined) return fallback
	if (!/^\d+$/.test(raw) || Number(raw) > max) throw bad(`${field} must be an integer from 0 to ${max}`)
	return Number(raw)
}

function parseQuery(params, range) {
	const where = []
	let id
	for (const [field, filter] of params) {
		if (reserved.has(field)) continue
		const dot = filter.indexOf('.')
		const op = filter.slice(0, dot)
		const operand = filter.slice(dot + 1)
		if (dot < 1 || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(field)) throw bad('invalid filter for ' + field)
		if (field === 'id') {
			if (op !== 'eq' || id !== undefined || !operand) throw bad('ID filters use one id=eq.<id> clause')
			id = operand.startsWith('"') ? String(value(operand)) : operand
		} else if (op === 'is' && ['null', 'true', 'false'].includes(operand)) where.push({ field, op: 'eq', value: value(operand) })
		else if (['eq', 'neq', 'gt', 'gte', 'lt', 'lte'].includes(op)) where.push({ field, op: op === 'neq' ? 'ne' : op, value: value(operand) })
		else if (op === 'like' && /^[^*%_]+\*$/.test(operand)) where.push({ field, op: 'prefix', value: operand.slice(0, -1) })
		else throw bad('unsupported filter ' + op)
	}
	const fields = params.get('select') ?? '*'
	const select = fields === '*' ? null : fields.split(',').map(field => field.trim())
	if (select?.some(field => !/^[A-Za-z_]\w*$/.test(field))) throw bad('select supports * or comma-separated top-level fields')
	let sort
	const order = params.get('order')
	if (order) {
		const match = /^([A-Za-z_]\w*)(?:\.(asc|desc))?$/.exec(order)
		if (!match || match[1] === 'id' && match[2] === 'desc') throw bad('order supports one payload field or id.asc')
		if (match[1] !== 'id') sort = { field: match[1], direction: match[2] || 'asc' }
	}
	let offset = natural(params.get('offset'), 0, 10000, 'offset')
	let limit = natural(params.get('limit'), 100, 1000, 'limit')
	if (range) {
		const match = /^(\d+)-(\d*)$/.exec(range)
		if (!match) throw bad('Range must use start-end or start-')
		if (!params.has('offset')) offset = natural(match[1], 0, 10000, 'range start')
		if (!params.has('limit') && match[2]) {
			const end = natural(match[2], 0, 11000, 'range end')
			if (end < offset || end - offset >= 1000) throw bad('range must contain between 1 and 1,000 rows')
			limit = end - offset + 1
		}
	}
	return { id, where, select, sort, offset, limit }
}

function rowForWire({ id, document }, select) {
	const idValue = ['number', 'string'].includes(typeof document.id) && String(document.id) === id ? document.id : id
	const row = { ...document, id: idValue }
	return select ? Object.fromEntries(select.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])) : row
}

function readRows(db, collection, query) {
	const { id, where, sort, limit, offset } = query
	if (id !== undefined) {
		const row = db.get(collection, id, { where })
		return { rows: row && offset === 0 && limit > 0 ? [row] : [], total: row ? 1 : 0 }
	}
	const rows = []
	if (!limit) return { rows }
	let skipped = 0
	let after
	do {
		const chunk = Math.min(1000, offset - skipped + limit - rows.length)
		const result = db.find(collection, { where, sort, after, limit: chunk })
		for (const row of result.results) {
			if (skipped < offset) skipped++
			else rows.push(row)
		}
		after = result.next ?? undefined
	} while (after !== undefined && rows.length < limit)
	return { rows }
}

function document(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('expected a JSON object')
	return value
}

function wireId(id) {
	if ((typeof id === 'string' && id) || Number.isSafeInteger(id)) return String(id)
	throw bad('id must be a nonempty string or a safe integer')
}

async function postgrest(db, request, response, url, { jsonBody, send }) {
	const match = /^\/rest\/v1\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\/?$/.exec(url.pathname)
	if (!match) throw new TapeDBError('expected /rest/v1/<collection>', 404)
	const collection = match[1]
	if (request.method === 'OPTIONS') { response.writeHead(204, { Allow: 'GET, HEAD, POST, PATCH, DELETE, OPTIONS' }); response.end(); return }
	const query = parseQuery(url.searchParams, request.headers.range)
	const preferences = new Set(String(request.headers.prefer || '').split(',').map(item => item.trim()))
	const representation = preferences.has('return=representation')
	const onConflict = url.searchParams.get('on_conflict')
	if (onConflict && onConflict !== 'id') throw bad('only on_conflict=id is supported')
	if (request.method === 'GET' || request.method === 'HEAD') {
		if (db.pending.size) throw new TapeDBError('flush or discard workspace writes before using the PostgREST endpoint', 409)
		const { rows, total } = readRows(db, collection, query)
		const exact = preferences.has('count=exact')
		const count = exact ? total ?? db.aggregate(collection, { where: query.where })[0].count : '*'
		const last = query.offset + rows.length - 1
		response.setHeader('Range-Unit', 'items')
		response.setHeader('Content-Range', (rows.length ? `${query.offset}-${last}` : '*') + '/' + count)
		const partial = exact && rows.length > 0 && (query.offset > 0 || rows.length < count)
		let output = rows.map(row => rowForWire(row, query.select))
		if (String(request.headers.accept || '').includes('application/vnd.pgrst.object+json')) {
			if (output.length !== 1) throw new TapeDBError('expected exactly one result', 406)
			output = output[0]
		}
		return send(response, output, partial ? 206 : 200)
	}
	if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) throw new TapeDBError('method not allowed', 405)
	const payload = request.method !== 'DELETE' ? await jsonBody(request) : null
	if (db.pending.size) throw new TapeDBError('flush or discard workspace writes before using the PostgREST endpoint', 409)
	let output = []
	let resolution
	let status = 204
	if (request.method === 'POST') {
		if (query.id !== undefined || query.where.length) throw bad('filters are not supported on inserts')
		const items = Array.isArray(payload) ? payload : [payload]
		if (!items.length || items.length > 1000) throw bad('insert supports 1–1,000 rows')
		resolution = preferences.has('resolution=merge-duplicates') ? 'merge-duplicates' : preferences.has('resolution=ignore-duplicates') ? 'ignore-duplicates' : null
		const staged = new Map()
		for (const input of items) {
			const row = document(input)
			const id = wireId(row.id ?? randomUUID())
			const previous = staged.get(id) ?? db.get(collection, id)?.document
			if (previous && !resolution) throw new TapeDBError('document ID already exists: ' + id, 409)
			if (previous && resolution === 'ignore-duplicates') continue
			staged.set(id, { ...previous, ...row, id: row.id ?? id })
		}
		if (staged.size) db.transact(collection, [...staged].map(([id, document]) => ({ op: 'put', id, document })))
		output = [...staged].map(([id, document]) => ({ id, document }))
		status = 201
	} else {
		if (query.id === undefined) throw bad('updates and deletes require id=eq.<id>')
		const existing = db.get(collection, query.id, { where: query.where })
		if (existing) {
			if (request.method === 'DELETE') {
				db.transact(collection, [{ op: 'delete', id: existing.id }])
				output = [existing]
			} else {
				const changes = document(payload)
				if (Object.hasOwn(changes, 'id')) throw bad('updates cannot change id')
				const merged = { ...existing.document, ...changes }
				db.transact(collection, [{ op: 'put', id: existing.id, document: merged }])
				output = [{ id: existing.id, document: merged }]
			}
		}
		if (representation) status = 200
	}
	const applied = [...(representation ? ['return=representation'] : []), ...(resolution ? ['resolution=' + resolution] : [])]
	if (applied.length) response.setHeader('Preference-Applied', applied.join(', '))
	if (representation) return send(response, output.map(row => rowForWire(row, query.select)), status)
	response.writeHead(status)
	response.end()
}

module.exports = { postgrest }
