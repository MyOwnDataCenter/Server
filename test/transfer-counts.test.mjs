import assert from 'node:assert/strict'
import {test} from 'node:test'

import {arrangeTransfers, canClearTransfer, transferCounts, transferPercent, transferRate, transferRateSum} from '../web/src/transfers/counts.ts'

const job = (state, over = {}) => ({state, progress: {done: 1, total: 1}, ...over})

test('the title counts work in progress and failures, and a finished transfer can be deleted', () => {
	const counts = transferCounts([
		job('running'),
		job('queued'),
		job('paused'),
		job('failed'),
		job('done', {progress: {done: 1, total: 2}}),
		job('done'),
		job('cancelled'),
	])
	assert.deepEqual(counts, {progress: 3, failed: 2, all: 7})
	assert.equal(canClearTransfer(job('done')), true)
	assert.equal(canClearTransfer(job('failed')), true)
	assert.equal(canClearTransfer(job('cancelled')), true)
	assert.equal(canClearTransfer(job('running')), false)
	assert.equal(canClearTransfer(job('paused')), false)
})

const finished = (id, at, over = {}) => ({
	id,
	at,
	state: 'done',
	kind: 'clip',
	progress: {done: 1, total: 1},
	items: [{state: 'done'}],
	...over,
})

test('ordinary finished transfers still keep only the newest eight', () => {
	const jobs = Array.from({length: 9}, (_, i) => finished(`clip-${i}`, i + 1))
	assert.deepEqual(
		arrangeTransfers(jobs).map((job) => job.id),
		['clip-8', 'clip-7', 'clip-6', 'clip-5', 'clip-4', 'clip-3', 'clip-2', 'clip-1'],
	)
})

test('an unsaved ready download stays when newer finished transfers fill the list', () => {
	const ready = finished('zip', 1, {kind: 'download', saved: false})
	const saved = finished('old-zip', 2, {kind: 'download', saved: true})
	const failed = finished('bad', 3, {kind: 'download', items: [{state: 'failed'}]})
	const jobs = [ready, saved, failed, ...Array.from({length: 9}, (_, i) => finished(`clip-${i}`, 10 + i))]
	const shown = arrangeTransfers(jobs)
	assert.equal(shown.some((job) => job.id === 'zip'), true)
	assert.equal(shown.some((job) => job.id === 'old-zip'), false)
	assert.equal(shown.some((job) => job.id === 'bad'), false)
	assert.deepEqual(
		shown.filter((job) => job.kind === 'clip').map((job) => job.id),
		['clip-8', 'clip-7', 'clip-6', 'clip-5', 'clip-4', 'clip-3', 'clip-2', 'clip-1'],
	)
})

test('a transfer percent is the share of the total, and stays hidden until a total exists', () => {
	assert.equal(transferPercent(0, 0), null)
	assert.equal(transferPercent(0, 4), 0)
	assert.equal(transferPercent(1, 4), 25)
	assert.equal(transferPercent(3, 4), 75)
	assert.equal(transferPercent(4, 4), 100)
	assert.equal(transferPercent(9, 4), 100)
	assert.equal(transferPercent(Number.NaN, 4), null)
})

test('a transfer rate is shown in kB/s or MB/s, and the header adds the live rates', () => {
	assert.equal(transferRate(0), null)
	assert.equal(transferRate(800), '800 B/s')
	assert.equal(transferRate(12_400), '12.4 kB/s')
	assert.equal(transferRate(2_500_000), '2.5 MB/s')
	assert.equal(transferRate(null), null)
	assert.equal(
		transferRateSum([
			{state: 'running', progress: {rate: 1_000_000}},
			{state: 'running', progress: {rate: 500_000}},
			{state: 'done', progress: {rate: 9_000_000}},
			{state: 'queued', progress: {rate: 0}},
		]),
		1_500_000,
	)
})
