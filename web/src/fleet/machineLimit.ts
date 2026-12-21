export function machinesOpenHash(ids: readonly string[]): string {
	if (ids.length < 2) return '#/machines'
	const params = new URLSearchParams()
	params.set('ids', ids.join(','))
	return `#/machines?${params.toString()}`
}

export function machineIdsFromHash(hash: string): string[] | null {
	const q = hash.indexOf('?')
	if (q < 0) return null
	const raw = new URLSearchParams(hash.slice(q + 1)).get('ids')
	if (!raw) return null
	const ids = raw.split(',').map((id) => id.trim()).filter((id) => id.length > 0)
	return ids.length > 1 ? ids : null
}

export function machinesInSet<T extends {id: string}>(members: readonly T[], ids: readonly string[] | null | undefined): T[] {
	if (!ids?.length) return [...members]
	const want = new Set(ids)
	return members.filter((member) => want.has(member.id))
}
