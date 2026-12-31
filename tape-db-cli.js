'use strict'

const fs = require('node:fs')
const { createInterface } = require('node:readline')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { TapeDB } = require('./tape-db')
const { TapeStore } = require('./tape-store')

const help = `Usage: node tape-db-cli.js <tape> <command> [arguments]

  init [--no-parity]                   Create an empty tape
  info                                 Show status
  collections                          List collections
  get <collection> <id>                Look up one document
  find <collection> [query-json]        Filter, page or project documents
  aggregate <collection> [query-json]   Count, group or summarize numbers
  put <collection> <id> <json-file|->  Insert or replace a document
  push <collection> <json-file|->      Insert with a generated ID
  patch <collection> <id> <file|->     Merge top-level fields
  delete <collection> <id>             Delete a document
  batch <collection> <json-file|->     Process a JSON array of operations
  import <collection> <ndjson-file|->  Import and flush in batches
  export <collection> [query-json]      Write NDJSON to standard output
  tui                                  Open the interactive terminal workspace

A dash reads standard input. One-shot write commands flush before returning.
Use tape-cli.js for full directory packing, extraction and tape maintenance.`

const tuiHelp = `use COLLECTION          Switch collection
collections             List collections
get ID                  Look up a document
find [OPTIONS_JSON]     Query documents, e.g. {"where":{"active":true}}
aggregate [OPTIONS_JSON] Count or group records
put ID JSON             Stage insert or replacement
patch ID JSON           Stage a top-level merge
push JSON               Stage insertion with a generated ID
save ID JSON            Save one record immediately
delete ID               Delete one record immediately
stage-delete ID         Stage deletion
staged                  Show staged writes
unstage ID              Remove a staged change in this collection
index FIELD             Build a session equality index
status                  Show tape and staged counts
files [DIRECTORY]       List committed archive entries
upload PATH_ARRAY_JSON  Upload ["archive path","local file"]
download PATH_ARRAY_JSON Download ["archive path","new local file"]
delete-file PATH        Delete a committed file
move PATH_ARRAY_JSON    Move ["old archive path","new archive path"]
preview [braille|hex]   Display the first eight rows
verify                  Check the committed tape
repair                  Repair damaged cells in known slots
compact [MiB]           Verify and compact within a workspace budget
settings [JSON|reset]   Inspect, queue, or cancel maintenance settings
flush                   Commit staged writes
discard                 Discard staged writes
quit                    Leave the workspace once writes are resolved
Ctrl+C                  Exit and discard unflushed changes`

const print = value => console.log(JSON.stringify(value, null, 2))
const parse = (value, fallback) => value === undefined || value === '' ? fallback : JSON.parse(value)

function requireArg(value, label) {
	if (!value) throw new Error(`missing ${label}; run with --help`)
	return value
}

function readJson(file) {
	requireArg(file, 'JSON input')
	return JSON.parse(fs.readFileSync(file === '-' ? 0 : file, 'utf8'))
}

async function tui(db) {
	const input = process.stdin
	const lines = createInterface({ input, output: process.stdout, terminal: Boolean(input.isTTY) })
	let collection = db.collections()[0] || 'notes'
	let interrupted = false
	let transfer
	const prompt = () => { if (input.isTTY) { lines.setPrompt(`tape:${collection}${db.pending.size ? '*' : ''}> `); lines.prompt() } }
	const interrupt = () => {
		interrupted = true
		process.exitCode = 130
		transfer?.abort()
		if (input.isTTY) process.stdout.write('\n')
		lines.close()
		if (!input.isTTY) input.destroy()
	}
	const onInput = chunk => {
		if (typeof chunk === 'string' ? chunk.includes('\x03') : chunk.includes(3)) interrupt()
	}
	lines.on('SIGINT', interrupt)
	process.on('SIGINT', interrupt)
	if (!input.isTTY) input.prependListener('data', onInput)
	lines.once('close', () => {
		process.off('SIGINT', interrupt)
		input.off('data', onInput)
	})
	console.log('TapeStore terminal. Type help for commands.')
	prompt()
	for await (const line of lines) {
		if (interrupted) break
		const [, command = '', rest = ''] = line.trim().match(/^(\S+)(?:\s+(.*))?$/) || []
		const [, id, document] = rest.match(/^(\S+)(?:\s+(.*))?$/) || []
		try {
			switch (command) {
				case '': break
				case 'help': console.log(tuiHelp); break
				case 'use': db.find(rest, { limit: 1 }); collection = rest; break
				case 'collections': print(db.collections()); break
				case 'get': print(db.get(collection, requireArg(id, 'ID'))); break
				case 'find': print(db.find(collection, parse(rest, {}))); break
				case 'aggregate': print(db.aggregate(collection, parse(rest, {}))); break
				case 'put': print(db.put(collection, requireArg(id, 'ID'), parse(document))); break
				case 'patch': print(db.patch(collection, requireArg(id, 'ID'), parse(document))); break
				case 'push': print(db.push(collection, parse(rest))); break
				case 'save': print(db.saveDocument(collection, requireArg(id, 'ID'), parse(document))); break
				case 'delete': print(db.deleteDocument(collection, requireArg(id, 'ID'))); break
				case 'stage-delete': print(db.delete(collection, requireArg(id, 'ID'))); break
				case 'staged': print(db.stagedChanges()); break
				case 'unstage': print(db.unstage({ collection, id: requireArg(id, 'ID') })); break
				case 'index': print(db.index(collection, requireArg(rest, 'field'))); break
				case 'status': print(db.info()); break
				case 'files': print(db.listFiles(rest)); break
				case 'upload': {
					const [path, local] = parse(rest)
					const size = fs.statSync(local).size
					transfer = new AbortController()
					const source = fs.createReadStream(local, { signal: transfer.signal })
					try { print(await db.writeFile(path, source, { size })) }
					finally { source.destroy(); transfer = null }
					break
				}
				case 'download': {
					const [path, local] = parse(rest)
					const file = db.openFile(path)
					if (!file) throw new Error('file not found')
					const fd = fs.openSync(local, 'wx')
					transfer = new AbortController()
					let complete = false
					try {
						await pipeline(Readable.from(file.read()), fs.createWriteStream(local, { fd }), { signal: transfer.signal })
						complete = true
					} finally {
						transfer = null
						if (!complete) await fs.promises.rm(local, { force: true })
					}
					break
				}
				case 'delete-file': print(db.removeFile(rest)); break
				case 'move': print(db.moveFile(...parse(rest))); break
				case 'preview': process.stdout.write(TapeStore.preview(db.store.filePath, 8, rest || 'braille')); break
				case 'verify': print(db.verify()); break
				case 'repair': print(db.repair()); break
				case 'compact': print(db.compact({ workspaceBytes: rest ? Number(rest) * 1024 ** 2 : undefined })); break
				case 'settings': print(rest ? db.queueMaintenance(rest === 'reset' ? null : parse(rest)) : db.maintenance()); break
				case 'flush': print(db.flush()); break
				case 'discard': print(db.discard()); break
				case 'quit':
					if (db.pending.size) throw new Error('flush or discard staged writes before leaving')
					lines.close()
					return
				default: throw new Error('unknown command; type help')
			}
		} catch (error) { console.error(error.message) }
		prompt()
	}
	if (db.pending.size) {
		console.error(`Terminal closed with ${db.pending.size} unflushed changes. They were discarded.`)
		process.exitCode ||= 1
	}
}

async function run([file, command, ...args]) {
	if (!file || ['--help', '-h'].includes(file) || command === '--help') { console.log(help); return }
	if (!command) throw new Error('missing command; run with --help')
	const [collection, id, input] = args
	const readOnly = ['info', 'collections', 'get', 'find', 'aggregate', 'export'].includes(command)
	const db = TapeDB.open(file, { readOnly, create: command === 'init', redundancy: command !== 'init' || !args.includes('--no-parity') })
	try {
		let result
		switch (command) {
			case 'init':
			case 'info': print(db.info()); return
			case 'collections': print(db.collections()); return
			case 'get':
				result = db.get(collection, id)
				if (!result) process.exitCode = 2
				print(result)
				return
			case 'find': print(db.find(collection, parse(id, {}))); return
			case 'aggregate': print(db.aggregate(collection, parse(id, {}))); return
			case 'put': result = db.put(collection, id, readJson(input)); break
			case 'push': result = db.push(collection, readJson(id)); break
			case 'patch': result = db.patch(collection, id, readJson(input)); break
			case 'delete': result = db.delete(collection, id); break
			case 'batch': result = db.batch(collection, readJson(id)); break
			case 'import': {
				requireArg(id, 'NDJSON input')
				const source = id === '-' ? process.stdin : fs.createReadStream(id)
				try { print(await db.importJSONL(collection, source)) }
				finally { if (source !== process.stdin) source.destroy() }
				return
			}
			case 'export': await pipeline(Readable.from(db.exportJSONL(collection, parse(id, {}))), process.stdout); return
			case 'tui': await tui(db); return
			default: throw new Error('unknown command ' + command)
		}
		print({ result, commit: db.flush() })
	} finally { db.close() }
}

run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
