'use strict'

function makeUploadQueue({ send, update, drained }) {
	const jobs = []
	let running = false

	async function drain() {
		running = true
		try {
			for (const job of jobs) {
				job.status = 'uploading'
				update(jobs)
				try {
					for (let start = 0; start < job.total;) {
						const form = new FormData()
						const paths = []
						let bytes = 0
						for (; start < job.total && paths.length < 128; start++) {
							const file = job.files[start]
							if (bytes + file.size > 24 * 1024 ** 2) break
							paths.push([job.directory, file.webkitRelativePath || file.name].filter(Boolean).join('/'))
							form.append('files', file, file.name)
							bytes += file.size
						}
						form.append('paths', JSON.stringify(paths))
						const result = await send(form, job.mountId)
						job.uploaded += result.files
						update(jobs)
					}
					job.status = 'complete'
				} catch (error) {
					job.status = 'failed'
					job.error = error.message
				} finally {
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
		const oversized = files.find(file => file.size > 12 * 1024 ** 2)
		if (oversized) throw new Error(oversized.name + ' exceeds the 12 MiB browser upload limit.')
		const folder = files[0].webkitRelativePath?.split('/')[0]
		const name = folder || files[0].name + (files.length > 1 ? ' + ' + (files.length - 1).toLocaleString() + ' more' : '')
		if (!running) jobs.length = 0
		jobs.push({ name, files, directory, mountId, total: files.length, uploaded: 0, status: 'queued' })
		if (running) update(jobs)
		else void drain()
	}

	return { add, get running() { return running } }
}
