import {evaluate} from './evaluate.mjs'

export function createCommit({ledger, facts, buffers, start}) {
	let chain = Promise.resolve()
	function locked(fn) {
		const run = chain.then(fn, fn)
		chain = run.then(() => {}, () => {})
		return run
	}

	async function commit(proposal) {
		return locked(() => commitNow(proposal))
	}

	async function commitNow(proposal) {
		const snap = typeof facts === 'function' ? await facts() : facts
		const buf = typeof buffers === 'function' ? await buffers() : buffers
		const verdict = evaluate(proposal, snap, ledger.snapshot(), buf)
		if (verdict.verdict === 'reject') return {...verdict, jobId: null}
		if (verdict.verdict === 'queue') {
			const job = await ledger.recordQueue(proposal, verdict.factsRevision)
			return {...verdict, jobId: job.id}
		}
		const job = await ledger.recordApprove(proposal, verdict.factsRevision)
		if (start) await start(job)
		return {...verdict, jobId: job.id}
	}

	async function advance() {
		return locked(() => advanceNow())
	}

	async function advanceNow() {
		if (ledger.running()) return null
		const next = ledger.nextQueued()
		if (!next) return null
		const snap = typeof facts === 'function' ? await facts() : facts
		const buf = typeof buffers === 'function' ? await buffers() : buffers
		const held = ledger.snapshot()
		const verdict = evaluate(next.proposal, snap, {
			promises: held.promises,
			jobs: held.jobs.filter((job) => job.state === 'running' || job.state === 'unresolved'),
		}, buf)
		if (verdict.verdict !== 'approve') {
			await ledger.release(next.id)
			return advanceNow()
		}
		if (ledger.running()) return null
		const job = await ledger.markRunning(next.id)
		if (start) await start(job)
		return {verdict: 'approve', jobId: job.id}
	}

	async function finishStep(jobId) {
		const row = ledger.job(jobId)
		if (!row || row.state !== 'running') return null
		const nextIndex = (Number(row.stepIndex) || 0) + 1
		if (nextIndex >= (row.steps?.length || 1)) {
			await ledger.confirm(jobId)
			return {verdict: 'approve', jobId, done: true}
		}
		const snap = typeof facts === 'function' ? await facts() : facts
		const buf = typeof buffers === 'function' ? await buffers() : buffers
		const held = ledger.snapshot()
		const verdict = evaluate(
			{steps: row.steps.slice(nextIndex)},
			snap,
			{promises: held.promises.filter((promise) => promise.jobId !== jobId), jobs: []},
			buf,
		)
		if (verdict.verdict !== 'approve') return {...verdict, jobId, done: false}
		const job = await ledger.advanceStep(jobId)
		if (start) await start(job)
		return {verdict: 'approve', jobId, done: false}
	}

	commit.advance = advance
	commit.finishStep = finishStep
	return commit
}
