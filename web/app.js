'use strict'

const $ = id => document.getElementById(id)
const value = id => $(id).value.trim()
const state = { mounted: false, readOnly: true, busy: false, view: 'documents', collection: 'notes', pages: [undefined],
	fileAfter: undefined, stagedOffset: 0, library: '', libraryOffset: 0, file: null, sqliteOffset: 0, sqliteKey: null }
const tapeMap = { hovered: null, trace: null, active: null, request: null, results: null, timer: null, maintenance: false,
	format: 'braille', columns: 128 }
const inspectedByte = { line: null, column: null, marker: null, request: null, timer: null, next: null }
const mapWindowRows = 192
const mapLabels = { data: 'Data cell 1', 'data-alt': 'Data cell 2', 'data-third': 'Data cell 3', selected: 'Selected payload',
	page: 'Selected shared page', dependency: 'Referenced data', parity: 'Reed–Solomon parity', recovery: 'Parity for selection',
	frame: 'Selected frame metadata', reference: 'Payload reference', index: 'Segment index', metadata: 'Row address',
	locator: 'Row address for selection', checksum: 'CRC checksums', 'selected-checksum': 'CRC for selection', padding: 'Unused data capacity' }

function element(tag, text, className) {
	const node = document.createElement(tag)
	if (className) node.className = className
	if (text !== undefined) node.textContent = text
	return node
}

function control(text, action, className) {
	const button = element('button', text, className)
	button.type = 'button'
	button.addEventListener('click', action)
	return button
}

function json(id, fallback) {
	const input = value(id)
	if (!input && fallback !== undefined) return fallback
	try { return JSON.parse(input) }
	catch { throw new Error(id === 'where' ? 'Enter valid filter JSON.' : 'Enter valid JSON in the editor.') }
}

function url(route, params = {}) {
	const query = new URLSearchParams(Object.entries(params).filter(([, item]) => item !== undefined))
	return '/api/' + route + (query.size ? '?' + query : '')
}

async function request(route, { params, method = 'GET', data, file, signal } = {}) {
	const headers = { 'X-TapeStore-Request': 'local' }
	if (data !== undefined) headers['Content-Type'] = 'application/json'
	const response = await fetch(url(route, params), { method, headers, signal, body: data !== undefined ? JSON.stringify(data) : file })
	const result = await response.json()
	if (!response.ok) throw new Error(result.error || response.statusText)
	return result
}

const post = (route, data, params) => request(route, { method: 'POST', data, params })

function notify(message, error = false) {
	$('notice').textContent = message || ''
	$('notice').dataset.error = String(error)
	$('notice').hidden = !message
}

function run(action) {
	return async event => {
		event?.preventDefault()
		if (state.busy) return
		state.busy = true
		notify('')
		try { await action() }
		catch (error) {
			notify(error.message === 'wait for tape maintenance to finish' ? 'Tape maintenance blocked that action.' : error.message, true)
			try { await refresh() } catch { /* Keep the original error visible. */ }
		} finally {
			state.busy = false
			void refreshAfterUploads()
		}
	}
}

const on = (id, action, event = 'click') => $(id).addEventListener(event, run(action))
function fileSize(bytes) {
	const exponent = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0
	return (bytes / 1024 ** exponent).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][exponent]
}
const maintenanceView = makeMaintenanceView(element, fileSize, jumpToTrace)
const operationLog = makeOperationLog(request)
const archiveDirectory = () => $('directory').value.replace(/\\/g, '/').replace(/\/+$/, '')
let uploadsNeedRefresh = false
const uploadQueue = makeUploadQueue({
	send: sendUpload,
	update: renderUploads,
	drained() {
		uploadsNeedRefresh = true
		void refreshAfterUploads()
	}
})

let maintenanceNeedsRefresh = false
let interruptedMaintenance = false
const maintenanceActive = () => !state.maintenanceUnavailable && Boolean(state.maintenance?.active)

function renderTapeStatus(snapshot) {
	const view = describeTapeMaintenance(snapshot, fileSize)
	$('tape-status').dataset.state = view.state
	if ($('tape-status-label').textContent !== view.label) $('tape-status-label').textContent = view.label
	const detail = interruptedMaintenance && snapshot?.state === 'idle' ? 'TapeStore restarted. The previous operation’s outcome is unknown.' : view.detail
	$('tape-status-detail').hidden = !detail
	$('tape-status-detail').textContent = detail || ''
	const otherActivity = !snapshot?.active && (snapshot?.activity?.active || snapshot?.activity?.queue.next ||
		snapshot?.activity?.last && snapshot.activity.last.id !== snapshot.last?.id)
	$('tape-status-open').hidden = !snapshot?.attached || view.state === 'idle' || otherActivity || state.view === 'maintenance'
	$('maintenance-live').hidden = Boolean(snapshot?.active) && !tapeMap.maintenance
	const bar = $('tape-status-progress')
	bar.hidden = view.state !== 'running'
	if (view.progress?.total > 0) {
		bar.max = view.progress.total
		bar.value = view.progress.completed
	} else bar.removeAttribute('value')
}

function acceptTapeStatus(next) {
	if (!next) return
	const before = state.maintenance
	if (before?.server_id === next.server_id && before.sequence > next.sequence) return
	if (before?.active && before.server_id !== next.server_id) interruptedMaintenance = true
	if (next.active || next.last) interruptedMaintenance = false
	if (before && !next.active && (before.active || next.mount_id !== before.mount_id || next.last && next.last.id !== before.last?.id))
		maintenanceNeedsRefresh = true
	state.maintenance = next
	state.maintenanceUnavailable = false
	renderTapeStatus(next)
}

async function pollTapeStatus() {
	try { acceptTapeStatus(await request('maintenance/status', { signal: AbortSignal.timeout(5000) })) }
	catch { state.maintenanceUnavailable = true; renderTapeStatus(null) }
	finally {
		const running = maintenanceActive() || !state.maintenanceUnavailable && state.maintenance?.activity?.active
		setTimeout(pollTapeStatus, running ? 1000 : 2500)
	}
	if (maintenanceNeedsRefresh && !state.busy && !state.maintenanceUnavailable && !maintenanceActive()) {
		maintenanceNeedsRefresh = false
		void run(async () => {
			await refresh()
			await showView(state.mounted ? state.view : 'library', true)
			if (state.mounted) void showTapeMap()
		})()
	}
}

async function refresh() {
	const info = await request('info')
	acceptTapeStatus(info.maintenance)
	const switched = state.libraryPath !== info.libraryPath
	state.libraryPath = info.libraryPath
	state.mounted = info.attached
	state.mountId = info.mountId
	state.readOnly = info.readOnly
	$('tape-name').textContent = info.name || 'No tape open'
	$('staged').textContent = !state.mounted ? '' : state.readOnly ? 'Read only' : info.staged ? info.staged.toLocaleString() + ' staged' : ''
	$('review').hidden = !$('staged').textContent || !info.staged
	$('flush').hidden = !info.staged
	$('flush').disabled = state.readOnly
	$('discard').disabled = state.readOnly || !info.staged
	$('eject').disabled = !state.mounted
	$('collection-area').hidden = !state.mounted
	$('upgrade-binary').hidden = !state.mounted || info.row_encoding === 'binary'
	$('upgrade-submit').disabled = !info.canCreate
	for (const button of document.querySelectorAll('[data-tape]')) button.disabled = !state.mounted
	for (const id of ['save', 'merge', 'remove', 'put', 'push', 'patch', 'stage-delete', 'compact', 'repair',
		'queue-maintenance', 'cancel-maintenance', 'import', 'upload', 'upload-folder']) $(id).disabled = state.readOnly
	if (!state.mounted) {
		$('collections').replaceChildren()
		$('metrics').replaceChildren()
		tapeMap.hovered = tapeMap.trace = null
		clearTapeMap('Open a tape to see its rows.')
		return
	}
	if (switched) tapeMap.hovered = tapeMap.trace = null
	if (switched || !$('upgrade-path').value) {
		const source = info.libraryPath.startsWith('../') ? info.name : info.libraryPath
		$('upgrade-path').value = source.replace(/\.(tape|bin)$/i, '') + '-recovered.bin'
	}
	$('upgrade-help').textContent = 'Compact upgrades the open tape. Use this form to write a separate verified binary copy and open it here.'
	$('metrics').replaceChildren(...[
		['Row format', info.row_bytes + ' B · ' + info.row_encoding.toUpperCase()],
		['Protection', info.redundancy === 'none' ? 'Checksums' : info.redundancy],
		['Records', info.records.toLocaleString()], ['Tape size', fileSize(info.tape_bytes)], ['Segments', info.segments.toLocaleString()]
	].map(([label, metric]) => {
		const card = element('div', undefined, 'metric')
		card.append(element('span', label), element('strong', metric))
		return card
	}))
	if (maintenanceActive()) return
	if (switched || !tapeMap.results && !tapeMap.request) void showTapeMap()
	const collections = await request('collections')
	$('collections').replaceChildren(...collections.map(name => {
		const button = control(name, run(() => useCollection(name)))
		if (name === state.collection) button.setAttribute('aria-current', 'true')
		return button
	}))
}

function drawPath(id, root, directory, action) {
	const parts = directory ? directory.split('/') : []
	$(id).replaceChildren(control(root, run(() => action(''))), ...parts.map((name, i) =>
		control(name, run(() => action(parts.slice(0, i + 1).join('/'))))))
}

async function browseTapes(directory = state.library, offset = 0) {
	const result = await request('tapes', { params: { directory, offset } })
	state.library = result.directory
	state.libraryOffset = result.next
	$('library-root').textContent = result.root
	$('create-tape').hidden = !result.canCreate
	$('open-read-only').disabled = !result.canCreate
	if (!result.canCreate) $('open-read-only').checked = true
	drawPath('library-path', 'Library', result.directory, browseTapes)
	const items = result.entries.map(entry => {
		const row = element('div', undefined, 'result-row')
		row.append(control(entry.directory ? entry.name + '/' : entry.name, run(async () => {
			if (entry.directory) await browseTapes(entry.path)
			else await openTape('open', entry.path)
		}), 'record'))
		return row
	})
	if (offset) $('library-results').append(...items)
	else $('library-results').replaceChildren(...(items.length ? items : [element('p', 'No tape files in this directory.', 'empty')]))
	$('library-more').hidden = result.next === null
}

async function openTape(action, path) {
	requireIdleUploads()
	await post('tape/' + action, action === 'create' ? { path, redundancy: $('new-tape-parity').checked }
		: { path, readOnly: $('open-read-only').checked })
	$('directory').value = ''
	$('file-query').value = ''
	clearFile()
	const collections = await request('collections')
	await useCollection(collections[0] || 'notes', false)
	await showView('documents')
	notify(action === 'create' ? 'Tape created.' : 'Tape opened.')
}

function clearRecord() {
	$('doc-id').value = ''
	$('editor').value = '{}'
}

function showRecord({ id, document: doc }) {
	$('doc-id').value = id
	$('editor').value = JSON.stringify(doc, null, 2)
}

function documentId() {
	const id = $('doc-id').value
	if (!id) throw new Error('Enter a record ID.')
	return id
}

async function useCollection(name, open = true) {
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error('Use 1–64 letters, digits, dots, underscores or hyphens for the table name.')
	if (state.collection !== name) {
		for (const id of ['where', 'id-prefix', 'sort-field']) $(id).value = ''
		$('sort-desc').checked = false
	}
	state.collection = name
	$('collection').value = name
	$('documents-title').textContent = name
	$('agg-result').textContent = ''
	clearRecord()
	state.pages = [undefined]
	if (open) await showView('documents')
}

function findOptions() {
	const options = { where: json('where', {}), limit: Number(value('limit')) || 50 }
	if (value('id-prefix')) options.prefix = value('id-prefix')
	if (value('sort-field')) options.sort = { field: value('sort-field'), direction: $('sort-desc').checked ? 'desc' : 'asc' }
	return options
}

function displayValue(value) {
	if (value === undefined) return '—'
	if (typeof value === 'string') return value
	return JSON.stringify(value)
}

function renderTable(headers, records, makeRow) {
	const table = element('table')
	const head = table.createTHead().insertRow()
	for (const label of headers) head.append(element('th', label))
	const body = table.createTBody()
	for (const record of records) makeRow(body.insertRow(), record)
	return table
}

async function find(first = false) {
	if (first) state.pages = [undefined]
	const options = { ...findOptions(), after: state.pages.at(-1) }
	const { results, next } = await post('find', options, { collection: state.collection })
	state.next = next
	$('next').disabled = !next
	$('previous').disabled = state.pages.length <= 1
	$('result-count').textContent = results.length ? 'Page ' + state.pages.length + ' · ' + results.length.toLocaleString() + ' records' : 'No matching records.'
	const fields = [...new Set(results.flatMap(row => Object.keys(row.document)))].slice(0, 8)
	const headers = ['Record ID', ...fields, ...(state.readOnly ? [] : ['Actions'])]
	$('results').replaceChildren(...(results.length ? [renderTable(headers, results, (tr, item) => {
		const open = control(item.id, () => showRecord(item), 'record-link')
		tr.insertCell().append(open)
		for (const field of fields) {
			const text = displayValue(Object.hasOwn(item.document, field) ? item.document[field] : undefined)
			const td = tr.insertCell()
			td.textContent = text.length > 100 ? text.slice(0, 99) + '…' : text
			td.title = text.length <= 400 ? text : ''
		}
		if (!state.readOnly) {
			const remove = control('Delete', run(() => deleteDocument(item.id)), 'danger')
			remove.setAttribute('aria-label', 'Delete record ' + item.id)
			tr.insertCell().append(remove)
		}
	})] : []))
}

async function saveDocument(merge = false) {
	const result = await request('document', {
		method: merge ? 'PATCH' : 'POST', params: { collection: state.collection, id: merge ? documentId() : $('doc-id').value || undefined },
		data: merge ? { changes: json('editor') } : { document: json('editor') }
	})
	showRecord(await request('document', { params: { collection: state.collection, id: result.id } }))
	await refresh()
	await find(true)
	notify('Saved ' + result.id + '.')
}

async function deleteDocument(id) {
	const result = await request('document', { method: 'DELETE', params: { collection: state.collection, id } })
	if ($('doc-id').value === id) clearRecord()
	await refresh()
	await find(true)
	notify(result.deleted ? 'Deleted ' + id + '.' : 'That record is already gone.')
}

async function stage(route, data, id) {
	const result = await post(route, data, { collection: state.collection, id })
	if (route === 'delete') clearRecord()
	else if (result.id) $('doc-id').value = result.id
	await refresh()
	await find(true)
	notify(result.id + ' staged. Commit changes to save the batch.')
}

function clearFile() {
	state.file = null
	tapeMap.hovered = null
	$('file-title').textContent = 'File preview'
	$('file-info').textContent = 'Choose a file to view it.'
	$('file-content').replaceChildren()
	$('file-actions').hidden = true
	$('rename-file').hidden = true
	$('sqlite').hidden = true
}

function wholeTape(result) { return result && Number.isSafeInteger(result.from) && !result.path }

function glyphAdvance(surface, glyph, fontSize) {
	const measure = element('span', glyph.repeat(16), 'map-measure')
	measure.setAttribute('aria-hidden', 'true')
	if (fontSize !== undefined) measure.style.fontSize = fontSize + 'px'
	surface.append(measure)
	const cellWidth = measure.getBoundingClientRect().width / 16
	measure.remove()
	return cellWidth
}

function fitMapColumns(map, format) {
	const hex = format === 'hex'
	const baseSize = hex ? 8 : 7
	const minSize = hex ? 7 : 5
	const cellWidth = glyphAdvance(map, hex ? '00 ' : '⣿', baseSize)
	const available = map.clientWidth - 8
	const columns = [128, 64, 32].find(count => cellWidth * count * minSize / baseSize <= available) ?? 16
	const size = Math.min(baseSize, Math.max(minSize, Math.floor(10 * available * baseSize / (cellWidth * columns)) / 10))
	map.style.setProperty('--map-font-size', size + 'px')
	return columns
}

function setBrailleAdvance(surface, map = false) {
	const advance = Math.round(glyphAdvance(surface, '⣿') * 64) / 64
	surface.style.setProperty('--braille-cell', advance + 'px')
	if (map) surface.style.setProperty('--braille-missing-spacing', (advance - glyphAdvance(surface, '·')) + 'px')
}

function appendBraille(parent, glyphs) {
	// A zero byte must occupy one column even when the font draws U+2800 narrower.
	for (const [part] of glyphs.matchAll(/\u2800+|[^\u2800]+/g)) {
		if (part[0] !== '\u2800') {
			parent.append(part)
			continue
		}
		const blank = element('span', part, 'braille-blank')
		blank.style.setProperty('--braille-cells', part.length)
		parent.append(blank)
	}
}

function resizeTapeMap() {
	const map = $('map-rows')
	const result = tapeMap.results
	const whole = wholeTape(result)
	const first = whole ? tapeScroll(result).first : 0
	const format = value('map-format')
	map.dataset.format = format
	const selected = value('map-width')
	const columns = selected === 'auto' ? fitMapColumns(map, format) : Number(selected)
	if (selected !== 'auto') map.style.removeProperty('--map-font-size')
	if (format === 'braille') setBrailleAdvance(map, true)
	if (columns !== tapeMap.columns || format !== tapeMap.format) {
		tapeMap.columns = columns
		tapeMap.format = format
		const scroll = whole ? tapeScroll(result) : null
		renderTapeMap(whole ? first * scroll.step / scroll.scale : map.scrollTop)
	}
	if (whole) followWholeTapeScroll()
}

function tapeScroll(result, scrollTop = $('map-rows').scrollTop) {
	const map = $('map-rows')
	const step = (tapeMap.format === 'hex' ? 9 : 8) * Math.ceil(128 / tapeMap.columns)
	const natural = result.totalRows * step
	const height = Math.min(natural, 8_000_000)
	const viewport = Math.max(0, map.clientHeight - 4)
	const scale = natural > height ? (natural - viewport) / Math.max(1, height - viewport) : 1
	return { height, step, scale, first: scrollTop * scale / step, viewport: viewport / step }
}

function positionTapeWindow(result) {
	const map = $('map-rows')
	const window = map.querySelector('.map-window')
	if (!window) return
	const { height, step, first } = tapeScroll(result)
	window.parentElement.style.height = height + 'px'
	window.style.top = map.scrollTop + (result.from - first) * step + 'px'
}

function renderTapeMap(scrollTop = $('map-rows').scrollTop) {
	const result = tapeMap.results
	if (!result) return
	if (typeof scrollTop !== 'number') scrollTop = $('map-rows').scrollTop
	const hex = tapeMap.format === 'hex'
	const width = tapeMap.columns
	const whole = wholeTape(result)
	const status = [result.summary || (result.path
		? result.path + (result.directory ? '/ · ' + result.files + ' files' : result.decoded ? ' · decoded file bytes' : ' · stored rows')
		: 'Whole tape · ' + (result.totalRows ?? 0).toLocaleString() + ' rows. Scroll to browse.'),
	result.sharedPage ? 'Shared compressed page. Choose File bytes for this file alone.' : '',
	whole && result.rows.length ? 'Rows ' + (result.from + 1).toLocaleString() + '–' + (result.from + result.rows.length).toLocaleString() + '.'
		: result.pages > 1 ? 'Page ' + (result.page + 1) + ' of ' + result.pages : '',
	!result.rows.length ? 'No rows to display.' : '',
	result.limitedReferences ? 'Some reference targets could not be mapped within this preview.' : '',
	result.encoding && result.encoding !== 'binary' ? result.encoding.toUpperCase() + ' tape.' : '']
	$('map-status').textContent = status.filter(Boolean).join(' ')
	$('map-prev').disabled = whole ? result.from === 0 : result.page === 0
	$('map-next').disabled = whole ? result.from + result.rows.length >= result.totalRows : result.page + 1 >= result.pages
	$('map-next-files').hidden = result.nextAfter === undefined
	const map = $('map-rows')
	map.dataset.format = hex ? 'hex' : 'braille'
	const fragment = document.createDocumentFragment()
	for (const [index, row] of result.rows.entries()) {
		const bytes = row.hex?.match(/../g)
		const length = result.decoded ? bytes.length : 128
		const runs = row.runs || [{ start: 0, end: length, kind: 'selected' }]
		for (let start = 0; start < length; start += width) {
			const line = element('div', undefined, 'map-line')
			if (!bytes) line.dataset.missing = 'true'
			line.dataset.row = index
			line.dataset.start = start
			if (row.offset !== null) line.title = (result.decoded ? 'File offset ' : 'Tape offset ') + '0x' + row.offset.toString(16).toUpperCase()
			const body = element('span', undefined, 'map-values')
			for (const run of runs) {
				for (let from = Math.max(run.start, start); from < Math.min(run.end, start + width);) {
					const cell = Math.floor(from / 32)
					let to = Math.min(run.end, start + width, (cell + 1) * 32)
					if (row.focus?.[0] > from) to = Math.min(to, row.focus[0])
					if (row.focus?.[1] > from) to = Math.min(to, row.focus[1])
					const inFocus = row.focus && from >= row.focus[0] && from < row.focus[1]
					const dimmed = result.path && !['selected', 'page', 'frame', 'reference', 'dependency', 'recovery', 'selected-checksum', 'locator'].includes(run.kind)
					const damaged = row.damaged?.[cell] === true
					const slice = bytes?.slice(from, to) || Array(to - from).fill(null)
					const content = hex ? slice.map(byte => byte ?? '??').join(' ') + ' '
						: slice.map(byte => byte ? String.fromCharCode(0x2800 + parseInt(byte, 16)) : '·').join('')
					const part = element('span', hex ? content : undefined, 'map-run map-' + run.kind + (damaged || !bytes ? ' map-damaged' : ''))
					if (!hex) {
						part.style.setProperty('--braille-cells', to - from)
						appendBraille(part, content)
					}
					part.dataset.from = from
					part.dataset.to = to
					if (dimmed) part.dataset.context = 'true'
					if (inFocus) part.dataset.focus = 'true'
					body.append(part)
					from = to
				}
			}
			line.append(body)
			fragment.append(line)
		}
	}
	resetByteInspector()
	if (whole) {
		const spacer = element('div', undefined, 'map-spacer')
		const window = element('div', undefined, 'map-window')
		window.append(fragment)
		spacer.append(window)
		spacer.style.height = tapeScroll(result).height + 'px'
		map.replaceChildren(spacer)
		map.scrollTop = scrollTop
		positionTapeWindow(result)
	} else map.replaceChildren(fragment)
	if (result.owners) {
		$('map-cell-title').textContent = 'Affected files'
		$('map-cell-status').textContent = result.total.toLocaleString() + ' indexed entries · ' + (result.capture ? 'captured during repair' : 'intersect the moved rows')
		renderMapOwners(result)
	}
	if (result.mark) markMapLocation(result.mark)
}

function resetByteInspector() {
	clearTimeout(inspectedByte.timer)
	inspectedByte.request?.abort()
	inspectedByte.marker?.remove()
	inspectedByte.line = inspectedByte.marker = null
	inspectedByte.column = null
	inspectedByte.next = null
	$('map-cell-title').textContent = 'Byte inspector'
	$('map-cell-status').textContent = 'Hover over a Braille glyph or hex byte. Use arrow keys when the tape rows have focus.'
	$('map-cell-files').replaceChildren()
	$('map-cell-files').hidden = true
	$('map-cell-more').hidden = true
}

function mapFileRows(owners) {
	const affected = new Set()
	for (const owner of owners) {
		const parts = owner.path.split('/')
		for (let i = 1; i <= parts.length; i++) affected.add(parts.slice(0, i).join('/'))
	}
	for (const row of $('file-results').querySelectorAll('[data-file-path]')) {
		if (affected.has(row.dataset.filePath)) row.dataset.affected = 'true'
		else delete row.dataset.affected
	}
}

function renderMapOwners(result, append = false) {
	if (!append) $('map-cell-files').replaceChildren()
	for (const owner of result.owners) {
		const label = owner.document ? owner.document.collection + ' / ' + owner.document.id : owner.path
		const item = element('li')
		if (owner.state === 'current' && !owner.document && !owner.path.startsWith('@tapedb/')) {
			item.append(control(label, run(async () => {
				if (state.view !== 'files') await showView('files')
				await inspectFile(owner.path)
			}), 'record-link'))
		} else item.append(element('span', label))
		const relation = { selected: 'payload', page: 'shared page', dependency: 'shared reference target', frame: 'frame metadata', reference: 'reference descriptor' }
		item.append(element('small', relation[owner.relation] + (owner.state === 'current' ? '' : ' · ' + owner.state)))
		$('map-cell-files').append(item)
	}
	$('map-cell-files').hidden = !result.total
	inspectedByte.next = result.next
	$('map-cell-more').hidden = result.next == null
}

function describeMapCell(result) {
	const count = result.total.toLocaleString()
	if (result.kind === 'parity') return count + ' file or record entries depend on this group. Every parity cell protects the same group.' +
		(result.includesIndex ? ' It also protects part of the segment index.' : '')
	if (result.kind === 'data') return result.total ? count + ' file or record entries use this byte.' : 'No indexed file or record uses this byte.'
	if (result.kind === 'index') return 'This byte stores part of the compressed catalog for the segment.'
	if (result.kind === 'padding') return 'This byte fills unused space at the end of a group.'
	return 'This byte stores ' + (result.field ?? 'row metadata').replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase()) + '.'
}

async function findByteOwners(offset = 0) {
	const { line, column } = inspectedByte
	const map = tapeMap.results
	if (!line || !map) return
	const row = map.rows[Number(line.dataset.row)]
	if (map.decoded || map.capture) {
		$('map-cell-title').textContent = map.decoded ? 'Decoded byte at ' + (row.offset + column) : 'Captured group ' + row.group + ' · stripe ' + (row.stripe + 1) + ' · column ' + column
		$('map-cell-status').textContent = map.decoded ? map.path : 'Affected files captured during repair.'
		if (map.capture) renderMapOwners(map)
		return
	}
	const controlRequest = new AbortController()
	inspectedByte.request = controlRequest
	try {
		const result = await request('tape-map/cell', { params: { segment: row.segment, sequence: row.sequence, column,
			revision: map.revision, offset }, signal: controlRequest.signal })
		if (controlRequest.signal.aborted || line !== inspectedByte.line || column !== inspectedByte.column) return
		const names = { parity: 'Parity', data: 'Stored byte', index: 'Segment index', padding: 'Unused capacity', metadata: 'Row metadata' }
		$('map-cell-title').textContent = names[result.kind] + ' · group ' + result.group + ' · stripe ' + (result.stripe + 1) + ' · column ' + result.column
		$('map-cell-status').textContent = describeMapCell(result) + (result.limited ? ' Some references could not be read.' : '')
		renderMapOwners(result, offset > 0)
	} catch (error) {
		if (!controlRequest.signal.aborted && line === inspectedByte.line) $('map-cell-status').textContent = error.message
	}
}

function selectMapByte(line, column) {
	const run = [...line.querySelectorAll('.map-run')].find(part => column >= Number(part.dataset.from) && column < Number(part.dataset.to))
	if (!run || inspectedByte.line === line && inspectedByte.column === column) return
	resetByteInspector()
	inspectedByte.line = line
	inspectedByte.column = column
	const marker = element('span', undefined, 'map-marker')
	const length = Number(run.dataset.to) - Number(run.dataset.from)
	marker.style.left = (column - Number(run.dataset.from)) * 100 / length + '%'
	marker.style.width = 100 / length + '%'
	run.append(marker)
	inspectedByte.marker = marker
	$('map-cell-status').textContent = 'Looking up column ' + column + '…'
	inspectedByte.timer = setTimeout(findByteOwners, 70)
}

function selectPointerByte(event) {
	const run = event.target.closest('.map-run')
	if (!run) return
	const bounds = run.getBoundingClientRect()
	const from = Number(run.dataset.from)
	const length = Number(run.dataset.to) - from
	const index = Math.max(0, Math.min(length - 1, Math.floor((event.clientX - bounds.left) / bounds.width * length)))
	selectMapByte(run.closest('.map-line'), from + index)
}

$('map-rows').addEventListener('pointermove', selectPointerByte)
$('map-rows').addEventListener('click', selectPointerByte)
$('map-rows').addEventListener('keydown', event => {
	const width = tapeMap.columns
	const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -width, ArrowDown: width }[event.key]
	if (!delta) return
	event.preventDefault()
	const lines = [...$('map-rows').querySelectorAll('.map-line')]
	if (!lines.length) return
	const index = inspectedByte.line ? lines.indexOf(inspectedByte.line) : 0
	const start = Number(lines[index].dataset.start)
	const at = Math.max(0, Math.min(lines.length * width - 1, index * width + (inspectedByte.line ? inspectedByte.column - start + delta : 0)))
	const line = lines[Math.floor(at / width)]
	selectMapByte(line, Number(line.dataset.start) + at % width)
	line.scrollIntoView({ block: 'nearest', inline: 'nearest' })
})

function markMapLocation({ row, column }) {
	const map = $('map-rows')
	const lines = [...map.querySelectorAll('.map-line[data-row="' + row + '"]')]
	const line = lines.find((candidate, i) => !lines[i + 1] || column < Number(lines[i + 1].dataset.start))
	if (!line) return
	for (const part of line.querySelectorAll('.map-run')) {
		if (column >= Number(part.dataset.from) && column < Number(part.dataset.to)) part.dataset.focus = 'true'
	}
	map.scrollTop = Math.max(0, line.offsetTop - map.clientHeight / 3)
}

function clearTapeMap(message) {
	clearTimeout(tapeMap.timer)
	tapeMap.request?.abort()
	tapeMap.request = tapeMap.results = null
	tapeMap.active = null
	resetByteInspector()
	$('map-status').textContent = message
	$('map-rows').replaceChildren()
	$('map-prev').disabled = $('map-next').disabled = true
	$('map-next-files').hidden = true
	mapFileRows([])
}

function displayTapeMap(target, result, scrollTop = 0) {
	tapeMap.active = target
	tapeMap.results = result
	renderTapeMap(scrollTop)
	if (!wholeTape(result) && !result.mark) $('map-rows').scrollTop = 0
	mapFileRows(result.owners ?? tapeMap.trace?.owners ?? [])
}

async function showTapeMap(target = tapeMap.hovered ?? tapeMap.trace, page = 0, from) {
	clearTimeout(tapeMap.timer)
	tapeMap.request?.abort()
	if (target?.capture) {
		tapeMap.request = null
		displayTapeMap(target, target.capture)
		return
	}
	if (!state.mounted || tapeMap.maintenance || maintenanceActive()) return
	const controller = new AbortController()
	tapeMap.request = controller
	const map = $('map-rows')
	const maxRows = Math.max(mapWindowRows, Math.min(256, Math.ceil((map.clientHeight / 8 + 32) / 16) * 16))
	try {
		const result = target?.range
			? await request('tape-map/range', { params: { ...target.range, rows: maxRows, page }, signal: controller.signal })
			: await request('tape-map', { params: { ...target, rows: maxRows, page, from, lens: value('map-lens') }, signal: controller.signal })
		if (controller.signal.aborted) return
		if (target?.range) {
			result.summary = 'Moved chunk · ' + fileSize(result.length) + ' from 0x' + result.start.toString(16).toUpperCase()
			target.owners = result.owners
			result.mark = { row: 0, column: result.rows[0]?.focus[0] ?? 0 }
		}
		const scroll = wholeTape(result) ? (from === undefined ? 0 : map.scrollTop) : 0
		displayTapeMap(target, result, scroll)
	} catch (error) {
		if (!controller.signal.aborted) clearTapeMap(error.message)
	} finally { if (tapeMap.request === controller) tapeMap.request = null }
}

function followWholeTapeScroll() {
	const result = tapeMap.results
	if (!wholeTape(result) || tapeMap.hovered || tapeMap.trace || tapeMap.maintenance) return
	positionTapeWindow(result)
	const { first, viewport } = tapeScroll(result)
	if (first >= result.from && first + viewport + 8 < result.from + result.rows.length ||
		first >= result.from && result.from + result.rows.length >= result.totalRows) return
	const from = Math.max(0, Math.floor((first - 24) / 32) * 32)
	if (from === result.from) return
	clearTimeout(tapeMap.timer)
	tapeMap.timer = setTimeout(() => showTapeMap(null, Math.floor(from / mapWindowRows), from), 25)
}

$('map-rows').addEventListener('scroll', followWholeTapeScroll, { passive: true })

function stepTapePage(direction) {
	const map = tapeMap.results
	if (wholeTape(map)) {
		const { step, scale, first } = tapeScroll(map)
		$('map-rows').scrollTop = Math.max(0, first + direction * mapWindowRows) * step / scale
		return followWholeTapeScroll()
	}
	return showTapeMap(tapeMap.active, Math.max(0, (map?.page ?? 0) + direction))
}

function focusTapeMap(target) {
	if (!target && !tapeMap.hovered && !tapeMap.active?.path && tapeMap.results) return
	tapeMap.hovered = target
	clearTimeout(tapeMap.timer)
	tapeMap.request?.abort()
	if (target) tapeMap.timer = setTimeout(() => showTapeMap(target), 70)
	else if (tapeMap.active?.path || !tapeMap.results) void showTapeMap()
}

function jumpToTrace(location) {
	tapeMap.hovered = null
	if (location.capture) {
		const capture = location.capture
		const row = capture.rows.findIndex(row => row.stripe === location.stripe)
		const rows = capture.rows.map(item => item.stripe === location.stripe ? { ...item, focus: [location.column, location.column + 32] } : item)
		tapeMap.trace = { capture: { ...capture, rows, capture: true, next: null, page: 0, pages: 1,
			mark: { row, column: location.column }, summary: 'Captured repair · segment ' + (capture.segment + 1) + ' · group ' + capture.group },
			owners: capture.owners }
	} else {
		tapeMap.trace = { range: location.range }
		if (tapeMap.maintenance) {
			$('map-status').textContent = 'The moved rows will open when maintenance finishes.'
			return
		}
	}
	void showTapeMap(tapeMap.trace)
}

async function browse(after) {
	const directory = archiveDirectory()
	$('directory').value = directory
	const query = value('file-query')
	let results
	if (query) {
		const found = await request('search-files', { params: { query, directory, after } })
		results = found.results
		state.fileAfter = found.next
	} else {
		const found = await request('files', { params: { directory, after, limit: 201 } })
		results = found.slice(0, 200)
		state.fileAfter = found.length > 200 ? results.at(-1).name : null
	}
	drawPath('file-path', 'Archive', directory, async path => {
		$('directory').value = path
		$('file-query').value = ''
		clearFile()
		tapeMap.trace = null
		void showTapeMap(null)
		await browse()
	})
	$('next-files').disabled = !state.fileAfter
	const items = results.map(file => {
		const row = element('div', undefined, 'result-row')
		row.dataset.filePath = file.path
		const target = { path: file.path, directory: file.type === 'directory' }
		const open = control(target.directory ? file.name + '/' : file.name, run(async () => {
			if (file.type === 'directory') {
				$('directory').value = file.path
				$('file-query').value = ''
				clearFile()
				tapeMap.trace = null
				void showTapeMap(null)
				await browse()
			} else await inspectFile(file.path)
		}), 'record')
		row.addEventListener('pointerenter', () => focusTapeMap(target))
		row.addEventListener('pointerleave', () => focusTapeMap(null))
		open.addEventListener('focus', () => focusTapeMap(target))
		open.addEventListener('blur', () => focusTapeMap(null))
		row.append(open)
		if (file.type !== 'directory') {
			const download = element('a', 'Download')
			download.href = url('file', { path: file.path })
			download.setAttribute('aria-label', 'Download ' + file.name)
			row.append(download)
		}
		return row
	})
	if (after) $('file-results').append(...items)
	else {
		$('file-results').replaceChildren(...(items.length ? items : [element('p', 'No matching files.', 'empty')]))
		focusTapeMap(null)
	}
	mapFileRows(tapeMap.trace?.owners ?? [])
}

async function inspectFile(path) {
	const preview = await request('file-preview', { params: { path } })
	state.file = path
	$('file-title').textContent = path
	$('file-info').textContent = fileSize(preview.bytes) + (preview.truncated ? ' · Showing the first 64 KiB' : '')
	$('file-content').replaceChildren()
	$('file-actions').hidden = false
	$('file-download').href = url('file', { path })
	$('file-rename').disabled = state.readOnly
	$('file-remove').disabled = state.readOnly
	$('rename-file').hidden = true
	$('sqlite').hidden = true
	if (preview.type === 'application/vnd.sqlite3') {
		await openSQLite()
	} else if (preview.type === 'text/plain') {
		$('file-content').append(element('pre', preview.text, 'preview-text'))
	} else if (/^(image|audio|video)\//.test(preview.type)) {
		const type = preview.type.split('/')[0]
		const media = element(type === 'image' ? 'img' : type)
		media.src = url('file-inline', { path })
		if (type === 'image') media.alt = path
		else { media.controls = true; media.preload = 'metadata' }
		media.addEventListener('error', () => {
			if (media.isConnected) $('file-content').replaceChildren(element('p', 'The browser could not play or display this file. Use Download to open it locally.', 'empty'))
		}, { once: true })
		$('file-content').append(media)
	} else {
		const shown = preview.hex.length / 2
		const label = shown < preview.bytes ? `Hex preview of the first ${shown} bytes` : 'Hex preview'
		$('file-content').append(element('p', label, 'empty'), element('pre', preview.hex.match(/.{1,32}/g)?.join('\n') || 'Empty file'))
	}
}

function sendUpload({ form, file, path }, mountId, progress) {
	return new Promise((resolve, reject) => {
		const transfer = new XMLHttpRequest()
		transfer.open(file ? 'PUT' : 'POST', file ? url('file', { path }) : url('upload'))
		transfer.responseType = 'json'
		transfer.setRequestHeader('X-TapeStore-Request', 'local')
		if (mountId) transfer.setRequestHeader('X-TapeStore-Mount', mountId)
		transfer.upload.addEventListener('progress', ({ loaded, total }) => progress({ loaded, total }))
		transfer.upload.addEventListener('load', () => progress(null))
		transfer.addEventListener('load', () => {
			if (transfer.status >= 200 && transfer.status < 300 && transfer.response) resolve(transfer.response)
			else reject(new Error(transfer.response?.error || `Upload failed (${transfer.status}).`))
		})
		transfer.addEventListener('error', () => reject(new Error('The upload connection was lost.')))
		transfer.addEventListener('abort', () => reject(new Error('The upload was interrupted.')))
		transfer.send(file ?? form)
	})
}

function renderUploads(jobs) {
	$('uploads').hidden = !jobs.length
	const pending = jobs.filter(job => job.status === 'queued' || job.status === 'uploading')
	const finished = jobs.filter(job => job.status === 'failed' || job.status === 'complete')
	let position = 0
	$('upload-jobs').replaceChildren(...[...pending, ...finished].map(job => {
		const row = element('div', undefined, 'upload-job')
		row.dataset.status = job.status
		const heading = element('div', undefined, 'inline between wrap')
		heading.append(element('strong', job.name), element('span', `${job.uploaded.toLocaleString()} / ${job.total.toLocaleString()} files`, 'upload-count'))
		const status = job.status === 'queued' ? `Queued #${++position}` : { uploading: 'Uploading', complete: 'Complete', failed: 'Failed' }[job.status]
		row.append(heading, element('small', `${status} · ${job.directory || 'Tape root'}`))
		if (job.error) row.append(element('small', job.error))
		if (job.status !== 'queued') {
			const bar = element('progress')
			bar.max = job.total
			bar.value = job.uploaded
			bar.setAttribute('aria-label', `Files uploaded for ${job.name}`)
			row.append(bar)
		}
		if (job.status === 'uploading') {
			const transfer = job.transfer
			const phase = transfer ? (transfer.total ? `Sending batch · ${fileSize(transfer.loaded)} / ${fileSize(transfer.total)}` : 'Sending batch…') : 'Writing to tape…'
			const activity = element('progress', undefined, 'upload-transfer')
			activity.setAttribute('aria-label', phase)
			if (transfer?.total) {
				activity.max = transfer.total
				activity.value = transfer.loaded
			}
			row.append(element('small', phase), activity)
		}
		return row
	}))
}

function selectUpload(event) {
	const input = event.currentTarget
	const files = [...input.files]
	input.value = ''
	if (!files.length) return
	try {
		uploadQueue.add(files, archiveDirectory(), state.mountId)
		notify('')
	} catch (error) { notify(error.message, true) }
}

function requireIdleUploads() {
	if (uploadQueue.running) throw new Error('Wait for the upload queue to finish before changing tapes.')
}

async function refreshAfterUploads() {
	if (!uploadsNeedRefresh || uploadQueue.running || state.busy) return
	uploadsNeedRefresh = false
	state.busy = true
	try {
		await refresh()
		if (state.mounted && state.view === 'files') await browse()
	} catch (error) {
		notify('Could not refresh the archive. ' + error.message, true)
	} finally {
		state.busy = false
		void refreshAfterUploads()
	}
}

async function openSQLite() {
	const { tables } = await request('sqlite', { params: { path: state.file } })
	$('sqlite').hidden = false
	$('sqlite-table').replaceChildren(...tables.map(table => {
		const option = element('option', table.name)
		option.value = table.name
		return option
	}))
	if (tables.length) await sqliteRows(0)
	else $('sqlite-count').textContent = 'This SQLite database has no tables or views.'
}

function sqliteParams() { return { path: state.file, table: $('sqlite-table').value } }

async function sqliteRows(offset) {
	const result = await request('sqlite', { params: { ...sqliteParams(), offset } })
	state.sqliteOffset = offset
	state.sqliteNext = result.next
	state.sqliteRevision = result.revision
	state.sqliteKey = null
	$('sqlite-prev').disabled = !offset
	$('sqlite-next').disabled = result.next === null
	$('sqlite-editor').hidden = !result.editable
	$('sqlite-json').value = '{}'
	$('sqlite-save').textContent = 'Insert row'
	$('sqlite-delete').disabled = true
	$('sqlite-count').textContent = result.results.length + ' rows' + (result.editable ? '' : ' · Read only')
	$('sqlite-records').replaceChildren(renderTable([...result.columns, 'Actions'], result.results, (tr, entry) => {
		for (const field of result.columns) {
			const td = tr.insertCell()
			const text = displayValue(entry.values[field])
			td.textContent = text.length > 100 ? text.slice(0, 99) + '…' : text
		}
		tr.insertCell().append(control(result.editable ? 'Edit row' : 'View row', () => {
			$('sqlite-editor').hidden = false
			state.sqliteKey = entry.key
			$('sqlite-json').value = JSON.stringify(entry.values, null, 2)
			$('sqlite-json').readOnly = !result.editable
			$('sqlite-save').disabled = !result.editable
			$('sqlite-save').textContent = 'Save row'
			$('sqlite-delete').disabled = !result.editable
			$('sqlite-new').disabled = !result.editable
		}))
	}))
	$('sqlite-json').readOnly = !result.editable
	$('sqlite-save').disabled = !result.editable
	$('sqlite-new').disabled = !result.editable
}

async function reviewChanges(offset = 0) {
	const { results, next, total } = await request('staged', { params: { offset } })
	state.stagedOffset = next
	$('more-changes').hidden = next === null
	$('discard').disabled = state.readOnly || !total
	const items = results.map(change => {
		const item = element('div', undefined, 'result-row')
		item.append(element('span', (change.action === 'delete' ? 'Delete ' : 'Save ') + (change.path ?? change.collection + ' / ' + change.id)))
		item.append(control('Discard change', run(async () => {
			await post('unstage', change)
			await refresh()
			await reviewChanges()
			notify('Staged change discarded.')
		})))
		return item
	})
	if (offset) $('change-results').append(...items)
	else $('change-results').replaceChildren(...(items.length ? items : [element('p', 'No staged changes.', 'empty')]))
}

async function showView(view, refreshed = false) {
	if (view !== state.view) $('workspace-main').scrollTop = 0
	state.view = view
	if (view !== 'files' && tapeMap.hovered) focusTapeMap(null)
	for (const button of document.querySelectorAll('[data-view]')) {
		if (button.dataset.view === view) button.setAttribute('aria-current', 'page')
		else button.removeAttribute('aria-current')
	}
	for (const panel of document.querySelectorAll('.view')) panel.hidden = panel.id !== view
	operationLog.show(view === 'maintenance')
	if (maintenanceActive() && view !== 'library') {
		renderTapeStatus(state.maintenance)
		return
	}
	if (view === 'library') await browseTapes()
	if (view === 'documents') {
		if (!refreshed) await refresh()
		if (!maintenanceActive()) await find(true)
	}
	if (view === 'files') await browse()
	if (view === 'changes') await reviewChanges()
	if (view === 'maintenance') {
		if (!refreshed) await refresh()
		if (!maintenanceActive()) await Promise.all([showPreview(), showMaintenanceSettings()])
	}
}

for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', run(() => showView(button.dataset.view)))
on('tape-status-open', () => showView('maintenance'))
on('collection-form', () => useCollection(value('collection')), 'submit')
on('find-form', () => find(true), 'submit')
on('next', async () => { state.pages.push(state.next); await find() })
on('previous', async () => { state.pages.pop(); await find() })
on('new-record', () => { clearRecord(); $('doc-id').focus() })
on('editor-form', () => saveDocument(), 'submit')
on('merge', () => saveDocument(true))
on('remove', () => deleteDocument(documentId()))
on('lookup', async () => showRecord(await request('document', { params: { collection: state.collection, id: documentId() } })))
on('put', () => stage('put', { document: json('editor') }, documentId()))
on('push', () => stage('push', { document: json('editor') }))
on('patch', () => stage('patch', { changes: json('editor') }, documentId()))
on('stage-delete', () => stage('delete', undefined, documentId()))
on('export', () => { window.location.href = url('export', { collection: state.collection, where: JSON.stringify(json('where', {})) }) })
on('import', async () => {
	const file = $('import').files[0]
	if (!file) return
	try {
		notify('Importing ' + file.name + '…')
		const result = await request('import', { method: 'POST', file, params: { collection: state.collection } })
		await refresh()
		await find(true)
		notify('Imported ' + result.imported + ' records.')
	} finally { $('import').value = '' }
}, 'change')
on('aggregate', async () => {
	const options = { where: json('where', {}) }
	if (value('group-by')) options.groupBy = value('group-by')
	if (value('agg-field')) options.field = value('agg-field')
	$('agg-result').textContent = JSON.stringify(await post('aggregate', options, { collection: state.collection }), null, 2)
})
on('index', async () => {
	const result = await post('index', { field: value('index-field') }, { collection: state.collection })
	notify('Indexed ' + result.field + ' for this session.')
})
on('browse-form', () => browse(), 'submit')
on('next-files', () => browse(state.fileAfter))
for (const id of ['upload', 'upload-folder']) $(id).addEventListener('change', selectUpload)
on('file-remove', async () => {
	const path = state.file
	const result = await request('file', { method: 'DELETE', params: { path } })
	clearFile()
	await refresh()
	await browse()
	notify(result.deleted ? 'Deleted ' + path + '.' : 'That file is already gone.')
})
on('file-rename', () => { $('rename-path').value = state.file; $('rename-file').hidden = false; $('rename-path').focus() })
on('rename-file', async () => {
	const result = await post('move-file', { destination: $('rename-path').value }, { path: state.file })
	await browse()
	await inspectFile(result.path)
	await refresh()
	notify('Saved path ' + result.path + '.')
}, 'submit')
on('sqlite-table', () => sqliteRows(0), 'change')
on('sqlite-prev', () => sqliteRows(Math.max(0, state.sqliteOffset - 50)))
on('sqlite-next', () => sqliteRows(state.sqliteNext))
on('sqlite-new', () => {
	state.sqliteKey = null
	$('sqlite-json').value = '{}'
	$('sqlite-save').textContent = 'Insert row'
	$('sqlite-delete').disabled = true
	$('sqlite-json').focus()
})
on('sqlite-editor', async () => {
	await post('sqlite', { key: state.sqliteKey, values: json('sqlite-json'), revision: state.sqliteRevision }, sqliteParams())
	await sqliteRows(state.sqliteOffset)
	await refresh()
	notify('Saved SQLite row.')
}, 'submit')
on('sqlite-delete', async () => {
	await request('sqlite', { method: 'DELETE', data: { key: state.sqliteKey, revision: state.sqliteRevision }, params: sqliteParams() })
	await sqliteRows(state.sqliteOffset)
	await refresh()
	notify('Deleted SQLite row.')
})
on('library-more', () => browseTapes(state.library, state.libraryOffset))
on('create-tape', () => {
	const filename = value('new-tape-name')
	return openTape('create', [state.library, /\.tape$/i.test(filename) ? filename : filename + '.tape'].filter(Boolean).join('/'))
}, 'submit')
on('eject', async () => {
	requireIdleUploads()
	await post('tape/eject')
	await refresh()
	await showView('library')
	notify('Tape ejected.')
})
on('review', () => showView('changes'))
on('more-changes', () => reviewChanges(state.stagedOffset))
on('flush', async () => {
	const result = await post('flush')
	await refresh()
	if (state.view === 'documents') await find(true)
	if (state.view === 'files') await browse()
	if (state.view === 'changes') await reviewChanges()
	notify(result.changed + ' changes committed.')
})
on('discard', async () => {
	const result = await post('discard')
	await refresh()
	await reviewChanges()
	notify(result.discarded + ' staged changes discarded.')
})

const maintenanceControls = () => [...$('maintenance-options').querySelectorAll('[name]')]
function workspaceBytes() {
	if (!$('maintenance-workspace').reportValidity()) throw new Error('Enter a workspace between 1 and 256 MiB.')
	return Number(value('maintenance-workspace')) * 1024 * 1024
}
async function showMaintenanceSettings(updateFields = true) {
	const info = await request('maintenance', { params: { workspace: workspaceBytes() } })
	if (updateFields) {
		for (const input of maintenanceControls()) {
			if (input.type === 'checkbox') input.checked = info.desired[input.name]
			else input.value = info.desired[input.name]
			input.disabled = state.readOnly
		}
		$('maintenance-profile').value = ''
		$('maintenance-profile').disabled = state.readOnly
	}
	$('cancel-maintenance').disabled = state.readOnly || !info.pending
	$('maintenance-status').textContent = info.pending ? 'Settings queued. A whole-tape compaction applies them.' : 'No queued changes.'
	$('maintenance-applied').textContent = info.applied ? JSON.stringify(info.applied, null, 2) : 'No settings have been applied by maintenance yet.'
	const { plan } = info
	const upgrade = plan.format_upgrade
	$('maintenance-plan').textContent = upgrade
		? 'Compact will upgrade this tape to binary at the same path and keep a backup. The verified candidate needs about ' + fileSize(upgrade.estimated_candidate_bytes) + ' of free space.'
		: plan.eligible_segments + ' eligible segments (' + fileSize(plan.region_bytes) + '). ' +
		plan.prefix_segments + ' earlier segments outside this pass. Maximum journal growth ' + fileSize(plan.maximum_tape_growth) + '.'
}
async function showPreview() {
	if (!$('preview-rows').reportValidity()) throw new Error('Enter between 1 and 200 preview rows.')
	const format = value('preview-format')
	const { rows } = await request('preview', { params: { rows: value('preview-rows'), format } })
	const width = Number(value('preview-width'))
	const lines = rows.trimEnd().split('\n').flatMap(row => {
		const cells = format === 'hex' ? row.split(' ') : [...row]
		const lines = []
		for (let start = 0; start < cells.length; start += width) lines.push(cells.slice(start, start + width).join(format === 'hex' ? ' ' : ''))
		return lines
	})
	const preview = $('braille')
	if (format === 'hex') {
		preview.textContent = lines.join('\n')
		return
	}
	setBrailleAdvance(preview)
	const fragment = document.createDocumentFragment()
	for (const [index, line] of lines.entries()) {
		if (index) fragment.append('\n')
		appendBraille(fragment, line)
	}
	preview.replaceChildren(fragment)
}
async function maintain(route, wait, summarize, input) {
	if (route === 'recover') requireIdleUploads()
	$('operation-summary').textContent = wait
	$('maintenance-result').textContent = ''
	tapeMap.maintenance = true
	tapeMap.trace = tapeMap.hovered = null
	try {
		const result = await maintenanceView.start(route, input, summarize)
		tapeMap.maintenance = false
		$('operation-summary').textContent = summarize(result)
		$('maintenance-result').textContent = JSON.stringify(result, null, 2)
		await refresh()
		await Promise.all([showMaintenanceSettings(), showPreview()])
		if (!tapeMap.trace?.capture) {
			if (tapeMap.trace?.range) await showTapeMap(tapeMap.trace)
			else {
				const affected = result.first_affected_row
				if (Number.isSafeInteger(affected)) {
					await showTapeMap(null, 0, Math.max(0, Math.floor((affected - 24) / 32) * 32))
					if (wholeTape(tapeMap.results)) {
						const { step, scale, viewport } = tapeScroll(tapeMap.results)
						$('map-rows').scrollTop = Math.max(0, affected - viewport / 3) * step / scale
						followWholeTapeScroll()
					}
				} else await showTapeMap(null)
			}
		}
	} catch (error) {
		tapeMap.maintenance = false
		$('operation-summary').textContent = error.message
		if (tapeMap.trace?.range) await showTapeMap(tapeMap.trace)
		throw error
	} finally { tapeMap.maintenance = false }
}
on('verify', () => maintain('verify', 'Verifying tape…', result =>
	'Verified ' + result.verified_records.toLocaleString() + ' records. ' + result.missing_rows + ' missing rows, ' +
	result.damaged_rows + ' damaged rows, ' + result.damaged_cells + ' affected cells.' +
	(result.unrecoverable_groups ? ' ' + result.unrecoverable_groups + ' groups exceed recovery capacity.' : '') +
	(result.unreadable_records ? ' ' + result.unreadable_records + ' records are unreadable.' : '')))
function repairOutcome(result) {
	if (result.omitted_records) return 'Kept ' + result.records.toLocaleString() + ' files. ' +
		result.omitted_records.toLocaleString() + ' files could not be recovered. The remaining tape verifies.'
	if (result.layout_restored && !result.repaired_rows) return 'Rebuilt the tape. All files verify.'
	return result.repaired_rows ? 'Restored ' + result.repaired_rows.toLocaleString() + ' rows. The tape verifies.' : 'The tape verifies without repairs.'
}
on('repair', () => maintain('repair', 'Repairing tape…', repairOutcome))
on('compact', () => maintain('compact', 'Auditing and compacting tape…', result => {
	const upgrade = result.format_upgrade ? 'Upgraded to binary and kept a backup. ' : ''
	const outcome = result.format_upgrade && !result.omitted_records && !result.repaired_rows ? 'All files verify.' : repairOutcome(result)
	const savings = result.reclaimed_bytes ? ' Reclaimed ' + fileSize(result.reclaimed_bytes) + '.' : ''
	return upgrade + outcome + savings + (result.deferred ? ' Packing deferred. ' + result.deferred + '.' : '')
}, { workspaceBytes: workspaceBytes() }))
on('upgrade-binary', () => maintain('recover', 'Recovering a binary copy…', result =>
	'Opened ' + result.opened + '. Verified ' + result.records.toLocaleString() + ' records.' +
	(result.omitted_records ? ' ' + result.omitted_records + ' unreadable records omitted. See Technical details for their paths.' : ''),
{ destination: value('upgrade-path') }), 'submit')
on('maintenance-options', async () => {
	const settings = Object.fromEntries(maintenanceControls().map(input => [input.name,
		input.type === 'checkbox' ? input.checked : input.type === 'number' ? Number(input.value) : input.value]))
	await post('maintenance-settings', settings)
	await showMaintenanceSettings()
}, 'submit')
on('cancel-maintenance', async () => { await post('maintenance-settings', null); await showMaintenanceSettings() })
on('plan-maintenance', () => showMaintenanceSettings(false))
on('preview-refresh', showPreview)
on('preview-width', showPreview, 'change')
on('preview-format', showPreview, 'change')
for (const id of ['map-width', 'map-format']) $(id).addEventListener('change', resizeTapeMap)
resizeTapeMap()
new ResizeObserver(resizeTapeMap).observe($('map-rows'))
on('map-lens', () => showTapeMap(), 'change')
$('map-reset').addEventListener('click', () => {
	tapeMap.trace = tapeMap.hovered = null
	clearTapeMap(tapeMap.maintenance ? 'Whole tape will reopen after maintenance.' : 'Opening the whole tape…')
	void showTapeMap(null)
})
on('map-prev', () => stepTapePage(-1))
on('map-next', () => stepTapePage(1))
on('map-next-files', () => {
	if (!tapeMap.results?.nextAfter) return
	return showTapeMap({ path: tapeMap.results.path, directory: true, after: tapeMap.results.nextAfter })
})
on('map-cell-more', async () => {
	if (inspectedByte.next == null) return
	if (inspectedByte.line) return findByteOwners(inspectedByte.next)
	if (!tapeMap.trace?.range) return
	const result = await request('tape-map/range', { params: { ...tapeMap.trace.range, rows: 16, offset: inspectedByte.next } })
	tapeMap.trace.owners.push(...result.owners)
	mapFileRows(tapeMap.trace.owners)
	renderMapOwners(result, true)
})
on('maintenance-profile', () => {
	const preset = { fast: ['deflate', 1, 24, false, false], balanced: ['brotli', 6, 24, true, false], dense: ['best', 7, 48, true, true] }[value('maintenance-profile')]
	if (!preset) return
	const controls = $('maintenance-options').elements
	const [codec, level, records, deduplicate, delta] = preset
	controls.compressionMethod.value = codec
	controls.compressionLevel.value = level
	controls.pageRecords.value = records
	controls.deduplicateRecords.checked = deduplicate
	controls.deltaRecords.checked = delta
}, 'change')

run(async () => {
	await refresh()
	if (!state.mounted) return showView('library')
	if (maintenanceActive()) return showView('maintenance')
	const collections = await request('collections')
	await useCollection(collections[0] || 'notes')
})()
void pollTapeStatus()
