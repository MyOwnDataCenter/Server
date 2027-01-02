import assert from 'node:assert/strict'
import {test} from 'node:test'

import {chooseSequence} from '../omarchyd/resource/sequence.mjs'
import {moveWorkClaims} from '../omarchyd/resource/claims.mjs'
import {evaluate} from '../omarchyd/resource/evaluate.mjs'

const buffers = {disk: {fixed: 1}, memory: {fixed: 1}}

function machine(id, free, pool) {
	return {id, state: 'current', resources: {disk: {capacity: 20_000, free, pool}, memory: {capacity: 10_000, free: 8_000}}}
}

test('a multi-resource move is judged as one ordered list, and scratch is used only on the step that needs it', async () => {
	const facts = {
		revision: 1,
		machines: {
			server: machine('server', 500, 'a'),
			dest: machine('dest', 15_000, 'b'),
			other: machine('other', 15_000, 'c'),
			scratch: machine('scratch', 15_000, 'd'),
		},
	}
	const moves = [
		{
			plainSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest'}).steps,
			scratchSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest', scratch: {kind: 'server', pool: 'd'}, sourcePool: 'a', needed: true}).steps,
		},
		{
			plainSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'other', destId: 'dest'}).steps,
			scratchSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'other', destId: 'dest', scratch: {kind: 'server', pool: 'd'}, sourcePool: 'c', needed: true}).steps,
		},
	]
	const chosen = await chooseSequence({
		moves,
		scratchDefined: true,
		preview: async (proposal) => evaluate(proposal, facts, {promises: [], jobs: []}, buffers),
	})
	assert.equal(chosen.verdict.verdict, 'approve')
	assert.equal(chosen.flags[0], true)
	assert.equal(chosen.flags[1], false)
	assert.equal(chosen.proposal.steps.some((step) => step.machineId === 'scratch'), true)
	assert.equal(chosen.proposal.steps.filter((step) => step.operation === 'guest.move.write' && step.machineId === 'dest').length, 2)
})

test('a multi-resource move that already fits leaves scratch unused', async () => {
	const facts = {
		revision: 1,
		machines: {
			server: machine('server', 15_000, 'a'),
			dest: machine('dest', 15_000, 'b'),
			scratch: machine('scratch', 15_000, 'd'),
		},
	}
	const moves = [{
		plainSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest'}).steps,
		scratchSteps: moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'dest', scratch: {kind: 'server', pool: 'd'}, sourcePool: 'a', needed: true}).steps,
	}]
	const chosen = await chooseSequence({
		moves,
		scratchDefined: true,
		preview: async (proposal) => evaluate(proposal, facts, {promises: [], jobs: []}, buffers),
	})
	assert.equal(chosen.verdict.verdict, 'approve')
	assert.equal(chosen.flags[0], false)
	assert.equal(chosen.proposal.steps.some((step) => step.machineId === 'scratch'), false)
})
