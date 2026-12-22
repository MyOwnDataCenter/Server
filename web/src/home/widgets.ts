
export const DASHBOARD_WIDGETS = [
	{id: 'cpu', name: 'CPU'},
	{id: 'memory', name: 'Memory'},
	{id: 'storage', name: 'Storage'},
	{id: 'network', name: 'Network'},
	{id: 'gpu', name: 'GPU'},
	{id: 'battery', name: 'Battery'},
	{id: 'power', name: 'Power'},
	{id: 'machines', name: 'Machines'},
	{id: 'vms', name: 'Virtual machines'},
	{id: 'containers', name: 'Containers'},
	{id: 'apps', name: 'Apps'},
	{id: 'people', name: 'People'},
	{id: 'requests', name: 'Requests'},
	{id: 'transfers', name: 'Transfers'},
	{id: 'map', name: 'Map'},
] as const

export type DashboardWidgetId = (typeof DASHBOARD_WIDGETS)[number]['id']

export type DashboardWidgets = {on: string[]; off: string[]} | null

export const DASHBOARD_DEFAULT_ON: ReadonlySet<DashboardWidgetId> = new Set(['cpu', 'memory', 'storage', 'gpu', 'battery', 'power', 'machines', 'vms', 'containers', 'apps'])

const WIDGET_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/

export function cleanDashboardWidgets(value: unknown): DashboardWidgets {
	if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
	const body = value as {on?: unknown; off?: unknown}
	const on = cleanIds(body.on)
	const off = cleanIds(body.off).filter((id) => !on.includes(id))
	if (!on.length && !off.length) return null
	return {on, off}
}

function cleanIds(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	const out: string[] = []
	for (const id of value) {
		if (typeof id !== 'string' || !WIDGET_ID.test(id) || out.includes(id)) continue
		out.push(id)
		if (out.length >= 40) break
	}
	return out
}

export function dashboardShown(id: DashboardWidgetId, picks: DashboardWidgets): boolean {
	if (picks?.on.includes(id)) return true
	if (picks?.off.includes(id)) return false
	return DASHBOARD_DEFAULT_ON.has(id)
}

export function toggleDashboardWidget(picks: DashboardWidgets, id: DashboardWidgetId, on: boolean): DashboardWidgets {
	const prev = picks ?? {on: [], off: []}
	const nextOn = prev.on.filter((item) => item !== id)
	const nextOff = prev.off.filter((item) => item !== id)
	if (on !== DASHBOARD_DEFAULT_ON.has(id)) {
		if (on) nextOn.push(id)
		else nextOff.push(id)
	}
	if (!nextOn.length && !nextOff.length) return null
	return {on: nextOn, off: nextOff}
}
