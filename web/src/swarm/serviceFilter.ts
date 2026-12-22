
export type ServiceScope = 'user' | 'system' | 'container'
export type ServiceFilter = 'all' | 'user' | 'container' | 'running' | 'stopped' | 'failed' | 'dead'
export type ServiceSlot = 'all' | 'kind' | 'reach' | 'health'

export type ServiceFact = {
	scope: ServiceScope
	name: string
	active: string
	sub: string
}

const SLOTS: readonly ServiceSlot[] = ['all', 'kind', 'reach', 'health']

export function isFailedService(row: ServiceFact): boolean {
	return row.active === 'failed' || row.sub === 'failed'
}

export function isDeadService(row: ServiceFact): boolean {
	if (isFailedService(row)) return false
	return row.sub === 'dead' || (row.scope === 'container' && row.active === 'dead')
}

export function isRunningService(row: ServiceFact): boolean {
	if (row.scope === 'container') return row.active === 'running'
	return row.active === 'active' && (row.sub === 'running' || row.sub === 'listening')
}

export function isStoppedService(row: ServiceFact): boolean {
	if (isFailedService(row) || isRunningService(row)) return false
	if (row.scope === 'container') return row.active === 'exited' || row.active === 'stopped' || row.active === 'created' || row.active === 'dead'
	return row.active === 'inactive' || row.sub === 'dead' || row.sub === 'exited'
}

export function serviceFilterLabel(filter: ServiceFilter, slot: ServiceSlot): string {
	if (slot === 'kind') return filter === 'container' ? 'Containers' : 'User'
	if (slot === 'reach') return filter === 'stopped' ? 'Stopped' : 'Running'
	if (slot === 'health') return filter === 'dead' ? 'Dead' : 'Failed'
	return 'All'
}

export function serviceFilterSlot(filter: ServiceFilter): ServiceSlot {
	if (filter === 'user' || filter === 'container') return 'kind'
	if (filter === 'running' || filter === 'stopped') return 'reach'
	if (filter === 'failed' || filter === 'dead') return 'health'
	return 'all'
}

export function nextServiceFilter(current: ServiceFilter, slot: ServiceSlot): ServiceFilter {
	if (slot === 'all') return 'all'
	if (slot === 'kind') return current === 'user' ? 'container' : current === 'container' ? 'user' : 'user'
	if (slot === 'reach') return current === 'running' ? 'stopped' : current === 'stopped' ? 'running' : 'running'
	return current === 'failed' ? 'dead' : current === 'dead' ? 'failed' : 'failed'
}

export function serviceSlots(filter: ServiceFilter): {id: ServiceSlot; label: string; pressed: boolean}[] {
	const selected = serviceFilterSlot(filter)
	return SLOTS.map((id) => ({id, label: serviceFilterLabel(filter, id), pressed: id === selected}))
}

export function matchesServiceFilter(row: ServiceFact, filter: ServiceFilter): boolean {
	if (filter === 'all') return true
	if (filter === 'user') return row.scope === 'user'
	if (filter === 'container') return row.scope === 'container'
	if (filter === 'running') return isRunningService(row)
	if (filter === 'stopped') return isStoppedService(row)
	if (filter === 'failed') return isFailedService(row)
	return isDeadService(row)
}

export function visibleServices<T extends ServiceFact>(rows: readonly T[], filter: ServiceFilter, query: string): T[] {
	const q = query.trim().toLowerCase()
	return rows.filter((row) => matchesServiceFilter(row, filter) && (!q || row.name.toLowerCase().includes(q)))
}
