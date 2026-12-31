'use strict'

const fs = require('node:fs')
const { setImmediate: yieldToServer } = require('node:timers/promises')
const { TapeStore } = require('./tape-store')

const GROUPS_PER_PAGE = 2
const FILES_PER_PAGE = 500
const OWNERS_PER_PAGE = 50
const revisions = new WeakMap()
const reverseIndexes = new WeakMap()
let lastRevision = 0

function tapeRevision(store) {
	let revision = revisions.get(store.indexEntries)
	if (!revision) {
		revision = ++lastRevision
		revisions.set(store.indexEntries, revision)
	}
	return revision
}

function* buildOwnerIndex(part) {
	const frames = new Map()
	for (const entry of part.indexEntries) {
		if (entry.kind !== 'record' || !entry.frameLength) continue
		const existing = frames.get(entry.frameOffset)
		if (existing) existing.push(entry)
		else frames.set(entry.frameOffset, [entry])
	}
	const intervals = []
	const budget = { bytes: Infinity, limited: false }
	let deadline = performance.now() + 12
	for (const [start, entries] of [...frames].sort((a, b) => a[0] - b[0])) {
		if (performance.now() >= deadline) {
			yield
			deadline = performance.now() + 12
		}
		const entry = entries[0]
		let spans
		try { spans = part._mapFrame(entry, budget) }
		catch {
			budget.limited = true
			spans = [{ start, end: start + entry.frameLength, kind: 'selected' }]
		}
		for (const span of spans) if (span.end > span.start) intervals.push({ ...span, entries })
	}
	intervals.sort((a, b) => a.start - b.start)
	let end = 0
	for (const interval of intervals) interval.maxEnd = end = Math.max(end, interval.end)
	return { intervals, limited: budget.limited }
}

async function indexOwners(part, isCurrent) {
	const builder = buildOwnerIndex(part)
	for (;;) {
		const step = builder.next()
		if (step.done) return step.value
		await yieldToServer()
		if (!isCurrent()) return null
	}
}

const ownerRank = { dependency: 0, frame: 1, reference: 2, page: 3, selected: 4 }

function queryOwners(index, start, end) {
	const { intervals } = index
	let first = 0
	let last = intervals.length
	while (first < last) {
		const mid = Math.floor((first + last) / 2)
		if (intervals[mid].start < end) first = mid + 1
		else last = mid
	}
	const result = new Map()
	for (let i = first - 1; i >= 0 && intervals[i].maxEnd > start; i--) {
		const interval = intervals[i]
		if (interval.end <= start) continue
		for (const entry of interval.entries) {
			const prior = result.get(entry)
			if (!prior || ownerRank[interval.kind] > ownerRank[prior]) result.set(entry, interval.kind)
		}
	}
	return result
}

function currentOwners(store, segment, entries) {
	const owners = new Map()
	for (const [entry, relation] of entries) {
		const path = store.filePartOwner(entry)
		if (path === null) continue
		const current = store._find(entry.path)
		const state = !current || current.kind === 'tombstone' ? 'deleted'
			: (current.segment ?? 0) === segment && current.frameOffset === entry.frameOffset ? 'current' : 'older'
		const prior = owners.get(path)
		if (!prior || state === 'current' && prior.state !== 'current' || state === prior.state && ownerRank[relation] > ownerRank[prior.relation])
			owners.set(path, { path, relation, state })
	}
	return [...owners.values()]
}

function sortOwners(owners) {
	return [...owners].sort((a, b) => (a.state !== 'current') - (b.state !== 'current') || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function ownershipIndex(part, isCurrent) {
	let work = reverseIndexes.get(part.indexEntries)
	if (!work) {
		const entries = part.indexEntries
		work = indexOwners(part, isCurrent).then(index => {
			if (!index && reverseIndexes.get(entries) === work) reverseIndexes.delete(entries)
			return index
		})
		reverseIndexes.set(entries, work)
	}
	return work
}

async function inspectTapeCell(store, { segment, sequence, column, revision, offset }) {
	store.assertOpen()
	const snapshot = store.indexEntries
	const revisionNow = tapeRevision(store)
	const isCurrent = () => !store.closed && store.indexEntries === snapshot
	if (revision !== undefined && revision !== revisionNow) return { stale: true }
	const part = (store.segments || [store])[segment]
	const geometry = TapeStore.rowGeometry()
	if (!part?.info || sequence >= part.info.groupCount * geometry.stripes) return null
	const { group, stripe } = geometry.rowPosition(sequence, part.info.groupCount)
	const { cellBytes, columns } = geometry
	const { groupBytes, rowDataBytes, redundant, sourceLength, indexOffset } = part.info
	const result = { segment, sequence, column, group, stripe, owners: [], total: 0, next: null }
	const fields = Object.entries(columns).filter(([name]) => !['firstData', 'secondData', 'thirdCell', 'metadata'].includes(name))
	const field = fields.find(([, [from, to]]) => column >= from && column < to)?.[0]
	if (field) return { ...result, kind: 'metadata', field }
	const parity = redundant && column >= cellBytes * 2
	const groupStart = group * groupBytes
	const byte = groupStart + stripe * rowDataBytes + column
	if (!parity && byte >= sourceLength) return { ...result, kind: 'padding' }
	if (!parity && byte >= indexOffset) return { ...result, kind: 'index', logicalOffset: byte }
	const start = parity ? groupStart : byte
	const end = parity ? groupStart + groupBytes : byte + 1
	const index = await ownershipIndex(part, isCurrent)
	if (!index || !isCurrent()) return { stale: true }
	const owners = sortOwners(currentOwners(store, segment, queryOwners(index, start, end)))
	return { ...result, kind: parity ? 'parity' : 'data', logicalOffset: start, includesIndex: parity && end > indexOffset,
		owners: owners.slice(offset, offset + OWNERS_PER_PAGE), total: owners.length, limited: index.limited,
		next: offset + OWNERS_PER_PAGE < owners.length ? offset + OWNERS_PER_PAGE : null }
}

function groupRanges(part, spans) {
	const groupBytes = part.info.groupBytes
	const ranges = spans.map(({ start, end }) => [Math.floor(start / groupBytes), Math.ceil(end / groupBytes)])
		.sort((a, b) => a[0] - b[0])
	const merged = []
	for (const range of ranges) {
		const previous = merged.at(-1)
		if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1])
		else merged.push(range)
	}
	return merged
}

function drawRow(part, { segment, sequence, group, stripe, spans }, geometry) {
	const { cellBytes, columns } = geometry
	const [metadata, width] = columns.metadata
	const [checksums] = columns.firstChecksum
	const { groupBytes, rowDataBytes, redundant, sourceLength, indexOffset } = part.info
	const offset = part._rowOffset(sequence)
	const raw = Buffer.alloc(part.rowLayout.bytes)
	const symbols = offset >= 0 && fs.readSync(part.fd, raw, 0, raw.length, offset) === raw.length ? geometry.symbols(raw) : null
	const meta = symbols && TapeStore._parseRow(raw, offset)
	const parsed = meta?.rowSequence === sequence && part._sameSegment(meta) ? meta : null
	const damaged = parsed ? [!parsed.data[0], !parsed.data[1], !parsed.thirdCell] : [true, true, true]
	const logicalStart = group * groupBytes + stripe * rowDataBytes
	const marks = Array.from({ length: width }, (_, column) => column < cellBytes ? 'data'
		: column < cellBytes * 2 ? 'data-alt'
			: column < metadata ? redundant ? 'parity' : 'data-third'
				: column < checksums ? 'metadata' : 'checksum')
	const active = new Set()
	for (let i = 0; i < rowDataBytes; i++) {
		const position = logicalStart + i
		if (position >= sourceLength) marks[i] = 'padding'
		else if (position >= indexOffset) marks[i] = 'index'
	}
	for (const { start, end, kind } of spans) {
		const first = Math.max(0, start - logicalStart)
		const last = Math.min(rowDataBytes, end - logicalStart)
		for (let i = first; i < last; i++) {
			if (kind !== 'dependency' || ['data', 'data-alt', 'data-third'].includes(marks[i])) marks[i] = kind
			active.add(Math.floor(i / cellBytes))
		}
	}
	if (spans.length && redundant) {
		marks.fill('recovery', cellBytes * 2, metadata)
		active.add(2)
	}
	if (active.size) {
		marks.fill('locator', metadata, checksums)
		for (const cell of active) marks.fill('selected-checksum', checksums + cell * 4, checksums + (cell + 1) * 4)
		marks.fill('selected-checksum', columns.metadataChecksum[0])
	}
	const runs = []
	for (let start = 0; start < marks.length;) {
		const kind = marks[start]
		let end = start + 1
		while (end < marks.length && marks[end] === kind) end++
		runs.push({ start, end, kind })
		start = end
	}
	return { segment, sequence, group, stripe, offset: offset < 0 ? null : offset, damaged,
		hex: symbols?.toString('hex') ?? null, runs }
}

function inspectTape(store, { path, directory, after = '', page = 0, from, maxRows = GROUPS_PER_PAGE * 16 } = {}) {
	store.assertOpen()
	const geometry = TapeStore.rowGeometry()
	const parts = store.segments || (store.info ? [store] : [])
	const bySegment = new Map()
	const groupsPerPage = Math.floor(maxRows / geometry.stripes)
	const budget = { bytes: 256 * 1024, limited: false }
	const add = entry => {
		const segment = entry.segment ?? 0
		const spans = bySegment.get(segment) || new Map()
		if (!spans.has(entry.frameOffset)) {
			const part = parts[segment]
			let frame
			try { frame = part._mapFrame(entry, budget) }
			catch {
				budget.limited = true
				frame = [{ start: entry.frameOffset, end: entry.frameOffset + entry.frameLength, kind: 'selected' }]
			}
			for (const span of frame) {
				if (span.end <= span.start) continue
				const key = span.start + ':' + span.end + ':' + span.kind
				spans.set(key, span)
			}
			spans.set(entry.frameOffset, null)
		}
		bySegment.set(segment, spans)
	}
	const rows = []
	let files = 0
	let nextAfter
	let groupCount = 0
	let sharedPage = false
	if (path !== undefined) {
		const entry = store.stat(path)
		if (directory) {
			let lastPath
			if (entry?.kind === 'directory') add(entry)
			for (const child of store.entries({ prefix: path, after })) {
				if (files === FILES_PER_PAGE) { nextAfter = lastPath; break }
				for (const part of store.fileParts(child)) add(part)
				lastPath = child.path.slice(path.length + 1)
				files++
			}
		} else if (entry?.kind === 'record') {
			for (const part of store.fileParts(entry)) add(part)
			files = 1
			sharedPage = entry.pageOffset !== undefined
		}
		let groupSkip = page * groupsPerPage
		let remaining = groupsPerPage
		for (const [segment, entries] of [...bySegment].sort((a, b) => a[0] - b[0])) {
			const part = parts[segment]
			const spans = [...entries.values()].filter(Boolean)
			for (const [first, last] of groupRanges(part, spans)) {
				groupCount += last - first
				if (!remaining) continue
				if (groupSkip >= last - first) { groupSkip -= last - first; continue }
				for (let group = first + groupSkip; group < last && remaining; group++, remaining--) {
					const { groupBytes } = part.info
					const relevant = spans.filter(({ start, end }) => start < (group + 1) * groupBytes && end > group * groupBytes)
					for (let stripe = 0; stripe < geometry.stripes; stripe++) {
						rows.push(drawRow(part, { segment, group, stripe, sequence: geometry.rowSequence(group, stripe, part.info.groupCount), spans: relevant }, geometry))
					}
				}
				groupSkip = 0
			}
		}
	} else {
		let remaining = geometry.stripes * groupsPerPage
		from ??= page * remaining
		let sequence = from
		for (const [segment, part] of parts.entries()) {
			groupCount += part.info.groupCount
			const count = part.info.groupCount * geometry.stripes
			for (; sequence < count && remaining; sequence++, remaining--) {
				const { group, stripe } = geometry.rowPosition(sequence, part.info.groupCount)
				rows.push(drawRow(part, { segment, group, stripe, sequence, spans: [] }, geometry))
			}
			sequence = Math.max(0, sequence - count)
		}
	}
	rows.sort((a, b) => a.segment - b.segment || a.sequence - b.sequence)
	return { path, directory, files, nextAfter, sharedPage, limitedReferences: budget.limited, page, pages: Math.ceil(groupCount / groupsPerPage), groupCount,
		from, totalRows: groupCount * geometry.stripes,
		revision: tapeRevision(store),
		rowBytes: store.rowLayout.bytes, encoding: store.rowLayout.encoding, rows }
}

const capturedIndexes = new WeakMap()

function captureRepairGroup(store, { segment: number, group }) {
	const segment = number - 1
	const part = (store.segments || [store])[segment]
	const geometry = TapeStore.rowGeometry()
	const { groupBytes, groupCount, indexOffset } = part.info
	const start = group * groupBytes
	const end = Math.min(start + groupBytes, indexOffset)
	let index = capturedIndexes.get(part.indexEntries)
	if (!index) {
		const builder = buildOwnerIndex(part)
		let step
		do { step = builder.next() } while (!step.done)
		index = step.value
		capturedIndexes.set(part.indexEntries, index)
	}
	const owners = sortOwners(currentOwners(store, segment, queryOwners(index, start, end)))
	const rows = Array.from({ length: geometry.stripes }, (_, stripe) => {
		const sequence = geometry.rowSequence(group, stripe, groupCount)
		return drawRow(part, { segment, sequence, group, stripe, spans: [{ start, end, kind: 'selected' }] }, geometry)
	})
	return { rows, ...ownerPage(owners, 0), group, segment, encoding: part.rowLayout.encoding, rowBytes: part.rowLayout.bytes }
}

function ownerPage(owners, offset) {
	return { owners: owners.slice(offset, offset + OWNERS_PER_PAGE), total: owners.length,
		next: offset + OWNERS_PER_PAGE < owners.length ? offset + OWNERS_PER_PAGE : null }
}

function* physicalRows(part, start, end) {
	const width = part.rowLayout.bytes
	for (const run of part.rows.runs) {
		const first = Math.max(0, Math.floor((start - run.offset) / width))
		const last = Math.min(run.last - run.first, Math.ceil((end - run.offset) / width) - 1)
		for (let row = first; row <= last; row++) yield { sequence: run.first + row, offset: run.offset + row * width }
	}
	for (const [sequence, offset] of part.rows.reordered) if (offset < end && offset + width > start) yield { sequence, offset }
}

async function inspectTapeRange(store, { start, length, page, maxRows, offset, hash }) {
	const end = start + length
	if (end > store.openSize) return { stale: true }
	if (hash) {
		const sample = Buffer.alloc(Math.min(length, store.rowLayout.bytes))
		if (fs.readSync(store.fd, sample, 0, sample.length, start) !== sample.length ||
			require('node:crypto').createHash('sha256').update(sample).digest('hex') !== hash) return { stale: true }
	}
	const snapshot = store.indexEntries
	const isCurrent = () => !store.closed && store.indexEntries === snapshot
	const geometry = TapeStore.rowGeometry()
	const rows = []
	const owners = new Map()
	const parts = store.segments || [store]
	for (const [segment, part] of parts.entries()) {
		if (!part.info || part.start >= end || part.end <= start) continue
		const index = await ownershipIndex(part, isCurrent)
		if (!index || !isCurrent()) return { stale: true }
		const { groupBytes, groupCount, rowDataBytes, redundant } = part.info
		const chars = part.rowLayout.newlineOffset / 128
		const entries = new Map()
		const coveredGroups = new Set()
		for (const row of physicalRows(part, start, end)) {
			const { group, stripe } = geometry.rowPosition(row.sequence, groupCount)
			const first = Math.max(0, Math.floor((start - row.offset) / chars))
			const last = Math.min(128, Math.ceil((end - row.offset) / chars))
			const logical = group * groupBytes + stripe * rowDataBytes
			const parity = redundant && first < 96 && last > rowDataBytes
			const impactStart = parity ? group * groupBytes : logical + first
			const impactEnd = parity ? (group + 1) * groupBytes : logical + Math.min(last, rowDataBytes)
			if (impactEnd > impactStart && !coveredGroups.has(group)) {
				for (const [entry, relation] of queryOwners(index, impactStart, impactEnd)) {
					if (!entries.has(entry) || ownerRank[relation] > ownerRank[entries.get(entry)]) entries.set(entry, relation)
				}
				if (parity) coveredGroups.add(group)
			}
			rows.push({ part, segment, sequence: row.sequence, offset: row.offset, group, stripe, first, last })
		}
		for (const owner of currentOwners(store, segment, entries)) {
			const prior = owners.get(owner.path)
			if (!prior || owner.state === 'current' || prior.state === 'deleted') owners.set(owner.path, owner)
		}
	}
	rows.sort((a, b) => a.offset - b.offset)
	const visible = rows.slice(page * maxRows, (page + 1) * maxRows).map(({ part, first, last, ...row }) => ({
		...drawRow(part, { ...row, spans: [] }, geometry), focus: [first, last]
	}))
	return { ...ownerPage(sortOwners(owners.values()), offset), rows: visible, page, pages: Math.ceil(rows.length / maxRows),
		start, length, revision: tapeRevision(store), encoding: store.rowLayout.encoding, rowBytes: store.rowLayout.bytes }
}

module.exports = { inspectTape, inspectTapeCell, inspectTapeRange, captureRepairGroup }
