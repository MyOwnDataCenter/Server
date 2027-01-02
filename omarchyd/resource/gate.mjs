import {RpcError} from '../rpc.mjs'

export function createGate({facts, ledger, commit, evaluateOnly}) {
	const resumes = new Map()
	const waiters = new Map()

	function proposalOf(input) {
		if (input.missing) {
			throw new RpcError('PRECONDITION_FAILED', `${input.missing} size is missing`)
		}
		if (input.steps) return {steps: input.steps.map((step) => ({machineId: input.machineId, releases: [], claims: [], ...step}))}
		return {
			operation: input.operation,
			machineId: input.machineId,
			claims: input.claims ?? [],
			releases: input.releases ?? [],
		}
	}

	async function scanProposal(input) {
		const proposal = proposalOf(input)
		const ids = [...new Set((proposal.steps ?? [proposal]).map((step) => step.machineId || input.machineId || 'server'))]
		for (const id of ids) await facts.scan(id)
		return proposal
	}

	function proposalUsesScratch(proposal) {
		return (proposal?.steps ?? [proposal]).some((step) => step?.machineId === 'scratch')
	}

	async function choose(input) {
		const plainInput = {...input}
		delete plainInput.scratchProposal
		const plain = await scanProposal(plainInput)
		if (!input?.scratchProposal) {
			return {proposal: plain, verdict: evaluateOnly(plain), useScratch: proposalUsesScratch(plain)}
		}
		const first = evaluateOnly(plain)
		if (first.verdict !== 'reject') return {proposal: plain, verdict: first, useScratch: false}
		const scratch = await scanProposal(input.scratchProposal)
		const second = evaluateOnly(scratch)
		if (second.verdict !== 'reject') return {proposal: scratch, verdict: second, useScratch: true}
		return {proposal: plain, verdict: first, useScratch: false}
	}

	function usesScratch(jobId) {
		const job = ledger.job(jobId)
		return proposalUsesScratch(job)
	}

	function advanceLedger() {
		const snap = ledger.snapshot()
		return {
			promises: snap.promises,
			jobs: snap.jobs.filter((job) => job.state === 'running' || job.state === 'unresolved'),
		}
	}

	async function preview(input) {
		const chosen = await choose(input)
		return {...chosen.verdict, steps: chosen.proposal.steps ?? [chosen.proposal], usesScratch: chosen.useScratch}
	}

	async function hold(input, resume) {
		const chosen = await choose(input)
		const proposal = chosen.proposal
		const result = await commit(proposal)
		if (result.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', result.reasons.join(' '))
		if (result.verdict === 'queue') {
			if (resume) resumes.set(result.jobId, resume)
			await new Promise((resolve, reject) => {
				waiters.set(result.jobId, {resolve, reject})
			})
			return result.jobId
		}
		return result.jobId
	}

	async function perform(input, resume) {
		const chosen = await choose(input)
		const proposal = chosen.proposal
		const result = await commit(proposal)
		if (result.verdict === 'reject') throw new RpcError('PRECONDITION_FAILED', result.reasons.join(' '))
		if (result.verdict === 'approve') {
			try {
				return await resume()
			} finally {
				await finish(result.jobId)
			}
		}
		return new Promise((resolve, reject) => {
			resumes.set(result.jobId, async () => {
				try {
					resolve(await resume())
				} catch (error) {
					reject(error)
				}
			})
		})
	}

	async function finish(jobId) {
		if (!jobId) return
		await ledger.confirm(jobId)
		await drain()
	}

	async function drain() {
		if (ledger.running()) return
		const next = ledger.nextQueued()
		if (!next) return
		await facts.scanAll()
		const verdict = evaluateOnly(next.proposal, advanceLedger())
		const waiter = waiters.get(next.id)
		if (verdict.verdict !== 'approve') {
			await ledger.release(next.id)
			if (waiter) {
				waiters.delete(next.id)
				resumes.delete(next.id)
				waiter.reject(new RpcError('PRECONDITION_FAILED', verdict.reasons.join(' ')))
			} else {
				resumes.delete(next.id)
			}
			await drain()
			return
		}
		await ledger.markRunning(next.id)
		waiters.delete(next.id)
		const resume = resumes.get(next.id)
		resumes.delete(next.id)
		if (waiter) {
			waiter.resolve()
			return
		}
		if (!resume) {
			await ledger.release(next.id)
			await drain()
			return
		}
		try {
			await resume()
			await ledger.confirm(next.id)
		} catch {
			await ledger.markUnresolved(next.id)
			return
		}
		await drain()
	}

	return {preview, hold, perform, finish, drain, usesScratch}
}
