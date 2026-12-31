'use strict'

const fs = require('node:fs')
const { TapeStore } = require('./tape-store')

const GROUPS_PER_PAGE = 2
const FILES_PER_PAGE = 500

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
		rowBytes: store.rowLayout.bytes, encoding: store.rowLayout.encoding, rows }
}

module.exports = { inspectTape }
