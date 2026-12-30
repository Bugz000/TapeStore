'use strict'

const $ = id => document.getElementById(id)
const value = id => $(id).value.trim()
const state = { collection: 'notes', next: null, fileAfter: null, busy: false, readOnly: false }

function json(id, fallback) {
	const text = value(id)
	if (!text && fallback !== undefined) return fallback
	try { return JSON.parse(text) }
	catch { throw new Error('Enter valid JSON in the ' + (id === 'where' ? 'filter' : 'document editor') + '.') }
}

function url(route, params = {}) {
	const query = new URLSearchParams(Object.entries(params).filter(([, item]) => item !== undefined))
	return '/api/' + route + (query.size ? '?' + query : '')
}

async function request(route, { params, method = 'GET', data, file } = {}) {
	const headers = { 'X-TapeStore-Request': 'local' }
	if (data !== undefined) headers['Content-Type'] = 'application/json'
	const response = await fetch(url(route, params), { method, headers, body: data !== undefined ? JSON.stringify(data) : file })
	const result = await response.json()
	if (!response.ok) throw new Error(result.error || response.statusText)
	return result
}

function post(route, data, params = {}) {
	return request(route, { method: 'POST', data, params })
}

function notify(message, error = false) {
	const element = $('notice')
	element.textContent = message || ''
	element.dataset.error = String(error)
	element.hidden = !message
}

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

function run(action) {
	return async event => {
		event?.preventDefault()
		if (state.busy) return
		state.busy = true
		notify('')
		try { await action() }
		catch (error) {
			notify(error.message, true)
			try { await refresh() } catch { /* Keep the action error visible. */ }
		} finally { state.busy = false }
	}
}

function on(id, action, type = 'click') { $(id).addEventListener(type, run(action)) }

async function refresh() {
	const info = await request('info')
	state.readOnly = info.readOnly
	$('tape-name').textContent = info.name
	$('staged').textContent = info.readOnly ? 'Read only' : `${info.staged.toLocaleString()} staged`
	$('flush').disabled = info.readOnly || !info.staged
	$('discard').disabled = info.readOnly || !info.staged
	for (const id of ['put', 'push', 'patch', 'remove', 'compact', 'import', 'upload', 'upload-folder']) $(id).disabled = info.readOnly
	const collections = await request('collections')
	$('collections').replaceChildren(...collections.map(name => {
		const button = control(name, run(() => useCollection(name)))
		if (name === state.collection) button.setAttribute('aria-current', 'true')
		return button
	}))
	const stats = [
		['Format', `v${info.format_version}`], ['Redundancy', info.redundancy === 'none' ? 'Checksums only' : info.redundancy],
		['Rows', info.rows.toLocaleString()], ['Tape size', `${info.tape_bytes.toLocaleString()} bytes`], ['Segments', info.segments.toLocaleString()]
	]
	$('metrics').replaceChildren(...stats.map(([name, metric]) => {
		const card = element('div', undefined, 'metric')
		card.append(element('span', name), element('strong', metric))
		return card
	}))
}

async function useCollection(name) {
	if (!name) throw new Error('Enter a collection name.')
	state.collection = name
	$('collection').value = name
	$('documents-title').textContent = name
	$('doc-id').value = ''
	$('agg-result').textContent = ''
	await find()
	await refresh()
}

async function find(after) {
	const options = { where: json('where', {}), limit: Number(value('limit')) || 50 }
	if (after !== undefined) options.after = after
	if (value('id-prefix')) options.prefix = value('id-prefix')
	if (value('sort-field')) options.sort = { field: value('sort-field'), direction: $('sort-desc').checked ? 'desc' : 'asc' }
	const { results, next } = await post('find', options, { collection: state.collection })
	state.next = next
	$('next').disabled = !next
	$('results').replaceChildren(...(results.length ? results.map(record => {
		const row = element('div', undefined, 'result-row')
		row.append(control(record.id, () => showRecord(record), 'record'))
		return row
	}) : [element('p', 'No matching documents.', 'empty')]))
}

function showRecord({ id, document: doc }) {
	$('doc-id').value = id
	$('editor').value = JSON.stringify(doc, null, 2)
}

function documentId() {
	const id = value('doc-id')
	if (!id) throw new Error('Enter a document ID.')
	return id
}

async function stage(route, data, id) {
	const result = await post(route, data, { collection: state.collection, id })
	if (result.id && route !== 'delete') $('doc-id').value = result.id
	if (route === 'delete') $('doc-id').value = ''
	await refresh()
	await find()
	notify(`${result.id} staged. Flush to commit it to the tape.`)
}

async function browse(after) {
	const directory = value('directory').replace(/[\\/]+$/, '')
	$('directory').value = directory
	const files = await request('files', { params: { directory, after } })
	state.fileAfter = files.length === 200 ? files.at(-1).name : null
	$('next-files').disabled = !state.fileAfter
	$('file-results').replaceChildren(...(files.length ? files.map(item => {
		const row = element('div', undefined, 'result-row')
		if (item.type === 'directory') row.append(control(item.name + '/', run(async () => { $('directory').value = item.path; await browse() }), 'record'))
		else {
			const link = element('a', item.name)
			link.href = url('file', { path: item.path })
			row.append(link)
			if (!state.readOnly) row.append(control('Stage delete', run(async () => {
				if (!window.confirm(`Stage deletion of ${item.path}?`)) return
				await post('remove-file', undefined, { path: item.path })
				await refresh()
				notify('Deletion staged. Flush to update the archive listing.')
			}), 'danger'))
		}
		return row
	}) : [element('p', 'No committed files in this directory.', 'empty')]))
}

async function upload(id) {
	const input = $(id)
	const prefix = value('directory').replace(/[\\/]+$/, '')
	let count = 0
	try {
		for (const file of input.files) {
			const path = [prefix, file.webkitRelativePath || file.name].filter(Boolean).join('/')
			await request('file', { method: 'POST', file, params: { path } })
			count++
		}
	} catch (error) { throw new Error(`${count} files staged before upload stopped: ${error.message}`) }
	finally { input.value = '' }
	await refresh()
	notify(`${count} files staged. Flush to update the archive listing.`)
}

async function showView(view) {
	for (const button of document.querySelectorAll('[data-view]')) {
		if (button.dataset.view === view) button.setAttribute('aria-current', 'page')
		else button.removeAttribute('aria-current')
	}
	for (const panel of document.querySelectorAll('.view')) panel.hidden = panel.id !== view
	if (view === 'files') await browse()
	if (view === 'maintenance') {
		await refresh()
		$('braille').textContent = (await request('preview')).rows
	}
}

for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', run(() => showView(button.dataset.view)))
on('use-collection', () => useCollection(value('collection')))
on('find', () => find())
on('next', () => find(state.next))
on('lookup', async () => showRecord(await request('document', { params: { collection: state.collection, id: documentId() } })))
on('put', () => stage('put', { document: json('editor') }, documentId()))
on('push', () => stage('push', { document: json('editor') }))
on('patch', () => stage('patch', { changes: json('editor') }, documentId()))
on('remove', async () => { const id = documentId(); if (window.confirm(`Stage deletion of ${id}?`)) await stage('delete', undefined, id) })
on('export', () => { window.location.href = url('export', { collection: state.collection }) })
on('import', async () => {
	const file = $('import').files[0]
	if (!file) return
	try {
		const result = await request('import', { method: 'POST', file, params: { collection: state.collection } })
		await refresh()
		await find()
		notify(`${result.imported} records imported and flushed.`)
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
	notify(`Indexed ${result.field}: ${result.distinctValues} values in this session.`)
})
on('browse', () => browse())
on('next-files', () => browse(state.fileAfter))
on('parent', async () => { $('directory').value = value('directory').split('/').slice(0, -1).join('/'); await browse() })
on('upload', () => upload('upload'), 'change')
on('upload-folder', () => upload('upload-folder'), 'change')
on('flush', async () => {
	const result = await post('flush')
	await refresh()
	if (!$('files').hidden) await browse()
	notify(`${result.changed} changes committed.`)
})
on('discard', async () => {
	if (!window.confirm('Discard all unflushed writes?')) return
	const result = await post('discard')
	await refresh()
	if (!$('documents').hidden) await find()
	notify(`${result.discarded} staged changes discarded.`)
})
on('verify', async () => { $('maintenance-result').textContent = JSON.stringify(await post('verify'), null, 2) })
on('compact', async () => {
	if (!window.confirm('Compact the tape and keep the previous file as a backup?')) return
	$('maintenance-result').textContent = JSON.stringify(await post('compact'), null, 2)
	await showView('maintenance')
})

run(async () => { await refresh(); await find() })()
