export type Seen = {mac: string; arch: string; at: number}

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
