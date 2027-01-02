import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {evaluate} from '../omarchyd/resource/evaluate.mjs'
import {likeKindClaims} from '../omarchyd/resource/claims.mjs'
import {clearScratchAfterVerify, keepScratch} from '../omarchyd/resource/scratch-job.mjs'

const buffers = {disk: {fixed: 1}, memory: {fixed: 1}}

function machine(id, free, pool) {
	return {id, state: 'current', resources: {disk: {capacity: 2000, free, pool}, memory: {capacity: 1000, free: 800}}}
}

test('scratch on the same pool does not free the machine being cleared', () => {
	const facts = {revision: 1, machines: {server: machine('server', 100, 'disk-a'), other: machine('other', 100, 'disk-b'), scratch: machine('scratch', 5000, 'disk-a')}}
	const built = likeKindClaims({guestBytes: 400, firstHost: 'server', secondHost: 'other', pools: {server: 'disk-a', scratch: 'disk-a'}})
	assert.equal(built.refused, true)
	assert.match(built.reason, /same pool|scratch/i)
	assert.equal(facts.machines.scratch.resources.disk.pool, facts.machines.server.resources.disk.pool)
})

test('with no scratch, an exchange is refused unless both machines have the working space', () => {
	const tight = likeKindClaims({guestBytes: 400, firstHost: 'server', secondHost: 'other', scratch: false, free: {server: 100, other: 100}})
	assert.equal(tight.refused, true)
	const roomy = likeKindClaims({guestBytes: 400, firstHost: 'server', secondHost: 'other', scratch: false, free: {server: 900, other: 900}})
	assert.equal(roomy.refused, undefined)
	assert.equal(roomy.steps.length > 0, true)
	const saved = likeKindClaims({guestBytes: 400, firstHost: 'server', secondHost: 'other', scratch: true, free: {server: 900, other: 900}})
	assert.equal(saved.refused, undefined)
	assert.equal(saved.steps.some((step) => step.machineId === 'scratch'), false)
})

test('a same-server exchange fits when both working copies fit, even if the guests differ', () => {
	const built = likeKindClaims({guestBytes: 400, firstBytes: 100, secondBytes: 400, firstHost: 'server', secondHost: 'server', scratch: false, free: {server: 600}})
	assert.equal(built.refused, undefined)
	const claimed = built.steps.flatMap((step) => step.claims).reduce((sum, claim) => sum + claim.amount, 0)
	assert.equal(claimed, 500)
})

test('a scratch exchange claims every disk copy it keeps', () => {
	const built = likeKindClaims({guestBytes: 400, scratchBytes: 1000, firstHost: 'server', secondHost: 'server', scratch: true})
	const scratch = built.steps.find((step) => step.machineId === 'scratch' && step.operation === 'scratch.write')
	assert.equal(scratch.claims[0].amount, 1000)
	assert.equal(built.steps.find((step) => step.operation === 'guest.move').claims[0].amount, 400)
})

test('an exchange whose first scratch write does not fit is rejected, and the reason names that step', () => {
	const built = likeKindClaims({guestBytes: 400, firstHost: 'server', secondHost: 'other', scratch: true})
	const facts = {revision: 1, machines: {server: machine('server', 100, 'a'), other: machine('other', 100, 'b'), scratch: machine('scratch', 50, 'c')}}
	const verdict = evaluate(built, facts, {promises: [], jobs: []}, buffers)
	assert.equal(verdict.verdict, 'reject')
	assert.match(verdict.reasons.join(' '), /step 1/)
})

test('a failed exchange keeps scratch, and scratch is removed only after the final copy is verified', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-job-'))
	const dir = join(root, 'job')
	await mkdir(dir, {recursive: true})
	const file = join(dir, 'guest.img')
	try {
		await writeFile(file, 'guest')
		await keepScratch(dir)
		assert.equal(await readFile(file, 'utf8'), 'guest')
		await assert.rejects(clearScratchAfterVerify(dir, {verified: false}), /verified/)
		assert.equal(await readFile(file, 'utf8'), 'guest')
		await clearScratchAfterVerify(dir, {verified: true})
		await assert.rejects(readFile(file, 'utf8'), {code: 'ENOENT'})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
