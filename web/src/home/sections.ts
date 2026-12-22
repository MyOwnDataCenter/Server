
export const DASHBOARD_SECTIONS = [
	{id: 'widgets', name: 'Widgets'},
	{id: 'now', name: 'Performance now'},
	{id: 'over-time', name: 'Performance over time'},
	{id: 'activity', name: 'Activity'},
	{id: 'places', name: 'Places'},
	{id: 'pins', name: 'Pins'},
] as const

const LEGACY_SECTIONS = ['performance', 'activity', 'places'] as const

export type DashboardSectionId = (typeof DASHBOARD_SECTIONS)[number]['id']

const DEFAULT_ORDER: readonly DashboardSectionId[] = DASHBOARD_SECTIONS.map((section) => section.id)

export function isDashboardSection(id: string): id is DashboardSectionId {
	return (DEFAULT_ORDER as readonly string[]).includes(id)
}

export function sectionOrder(saved: readonly string[] | null | undefined): DashboardSectionId[] {
	const cleaned = cleanDashboardSections(saved)
	return cleaned ? [...cleaned] : [...DEFAULT_ORDER]
}

export function cleanDashboardSections(value: unknown): DashboardSectionId[] | null {
	const order = readOrder(value)
	if (!order) return null
	return sameOrder(order) ? null : order
}

function readOrder(value: unknown): DashboardSectionId[] | null {
	if (!Array.isArray(value)) return null
	const ids: string[] = []
	for (const id of value) {
		if (typeof id !== 'string' || ids.includes(id)) return null
		ids.push(id)
	}
	if (ids.length === DEFAULT_ORDER.length && ids.every((id) => isDashboardSection(id))) return ids as DashboardSectionId[]
	if (ids.length === DEFAULT_ORDER.length - 1 && !ids.includes('widgets') && ids.every((id) => isDashboardSection(id))) return ['widgets', ...(ids as DashboardSectionId[])]
	if (ids.length !== LEGACY_SECTIONS.length || !ids.every((id) => (LEGACY_SECTIONS as readonly string[]).includes(id))) return null
	const order: DashboardSectionId[] = ['widgets']
	for (const id of ids) {
		if (id === 'performance') order.push('now', 'over-time')
		else order.push(id as DashboardSectionId)
	}
	order.push('pins')
	return order
}

function sameOrder(list: readonly DashboardSectionId[]): boolean {
	return list.length === DEFAULT_ORDER.length && list.every((id, i) => id === DEFAULT_ORDER[i])
}

function stored(list: readonly DashboardSectionId[]): DashboardSectionId[] | null {
	return sameOrder(list) ? null : [...list]
}

function rearrange(list: readonly DashboardSectionId[], from: number, to: number): DashboardSectionId[] | null {
	if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return stored(list)
	const next = [...list]
	const [item] = next.splice(from, 1)
	next.splice(to, 0, item)
	return stored(next)
}

export function moveDashboardSection(saved: readonly string[] | null | undefined, id: DashboardSectionId, by: -1 | 1): DashboardSectionId[] | null {
	const list = sectionOrder(saved)
	const from = list.indexOf(id)
	return rearrange(list, from, from + by)
}

export function placeDashboardSection(saved: readonly string[] | null | undefined, id: DashboardSectionId, overId: DashboardSectionId): DashboardSectionId[] | null {
	const list = sectionOrder(saved)
	return rearrange(list, list.indexOf(id), list.indexOf(overId))
}

export function moveDashboardSectionTo(saved: readonly string[] | null | undefined, id: DashboardSectionId, index: number): DashboardSectionId[] | null {
	const list = sectionOrder(saved)
	const to = Math.max(0, Math.min(list.length - 1, index))
	return rearrange(list, list.indexOf(id), to)
}
