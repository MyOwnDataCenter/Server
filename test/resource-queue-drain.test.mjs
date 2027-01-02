import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createCommit} from '../omarchyd/resource/commit.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createGate} from '../omarchyd/resource/gate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'

const buffers = {disk: {fixed: 100}, memory: {fixed: 50}}

function facts(freeDisk) {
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

function proposal(amount) {
	return {
		operation: 'vm.create',
		machineId: 'server',
		claims: [{resource: 'disk', amount}],
		releases: [],
	}
}

test('drain releases a queued job that no longer fits and starts the next one', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-drain-'))
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	let free = 1000
	const commit = createCommit({
		ledger,
		facts: () => facts(free),
		buffers: () => buffers,
	})
	const gate = createGate({
		facts: {scan: async () => {}, scanAll: async () => {}, snapshot: () => facts(free)},
		ledger,
		commit,
		evaluateOnly: (next, ledgerSnap) => evaluate(next, facts(free), ledgerSnap ?? ledger.snapshot(), buffers),
	})
	try {
		const first = await gate.hold(proposal(100))
		const stale = gate.hold(proposal(700))
		const next = gate.hold(proposal(50))
		const queued = () => ledger.snapshot().jobs.filter((job) => job.state === 'queued').length
		const started = Date.now()
		while (queued() < 2 && Date.now() - started < 1000) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		assert.equal(queued(), 2)
		free = 200
		const staleResult = stale.then(() => 'started', (error) => error)
		const nextResult = next.then((id) => id, (error) => error)
		await gate.finish(first)
		assert.equal((await staleResult) instanceof Error, true)
		const nextId = await Promise.race([
			nextResult,
			new Promise((_, reject) => setTimeout(() => reject(new Error('next job stayed blocked')), 200)),
		])
		assert.equal(nextId instanceof Error, false)
		assert.equal(ledger.snapshot().jobs.find((job) => job.id !== first && job.id !== nextId)?.state, 'released')
		assert.equal(ledger.job(nextId).state, 'running')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
