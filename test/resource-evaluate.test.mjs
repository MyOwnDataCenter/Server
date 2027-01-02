import assert from 'node:assert/strict'
import {test} from 'node:test'

import {evaluate} from '../omarchyd/resource/evaluate.mjs'

const buffers = {disk: {fixed: 100}, memory: {fixed: 50}}

function facts(freeDisk = 1000, state = 'current') {
	return {
		revision: 3,
		machines: {
			server: {
				id: 'server',
				state,
				resources: {
					disk: {capacity: 2000, free: freeDisk},
					memory: {capacity: 1000, free: 800},
				},
			},
		},
	}
}

function claim(amount, resource = 'disk') {
	return {operation: 'vm.create', machineId: 'server', claims: [{resource, amount}], releases: []}
}

test('approve when current free minus the buffer covers the claim', () => {
	const verdict = evaluate(claim(900), facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'approve')
})

test('reject when the claim is larger than free minus the buffer', () => {
	const verdict = evaluate(claim(901), facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /disk/)
})

test('disk uses the disk buffer and memory uses the memory buffer', () => {
	const disk = evaluate(claim(900, 'disk'), facts(1000), {promises: [], jobs: []}, buffers)
	const memory = evaluate(claim(750, 'memory'), facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(disk.verdict, 'approve')
	assert.equal(memory.verdict, 'approve')
	const memoryShort = evaluate(claim(751, 'memory'), facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(memoryShort.verdict, 'reject')
})

test('suspect facts reject a claim', () => {
	const verdict = evaluate(claim(10), facts(1000, 'suspect'), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /suspect/)
})

test('missing facts reject a claim', () => {
	const verdict = evaluate(claim(10), facts(1000, 'missing'), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /missing/)
})

test('a missing buffer uses 10 percent of capacity', () => {
	const verdict = evaluate(claim(801), facts(1000), {promises: [], jobs: []}, {})
	assert.equal(verdict.verdict, 'reject')
	const fits = evaluate(claim(800), facts(1000), {promises: [], jobs: []}, {})
	assert.equal(fits.verdict, 'approve')
})

test('a sequence is judged step by step, and a release is applied before the next step', () => {
	const proposal = {
		steps: [
			{operation: 'guest.clear', machineId: 'server', claims: [], releases: [{resource: 'disk', amount: 400}]},
			{operation: 'guest.move', machineId: 'server', claims: [{resource: 'disk', amount: 1200}], releases: []},
		],
	}
	const verdict = evaluate(proposal, facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'approve')
})

test('a sequence whose end state fits and whose earlier step does not is rejected, and the reason names that step', () => {
	const proposal = {
		steps: [
			{operation: 'scratch.write', machineId: 'server', claims: [{resource: 'disk', amount: 950}], releases: []},
			{operation: 'guest.clear', machineId: 'server', claims: [], releases: [{resource: 'disk', amount: 950}]},
		],
	}
	const verdict = evaluate(proposal, facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /scratch\.write|step 1/)
})

test('when a job is running, a request that will not fit the end state is rejected', () => {
	const ledger = {
		promises: [],
		jobs: [{
			id: 'job-1',
			state: 'running',
			stepIndex: 0,
			steps: [{operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 500}], releases: []}],
		}],
	}
	const verdict = evaluate(claim(500), facts(1000), ledger, buffers)
	assert.equal(verdict.verdict, 'reject')
})

test('when a job is running, a request that fits the end state is queued', () => {
	const ledger = {
		promises: [],
		jobs: [{
			id: 'job-1',
			state: 'running',
			stepIndex: 0,
			steps: [{operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 100}], releases: []}],
		}],
	}
	const verdict = evaluate(claim(100), facts(1000), ledger, buffers)
	assert.equal(verdict.verdict, 'queue')
	assert.match(verdict.reasons.join(' '), /proceed only after/)
})

test('a queued request names the unfinished step it would interfere with', () => {
	const ledger = {
		promises: [],
		jobs: [{
			id: 'job-1',
			state: 'running',
			stepIndex: 0,
			steps: [{operation: 'guest.clear', machineId: 'server', claims: [], releases: [{resource: 'disk', amount: 300}]}],
		}],
	}
	const verdict = evaluate(claim(1000), facts(1000), ledger, buffers)
	assert.equal(verdict.verdict, 'queue')
	assert.match(verdict.reasons.join(' '), /proceed only after/)
	assert.match(verdict.reasons.join(' '), /guest\.clear/)
})

test('a stale facts revision is rejected', () => {
	const verdict = evaluate({...claim(10), factsRevision: 1}, facts(1000), {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /revision|stale/)
})
