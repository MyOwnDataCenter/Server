export type BackupComputerKind = 'computer' | 'guest' | 'container'
export type BackupComputerFilter = 'all' | BackupComputerKind | 'online' | 'offline'

export type BackupComputerRow = {
	name: string
	online: boolean
	guestOf?: string
	containerOf?: string
}

const FILTERS = new Set<BackupComputerFilter>(['all', 'computer', 'guest', 'container', 'online', 'offline'])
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
