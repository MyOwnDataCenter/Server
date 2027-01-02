import {randomBytes} from 'node:crypto'

import {readJsonState, writeAtomic} from '../atomic.mjs'

const SECRET = /pass|secret|token|key|credential/i

function clean(value) {
	if (Array.isArray(value)) return value.map(clean)
	if (!value || typeof value !== 'object') return value
	const out = {}
	for (const [key, item] of Object.entries(value)) {
		if (SECRET.test(key)) continue
		out[key] = clean(item)
	}
	return out
}

function stepsOf(proposal) {
	if (Array.isArray(proposal?.steps) && proposal.steps.length) return clean(proposal.steps)
	return [clean({
		operation: proposal?.operation,
		machineId: proposal?.machineId,
		claims: proposal?.claims ?? [],
		releases: proposal?.releases ?? [],
	})]
}

export function createLedger({file}) {
	let state = {promises: [], jobs: []}

	async function save() {
		await writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
	}

	async function load() {
		const read = await readJsonState(file, {label: 'resource ledger'})
		if (read.status === 'ok' && read.value && typeof read.value === 'object') {
			state = {
				promises: Array.isArray(read.value.promises) ? read.value.promises : [],
				jobs: Array.isArray(read.value.jobs) ? read.value.jobs : [],
			}
		}
		return snapshot()
	}

	function snapshot() {
		return structuredClone(state)
	}

	function job(id) {
		return state.jobs.find((row) => row.id === id) ?? null
	}

	async function recordApprove(proposal, factsRevision) {
		const steps = stepsOf(proposal)
		const id = randomBytes(8).toString('hex')
		const row = {
			id,
			proposal: clean({...proposal, steps}),
			steps,
			factsRevision,
			state: 'running',
			stepIndex: 0,
			machineId: steps[0]?.machineId ?? proposal.machineId ?? null,
		}
		state.jobs.push(row)
		for (const claim of steps[0]?.claims ?? []) {
			state.promises.push({jobId: id, machineId: steps[0].machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
		return structuredClone(row)
	}

	async function recordQueue(proposal, factsRevision) {
		const steps = stepsOf(proposal)
		const order = state.jobs.reduce((max, row) => Math.max(max, Number(row.queueOrder) || 0), 0) + 1
		const row = {
			id: randomBytes(8).toString('hex'),
			proposal: clean({...proposal, steps}),
			steps,
			factsRevision,
			state: 'queued',
			stepIndex: 0,
			queueOrder: order,
			machineId: steps[0]?.machineId ?? proposal.machineId ?? null,
		}
		state.jobs.push(row)
		await save()
		return structuredClone(row)
	}

	async function confirm(id) {
		const row = job(id)
		if (!row) return null
		row.state = 'confirmed'
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		await save()
		return structuredClone(row)
	}

	async function release(id) {
		const row = job(id)
		if (!row) return null
		row.state = 'released'
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		await save()
		return structuredClone(row)
	}

	async function markUnresolved(id) {
		const row = job(id)
		if (!row) return null
		row.state = 'unresolved'
		await save()
		return structuredClone(row)
	}

	async function advanceStep(id) {
		const row = job(id)
		if (!row) return null
		state.promises = state.promises.filter((promise) => promise.jobId !== id)
		row.stepIndex = (Number(row.stepIndex) || 0) + 1
		row.state = 'running'
		const step = row.steps?.[row.stepIndex]
		for (const claim of step?.claims ?? []) {
			state.promises.push({jobId: id, machineId: step.machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
		return structuredClone(row)
	}

	async function markRunning(id) {
		const row = job(id)
		if (!row) return null
		row.state = 'running'
		const step = row.steps?.[row.stepIndex] ?? row.steps?.[0]
		for (const claim of step?.claims ?? []) {
			state.promises.push({jobId: id, machineId: step.machineId, resource: claim.resource, amount: claim.amount})
		}
		await save()
		return structuredClone(row)
	}

	function running() {
		return state.jobs.find((row) => row.state === 'running' || row.state === 'unresolved') ?? null
	}

	function nextQueued() {
		return state.jobs.filter((row) => row.state === 'queued').sort((a, b) => a.queueOrder - b.queueOrder)[0] ?? null
	}

	return {load, snapshot, recordApprove, recordQueue, confirm, release, markUnresolved, markRunning, advanceStep, running, nextQueued, job}
}
