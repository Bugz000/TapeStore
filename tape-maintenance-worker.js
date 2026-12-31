'use strict'

const { isMainThread, parentPort, Worker, workerData } = require('node:worker_threads')
const { TapeStore } = require('./tape-store')

function runMaintenance({ file, operation, workspaceBytes }, publish) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(__filename, { workerData: { file, operation, workspaceBytes } })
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
	const { file, operation, workspaceBytes } = workerData
	const started = performance.now()
	let previous
	let lastSent = -Infinity
	const progress = event => {
		const elapsed = Math.round(performance.now() - started)
		const major = ['repair-group', 'plan', 'reserve', 'verified', 'seal-durable', 'destination-verified', 'commit-durable'].includes(event.phase)
		const finalGroup = event.groups !== undefined && event.groups === event.total_groups
		const finalWrite = event.bytes !== undefined && event.bytes === event.total
		if (!major && !finalGroup && !finalWrite && previous === event.phase && elapsed - lastSent < 65) return
		parentPort.postMessage({ type: 'progress', elapsed, ...event })
		previous = event.phase
		lastSent = elapsed
	}
	try {
		progress({ phase: 'opening' })
		const store = TapeStore.open(file, { readOnly: operation === 'verify', prefetchPages: false })
		let result
		try {
			const options = { workspaceBytes, progress, trace: true }
			if (operation === 'verify') result = store.verify(options)
			else if (operation === 'repair') result = store.repair(options)
			else result = store.maintain(options)
		} finally { store.close(false) }
		parentPort.postMessage({ type: 'result', result })
	} catch (error) { parentPort.postMessage({ type: 'error', error: error.message }) }
}

module.exports = { runMaintenance }
