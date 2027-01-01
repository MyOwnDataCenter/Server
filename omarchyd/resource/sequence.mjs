export async function chooseSequence({moves, scratchDefined, preview}) {
	const flags = moves.map(() => false)
	const proposalOf = () => ({
		steps: moves.flatMap((move, index) => (flags[index] ? move.scratchSteps : move.plainSteps) ?? []),
	})
	let proposal = proposalOf()
	let verdict = await preview(proposal)
	if (!scratchDefined) return {proposal, flags, verdict}
	for (let attempt = 0; attempt < moves.length && verdict.verdict === 'reject'; attempt++) {
		const match = /step (\d+)/.exec((verdict.reasons ?? []).join(' '))
		const stepIndex = match ? Number(match[1]) - 1 : 0
		let cursor = 0
		let moveIndex = 0
		for (let i = 0; i < moves.length; i++) {
			const len = ((flags[i] ? moves[i].scratchSteps : moves[i].plainSteps) ?? []).length
			if (stepIndex < cursor + len) {
				moveIndex = i
				break
			}
			cursor += len
			moveIndex = i
		}
		if (flags[moveIndex] || !moves[moveIndex]?.scratchSteps?.length) break
		flags[moveIndex] = true
		proposal = proposalOf()
		verdict = await preview(proposal)
	}
	return {proposal, flags, verdict}
}
