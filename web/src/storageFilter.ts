
export type StorageFilter = 'all' | 'drives' | 'pools' | 'unmounted' | 'mounted' | 'unhealthy' | 'healthy'
export type StorageSlot = 'all' | 'kind' | 'mount' | 'health'
export type StorageRowKind = 'drive' | 'pool' | 'import'

export type StorageFact = {
	kind: StorageRowKind
	name: string
	mounted: boolean
	unhealthy: boolean
}

const SLOTS: readonly StorageSlot[] = ['all', 'kind', 'mount', 'health']

export function poolUnhealthy(pool: {mounted: boolean; errors: number; health?: string; scrub: {errors: string} | null}): boolean {
	return !pool.mounted || pool.errors > 0 || (pool.scrub?.errors ?? '') !== '' || (pool.health !== undefined && pool.health !== 'ONLINE')
}

export function storageFilterLabel(filter: StorageFilter, slot: StorageSlot): string {
	if (slot === 'kind') return filter === 'pools' ? 'Pools' : 'Drives'
	if (slot === 'mount') return filter === 'mounted' ? 'Mounted' : 'Unmounted'
	if (slot === 'health') return filter === 'healthy' ? 'Healthy' : 'Unhealthy'
	return 'All'
}

export function storageFilterSlot(filter: StorageFilter): StorageSlot {
	if (filter === 'drives' || filter === 'pools') return 'kind'
	if (filter === 'unmounted' || filter === 'mounted') return 'mount'
	if (filter === 'unhealthy' || filter === 'healthy') return 'health'
	return 'all'
}

export function nextStorageFilter(current: StorageFilter, slot: StorageSlot): StorageFilter {
	if (slot === 'all') return 'all'
	if (slot === 'kind') return current === 'drives' ? 'pools' : current === 'pools' ? 'drives' : 'drives'
	if (slot === 'mount') return current === 'unmounted' ? 'mounted' : current === 'mounted' ? 'unmounted' : 'unmounted'
	return current === 'unhealthy' ? 'healthy' : current === 'healthy' ? 'unhealthy' : 'unhealthy'
}

export function storageSlots(filter: StorageFilter): {id: StorageSlot; label: string; pressed: boolean}[] {
	const selected = storageFilterSlot(filter)
	return SLOTS.map((id) => ({id, label: storageFilterLabel(filter, id), pressed: id === selected}))
}

export function matchesStorageFilter(row: StorageFact, filter: StorageFilter): boolean {
	if (filter === 'all') return true
	if (filter === 'drives') return row.kind === 'drive'
	if (filter === 'pools') return row.kind === 'pool' || row.kind === 'import'
	if (filter === 'mounted') return row.mounted
	if (filter === 'unmounted') return !row.mounted
	if (filter === 'unhealthy') return row.unhealthy
	return !row.unhealthy
}

export function visibleStorage<T extends StorageFact>(rows: readonly T[], filter: StorageFilter, query: string): T[] {
	const q = query.trim().toLowerCase()
	return rows.filter((row) => matchesStorageFilter(row, filter) && (!q || row.name.toLowerCase().includes(q)))
}
