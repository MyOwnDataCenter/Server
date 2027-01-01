import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createGate} from '../omarchyd/resource/gate.mjs'
import {createWorkClaims, moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {createLedger} from '../omarchyd/resource/ledger.mjs'

const buffers = {disk: {fixed: 1}, memory: {fixed: 1}}

function machine(id, free, pool) {
	return {id, state: 'current', resources: {disk: {capacity: 20_000, free, pool}, memory: {capacity: 10_000, free: 8_000}}}
}

async function gateFor(facts) {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-needed-'))
	await mkdir(root, {recursive: true})
	const ledger = createLedger({file: join(root, 'ledger.json')})
	await ledger.load()
	const gate = createGate({
		facts: {scan: async () => {}, snapshot: () => facts},
		ledger,
		commit: async (proposal) => {
			const verdict = evaluate(proposal, facts, ledger.snapshot(), buffers)
			if (verdict.verdict === 'reject') return {...verdict, jobId: null}
			const job = await ledger.recordApprove(proposal, verdict.factsRevision ?? 1)
			return {...verdict, jobId: job.id}
		},
		evaluateOnly: (proposal, ledgerSnap) => evaluate(proposal, facts, ledgerSnap ?? ledger.snapshot(), buffers),
	})
	return {gate, ledger, root}
}

test('a create that already fits does not claim scratch', async () => {
	const facts = {revision: 1, machines: {server: machine('server', 15_000, 'server-pool'), scratch: machine('scratch', 15_000, 'scratch-pool')}}
	const {gate, root} = await gateFor(facts)
	try {
		const plain = createWorkClaims({img: {sizeMb: 1}, diskSizeGb: 0, memoryGb: 0, cached: false, scratch: {kind: 'none'}, machineId: 'server'})
		plain.steps[0].claims = [{resource: 'disk', amount: 1000}]
		const scratch = createWorkClaims({img: {sizeMb: 1}, diskSizeGb: 0, memoryGb: 0, cached: false, scratch: {kind: 'server', pool: 'scratch-pool'}, destPool: 'server-pool', needed: true, machineId: 'server'})
		const verdict = await gate.preview({operation: 'vm.create', machineId: 'server', ...plain, scratchProposal: scratch})
		assert.equal(verdict.verdict, 'approve')
		assert.equal((verdict.steps ?? plain.steps).some((step) => step.machineId === 'scratch'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a create that does not fit uses scratch only when scratch can finish the step', async () => {
	const facts = {revision: 1, machines: {server: machine('server', 500, 'server-pool'), scratch: machine('scratch', 15_000, 'scratch-pool')}}
	const {gate, ledger, root} = await gateFor(facts)
	try {
		const plain = {steps: [{operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 2000}], releases: []}]}
		const scratch = {steps: [
			{operation: 'scratch.write', machineId: 'scratch', claims: [{resource: 'disk', amount: 1500}], releases: []},
			{operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 400}], releases: []},
			{operation: 'scratch.clear', machineId: 'scratch', claims: [], releases: [{resource: 'disk', amount: 1500}]},
		]}
		const verdict = await gate.preview({...plain, scratchProposal: scratch})
		assert.equal(verdict.verdict, 'approve')
		const jobId = await gate.hold({...plain, scratchProposal: scratch})
		const job = ledger.job(jobId)
		assert.equal(job.steps.some((step) => step.machineId === 'scratch'), true)
		assert.equal(gate.usesScratch(jobId), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a move that already fits leaves a saved scratch place unused', async () => {
	const facts = {revision: 1, machines: {server: machine('server', 15_000, 'a'), dest: machine('dest', 15_000, 'b'), scratch: machine('scratch', 15_000, 'c')}}
	const {gate, root} = await gateFor(facts)
	try {
		const plain = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest', scratch: {kind: 'none'}})
		const scratch = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest', scratch: {kind: 'server', pool: 'c'}, sourcePool: 'a', needed: true})
		const verdict = await gate.preview({operation: 'guest.move', machineId: 'dest', ...plain, scratchProposal: scratch})
		assert.equal(verdict.verdict, 'approve')
		const jobId = await gate.hold({operation: 'guest.move', machineId: 'dest', ...plain, scratchProposal: scratch})
		assert.equal(gate.usesScratch(jobId), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
