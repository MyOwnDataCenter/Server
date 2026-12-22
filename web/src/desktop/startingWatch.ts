export type StartingWatch = {id: string; listUpdatedAt: number}

export function nextStarting(
	watches: StartingWatch[],
	machines: {id: string; state: string}[] | undefined,
	listUpdatedAt: number,
): {keep: StartingWatch[]; open: string[]} {
	if (!machines) return {keep: watches, open: []}
	const keep: StartingWatch[] = []
	const open: string[] = []
	for (const watch of watches) {
		const machine = machines.find((m) => m.id === watch.id)
		if (!machine) continue
		if (machine.state === 'running') {
			open.push(watch.id)
			continue
		}
		const fresh = listUpdatedAt > watch.listUpdatedAt
		if (fresh && (machine.state === 'error' || machine.state === 'stopped')) continue
		keep.push(watch)
	}
	return {keep, open}
}
