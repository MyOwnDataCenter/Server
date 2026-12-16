// Counts for the closed transfer list, and which finished rows can be deleted.

export function transferCounts(jobs: readonly {state: string; progress?: {done: number; total: number}}[]) {
	let progress = 0
	let failed = 0
	for (const job of jobs) {
		const incomplete = job.state === 'done' && (job.progress?.total ?? 0) > 0 && (job.progress?.done ?? 0) < (job.progress?.total ?? 0)
		if (job.state === 'running' || job.state === 'queued' || job.state === 'paused') progress += 1
		else if (job.state === 'failed' || incomplete) failed += 1
	}
	return {progress, failed, all: jobs.length}
}

export function canClearTransfer(job: {state: string}) {
	return job.state === 'done' || job.state === 'failed' || job.state === 'cancelled'
}

/** A download is ready only when packing finished and every item did. A missing or failed zip is not. */
export function downloadReady(job: {kind: string; state: string; items?: readonly {state: string}[] | null}) {
	if (job.kind !== 'download' || job.state !== 'done') return false
	const items = job.items ?? []
	return items.length > 0 && items.every((item) => item.state === 'done')
}

/** Whole percent from bytes or items already finished. Unknown until a total exists. */
export function transferPercent(done: number, total: number): number | null {
	if (!(total > 0) || !Number.isFinite(done) || done < 0) return null
	return Math.min(100, Math.round((Math.min(done, total) / total) * 100))
}
