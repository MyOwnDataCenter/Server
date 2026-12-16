import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {claimReadyDownload, noteDownloadJob, rememberDownload} from '../web/src/transfers/downloadClaim.ts'

function memoryStore() {
	const data = new Map()
	return {
		get: (key) => (data.has(key) ? data.get(key) : null),
		set: (key, value) => data.set(key, value),
		remove: (key) => data.delete(key),
	}
}

const job = {id: 'job1', items: [{clipId: 'clip1'}]}

test('the tab that asked is the one that saves the zip', () => {
	const store = memoryStore()
	rememberDownload('clip1', 'tab-a', store)
	noteDownloadJob('clip1', 'job1', 'tab-a', store)
	assert.equal(claimReadyDownload(job, 'tab-a', store), true)
	assert.equal(claimReadyDownload(job, 'tab-b', store), false)
})

test('a second tab does not save a zip the first tab already claimed', () => {
	const store = memoryStore()
	rememberDownload('clip1', 'tab-a', store)
	assert.equal(claimReadyDownload(job, 'tab-b', store), false)
	assert.equal(claimReadyDownload(job, 'tab-a', store), true)
})

test('one tab claims a ready zip nobody recorded', () => {
	const store = memoryStore()
	assert.equal(claimReadyDownload(job, 'tab-a', store), true)
	assert.equal(claimReadyDownload(job, 'tab-b', store), false)
})

test('the download screen claims the zip only when it is ready, and the asking tab records it first', async () => {
	const jobs = await readFile(new URL('../web/src/transfers/TransferJobs.tsx', import.meta.url), 'utf8')
	const book = await readFile(new URL('../web/src/clips/ClipBook.tsx', import.meta.url), 'utf8')
	assert.match(jobs, /downloadReady\(job\) && claimReadyDownload\(job\)/)
	assert.match(jobs, /\{downloadReady\(job\) && \(/)
	assert.match(book, /rememberDownload\(clip\.id\)/)
	assert.ok(book.indexOf('rememberDownload(clip.id)') < book.indexOf("mutate<{id?: string}>('transfers.startDownload'"))
})
