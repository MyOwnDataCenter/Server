export type BackupComputerKind = 'computer' | 'guest' | 'container'
export type BackupComputerFilter = 'all' | BackupComputerKind | 'online' | 'offline'
export type BackupComputerSlot = 'all' | 'kind' | 'reach'

export type BackupComputerRow = {
	name: string
	online: boolean
	guestOf?: string
	containerOf?: string
}

const FILTERS = new Set<BackupComputerFilter>(['all', 'computer', 'guest', 'container', 'online', 'offline'])
const KIND_CYCLE: BackupComputerKind[] = ['computer', 'guest', 'container']
const KIND_LABEL: Record<BackupComputerKind, string> = {
	computer: 'Computer',
	guest: 'Virtual machine',
	container: 'Container',
}
const SLOTS: readonly BackupComputerSlot[] = ['all', 'kind', 'reach']
const GUEST_OF = /^[a-f0-9]{8}$/
const CONTAINER_OF = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export function backupComputerKind(row: BackupComputerRow): BackupComputerKind {
	if (typeof row.guestOf === 'string' && GUEST_OF.test(row.guestOf)) return 'guest'
	if (typeof row.containerOf === 'string' && CONTAINER_OF.test(row.containerOf)) return 'container'
	return 'computer'
}

export function backupComputerFilter(value: string): BackupComputerFilter {
	return FILTERS.has(value as BackupComputerFilter) ? (value as BackupComputerFilter) : 'all'
}

export function backupComputerListed(row: BackupComputerRow, filter: BackupComputerFilter, query: string): boolean {
	const needle = query.trim().toLowerCase()
	if (needle && !row.name.toLowerCase().includes(needle)) return false
	if (filter === 'all') return true
	if (filter === 'online') return row.online
	if (filter === 'offline') return !row.online
	return backupComputerKind(row) === filter
}

export function backupComputerShown(shown: number, total: number): string | null {
	if (shown === total) return null
	return `${shown} of ${total} shown`
}

export function backupComputerFilterLabel(filter: BackupComputerFilter, slot: BackupComputerSlot): string {
	if (slot === 'kind') return KIND_LABEL[filter === 'guest' || filter === 'container' ? filter : 'computer']
	if (slot === 'reach') return filter === 'offline' ? 'Offline' : 'Online'
	return 'All'
}

export function backupComputerFilterSlot(filter: BackupComputerFilter): BackupComputerSlot {
	if (filter === 'computer' || filter === 'guest' || filter === 'container') return 'kind'
	if (filter === 'online' || filter === 'offline') return 'reach'
	return 'all'
}

export function nextBackupComputerFilter(current: BackupComputerFilter, slot: BackupComputerSlot): BackupComputerFilter {
	if (slot === 'all') return 'all'
	if (slot === 'kind') {
		if (current === 'computer' || current === 'guest' || current === 'container') {
			return KIND_CYCLE[(KIND_CYCLE.indexOf(current) + 1) % KIND_CYCLE.length]
		}
		return 'computer'
	}
	return current === 'online' ? 'offline' : current === 'offline' ? 'online' : 'online'
}

export function backupComputerSlots(filter: BackupComputerFilter): {id: BackupComputerSlot; label: string; pressed: boolean}[] {
	const selected = backupComputerFilterSlot(filter)
	return SLOTS.map((id) => ({id, label: backupComputerFilterLabel(filter, id), pressed: id === selected}))
}
