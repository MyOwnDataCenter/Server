import {RpcError} from '../rpc.mjs'
import {chooseSequence} from './sequence.mjs'

export function createMoveSequence({machines, containers, resource}) {
	async function plansOf(input) {
		const moves = Array.isArray(input?.moves) ? input.moves : []
		if (!moves.length) throw new RpcError('BAD_REQUEST', 'Name at least one move.')
		const plans = []
		for (const move of moves) {
			if (move?.kind === 'container') plans.push(await containers.movePlan(move))
			else plans.push(await machines.movePlan(move))
		}
		return plans
	}

	async function chosenOf(input) {
		const plans = await plansOf(input)
		const place = resource.scratch.get()
		const chosen = await chooseSequence({
			moves: plans,
			scratchDefined: Boolean(place && place.kind && place.kind !== 'none'),
			preview: (proposal) => resource.evaluate(proposal),
		})
		return {plans, chosen}
	}

	async function preview(input = {}) {
		const {chosen} = await chosenOf(input)
		return {...chosen.verdict, steps: chosen.proposal.steps, flags: chosen.flags}
	}

	async function run(input = {}, ctx) {
		const {plans, chosen} = await chosenOf(input)
		if (chosen.verdict.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', chosen.verdict.reasons.join(' '))
		const jobId = await resource.gate.hold(chosen.proposal)
		const done = []
		try {
			for (let index = 0; index < plans.length; index++) {
				const plan = plans[index]
				const stepCount = (chosen.flags[index] ? plan.scratchSteps : plan.plainSteps).length
				const waitCtx = {auth: ctx?.auth}
				if (plan.kind === 'container') {
					await containers.procedures['containers.move'].run({
						name: plan.name,
						hostId: plan.hostId,
						toHostId: plan.toHostId,
						mode: plan.mode,
						resourceResume: true,
						resourceSequence: true,
						useScratch: chosen.flags[index],
					}, waitCtx)
				} else {
					await machines.procedures['machines.move'].run({
						id: plan.id,
						hostId: plan.hostId,
						mode: plan.mode,
						resourceResume: true,
						resourceSequence: true,
						useScratch: chosen.flags[index],
					}, waitCtx)
				}
				done.push(plan)
				for (let step = 0; step < stepCount; step++) {
					const advanced = await resource.commit.finishStep(jobId)
					if (advanced && advanced.verdict && advanced.verdict !== 'approve' && advanced.done !== true) {
						throw new RpcError('PRECONDITION_FAILED', (advanced.reasons ?? ['The next move step no longer fits.']).join(' '))
					}
					if (advanced?.done) break
				}
			}
			return {ok: true, moves: done.length}
		} finally {
			await resource.gate.finish(jobId).catch(() => {})
		}
	}

	return {preview, run}
}
