'use strict'

const { TapeStore } = require('./tape-store')

function usage() {
	throw new Error('usage: node tape-cli.js <ls|stat|get|verify|maintain|rebuild-index> <tape> [virtual-path]')
}

const command = process.argv[2]
const file = process.argv[3]
if (!command || !file) usage()

let store
try {
	const readOnly = ['ls', 'stat', 'get', 'verify'].includes(command)
	if (command === 'rebuild-index') {
		try { store = TapeStore.open(file, { readOnly }) }
		catch { store = TapeStore.open(file, { readOnly, skipIndex: true }) }
	} else store = TapeStore.open(file, { readOnly })
	if (command === 'ls') {
		const directory = process.argv[4] || ''
		const after = process.argv[5] || ''
		for (const item of store.list(directory, { after, limit: 1000 })) {
			const state = item.deleted ? ' [zeroed]' : ''
			process.stdout.write((item.type === 'directory' ? 'DIR  ' : 'FILE ') + item.name + state + '\n')
		}
	} else if (command === 'stat') {
		const virtualPath = process.argv[4]
		if (!virtualPath) usage()
		const item = store.index.find(store.rootOffset, virtualPath.replace(/\\/g, '/'))
		if (!item) { process.exitCode = 2; throw new Error('path not found') }
		process.stdout.write(JSON.stringify({ path: virtualPath, ...item }, null, 2) + '\n')
	} else if (command === 'get') {
		const virtualPath = process.argv[4]
		if (!virtualPath) usage()
		const record = store.get(virtualPath)
		if (!record) { process.exitCode = 2; throw new Error('path not found or deleted') }
		process.stdout.write(record.data)
	} else if (command === 'verify') {
		process.stdout.write(JSON.stringify(store.verify({ progressEvery: 10000, progress: function (item) { process.stderr.write(JSON.stringify(item) + '\n') } }), null, 2) + '\n')
	} else if (command === 'maintain') {
		process.stdout.write(JSON.stringify(store.maintain({ progress: function (item) { process.stderr.write(JSON.stringify(item) + '\n') } }), null, 2) + '\n')
	} else if (command === 'rebuild-index') {
		process.stdout.write(JSON.stringify(store.rebuildIndex(), null, 2) + '\n')
	} else usage()
} catch (error) {
	console.error(error.message)
	process.exitCode = process.exitCode || 1
} finally {
	if (store) {
		try { store.close(false) } catch {}
	}
}
