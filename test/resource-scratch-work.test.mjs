import assert from 'node:assert/strict'
import {test} from 'node:test'

import {createWorkClaims, moveWorkClaims, scratchWorkDir} from '../omarchyd/resource/claims.mjs'

test('scratch claims the working copy only when that step needs it', () => {
	const unused = createWorkClaims({
		img: {sizeMb: 2},
		diskSizeGb: 10,
		memoryGb: 1,
		cached: false,
		scratch: {kind: 'server', pool: 'scratch-pool'},
		destPool: 'server-pool',
		needed: false,
	})
	assert.equal(unused.steps.some((step) => step.machineId === 'scratch'), false)
	assert.equal(unused.steps.some((step) => step.machineId === 'server' && step.claims.some((claim) => claim.amount === 10 * 1024 ** 3)), true)

	const needed = createWorkClaims({
		img: {sizeMb: 2},
		diskSizeGb: 10,
		memoryGb: 1,
		cached: false,
		scratch: {kind: 'server', pool: 'scratch-pool'},
		destPool: 'server-pool',
		needed: true,
	})
	assert.equal(needed.steps.some((step) => step.machineId === 'scratch' && step.claims.some((claim) => claim.resource === 'disk' && claim.amount > 0)), true)
	assert.equal(needed.steps.some((step) => step.machineId === 'server' && step.claims.some((claim) => claim.amount === 10 * 1024 ** 3)), true)

	const plain = createWorkClaims({img: {sizeMb: 2}, diskSizeGb: 10, memoryGb: 1, cached: false, scratch: {kind: 'none'}, needed: true})
	assert.equal(plain.steps.some((step) => step.machineId === 'scratch'), false)

	const movedUnused = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'other', scratch: {kind: 'nas', pool: 'nas-pool'}, sourcePool: 'server-pool', needed: false})
	assert.equal(movedUnused.steps.some((step) => step.machineId === 'scratch'), false)
	const moved = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'other', scratch: {kind: 'nas', pool: 'nas-pool'}, sourcePool: 'server-pool', needed: true})
	assert.equal(moved.steps.some((step) => step.machineId === 'scratch'), true)
	const plainMove = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'other', scratch: {kind: 'none'}, needed: true})
	assert.equal(plainMove.steps.some((step) => step.machineId === 'scratch'), false)
	const joined = moveWorkClaims({guestBytes: 1000, sourceId: 'server', destId: 'other', scratch: {kind: 'joined', pool: 'joined-pool'}, sourcePool: 'server-pool', needed: true, copies: 2})
	assert.equal(joined.steps.find((step) => step.operation === 'scratch.write').claims[0].amount, 2000)
	assert.equal(joined.steps.find((step) => step.operation === 'guest.move.write').claims[0].amount, 1000)
	assert.equal(scratchWorkDir({kind: 'server', path: '/scratch'}), '/scratch')
	assert.equal(scratchWorkDir({kind: 'none'}), null)

	const sameSize = createWorkClaims({
		img: {sizeMb: 10 * 1024},
		diskSizeGb: 10,
		memoryGb: 1,
		cached: false,
		scratch: {kind: 'server', pool: 'scratch-pool'},
		destPool: 'server-pool',
		needed: true,
	})
	assert.equal(sameSize.steps.some((step) => step.machineId === 'server' && step.claims.some((claim) => claim.amount === 10 * 1024 ** 3)), true)

	const iso = createWorkClaims({
		img: {sizeMb: 800},
		diskSizeGb: 40,
		memoryGb: 1,
		cached: false,
		kind: 'iso',
		scratch: {kind: 'server', pool: 'scratch-pool'},
		destPool: 'server-pool',
		needed: true,
	})
	const isoBytes = 800 * 1024 ** 2
	assert.equal(iso.steps.some((step) => step.machineId === 'scratch' && step.claims.some((claim) => claim.amount === isoBytes)), true)
	const cloud = createWorkClaims({
		img: {sizeMb: 2},
		diskSizeGb: 10,
		memoryGb: 1,
		cached: false,
		kind: 'cloud',
		scratch: {kind: 'server', pool: 'scratch-pool'},
		destPool: 'server-pool',
		needed: true,
	})
	assert.equal(cloud.steps.find((step) => step.operation === 'scratch.write').claims[0].amount, 2 * 1024 ** 2 + 10 * 1024 ** 3)
	assert.equal(iso.steps.some((step) => step.machineId === 'server' && step.claims.some((claim) => claim.amount === isoBytes)), true)
})
