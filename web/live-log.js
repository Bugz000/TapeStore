'use strict'

function makeOperationLog(request) {
	const byId = id => document.getElementById(id)
	const list = byId('operation-log-entries')
	const scroller = byId('operation-log-scroll')
	const status = byId('operation-log-status')
	const source = byId('log-source')
	const search = byId('log-search')
	const payloads = byId('log-payloads')
	const hidePolls = byId('log-polls')
	const follow = byId('log-scroll')
	const pause = byId('log-pause')
	const sources = { web: 'Web', http: 'HTTP API', postgrest: 'PostgREST', tape: 'Tape', maintenance: 'Maintenance', system: 'Server' }
	const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23' })
	const displayLimit = 640
	let history = []
	let visible = false
	let paused = false
	let cursor
	let server
	let skipped = 0
	let timer
	let pending

	function node(tag, text, className) {
		const item = document.createElement(tag)
		if (text !== undefined) item.textContent = text
		if (className) item.className = className
		return item
	}

	function matches(entry) {
		if (hidePolls.checked && entry.polling) return false
		const filter = source.value
		if (filter === 'errors' ? entry.level === 'info' : filter && entry.source !== filter) return false
		const term = search.value.trim().toLowerCase()
		return !term || [entry.event, entry.route, entry.request_id, sources[entry.source], JSON.stringify(entry.details)]
			.some(value => value?.toLowerCase().includes(term))
	}

	function showEntry(entry, target = list) {
		if (!matches(entry)) return
		const info = entry.details ?? {}
		const item = node('li')
		item.dataset.id = entry.id
		item.dataset.source = entry.source
		item.dataset.level = entry.level
		const section = node('details')
		const summary = node('summary')
		const time = node('time', clock.format(entry.time))
		time.dateTime = new Date(entry.time).toISOString()
		const rows = info.rows_written ?? info.rows
		const cells = info.cells_written ?? info.cells
		const payloadBytes = info.received_bytes ?? info.bytes
		const outcome = info.status ? `HTTP ${info.status}` : rows !== undefined ? `${rows.toLocaleString()} rows`
			: payloadBytes !== undefined && payloadBytes !== null ? `${payloadBytes.toLocaleString()} B` : ''
		const detail = info.duration_ms !== undefined ? `${info.duration_ms} ms` : cells !== undefined ? `${cells.toLocaleString()} cells` : ''
		const title = [outcome, detail].filter(Boolean).join(' · ')
		summary.append(time, node('span', sources[entry.source] ?? entry.source, 'log-source'),
			node('strong', entry.event), node('span', entry.route ?? '', 'log-route'), node('span', title, 'log-outcome'))
		section.append(summary)
		if (entry.request_id) {
			const filter = node('button', 'Request ' + entry.request_id, 'log-request')
			filter.type = 'button'
			filter.addEventListener('click', () => {
				search.value = entry.request_id
				draw()
			})
			section.append(filter)
		}
		if (entry.details !== undefined) section.append(node('pre', JSON.stringify(entry.details, null, 2)))
		section.open = payloads.checked && ['Request payload', 'Streaming payload', 'Multipart files'].includes(entry.event)
		item.append(section)
		target.append(item)
	}

	function report(label = paused ? 'Paused' : 'Live') {
		const note = skipped ? ` · ${skipped.toLocaleString()} events expired before loading` : ''
		const text = `${label} · ${list.children.length.toLocaleString()} entries${note}`
		if (status.textContent !== text) status.textContent = text
	}

	function scrollToNew() {
		if (follow.checked) scroller.scrollTop = scroller.scrollHeight
	}

	function draw() {
		const fragment = document.createDocumentFragment()
		for (const entry of history) showEntry(entry, fragment)
		list.replaceChildren(fragment)
		report()
		scrollToNew()
	}

	function schedule(delay = 500) {
		clearTimeout(timer)
		if (visible && !paused) timer = setTimeout(poll, delay)
	}

	async function poll() {
		if (!visible || paused || pending) return
		const controller = new AbortController()
		pending = controller
		let delay = 500
		try {
			const result = await request('maintenance/log', { params: { after: cursor, server },
				signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]) })
			if (controller.signal.aborted) return
			if (server !== undefined && server !== result.server_id) {
				history = []
				skipped = 0
				list.replaceChildren()
			}
			server = result.server_id
			cursor = result.cursor
			skipped += result.skipped
			if (result.events.length) {
				history.push(...result.events)
				history.splice(0, Math.max(0, history.length - displayLimit))
				while (list.firstElementChild && Number(list.firstElementChild.dataset.id) < history[0].id) list.firstElementChild.remove()
				const fragment = document.createDocumentFragment()
				for (const entry of result.events) showEntry(entry, fragment)
				list.append(fragment)
				scrollToNew()
			}
			report()
			if (result.pending) delay = 25
		} catch {
			if (!controller.signal.aborted) report('Connection unavailable')
			delay = 2000
		} finally {
			pending = null
			schedule(delay)
		}
	}

	for (const control of [source, search, payloads, hidePolls]) control.addEventListener('input', draw)
	follow.addEventListener('change', scrollToNew)
	pause.addEventListener('click', () => {
		paused = !paused
		pause.textContent = paused ? 'Resume' : 'Pause'
		pause.setAttribute('aria-pressed', String(paused))
		if (paused) pending?.abort()
		report()
		schedule(0)
	})
	return { show(enabled) {
		if (visible === enabled) return
		visible = enabled
		if (!visible) pending?.abort()
		schedule(0)
	} }
}
