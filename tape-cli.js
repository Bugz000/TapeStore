'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { TapeStore } = require('./tape-store')

const HELP = `Usage: node tape-cli.js <command> <tape> [arguments]

  create <tape> [--no-parity]             Create an empty tape
  pack <tape> <directory> [--no-parity]   Archive a directory
  ls <tape> [directory] [after]          List up to 1,000 entries
  stat <tape> <path>                     Show indexed metadata
  info <tape>                            Show tape and segment counts
  get <tape> <path>                      Write a file to standard output
  extract <tape> <directory>             Extract the current view
  put <tape> <virtual-path> <source>     Add or replace one file
  append <tape> <source> [...]            Add files by basename in one transaction
  rm <tape> <path> [...]                 Append deletion markers
  mv <tape> <old-path> <new-path>         Move a file in one transaction
  verify <tape>                          Check rows, parity, index and content
  rebuild-index <tape>                   Reconstruct indexes from frames
  repair <tape>                          Restore recoverable data and rebuild damaged rows
  compact <tape> [workspace-MiB]         Audit and compact a bounded tape suffix
  settings <tape> [json|reset]           Inspect, queue or cancel compaction settings
  migrate-binary <tape> <new-tape>        Verify a legacy tape and make a binary copy
  recover-binary <tape> <new-tape>        Recover verified data into a new binary tape
  migrate-utf16le <tape> <new-tape>       Convert legacy UTF-8 to UTF-16LE
  preview <tape> [rows] [braille|hex]    Display the stored row values

Parity is on by default. --no-parity keeps integrity checks and omits payload
recovery. Verification exits with status 2 when data cannot be read.`

function json(value) { console.log(JSON.stringify(value, null, 2)) }

function requireArgs(args, count) {
	if (args.length < count) throw new Error('missing arguments; run with --help')
}

async function run([command, file, ...args]) {
	if (!command || command === '--help' || command === '-h') { console.log(HELP); return }
	if (!file) throw new Error('missing tape path; run with --help')
	if (command === 'create' || command === 'pack') {
		const options = { redundancy: !args.includes('--no-parity') }
		const inputs = args.filter(arg => arg !== '--no-parity' && arg !== '--utf16le')
		if (command === 'create') json(TapeStore.bulkLoad(file, [], options))
		else { requireArgs(inputs, 1); json(await TapeStore.ingestDirectory(inputs[0], file, options)) }
		return
	}
	if (command === 'preview') {
		const count = Number(args[0] ?? 6)
		process.stdout.write(TapeStore.preview(file, count, args[1]))
		return
	}
	if (command === 'migrate-utf16le') {
		requireArgs(args, 1)
		json(TapeStore.migrateLegacy(file, args[0]))
		return
	}
	if (command === 'migrate-binary') {
		requireArgs(args, 1)
		json(TapeStore.migrateBinary(file, args[0]))
		return
	}
	if (command === 'recover-binary') {
		requireArgs(args, 1)
		const tape = TapeStore.open(file, { readOnly: true, recoverIndex: true })
		try { json(tape.recoverBinary(args[0])) }
		finally { tape.close(false) }
		return
	}
	const readOnly = ['ls', 'stat', 'get', 'info', 'extract', 'verify'].includes(command) || command === 'settings' && !args.length
	let store
	try {
		try { store = TapeStore.open(file, { readOnly, recoverIndex: ['repair', 'compact', 'maintain'].includes(command) }) }
		catch (error) {
			if (command !== 'rebuild-index') {
				if (command === 'verify') process.exitCode = 2
				throw error
			}
			store = TapeStore.open(file, { skipIndex: true })
		}
		switch (command) {
			case 'ls':
				for (const item of store.list(args[0] || '', { after: args[1], limit: 1000 }))
					console.log((item.type === 'directory' ? 'DIR  ' : 'FILE ') + item.name + (item.deleted ? ' [deleted]' : ''))
				break
			case 'stat': {
				requireArgs(args, 1)
				const item = store.stat(args[0])
				if (!item) throw new Error('path not found')
				json(item)
				break
			}
			case 'info':
				json(store.describe())
				break
			case 'get': {
				requireArgs(args, 1)
				const record = store.openFile(args[0])
				if (!record) throw new Error('path not found or deleted')
				await pipeline(Readable.from(record.read()), process.stdout, { end: false })
				break
			}
			case 'extract':
				requireArgs(args, 1)
				json(store.extractToDirectory(args[0]))
				break
			case 'put':
				requireArgs(args, 2)
				const size = fs.statSync(args[1]).size
				const source = fs.createReadStream(args[1])
				try { json(await store.writeFile(args[0], source, { size })) }
				finally { source.destroy() }
				break
			case 'append': {
				requireArgs(args, 1)
				const names = new Set()
				for (const source of args) {
					const name = path.basename(source)
					if (names.has(name)) throw new Error('duplicate destination ' + name)
					names.add(name)
					store.add({ path: name, value: fs.readFileSync(source) })
				}
				json(store.commit())
				break
			}
			case 'rm':
				requireArgs(args, 1)
				for (const name of args) store.delete(name)
				json(store.commit())
				break
			case 'mv': {
				requireArgs(args, 2)
				const record = store.stat(args[0])?.kind === 'record' ? store._getRecord(args[0]) : null
				if (!record) throw new Error('source path not found')
				if (record.path === args[1].replace(/\\/g, '/')) break
				if (store.stat(args[1])?.kind === 'record') throw new Error('destination already exists')
				store.delete(record.path, record.id)
				store.add({ path: args[1], value: record.data, contentType: record.contentType, id: record.id === record.path ? undefined : record.id })
				json(store.commit())
				break
			}
			case 'verify': {
				const result = store.verify()
				json(result)
				if (!result.repairable) process.exitCode = 2
				break
			}
			case 'repair':
				json(store.repair())
				break
			case 'rebuild-index':
				json(store.rebuildIndex())
				break
			case 'compact':
			case 'maintain':
				json(store.maintain({ workspaceBytes: args[0] === undefined ? undefined : Number(args[0]) * 1024 * 1024 }))
				break
			case 'settings':
				json(args.length ? store.queueMaintenance(args[0] === 'reset' ? null : JSON.parse(args[0])) : store.maintenanceSettings())
				break
			default: throw new Error('unknown command ' + command)
		}
	} finally { store?.close(false) }
}

run(process.argv.slice(2)).catch(error => {
	console.error(error.message)
	process.exitCode ||= 1
})
