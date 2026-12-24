
export const FEATURE_ORDER = ['summary', 'vms', 'containers', 'kubernetes', 'apps', 'files', 'clips', 'storage', 'devices', 'network', 'snapshots', 'backups', 'config', 'options', 'hardware', 'cloudinit', 'monitor', 'history', 'manage'] as const

export type FeatureId = (typeof FEATURE_ORDER)[number]

export type MachineKind = 'server' | 'computer' | 'vm' | 'container'

export type FeatureSpec = {id: FeatureId; label: string; icon: string; color: string}

export type MachineCaps = {
	files: boolean
	apps: boolean
	storage: boolean
	network: boolean
	devices: boolean
	clips: boolean
	snapshots: boolean
	backups: boolean
	vms: boolean
	containers: boolean
	kubernetes: boolean
	config: boolean
	manage: boolean
	hardware: boolean
	cloudinit: boolean
	monitor: boolean
	history: boolean
}

// stopping: a virtual machine was asked to shut down and hasn't yet; Stop can still turn it off now.
export type MachinePowerState = 'running' | 'stopped' | 'paused' | 'hibernated' | 'stopping' | 'busy'

export type PowerActionId = 'start' | 'resume' | 'shutdown' | 'restart' | 'pause' | 'stop' | 'suspend' | 'hibernate' | 'keepOn'

type PowerSpec = {label: string; icon: string; color: string}

function feature(id: FeatureId, label: string, icon: string, color: string): FeatureSpec {
	return {id, label, icon, color}
}

export const FEATURES: Record<FeatureId, FeatureSpec> = {
	summary: feature('summary', 'Summary', 'activity', 'var(--accent)'),
	vms: feature('vms', 'Virtual machines', 'machine', 'var(--teal)'),
	containers: feature('containers', 'Containers', 'category', 'var(--accent)'),
	kubernetes: feature('kubernetes', 'Kubernetes', 'server', 'var(--blue)'),
	apps: feature('apps', 'Apps', 'store', 'var(--accent)'),
	files: feature('files', 'Files', 'folder', 'var(--blue)'),
	clips: feature('clips', 'Clip book', 'clipboard', 'var(--teal)'),
	storage: feature('storage', 'Storage', 'disk', 'var(--teal)'),
	devices: feature('devices', 'Devices', 'usb', 'var(--peach)'),
	network: feature('network', 'Network', 'networking', 'var(--blue)'),
	snapshots: feature('snapshots', 'Snapshots', 'history', 'var(--yellow)'),
	backups: feature('backups', 'Backups', 'save', 'var(--green)'),
	config: feature('config', 'Config', 'file-text', 'var(--mauve)'),
	options: feature('options', 'Options', 'settings', 'var(--fg)'),
	hardware: feature('hardware', 'Hardware', 'cpu', 'var(--accent)'),
	cloudinit: feature('cloudinit', 'Cloud-Init', 'key', 'var(--accent)'),
	monitor: feature('monitor', 'Monitor', 'logs', 'var(--green)'),
	history: feature('history', 'Task history', 'list', 'var(--blue)'),
	manage: feature('manage', 'Manage', 'settings', 'var(--mauve)'),
}

export const POWER: Record<PowerActionId, PowerSpec> = {
	start: {label: 'Start', icon: 'play', color: 'var(--green)'},
	resume: {label: 'Resume', icon: 'play', color: 'var(--green)'},
	shutdown: {label: 'Shut down', icon: 'power', color: 'var(--red)'},
	restart: {label: 'Restart', icon: 'restart', color: 'var(--blue)'},
	pause: {label: 'Pause', icon: 'pulse', color: 'var(--yellow)'},
	stop: {label: 'Stop', icon: 'stop', color: 'var(--red)'},
	suspend: {label: 'Suspend', icon: 'power', color: 'var(--orange, #f59e0b)'},
	hibernate: {label: 'Hibernate', icon: 'download', color: 'var(--teal)'},
	keepOn: {label: 'Keep it on', icon: 'play', color: 'var(--green)'},
}

const CONTAINER_BLOCK: ReadonlySet<FeatureId> = new Set(['apps', 'storage', 'devices'])

export function cleanMachineTabs(value: unknown): FeatureId[] | null {
	if (!Array.isArray(value) || value.length !== FEATURE_ORDER.length) return null
	const ids: string[] = []
	for (const id of value) {
		if (typeof id !== 'string' || ids.includes(id) || !(FEATURE_ORDER as readonly string[]).includes(id)) return null
		ids.push(id)
	}
	const order = ids as FeatureId[]
	return order.every((id, i) => id === FEATURE_ORDER[i]) ? null : order
}

export function tabOrder(saved: readonly string[] | null | undefined): FeatureId[] {
	return cleanMachineTabs(saved) ?? [...FEATURE_ORDER]
}

function shows(kind: MachineKind, caps: MachineCaps, id: FeatureId): boolean {
	if (id === 'summary') return true
	if (id === 'options') return kind === 'vm' || kind === 'container'
	if (id === 'kubernetes') return kind === 'server' && caps.kubernetes
	if (id === 'hardware' || id === 'cloudinit' || id === 'monitor' || id === 'history') return kind === 'vm' && caps[id]
	if (id === 'vms' || id === 'containers') return (kind === 'server' || kind === 'computer') && caps[id]
	if (kind === 'container' && CONTAINER_BLOCK.has(id)) return false
	return caps[id]
}

export function featuresFor(kind: MachineKind, caps: MachineCaps, order?: readonly string[] | null): FeatureId[] {
	return tabOrder(order).filter((id) => shows(kind, caps, id))
}

export function chosenSection(tabs: readonly FeatureId[], picked: FeatureId | null | undefined): FeatureId {
	if (picked && tabs.includes(picked)) return picked
	return tabs[0] ?? 'summary'
}

export function latchedSection(tabs: readonly FeatureId[], picked: FeatureId | null | undefined, held: FeatureId | null): FeatureId {
	if (picked && tabs.includes(picked)) return picked
	if (held && tabs.includes(held)) return held
	return tabs[0] ?? 'summary'
}

export function powerFor(kind: MachineKind, state: MachinePowerState, caps: MachineCaps): PowerActionId[] {
	if (state === 'busy') return []
	if (state === 'stopping') return kind === 'vm' ? ['stop', 'keepOn'] : []
	if (kind === 'server') return state === 'running' ? ['restart', 'shutdown'] : []
	if (kind === 'computer') return state === 'running' && caps.manage ? ['suspend', 'restart', 'shutdown'] : []
	if (kind === 'vm') {
		if (state === 'running') return ['shutdown', 'restart', 'pause', 'stop', 'hibernate']
		if (state === 'stopped') return ['start']
		if (state === 'paused') return ['resume', 'stop']
		if (state === 'hibernated') return ['resume']
		return []
	}
	if (state === 'running') return ['shutdown', 'restart', 'pause', 'stop']
	if (state === 'stopped') return ['start']
	if (state === 'paused') return ['resume', 'stop']
	return []
}
