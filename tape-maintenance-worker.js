'use strict'

const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads')
const { TapeStore } = require('./tape-store')
const { captureRepairGroup } = require('./tape-map')

function runMaintenance({ file, operation, workspaceBytes, destination, storeOptions, trace }, publish) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(__filename, { workerData: { file, operation, workspaceBytes, destination, storeOptions, trace } })
		worker.on('message', message => {
			if (message.type === 'progress') publish(message)
			else if (message.type === 'result') resolve(message.result)
			else if (message.type === 'error') reject(new Error(message.error))
		})
		worker.once('error', reject)
		worker.once('exit', code => reject(new Error('maintenance worker exited without a result (' + code + ')')))
	})
}

if (!isMainThread) {
	const { file, operation, workspaceBytes, destination, storeOptions, trace } = workerData
	const started = performance.now()
	let previous
	let lastSent = -Infinity
	let store
	const progress = event => {
		const elapsed = Math.round(performance.now() - started)
		const major = ['repair-group', 'plan', 'reserve', 'verified', 'seal-durable', 'destination-verified', 'commit-durable'].includes(event.phase)
		const finalGroup = event.groups !== undefined && event.groups === event.total_groups
		const finalWrite = event.bytes !== undefined && event.bytes === event.total
		if (!major && !finalGroup && !finalWrite && previous?.phase === event.phase && previous.segment === event.segment &&
			previous.stage === event.stage && elapsed - lastSent < 65) return
		if (trace && event.phase === 'repair-group') {
			try { event.capture = captureRepairGroup(store, event) }
			catch { /* Repair has already completed this group. The trace is optional. */ }
		}
		parentPort.postMessage({ type: 'progress', elapsed, ...event })
		previous = event
		lastSent = elapsed
	}
	try {
		progress({ phase: 'opening' })
		store = TapeStore.open(file, { ...storeOptions, readOnly: operation === 'verify' || operation === 'recover',
			recoverIndex: operation !== 'verify', prefetchPages: false, progress })
		let result
		try {
			const options = { workspaceBytes, progress, trace: true }
			if (operation === 'verify') result = store.verify(options)
			else if (operation === 'repair') result = store.repair(options)
			else if (operation === 'recover') result = store.recoverBinary(destination, options)
			else result = store.maintain(options)
		} finally { store.close(false) }
		parentPort.postMessage({ type: 'result', result })
	} catch (error) { parentPort.postMessage({ type: 'error', error: error.message }) }
}

module.exports = { runMaintenance }
