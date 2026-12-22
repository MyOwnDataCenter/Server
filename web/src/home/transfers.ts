import type {TransferJob} from '../transfers/TransferJobs'

export function transferWidget(jobs: readonly TransferJob[]): {count: number; failed: number; hide: boolean; caption: string | null} {
	let count = 0
	let failed = 0
	for (const job of jobs) {
		if (job.state === 'queued' || job.state === 'running') count += 1
		else if (job.state === 'failed') failed += 1
	}
	return {
		count,
		failed,
		hide: count === 0 && failed === 0,
		caption: failed > 0 ? `${failed} failed` : null,
	}
}
