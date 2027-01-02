'use strict'

const maintenancePhaseLabels = {
	starting: 'Starting the maintenance worker',
	opening: 'Opening the tape',
	'row-scan': 'Scanning tape rows',
	'index-load': 'Loading tape indexes',
	'verify-parity': 'Checking data and parity',
	'verify-cells': 'Checking data and CRCs',
	repair: 'Checking slots for repair',
	'repair-group': 'Reconstructing damaged cells',
	'repair-durable': 'Repaired slots synced to disk',
	plan: 'Planning the replacement region',
	repack: 'Packing the surviving records',
	parity: 'Writing parity for the candidate',
	rows: 'Writing candidate rows',
	reserve: 'Allocating journal space',
	stage: 'Writing the redo journal',
	verified: 'Redo journal verified',
	seal: 'Writing the transaction seal',
	'seal-durable': 'Transaction seal synced to disk',
	relocate: 'Copying decoded journal bytes into place',
	'destination-verified': 'Replacement bytes verified on disk',
	truncate: 'Removing the unused tail and journal',
	'commit-durable': 'New tape length synced to disk',
	'format-upgrade': 'Converting the tape to binary',
	'format-upgrade-ready': 'Binary candidate verified',
	'format-upgrade-installed': 'Binary tape installed and backup kept',
	'recover-rows': 'Rebuilding the stored rows',
	'recover-files': 'Copying individually verified files',
	'recover-verifying': 'Verifying the recovered tape',
	'recovery-installed': 'Repaired tape installed',
	reopening: 'Reopening the tape workspace'
}

const maintenanceNames = { compact: 'Compaction', verify: 'Verification', repair: 'Repair', recover: 'Binary recovery' }
const operationNames = { upload: 'File upload', import: 'NDJSON import', flush: 'Commit', transact: 'Transaction', rest: 'REST request' }
const operationPhases = { waiting: 'Waiting for the write queue', receiving: 'Receiving request data', processing: 'Processing request',
	importing: 'Committing records', committed: 'Files committed' }

function maintenanceDuration(milliseconds) {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000))
	const minutes = Math.floor(seconds / 60)
	return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}

function describeRequestActivity(activity, now, fileSize) {
	const job = activity.active ?? activity.queue.next ?? activity.last
	const state = activity.state
	const name = operationNames[job.operation] ?? (job.operation.startsWith('tape/') ? 'Tape library' : 'Tape request')
	if (state === 'failed' || state === 'blocked') return { state, label: name + ' ' + state, detail: job.error.message }
	if (state === 'completed') return { state, label: name + ' completed' }
	const details = [job.collection, operationPhases[job.phase] ?? job.phase]
	const progress = job.progress
	if (progress) {
		const format = progress.unit === 'bytes' ? fileSize : value => value.toLocaleString()
		const unit = progress.unit === 'bytes' ? '' : ' ' + progress.unit
		details.push(format(progress.completed) + (progress.total !== null ? ' / ' + format(progress.total) : '') + unit)
	}
	if (activity.queue.count) details.push(activity.queue.count + ' queued')
	const lastUpdate = job.last_progress_at ?? job.updated_at
	details.push('Last update ' + maintenanceDuration(now - lastUpdate) + ' ago')
	return { state, label: name + ' ' + state, detail: details.filter(Boolean).join(' · '), progress }
}

function describeTapeMaintenance(snapshot, fileSize) {
	if (!snapshot) return { state: 'unknown', label: 'Tape status unavailable', detail: 'Waiting for a response from the TapeStore server.' }
	const { active, last, lock, state, observed_at: now } = snapshot
	const activity = snapshot.activity
	if (!active && activity && activity.state !== 'unknown' &&
		(activity.active || activity.queue.next || activity.last && activity.last.id !== last?.id))
		return describeRequestActivity(activity, now, fileSize)
	if (state === 'running' && active) {
		const name = maintenanceNames[active.operation] ?? 'Maintenance'
		const phase = active.phase === 'index-load' && active.stage === 'complete' ? 'Tape index loaded' : maintenancePhaseLabels[active.phase] ?? active.phase
		const details = [active.tape, phase]
		if (active.segment) details.push(`Segment ${active.segment}${active.total_segments ? ` of ${active.total_segments}` : ''}`)
		const progress = active.progress
		if (progress) {
			const format = progress.unit === 'bytes' ? fileSize : value => value.toLocaleString()
			const total = progress.total > 0
			details.push(`${format(progress.completed)}${total ? ` / ${format(progress.total)}` : ''}${progress.unit === 'bytes' ? '' : ` ${progress.unit}`}` +
				(total ? ` (${Math.floor(progress.completed * 100 / progress.total)}% of phase)` : ''))
		}
		details.push(`${maintenanceDuration(now - active.started_at)} elapsed`, `Last update ${maintenanceDuration(now - active.updated_at)} ago`)
		return { state, label: name + ' running', detail: details.filter(Boolean).join(' · '), progress }
	}
	if (state === 'unknown') {
		const message = lock?.state === 'stale' ? 'The tape lock is left over from a process that has exited.'
			: 'A tape lock exists. This server has no operation registered for it.'
		return { state, label: 'Tape status unknown', detail: last?.error ? message + ' The last operation failed. ' + last.error : message }
	}
	if (state === 'failed' && last) return { state, label: (maintenanceNames[last.operation] ?? 'Maintenance') + ' failed', detail: last.error }
	if (state === 'completed' && last) {
		const result = last.result ?? {}
		const details = []
		if (result.deferred) details.push('Packing deferred. ' + result.deferred)
		if (result.affected_rows) details.push(`${result.affected_rows.toLocaleString()} affected rows`)
		if (result.omitted_records) details.push(`${result.omitted_records.toLocaleString()} files omitted`)
		if (result.unreadable_records) details.push(`${result.unreadable_records.toLocaleString()} unreadable records`)
		if (result.reclaimed_bytes) details.push(fileSize(result.reclaimed_bytes) + ' reclaimed')
		if (!details.length && result.repairable === false) details.push('The tape has integrity issues.')
		return { state, label: (maintenanceNames[last.operation] ?? 'Maintenance') + ' completed', detail: details.join(' · ') }
	}
	return { state: 'idle', label: snapshot.attached ? 'Tape idle' : 'No tape open' }
}

function makeMaintenanceView(element, fileSize, locate) {
	const byId = id => document.getElementById('trace-' + id)
	const reduced = matchMedia('(prefers-reduced-motion: reduce)')
	let elapsed
	let animations = []
	let displayedTransfer
	let context = {}

	const address = offset => offset === null ? 'Missing slot' : '0x' + offset.toString(16).toUpperCase()
	const showBytes = hex => {
		const bytes = hex.match(/../g) || []
		return byId('format').value === 'hex' ? bytes.join(' ') : bytes.map(byte => String.fromCharCode(0x2800 + parseInt(byte, 16))).join('')
	}

	function render(event) {
		byId('clock').textContent = event.elapsed !== undefined ? (event.elapsed / 1000).toFixed(2) + ' s' : ''
		const details = []
		if (event.groups !== undefined && event.total_groups !== undefined) details.push(event.groups + ' of ' + event.total_groups + ' groups')
		if (event.bytes !== undefined && event.total !== undefined) details.push(fileSize(event.bytes) + ' of ' + fileSize(event.total))
		if (event.phase === 'repair-group') {
			details.push('Segment ' + event.segment + ', group ' + event.group)
			details.push(event.surviving_data_cells + ' surviving data cells and ' + event.sources.length + ' parity cells used to restore ' +
				event.targets.length + ' cells')
		}
		if (event.phase === 'repair-durable' && event.omitted_groups) details.push(event.omitted_groups + ' further groups repaired without detailed animation')
		if (event.phase === 'repair-durable' && event.reconstructed_rows) details.push('Rebuilding ' + event.reconstructed_rows + ' missing rows')
		if (event.phase === 'plan') details.push(fileSize(event.region_bytes) + ' eligible from ' + address(event.destination), fileSize(event.workspace_bytes) + ' workspace')
		if (event.phase === 'reserve') details.push(fileSize(event.temporary_bytes) + ' temporary space from ' + address(event.journal_offset))
		if (event.phase === 'commit-durable') details.push(fileSize(event.reclaimed_bytes) + ' reclaimed', fileSize(event.tape_bytes) + ' final tape')
		if (event.records !== undefined) details.push(event.records + ' records packed')
		byId('status').textContent = event.message || (maintenancePhaseLabels[event.phase] ?? event.phase) + (details.length ? ' · ' + details.join(' · ') : '')
		const total = event.total ?? event.total_groups
		const progress = byId('progress')
		progress.hidden = !total
		if (total) {
			progress.max = total
			progress.value = event.bytes ?? event.groups
		}
		drawLayout(context)
		drawTransfer(context.transfer, true)
	}

	function drawLayout({ plan, reserve, committed, staged = 0, relocated = 0 }) {
		byId('layout').hidden = !plan
		if (!plan) return
		const regions = reserve ? [
			['Kept prefix', 0, reserve.destination, 'kept'],
			['Replacement', reserve.destination, reserve.replacement_bytes, 'replacement'],
			['Space reclaimed at commit', reserve.destination + reserve.replacement_bytes, reserve.reclaimed_bytes, committed ? 'released' : 'obsolete'],
			['Redo journal', reserve.journal_offset, reserve.redo_bytes, committed ? 'released' : 'journal'],
			['Seal', reserve.journal_offset + reserve.redo_bytes, reserve.seal_bytes, committed ? 'released' : 'seal']
		] : [['Kept prefix', 0, plan.destination, 'kept'], ['Compaction region', plan.destination, plan.region_bytes, 'obsolete']]
		const parts = []
		const legend = []
		for (const [label, start, bytes, color] of regions) {
			if (!bytes) continue
			const title = label + ' · ' + address(start) + ' · ' + fileSize(bytes)
			const part = element('span', undefined, 'trace-region trace-' + color)
			part.title = title
			part.style.flexGrow = String(bytes)
			const written = { replacement: relocated, journal: staged, seal: staged - (reserve?.redo_bytes ?? 0) }[color]
			if (written !== undefined) {
				const filled = Math.max(0, Math.min(written / bytes, 1))
				part.dataset.reserved = 'true'
				const fill = element('span', undefined, 'trace-fill')
				fill.style.width = filled * 100 + '%'
				part.append(fill)
			}
			parts.push(part)
			legend.push(element('li', title, 'trace-key trace-' + color))
		}
		byId('strip').replaceChildren(...parts)
		byId('regions').replaceChildren(...legend)
	}

	function bindLocation(item, location) {
		if (!location || !locate) return
		item.type = 'button'
		item.title = 'Locate these bytes in the tape map'
		item.onclick = () => locate(location)
	}

	function byteCard(title, hex, role, location) {
		const item = element(location && locate ? 'button' : 'div', undefined, 'trace-cell trace-' + role)
		item.append(element('small', title), element('code', showBytes(hex)))
		bindLocation(item, location)
		return item
	}

	function drawTransfer(event, animate) {
		if (animate && event === displayedTransfer) return
		displayedTransfer = event
		const flow = byId('flow')
		for (const animation of animations) animation.cancel()
		animations = []
		flow.replaceChildren()
		const isRepair = event?.phase === 'repair-group'
		const isCopy = event?.phase === 'relocate' && event.hex
		byId('transfer').hidden = !isRepair && !isCopy
		byId('format-label').hidden = !isRepair && !isCopy
		if (!isRepair && !isCopy) return
		const sources = byId('sources')
		const targets = byId('targets')
		const atCell = cell => event.capture && { capture: event.capture, stripe: cell.stripe, column: cell.column }
		const moved = isCopy ? { range: { start: event.destination, length: event.chunk_bytes, hash: event.fingerprint } } : null
		const location = isRepair ? atCell(event.targets[0]) : moved
		byId('source-title').textContent = isRepair ? 'Inputs to the parity solve' : 'Bytes decoded from the journal'
		byId('target-title').textContent = isRepair ? 'Reconstructed cells' : 'Written to tape'
		if (isRepair) {
			const shards = event.sources.map(cell => byteCard('Parity stripe ' + (cell.stripe + 1) + ' · row ' + address(cell.row_offset), cell.hex, 'journal', atCell(cell)))
			const notes = element('small', event.surviving_data_cells + ' intact data cells also used.')
			const data = byteCard('Intact data cell ' + (event.data_sample.cell + 1) + ' · sample', event.data_sample.hex, 'kept')
			sources.replaceChildren(...shards, data, notes)
			targets.replaceChildren(...event.targets.map(cell => byteCard(
				'Stripe ' + (cell.stripe + 1) + ' · ' + address(cell.row_offset) + ' · column ' + cell.column, cell.hex, 'replacement', atCell(cell))))
		} else {
			sources.replaceChildren(byteCard('Journal starts at ' + address(event.journal_offset), event.hex, 'journal', moved))
			targets.replaceChildren(byteCard(address(event.destination) + ' · ' + fileSize(event.chunk_bytes) + ' copied', event.hex, 'replacement', moved))
		}
		const label = isRepair ? 'Solve →' : 'Copy →'
		flow.append(element('span', label, 'trace-arrow'))
		if (!animate || reduced.matches) return
		const sample = isRepair ? event.targets[0]?.hex : event.hex
		if (!sample) return
		if (isRepair) {
			const sourceLocation = event.sources[0] && atCell(event.sources[0])
			const inputs = element(sourceLocation && locate ? 'button' : 'span', showBytes((event.sources[0]?.hex ?? event.data_sample.hex).slice(0, 12)), 'trace-packet trace-input')
			bindLocation(inputs, sourceLocation)
			inputs.tabIndex = -1
			flow.append(inputs)
			animations.push(inputs.animate([{ left: '0%', opacity: 0 }, { opacity: 1, offset: 0.24 }, { left: '35%', opacity: 0 }],
				{ duration: 310, easing: 'ease-in-out', fill: 'forwards' }))
		}
		const packet = element(location && locate ? 'button' : 'span', showBytes(sample.slice(0, 16)), 'trace-packet')
		bindLocation(packet, location)
		packet.tabIndex = -1
		flow.append(packet)
		animations.push(packet.animate([
			{ left: isRepair ? '35%' : '0%', opacity: 0 },
			{ opacity: 1, offset: 0.28 },
			{ left: '88%', opacity: 1, offset: 0.78 },
			{ left: '100%', opacity: 0 }
		], { duration: isRepair ? 490 : 650, delay: isRepair ? 270 : 0, easing: 'ease-in-out', fill: 'both' }))
	}

	function push(event) {
		if (event.elapsed !== undefined) elapsed = event.elapsed
		if (event.phase === 'plan') context.plan = event
		if (event.phase === 'reserve') context.reserve = event
		if (['stage', 'seal', 'verified', 'seal-durable'].includes(event.phase)) context.staged = event.bytes
		if (event.phase === 'relocate') context.relocated = event.bytes
		if (event.phase === 'commit-durable') context.committed = true
		if (event.phase === 'repair-group' || event.phase === 'relocate' && event.hex) context.transfer = event
		render(event)
	}

	byId('format').onchange = () => drawTransfer(context.transfer, false)

	async function start(operation, options, summary) {
		context = {}
		elapsed = undefined
		byId('status').textContent = 'Starting maintenance…'
		byId('clock').textContent = ''
		byId('progress').hidden = byId('layout').hidden = true
		drawTransfer(undefined, false)
		try {
			const response = await fetch('/api/maintenance/live', {
				method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TapeStore-Request': 'local' },
				body: JSON.stringify({ ...options, operation })
			})
			if (!response.ok) throw new Error((await response.json()).error)
			const reader = response.body.getReader()
			const decoder = new TextDecoder()
			let pending = ''
			let result
			try {
				for (;;) {
					const { done, value } = await reader.read()
					pending += decoder.decode(value, { stream: !done })
					const lines = pending.split('\n')
					pending = lines.pop()
					for (const line of lines) {
						if (!line) continue
						const event = JSON.parse(line)
						if (event.type === 'progress') push(event)
						else if (event.type === 'result') result = event.result
						else if (event.type === 'error') throw new Error(event.error)
					}
					if (done) break
				}
			} finally { reader.releaseLock() }
			if (!result) throw new Error('Maintenance stream closed before a result arrived.')
			render({ message: summary(result), elapsed })
			return result
		} catch (error) {
			render({ message: error.message, elapsed })
			throw error
		}
	}

	return { start }
}
