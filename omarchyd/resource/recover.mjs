export async function recoverLedger({ledger, lookup}) {
	await ledger.load()
	const snap = ledger.snapshot()
	for (const job of snap.jobs) {
		if (job.state !== 'running' && job.state !== 'committed') continue
		let answer = null
		try {
			answer = lookup ? await lookup(job.id, job) : null
		} catch {
			answer = null
		}
		if (!answer || answer.found !== true) await ledger.markUnresolved(job.id)
	}
	return ledger.snapshot()
}
