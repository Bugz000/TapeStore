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

async function indexOwners(part, isCurrent) {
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
			await yieldToServer()
			if (!isCurrent()) return null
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
	const entries = part.indexEntries
	let work = reverseIndexes.get(entries)
	if (!work) {
		work = indexOwners(part, isCurrent)
		reverseIndexes.set(entries, work)
	}
	const index = await work
	if (!index || !isCurrent()) {
		if (!index && reverseIndexes.get(entries) === work) reverseIndexes.delete(entries)
		return { stale: true }
	}
	const owners = [...queryOwners(index, start, end)].map(([entry, relation]) => {
		const current = store._find(entry.path)
		const state = !current || current.kind === 'tombstone' ? 'deleted'
			: (current.segment ?? 0) === segment && current.frameOffset === entry.frameOffset ? 'current' : 'older'
		return { path: entry.path, relation, state }
	}).sort((a, b) => (a.state !== 'current') - (b.state !== 'current') || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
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
	const parsed = symbols && TapeStore._parseRow(raw, offset)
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

function inspectTape(store, { path, directory, after = '', page = 0 } = {}) {
	store.assertOpen()
	const geometry = TapeStore.rowGeometry()
	const parts = store.segments || (store.info ? [store] : [])
	const bySegment = new Map()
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
	if (path !== undefined) {
		const entry = store.stat(path)
		if (directory) {
			let lastPath
			if (entry?.kind === 'directory') add(entry)
			for (const child of store.entries({ prefix: path, after })) {
				if (files === FILES_PER_PAGE) { nextAfter = lastPath; break }
				add(child)
				lastPath = child.path.slice(path.length + 1)
				files++
			}
		} else if (entry?.kind === 'record') {
			add(entry)
			files = 1
		}
		let groupSkip = page * GROUPS_PER_PAGE
		let remaining = GROUPS_PER_PAGE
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
		let remaining = geometry.stripes * GROUPS_PER_PAGE
		let sequence = page * remaining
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
	return { path, directory, files, nextAfter, limitedReferences: budget.limited, page, pages: Math.ceil(groupCount / GROUPS_PER_PAGE), groupCount,
		revision: tapeRevision(store),
		rowBytes: store.rowLayout.bytes, encoding: store.rowLayout.encoding, rows }
}

module.exports = { inspectTape, inspectTapeCell }
