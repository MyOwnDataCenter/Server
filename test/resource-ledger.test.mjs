import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'
import {recoverLedger} from '../omarchyd/resource/recover.mjs'

const buffers = {disk: {fixed: 100}, memory: {fixed: 50}}

function facts(freeDisk = 1000) {
	return {
		revision: 2,
		machines: {
			server: {
				id: 'server',
				state: 'current',
				resources: {
					disk: {capacity: 2000, free: freeDisk},
					memory: {capacity: 1000, free: 800},
				},
			},
		},
	}
}

function proposal(amount, extra = {}) {
	return {
		operation: 'vm.create',
		machineId: 'server',
		claims: [{resource: 'disk', amount}],
		releases: [],
		password: 'secret-password',
		...extra,
	}
}

async function open() {
	const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
	const ledger = createLedger({file: join(root, 'resource-ledger.json')})
	await ledger.load()
	const started = []
	const commit = createCommit({
		ledger,
		facts: () => facts(),
		buffers: () => buffers,
		start: async (job) => {
			started.push(job.id)
		},
	})
	return {root, ledger, commit, started}
}

test('evaluate does not change the ledger', async () => {
	const {root, ledger} = await open()
	try {
		evaluate(proposal(100), facts(), ledger.snapshot(), buffers)
		assert.equal(ledger.snapshot().jobs.length, 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('commit writes the promise and the job together', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		const result = await commit(proposal(100))
		assert.equal(result.verdict, 'approve')
		assert.equal(ledger.snapshot().jobs.length, 1)
		assert.equal(ledger.snapshot().promises.length, 1)
		assert.deepEqual(started, [result.jobId])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queue commit stores the request and starts nothing', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		await commit(proposal(100))
		const queued = await commit(proposal(100))
		assert.equal(queued.verdict, 'queue')
		assert.equal(started.length, 1)
		assert.equal(ledger.snapshot().jobs.filter((job) => job.state === 'queued').length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('secrets are absent from the ledger file', async () => {
	const {root, commit} = await open()
	try {
		await commit(proposal(100))
		const text = await readFile(join(root, 'resource-ledger.json'), 'utf8')
		assert.equal(text.includes('secret-password'), false)
		assert.equal(text.includes('password'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a restart reloads queued requests in order', async () => {
	const {root, commit} = await open()
	try {
		await commit(proposal(100))
		await commit(proposal(50))
		await commit(proposal(40))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		await again.load()
		const queued = again.snapshot().jobs.filter((job) => job.state === 'queued')
		assert.equal(queued.length, 2)
		assert.equal(queued[0].proposal.claims[0].amount, 50)
		assert.equal(queued[1].proposal.claims[0].amount, 40)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('when the running job is confirmed finished, the next queued job starts if approved', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		const first = await commit(proposal(100))
		await commit(proposal(50))
		await ledger.confirm(first.jobId)
		await commit.advance()
		assert.equal(started.length, 2)
		assert.equal(ledger.snapshot().jobs.find((job) => job.state === 'running').proposal.claims[0].amount, 50)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an unresolved job does not start the next queued job', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		const first = await commit(proposal(100))
		await commit(proposal(50))
		await ledger.markUnresolved(first.jobId)
		await commit.advance()
		assert.equal(started.length, 1)
		assert.equal(ledger.snapshot().jobs.some((job) => job.state === 'queued'), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('recovery keeps an unfinished job and does not start a second copy', async () => {
	const {root, ledger, commit} = await open()
	try {
		const first = await commit(proposal(100))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		const looked = []
		await recoverLedger({
			ledger: again,
			lookup: async (jobId) => {
				looked.push(jobId)
				return {found: true}
			},
		})
		assert.deepEqual(looked, [first.jobId])
		assert.equal(again.snapshot().jobs.filter((job) => job.id === first.jobId).length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('recovery marks a missing job unresolved and keeps its promise', async () => {
	const {root, ledger, commit} = await open()
	try {
		const first = await commit(proposal(100))
		await recoverLedger({ledger, lookup: async () => ({found: false})})
		assert.equal(ledger.job(first.jobId).state, 'unresolved')
		assert.equal(ledger.snapshot().promises.length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queued job that still fits starts after the job ahead finishes', async () => {
	const {root, ledger, commit, started} = await open()
	try {
		const first = await commit(proposal(100))
		const queued = await commit(proposal(800))
		assert.equal(queued.verdict, 'queue')
		await ledger.confirm(first.jobId)
		await commit.advance()
		assert.equal(started.length, 2)
		assert.equal(ledger.snapshot().jobs.find((job) => job.id === queued.jobId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queued job that no longer fits is released so the next job can start', async () => {
	const {root, ledger, started} = await open()
	let free = 1000
	const shifting = createCommit({
		ledger,
		facts: () => facts(free),
		buffers: () => buffers,
		start: async (job) => {
			started.push(job.id)
		},
	})
	try {
		const first = await shifting(proposal(100))
		const stale = await shifting(proposal(700))
		const next = await shifting(proposal(50))
		assert.equal(stale.verdict, 'queue')
		assert.equal(next.verdict, 'queue')
		free = 200
		await ledger.confirm(first.jobId)
		await shifting.advance()
		assert.equal(started.includes(stale.jobId), false)
		assert.equal(ledger.job(stale.jobId).state, 'released')
		assert.equal(started.includes(next.jobId), true)
		assert.equal(ledger.job(next.jobId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a later step is checked again on current facts before it starts', async () => {
	const root = await mkdtemp(join(tmpdir(), 'resource-ledger-'))
	const ledger = createLedger({file: join(root, 'resource-ledger.json')})
	await ledger.load()
	let free = 1000
	const started = []
	const commit = createCommit({
		ledger,
		facts: () => facts(free),
		buffers: () => buffers,
		start: async (job) => {
			started.push(job.stepIndex)
		},
	})
	try {
		const result = await commit({
			steps: [
				{operation: 'guest.copy', machineId: 'server', claims: [{resource: 'disk', amount: 100}], releases: []},
				{operation: 'guest.write', machineId: 'server', claims: [{resource: 'disk', amount: 100}], releases: []},
			],
		})
		assert.equal(result.verdict, 'approve')
		assert.equal(ledger.snapshot().promises.length, 1)
		assert.equal(ledger.snapshot().promises[0].amount, 100)
		free = 150
		await commit.finishStep(result.jobId)
		const job = ledger.snapshot().jobs.find((row) => row.id === result.jobId)
		assert.notEqual(job.state, 'confirmed')
		assert.equal(job.stepIndex, 0)
		assert.deepEqual(started, [0])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a host that cannot answer leaves the job unresolved and keeps the promise', async () => {
	const {root, commit} = await open()
	try {
		const first = await commit(proposal(100))
		const again = createLedger({file: join(root, 'resource-ledger.json')})
		await recoverLedger({
			ledger: again,
			lookup: async () => ({found: false}),
		})
		const job = again.snapshot().jobs.find((row) => row.id === first.jobId)
		assert.equal(job.state, 'unresolved')
		assert.equal(again.snapshot().promises.length, 1)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
