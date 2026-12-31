'use strict'

const uploadBatchBytes = 24 * 1024 ** 2

function makeUploadQueue({ send, update, drained }) {
	const jobs = []
	let running = false

	async function drain() {
		running = true
		try {
			for (const job of jobs) {
				job.status = 'uploading'
				try {
					const pathOf = file => [job.directory, file.webkitRelativePath || file.name].filter(Boolean).join('/')
					for (let start = 0; start < job.total;) {
						const first = job.files[start]
						let batch
						let bytes = 0
						if (first.size >= uploadBatchBytes) {
							batch = { file: first, path: pathOf(first) }
							bytes = first.size
							start++
						} else {
							const form = new FormData()
							const paths = []
							for (; start < job.total && paths.length < 128; start++) {
								const file = job.files[start]
								if (bytes + file.size > uploadBatchBytes || file.size >= uploadBatchBytes) break
								paths.push(pathOf(file))
								form.append('files', file, file.name)
								bytes += file.size
							}
							form.append('paths', JSON.stringify(paths))
							batch = { form }
						}
						job.transfer = { loaded: 0, total: bytes }
						update(jobs)
						const result = await send(batch, job.mountId, transfer => {
							job.transfer = transfer
							update(jobs)
						})
						job.uploaded += result.files
						job.transfer = null
						update(jobs)
					}
					job.status = 'complete'
				} catch (error) {
					job.status = 'failed'
					job.error = error.message
				} finally {
					job.transfer = null
					job.files = null
					update(jobs)
				}
			}
		} finally {
			running = false
			drained()
		}
	}

	function add(files, directory, mountId) {
		if (!files.length) return
		const folder = files[0].webkitRelativePath?.split('/')[0]
		const name = folder || files[0].name + (files.length > 1 ? ' + ' + (files.length - 1).toLocaleString() + ' more' : '')
		if (!running) jobs.length = 0
		jobs.push({ name, files, directory, mountId, total: files.length, uploaded: 0, status: 'queued' })
		if (running) update(jobs)
		else void drain()
	}

	return { add, get running() { return running } }
}
