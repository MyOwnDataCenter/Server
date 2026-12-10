// The same pace table the server keeps in omarchyd/poll-pace.mjs. The screen
// reads the server's copy once it has loaded. These numbers are the fallback
// and the check that the two copies still match.

export type Level = 'normal' | 'low' | 'ultra'
export type When = 'fixed' | 'above' | 'below'
export type PaceOverride = {level: Level; when: When}
export type BrowserKey = 'stats' | 'swarm' | 'machines' | 'machinesBusy' | 'alerts' | 'machineStats' | 'charts' | 'details' | 'detailsBusy' | 'container'

export type PaceSnapshot = {
	level: Level
	damaged: boolean
	overrides: Record<string, PaceOverride>
	listLevel: Level
	browser: Record<Level, Record<BrowserKey, number>>
}

export const LEVELS: Level[] = ['normal', 'low', 'ultra']
export const WHENS: When[] = ['fixed', 'above', 'below']
export const RANK: Record<Level, number> = {normal: 3, low: 2, ultra: 1}
export const LEVEL_NAME: Record<Level, string> = {normal: 'Normal', low: 'Low frequency', ultra: 'Ultra low frequency'}

export const HARDWARE_MS = {
	normal: {cpu: 1_000, memory: 1_000, gpu: 1_000, temp: 5_000, battery: 5_000, disk: 30_000, uptime: 60_000, breakdown: 15_000, cpuPower: 2_000},
	low: {cpu: 5_000, memory: 5_000, gpu: 5_000, temp: 15_000, battery: 15_000, disk: 120_000, uptime: 300_000, breakdown: 60_000, cpuPower: 10_000},
	ultra: {cpu: 30_000, memory: 30_000, gpu: 30_000, temp: 60_000, battery: 60_000, disk: 600_000, uptime: 900_000, breakdown: 300_000, cpuPower: 60_000},
}

export const CONNECTOR_S = {
	normal: {cpu: 1, memory: 1, gpu: 1, net: 2, temp: 5, battery: 5, disk: 30, uptime: 60, package: 5},
	low: {cpu: 5, memory: 5, gpu: 5, net: 10, temp: 15, battery: 15, disk: 120, uptime: 300, package: 15},
	ultra: {cpu: 30, memory: 30, gpu: 30, net: 30, temp: 60, battery: 60, disk: 600, uptime: 900, package: 60},
}
export const REPORT_S: Record<Level, number> = {normal: 3, low: 15, ultra: 60}

export const VM_MS = {
	normal: {sample: 1_000, series: 10_000},
	low: {sample: 10_000, series: 30_000},
	ultra: {sample: 60_000, series: 60_000},
}

export const WATCH_MS: Record<Level, number> = {normal: 2_000, low: 15_000, ultra: 60_000}
export const CONTAINER_MS: Record<Level, number> = {normal: 4_000, low: 15_000, ultra: 60_000}

export const BROWSER_MS: Record<Level, Record<BrowserKey, number>> = {
	normal: {stats: 3_000, swarm: 3_000, machines: 8_000, machinesBusy: 2_000, alerts: 10_000, machineStats: 3_000, charts: 10_000, details: 5_000, detailsBusy: 5_000, container: 5_000},
	low: {stats: 15_000, swarm: 15_000, machines: 30_000, machinesBusy: 2_000, alerts: 30_000, machineStats: 15_000, charts: 30_000, details: 15_000, detailsBusy: 5_000, container: 15_000},
	ultra: {stats: 60_000, swarm: 25_000, machines: 120_000, machinesBusy: 2_000, alerts: 120_000, machineStats: 60_000, charts: 60_000, details: 60_000, detailsBusy: 5_000, container: 60_000},
}

export const NORMAL_BROWSER = BROWSER_MS.normal

const CONTAINER_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export function knownLevel(level: string | null | undefined, fallback: Level = 'ultra'): Level {
	return LEVELS.includes(level as Level) ? (level as Level) : fallback
}

export function resolvePace(systemLevel: string | null | undefined, override: {level?: string; when?: string} | null | undefined): Level {
	const system = knownLevel(systemLevel, 'ultra')
	if (!override) return system
	if (!LEVELS.includes(override.level as Level) || !WHENS.includes(override.when as When)) return system
	const level = override.level as Level
	if (override.when === 'fixed') return level
	if (override.when === 'above') return RANK[level] > RANK[system] ? level : system
	if (override.when === 'below') return RANK[level] < RANK[system] ? level : system
	return system
}

export function pointFresh(serverLevel: string, machineLevel: string): number {
	const server = knownLevel(serverLevel, 'ultra')
	const machine = knownLevel(machineLevel, 'ultra')
	return Math.max(30_000, HARDWARE_MS[server].breakdown + VM_MS[machine].sample)
}

export function freshMs(level: string): number {
	return pointFresh(level, level)
}

export function containerPaceId(name: string | null | undefined, hostId?: string | null): string {
	const n = String(name ?? '')
	if (!CONTAINER_NAME.test(n)) return ''
	const host = !hostId || hostId === 'server' ? '' : String(hostId)
	if (host && !/^[0-9a-f]{12}$/.test(host)) return ''
	return host ? `c:${host}:${n}` : `c:${n}`
}

export function paceIdShape(id: string): '' | 'server' | 'vm' | 'agent' | 'container' {
	if (id === 'server') return 'server'
	if (/^[0-9a-f]{8}$/.test(id)) return 'vm'
	if (/^[0-9a-f]{12}$/.test(id)) return 'agent'
	if (!id.startsWith('c:')) return ''
	const rest = id.slice(2)
	if (CONTAINER_NAME.test(rest)) return 'container'
	return /^[0-9a-f]{12}:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(rest) ? 'container' : ''
}

export function browserMs(snap: PaceSnapshot | null | undefined, level: Level, key: BrowserKey): number {
	const fromServer = snap?.browser?.[level]?.[key]
	if (typeof fromServer === 'number' && fromServer > 0) return fromServer
	return BROWSER_MS[level]?.[key] ?? NORMAL_BROWSER[key]
}

// The fastest pace among these machines. An empty list is the system pace.
// A slower fixed rule does not get pulled back up to the system pace.
export function fastestEffective(snap: PaceSnapshot, ids: string[]): Level {
	let best: Level | null = null
	for (const id of ids) {
		const next = resolvePace(snap.level, snap.overrides[id] ?? null)
		if (!best || RANK[next] > RANK[best]) best = next
	}
	return best ?? snap.level
}

export const DAMAGED_SENTENCE = 'The saved rate could not be read. Checking stays at Ultra low frequency until you choose again.'

export function paceSentence(input: {
	system: Level
	override: PaceOverride | null
	effective: Level
	shared: Level | null
	sharedNoun: 'virtual machines' | 'system containers' | null
}): string {
	const name = LEVEL_NAME[input.effective]
	const systemName = LEVEL_NAME[input.system]
	let line: string
	if (!input.override) line = `This machine follows the system: ${systemName}.`
	else if (input.override.when === 'fixed') line = `This machine is fixed at ${name}.`
	else if (input.override.when === 'above') {
		line = RANK[input.override.level] > RANK[input.system] ? `This machine is checked more often: ${name}.` : `More often is waiting, because the system is already ${systemName}.`
	} else if (input.override.when === 'below') {
		line = RANK[input.override.level] < RANK[input.system] ? `This machine is checked less often: ${name}.` : `Less often is waiting, because the system is already ${systemName}.`
	} else line = `This machine follows the system: ${systemName}.`
	if (input.shared && input.sharedNoun && RANK[input.shared] > RANK[input.effective]) {
		const sharedName = LEVEL_NAME[input.shared]
		if (input.sharedNoun === 'virtual machines') line += ` The computer that hosts it still checks its virtual machines at ${sharedName}.`
		else line += ` This computer still checks its system containers at ${sharedName}.`
	}
	return line
}
