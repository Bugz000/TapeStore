'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { TapeDB, TapeDBError } = require('./tape-db')
const { postgrest } = require('./tape-postgrest')
const { TapeStore } = require('./tape-store')

const EDIT_LIMIT = 12 * 1024 * 1024
const IMPORT_LIMIT = 32 * 1024 * 1024
const assets = {
	'/': ['index.html', 'text/html; charset=utf-8'],
	'/app.js': ['app.js', 'text/javascript; charset=utf-8'],
	'/style.css': ['style.css', 'text/css; charset=utf-8']
}

async function body(request, limit) {
	const size = Number(request.headers['content-length'])
	if (size > limit) throw new TapeDBError('request body is too large', 413)
	const chunks = []
	let received = 0
	// Keep the connection open long enough to send a 413 after an oversized stream.
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		received += chunk.length
		if (received > limit) {
			request.resume()
			throw new TapeDBError('request body is too large', 413)
		}
		chunks.push(chunk)
	}
	return Buffer.concat(chunks, received)
}

async function jsonBody(request) {
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw new TapeDBError('expected application/json', 415)
	const data = await body(request, EDIT_LIMIT)
	try { return JSON.parse(data.toString('utf8')) }
	catch { throw new TapeDBError('invalid JSON body', 400) }
}

function send(response, data, status = 200) {
	response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
	response.end(JSON.stringify(data))
}

function requireRow(row) {
	if (!row) throw new TapeDBError('not found', 404)
	return row
}

function attachment(response, name, type) {
	response.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16))}` })
}

async function route(db, request, response, url) {
	const get = key => url.searchParams.get(key) ?? undefined
	const collection = get('collection')
	const id = get('id')
	const key = request.method + ' ' + url.pathname
	switch (key) {
		case 'GET /api/info': return send(response, { ...db.info(), name: path.basename(db.store.filePath) })
		case 'GET /api/maintenance': return send(response, db.maintenance(get('workspace') === undefined ? undefined : Number(get('workspace'))))
		case 'GET /api/collections': return send(response, db.collections())
		case 'GET /api/document': return send(response, requireRow(db.get(collection, id)))
		case 'POST /api/put': {
			const { document } = await jsonBody(request)
			return send(response, db.put(collection, id, document))
		}
		case 'POST /api/push': {
			const { document } = await jsonBody(request)
			return send(response, db.push(collection, document), 201)
		}
		case 'POST /api/patch': {
			const { changes } = await jsonBody(request)
			return send(response, db.patch(collection, id, changes))
		}
		case 'POST /api/batch': return send(response, db.batch(collection, (await jsonBody(request)).operations))
		case 'POST /api/transact': return send(response, db.transact(collection, (await jsonBody(request)).operations))
		case 'POST /api/get-many': return send(response, db.getMany(collection, (await jsonBody(request)).ids))
		case 'POST /api/delete': return send(response, db.delete(collection, id))
		case 'POST /api/find': return send(response, db.find(collection, await jsonBody(request)))
		case 'POST /api/aggregate': return send(response, db.aggregate(collection, await jsonBody(request)))
		case 'POST /api/index': return send(response, db.index(collection, (await jsonBody(request)).field))
		case 'POST /api/flush': return send(response, db.flush())
		case 'POST /api/discard': return send(response, db.discard())
		case 'POST /api/verify': return send(response, db.verify())
		case 'POST /api/repair': return send(response, db.repair())
		case 'POST /api/maintenance-settings': return send(response, db.queueMaintenance(await jsonBody(request)))
		case 'POST /api/compact': return send(response, db.compact(request.headers['content-type'] ? { workspaceBytes: (await jsonBody(request)).workspaceBytes } : undefined))
		case 'GET /api/export': {
			db.find(collection, { limit: 1 })
			attachment(response, collection + '.ndjson', 'application/x-ndjson')
			await pipeline(Readable.from(db.exportJSONL(collection)), response)
			return
		}
		case 'POST /api/import': return send(response, await db.importJSONL(collection, Readable.from([await body(request, IMPORT_LIMIT)])))
		case 'GET /api/files': return send(response, db.listFiles(get('directory') || '', { after: get('after'), limit: 200 }))
		case 'GET /api/file': {
			const file = requireRow(db.getFile(get('path')))
			attachment(response, path.posix.basename(file.path), 'application/octet-stream')
			response.end(file.data)
			return
		}
		case 'POST /api/file': return send(response, db.putFile(get('path'), await body(request, EDIT_LIMIT)), 201)
		case 'POST /api/remove-file': return send(response, db.deleteFile(get('path')))
		case 'GET /api/preview': return send(response, { rows: TapeStore.preview(db.store.filePath) })
		default: throw new TapeDBError('route not found', 404)
	}
}

function makeServer(db) {
	let writes = Promise.resolve()
	return http.createServer({ requestTimeout: 30000 }, async (request, response) => {
		response.setHeader('X-Content-Type-Options', 'nosniff')
		response.setHeader('Cache-Control', 'no-store')
		response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		let rest = false
		try {
			const port = request.socket.localPort
			const host = request.headers.host
			if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new TapeDBError('use the local server address', 403)
			if (request.headers.origin && request.headers.origin !== `http://${host}`) throw new TapeDBError('cross-origin requests are disabled', 403)
			const url = new URL(request.url, `http://${host}`)
			rest = url.pathname.startsWith('/rest/v1/')
			if (rest || url.pathname.startsWith('/api/')) {
				const action = () => rest ? postgrest(db, request, response, url, { jsonBody, send }) : route(db, request, response, url)
				if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) await action()
				else {
					if (!rest && request.headers['x-tapestore-request'] !== 'local') throw new TapeDBError('write requests require X-TapeStore-Request: local', 403)
					const work = writes.then(action)
					writes = work.catch(() => {})
					await work
				}
				return
			}
			const asset = Object.hasOwn(assets, url.pathname) && assets[url.pathname]
			if (request.method !== 'GET' || !asset) throw new TapeDBError('page not found', 404)
			const [name, type] = asset
			const contents = await fs.promises.readFile(path.join(__dirname, 'web', name))
			response.writeHead(200, { 'Content-Type': type })
			response.end(contents)
		} catch (error) {
			if (response.headersSent) response.destroy()
			else send(response, rest ? { code: 'TAPESTORE', message: error.message, details: null, hint: null } : { error: error.message }, error.status || 500)
		}
	})
}

function run([file, ...args]) {
	if (!file || file === '--help') {
		console.log('Usage: node tape-web.js <tape> [--port 8787] [--create] [--read-only] [--no-parity]')
		return
	}
	let port = 8787
	const options = {}
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--port') port = Number(args[++i])
		else if (args[i] === '--create') options.create = true
		else if (args[i] === '--read-only') options.readOnly = true
		else if (args[i] === '--no-parity') options.redundancy = false
		else if (args[i] === '--utf16le') continue // Compatibility with older launch commands.
		else throw new Error('unknown option ' + args[i])
	}
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('port must be an integer from 0 to 65535')
	const db = TapeDB.open(file, options)
	const server = makeServer(db)
	server.once('error', error => {
		console.error(error.message)
		db.close()
		process.exitCode = 1
	})
	server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`))
	const close = () => server.close(() => {
		if (db.pending.size) console.error(`Discarding ${db.pending.size} unflushed writes`)
		db.close()
	})
	process.once('SIGINT', close)
	process.once('SIGTERM', close)
}

if (require.main === module) {
	try { run(process.argv.slice(2)) }
	catch (error) { console.error(error.message); process.exitCode = 1 }
}

module.exports = { makeServer }
