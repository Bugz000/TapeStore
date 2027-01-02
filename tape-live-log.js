'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const { randomUUID } = require('node:crypto')
const { performance } = require('node:perf_hooks')

const requestLog = new AsyncLocalStorage()
const logRoute = '/api/maintenance/log'
const capacity = 2048
const previewBytes = 8192
const maxDetailLength = 16 * 1024
const secretName = name => /password|passphrase|secret|token|apikey|authorization|cookie|credential|privatekey/i
	.test(name.replace(/[^a-z0-9]/gi, ''))
const pollingRoutes = new Set(['/api/info', '/api/maintenance/status', '/api/tape-map', '/api/tape-map/cell'])

function tidy(value, depth = 0) {
	if (typeof value === 'string') return value.length > 4096 ? value.slice(0, 4096) + '…' : value
	if (typeof value === 'bigint') return value.toString()
	if (!value || typeof value !== 'object') return value
	if (depth >= 7) return '[nested values omitted]'
	if (Array.isArray(value)) {
		const items = value.slice(0, 32).map(item => tidy(item, depth + 1))
		if (items.length < value.length) items.push(`[${value.length - items.length} more items]`)
		return items
	}
	const entries = Object.entries(value)
	const details = Object.fromEntries(entries.slice(0, 48).map(([key, item]) =>
		[key, secretName(key) ? '[redacted]' : tidy(item, depth + 1)]))
	if (entries.length > 48) details.omitted_fields = entries.length - 48
	return details
}

function makeLiveLog(serverId) {
	const entries = new Array(capacity)
	let latest = 0
	function add(context, source, event, details, level = 'info') {
		const safe = tidy(details)
		const serialized = JSON.stringify(safe)
		const data = serialized?.length > maxDetailLength ? { excerpt: serialized.slice(0, maxDetailLength), truncated: true } : safe
		const id = ++latest
		entries[(id - 1) % capacity] = { id, time: Date.now(), source, event, level,
			request_id: context?.id ?? null, route: context?.route ?? null, polling: context?.polling ?? false, details: data }
	}
	function snapshot({ after, server } = {}) {
		const earliest = Math.max(1, latest - capacity + 1)
		const reset = (server && server !== serverId) || after > latest
		const start = reset || after === undefined ? Math.max(earliest, latest - 159) : Math.max(earliest, after + 1)
		const end = Math.min(latest, start + 159)
		const events = []
		for (let id = start; id <= end; id++) events.push(entries[(id - 1) % capacity])
		return { server_id: serverId, events, cursor: end, capacity, pending: latest - end,
			skipped: after === undefined || reset ? 0 : Math.max(0, earliest - after - 1) }
	}
	function trace(request, response, handle) {
		const [pathname, query] = request.url.split(/\?(.*)/s)
		// Feed reads are deliberately outside the feed.
		if (pathname === logRoute) return handle(request, response)
		const source = pathname.startsWith('/rest/v1/') ? 'postgrest' : pathname.startsWith('/api/') ? 'http' : 'web'
		const context = { id: randomUUID(), source, route: request.method + ' ' + pathname, polling: pollingRoutes.has(pathname), add }
		const started = performance.now()
		const headers = Object.fromEntries(['content-type', 'content-length', 'user-agent', 'range', 'prefer', 'accept', 'origin', 'x-tapestore-mount']
			.filter(name => request.headers[name] !== undefined).map(name => [name, request.headers[name]]))
		const params = Object.create(null)
		for (const [key, value] of new URLSearchParams(query)) {
			(params[key] ??= []).push(value)
		}
		response.setHeader('X-TapeStore-Request-Id', context.id)
		add(context, source, 'Request received', { address: request.socket.remoteAddress, port: request.socket.remotePort,
			protocol: 'HTTP/' + request.httpVersion, query: params, headers })
		function complete(aborted) {
			const status = response.headersSent ? response.statusCode : null
			const reads = context.readSummary
			if (reads) {
				reads.file_io.read_ms = Number(reads.file_io.read_ms.toFixed(3))
				reads.page_cache.load_ms = Number(reads.page_cache.load_ms.toFixed(3))
				add(context, 'tape', 'Read summary', reads)
			}
			add(context, source, aborted ? 'Connection closed early' : 'Response sent',
				{ status, duration_ms: Math.round(performance.now() - started), bytes: context.responseBytes ?? response.getHeader('Content-Length') ?? null },
				aborted || status >= 500 ? 'error' : status >= 400 ? 'warning' : 'info')
		}
		response.once('finish', () => complete(false))
		response.once('close', () => { if (!response.writableFinished) complete(true) })
		return requestLog.run(context, () => handle(request, response))
	}
	return { snapshot, trace, add }
}

function traceEvent(source, event, details, level) {
	const context = requestLog.getStore()
	if (context) context.add(context, source ?? context.source, event, details, level)
}

function traceResponse(bytes, data) {
	const context = requestLog.getStore()
	if (!context) return
	context.responseBytes = bytes
	if (data !== undefined && context.source !== 'web' && bytes <= previewBytes)
		traceEvent(null, 'Response payload', { bytes, body: data })
}

function requestId() { return requestLog.getStore()?.id }

function readSummary(tape) {
	const context = requestLog.getStore()
	if (!context) return
	return context.readSummary ??= {
		tape, index: { lookups: 0, hits: 0, ordered_seeks: 0 }, records: 0, decoded_record_bytes: 0,
		logical_reads: 0, logical_bytes: 0, file_chunks: 0,
		page_cache: { hits: 0, misses: 0, load_ms: 0 }, group_cache: { hits: 0, misses: 0 },
		window_cache: { hits: 0, misses: 0, read_ahead_hits: 0 }, block_cache: { hits: 0, misses: 0 },
		file_io: { reads: 0, bytes: 0, read_ms: 0, sample: [] }, recovered_groups: 0, recovered_cells: 0
	}
}

function bodyPreview(bytes, contentType, complete, ndjson) {
	if (/^multipart\//i.test(contentType)) return { preview: 'See multipart file details' }
	if (ndjson || /ndjson/i.test(contentType)) {
		const lines = bytes.toString('utf8').split(/\r?\n/)
		if (!complete) lines.pop()
		const values = lines.filter(line => line.trim()).slice(0, 8).map(line => {
			try { return JSON.parse(line) }
			catch { return '[invalid NDJSON line]' }
		})
		return { ndjson: values }
	}
	if (/[/+]json(?:\s*;|$)/i.test(contentType)) {
		if (!complete) return { preview: 'JSON body exceeds preview size or is incomplete' }
		try { return { body: JSON.parse(bytes.toString('utf8')) } }
		catch { return { preview: 'Invalid JSON body' } }
	}
	return /^text\//i.test(contentType) ? { text: bytes.toString('utf8') } : { hex: bytes.subarray(0, 64).toString('hex') }
}

function traceBody(request, total) {
	const context = requestLog.getStore()
	if (!context) return null
	const contentType = request.headers['content-type'] ?? ''
	const prefix = Buffer.allocUnsafe(/^multipart\//i.test(contentType) ? 0 : previewBytes)
	let used = 0
	let received = 0
	let last = performance.now()
	return {
		chunk(bytes) {
			const first = received === 0
			received += bytes.length
			if (used < prefix.length) used += bytes.copy(prefix, used)
			if (first && context.route === 'PUT /api/file') {
				const preview = bodyPreview(prefix.subarray(0, used), contentType, total === received && used === received, false)
				traceEvent(null, 'Streaming payload', { content_type: contentType, received_bytes: received, expected_bytes: total, ...preview })
			}
			const now = performance.now()
			if (now - last >= 250) {
				traceEvent(null, 'Receiving body', { received_bytes: received, expected_bytes: total })
				last = now
			}
		},
		finish(complete) {
			if (!received && complete) return
			const truncated = used < received
			const preview = bodyPreview(prefix.subarray(0, used), contentType, complete && !truncated, context.route === 'POST /api/import')
			traceEvent(null, 'Request payload', { content_type: contentType, received_bytes: received, expected_bytes: total,
				complete, ...preview, truncated }, complete ? 'info' : 'warning')
		}
	}
}

module.exports = { makeLiveLog, logRoute, readSummary, requestId, traceBody, traceEvent, traceResponse }
