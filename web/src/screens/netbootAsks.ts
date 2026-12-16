// Which computers' asks to start from the network should pop up (NetbootRequests.tsx).
export type Seen = {mac: string; arch: string; at: number}

/**
 * New asks only: network boot on, unknown computers not answered (who: 'chosen'), a computer this
 * server can start (not 'other'), asked again since this page first looked (baseline), and not
 * waved off for that ask. A computer waved off pops up again when it asks a minute or more later.
 */
export function newAsks({on, who, seen, baseline, dismissed}: {on: boolean; who: string; seen: readonly Seen[]; baseline: ReadonlyMap<string, number>; dismissed: ReadonlyMap<string, number>}): Seen[] {
	if (!on || who !== 'chosen') return []
	return seen.filter((x) => {
		if (x.arch === 'other') return false
		const before = baseline.get(x.mac)
		if (before !== undefined && x.at <= before) return false
		const off = dismissed.get(x.mac)
		if (off !== undefined && x.at - off < 60_000) return false
		return true
	})
}
