// Counts and ordering for the transfer list, and which finished rows can be deleted.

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

const LIVE = new Set(['running', 'queued'])
const HELD = new Set(['paused', 'failed'])

type ArrangedTransfer = {
	at: number
	state: string
	kind: string
	saved?: boolean
	progress: {done: number; total: number}
	items?: readonly {state: string}[] | null
}

function transferGap(job: ArrangedTransfer) {
	return job.state === 'done' && job.progress.total > 0 && job.progress.done < job.progress.total
}

function unsavedReadyDownload(job: ArrangedTransfer) {
	return downloadReady(job) && job.saved !== true
}

/** Live and paused rows stay. Finished rows keep the newest eight, plus a ready download that has not been saved. */
export function arrangeTransfers<T extends ArrangedTransfer>(jobs: readonly T[]): T[] {
	const newer = (a: T, b: T) => b.at - a.at
	const live = jobs.filter((job) => LIVE.has(job.state)).sort(newer)
	const held = jobs.filter((job) => HELD.has(job.state) || transferGap(job)).sort(newer)
	const finished = jobs.filter((job) => !LIVE.has(job.state) && !HELD.has(job.state) && !transferGap(job)).sort(newer)
	const ordinary = new Set(finished.filter((job) => !unsavedReadyDownload(job)).slice(0, 8))
	const rest = finished.filter((job) => unsavedReadyDownload(job) || ordinary.has(job))
	return [...live, ...held, ...rest]
}

/** Whole percent from bytes or items already finished. Unknown until a total exists. */
export function transferPercent(done: number, total: number): number | null {
	if (!(total > 0) || !Number.isFinite(done) || done < 0) return null
	return Math.min(100, Math.round((Math.min(done, total) / total) * 100))
}

/** Bytes per second as B/s, kB/s, or MB/s. Hidden until a rate exists. */
export function transferRate(bytesPerSec: number | null | undefined): string | null {
	if (bytesPerSec == null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null
	if (bytesPerSec >= 1e6) return `${(bytesPerSec / 1e6).toFixed(1)} MB/s`
	if (bytesPerSec >= 1e3) return `${(bytesPerSec / 1e3).toFixed(1)} kB/s`
	return `${Math.round(bytesPerSec)} B/s`
}

/** Live transfers add their rates. Finished rows do not. */
export function transferRateSum(jobs: readonly {state: string; progress?: {rate?: number | null}}[]): number {
	let sum = 0
	for (const job of jobs) {
		if (job.state !== 'running' && job.state !== 'queued') continue
		const rate = Number(job.progress?.rate)
		if (Number.isFinite(rate) && rate > 0) sum += rate
	}
	return sum
}
