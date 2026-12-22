export function imageNameFor(machineName: string, taken: readonly string[]): string {
	const base = machineName.replace(/[^\p{L}\p{N} ._'()+&-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim() || 'Machine'
	const used = new Set(taken.map((t) => t.toLowerCase()))
	if (!used.has(base.toLowerCase())) return base
	for (let n = 2; ; n++) {
		const name = `${base.slice(0, 40 - String(n).length - 1).trim()} ${n}`
		if (!used.has(name.toLowerCase())) return name
	}
}
