'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { TapeDBError } = require('./tape-db')

const MAX_BYTES = 32 * 1024 * 1024
const PAGE = 50
const MAGIC = Buffer.from('SQLite format 3\0')
const quote = name => '"' + name.replaceAll('"', '""') + '"'
const hash = value => createHash('sha256').update(value).digest('hex')

function encode(value) {
	if (typeof value === 'bigint') {
		const number = Number(value)
		return Number.isSafeInteger(number) ? number : { $integer: String(value) }
	}
	if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString('base64') }
	if (typeof value === 'number' && !Number.isFinite(value)) return { $real: String(value) }
	return value
}

function bind(value) {
	if (value === null || typeof value === 'string') return value
	if (typeof value === 'number' && Number.isFinite(value)) return Number.isSafeInteger(value) ? BigInt(value) : value
	if (value && typeof value === 'object' && Object.keys(value).length === 1) {
		if (typeof value.$integer === 'string' && /^-?\d{1,19}$/.test(value.$integer)) {
			const integer = BigInt(value.$integer)
			if (integer >= -(2n ** 63n) && integer < 2n ** 63n) return integer
		}
		if (typeof value.$blob === 'string') {
			const blob = Buffer.from(value.$blob, 'base64')
			if (blob.toString('base64') === value.$blob) return blob
		}
		if (value.$real === 'Infinity' || value.$real === '-Infinity') return Number(value.$real)
	}
	throw new TapeDBError('SQLite values must be text, numbers, null, $integer or $blob', 400)
}

function getStatement(db, sql) {
	const stmt = db.prepare(sql)
	stmt.setReadBigInts(true)
	return stmt
}

function tables(db) {
	return db.prepare('PRAGMA main.table_list').all()
		.filter(item => item.schema === 'main' && !item.name.startsWith('sqlite_') && ['table', 'view'].includes(item.type))
		.sort((a, b) => a.name.localeCompare(b.name))
}

function describe(db, table) {
	const fields = db.prepare('SELECT name, pk, hidden FROM pragma_table_xinfo(?, \'main\') ORDER BY cid').all(table.name)
	const names = new Set(fields.map(field => field.name.toLowerCase()))
	const rowId = table.type === 'table' && !table.wr && ['rowid', '_rowid_', 'oid'].find(name => !names.has(name))
	const keys = rowId ? [rowId] : table.type === 'table' && table.wr ? fields.filter(field => field.pk).sort((a, b) => a.pk - b.pk).map(field => field.name) : []
	return { source: 'main.' + quote(table.name), fields, keys }
}

function withSQLite(tape, filename, write, revision, action) {
	let DatabaseSync
	try { ({ DatabaseSync } = require('node:sqlite')) }
	catch { throw new TapeDBError('SQLite preview requires a Node build with node:sqlite', 501) }
	if (write && tape.store.readOnly) throw new TapeDBError('the tape is read-only', 403)
	const file = tape.getFile(filename)
	if (!file) throw new TapeDBError('SQLite file not found', 404)
	if (!file.data.subarray(0, MAGIC.length).equals(MAGIC)) throw new TapeDBError('select a SQLite database file', 400)
	if (file.data.length > MAX_BYTES) throw new TapeDBError('the SQLite browser accepts files up to 32 MiB', 413)
	const original = hash(file.data)
	if (write && (revision !== original || tape.pending.has(file.path))) throw new TapeDBError('the file changed or has a staged edit. Reload the file before saving.', 409)
	const root = fs.realpathSync(os.tmpdir())
	const scratch = fs.mkdtempSync(path.join(root, 'tapestore-sqlite-'))
	const copy = path.join(scratch, 'database.sqlite')
	try {
		fs.writeFileSync(copy, file.data, { flag: 'wx' })
		const db = new DatabaseSync(copy, { readOnly: !write, allowExtension: false, enableDoubleQuotedStringLiterals: false })
		let result
		try {
			db.exec('PRAGMA trusted_schema = OFF;')
			if (write) db.exec('PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON;')
			result = action(db)
		} finally { db.close() }
		if (!write) return { ...result, revision: original }
		if (fs.statSync(copy).size > MAX_BYTES) throw new TapeDBError('the edited database exceeds 32 MiB', 413)
		const data = fs.readFileSync(copy)
		const updated = hash(data)
		if (updated !== original) tape.storeFiles([{ path: file.path, data }])
		return { ...result, revision: updated }
	} catch (error) {
		if (error.code?.startsWith('ERR_SQLITE')) throw new TapeDBError('SQLite: ' + error.message, 400)
		throw error
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true })
	}
}

function browseSQLite(tape, filename, tableName, offset) {
	return withSQLite(tape, filename, false, null, db => {
		const available = tables(db)
		if (tableName === undefined) return { tables: available.map(({ name, type }) => ({ name, type })) }
		const table = available.find(item => item.name === tableName)
		if (!table) throw new TapeDBError('SQLite table or view not found', 404)
		const { source, fields, keys } = describe(db, table)
		const start = Number(offset ?? 0)
		if (!Number.isSafeInteger(start) || start < 0) throw new TapeDBError('invalid SQLite page offset', 400)
		const names = fields.map(field => field.name)
		const aliases = keys.map((_, i) => {
			let label = '__tapestore_key_' + i
			while (names.some(name => name.toLowerCase() === label)) label += '_'
			return label
		})
		const selectors = keys.map((name, i) => quote(name) + ' AS ' + quote(aliases[i])).concat(names.map(quote))
		const stmt = getStatement(db, 'SELECT ' + selectors.join(', ') + ' FROM ' + source +
			(keys.length ? ' ORDER BY ' + keys.map(quote).join(', ') : '') + ' LIMIT ? OFFSET ?')
		const records = stmt.all(PAGE + 1, start)
		return { columns: names, editable: keys.length > 0 && !tape.store.readOnly,
			results: records.slice(0, PAGE).map(row => ({ key: aliases.map(name => encode(row[name])),
				values: Object.fromEntries(names.map(name => [name, encode(row[name])])) })),
			next: records.length > PAGE ? start + PAGE : null }
	})
}

function editSQLite(tape, filename, tableName, input, remove = false) {
	return withSQLite(tape, filename, true, input?.revision, db => {
		const table = tables(db).find(item => item.name === tableName)
		if (!table) throw new TapeDBError('SQLite table not found', 404)
		const { source, fields, keys } = describe(db, table)
		if (!keys.length) throw new TapeDBError('this SQLite table is read-only in the workspace', 403)
		const { key, values } = input
		const insert = key === null && !remove
		if (!insert && (!Array.isArray(key) || key.length !== keys.length)) throw new TapeDBError('select a SQLite row', 400)
		const where = keys.map(name => quote(name) + ' IS ?').join(' AND ')
		const parameters = insert ? [] : key.map(bind)
		const prior = insert ? null : getStatement(db, 'SELECT * FROM ' + source + ' WHERE ' + where).get(...parameters)
		if (!insert && !prior) throw new TapeDBError('SQLite row not found', 404)
		if (remove) {
			db.prepare('DELETE FROM ' + source + ' WHERE ' + where).run(...parameters)
			return { deleted: true }
		}
		if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TapeDBError('SQLite row must be a JSON object', 400)
		const writable = new Set(fields.filter(field => !field.hidden).map(field => field.name))
		const updates = Object.entries(values).filter(([name, value]) => !prior || JSON.stringify(encode(prior[name])) !== JSON.stringify(value))
		if (updates.some(([name]) => !writable.has(name))) throw new TapeDBError('a SQLite column is unknown or generated', 400)
		const columns = updates.map(([name]) => quote(name))
		const data = updates.map(([, value]) => bind(value))
		if (insert) {
			const statement = columns.length ? '(' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')' : 'DEFAULT VALUES'
			db.prepare('INSERT INTO ' + source + ' ' + statement).run(...data)
		} else if (columns.length) {
			db.prepare('UPDATE ' + source + ' SET ' + columns.map(name => name + ' = ?').join(', ') + ' WHERE ' + where).run(...data, ...parameters)
		}
		return { saved: true }
	})
}

module.exports = { browseSQLite, editSQLite }
