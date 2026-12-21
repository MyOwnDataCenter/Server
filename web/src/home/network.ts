
export const NETWORK_DAY = ['system.history', 'swarm.history'] as const

export type NetPoint = {
	t?: number
	at?: number
	netRx?: number | null
	netTx?: number | null
}

export type PortSample = {
	machineId: string
	name: string
	rx: number | null
	tx: number | null
	reportedMegabits?: number | null
	adminMegabits?: number | null
	points?: readonly NetPoint[] | null
}

export type LinkUtilization = {
	percent: number | null
	rate: number | null
	saturated: boolean
}

export type BusiestPort = {
	machineId: string
	name: string
	percent: number | null
	rate: number | null
	megabits: number | null
	saturated: boolean
	line: number[]
	times: (number | null)[]
}

function positiveInt(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null
	return value
}

function effectiveMegabits(reported: number | null | undefined, admin: number | null | undefined): number | null {
	if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) return reported
	return positiveInt(admin)
}

function directionRate(rx: number | null | undefined, tx: number | null | undefined): number | null {
	let best: number | null = null
	for (const value of [rx, tx]) {
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
		if (best == null || value > best) best = value
	}
	return best
}

export function linkUtilization({rx, tx, megabits}: {rx: number | null; tx: number | null; megabits: number | null}): LinkUtilization {
	const rate = directionRate(rx, tx)
	if (rate == null) return {percent: null, rate: null, saturated: false}
	if (typeof megabits !== 'number' || !Number.isFinite(megabits) || megabits <= 0) return {percent: null, rate, saturated: false}
	const capacity = (megabits * 1_000_000) / 8
	const percent = Math.round((1000 * rate) / capacity) / 10
	return {percent, rate, saturated: percent >= 90}
}

function portLine(points: readonly NetPoint[] | null | undefined, megabits: number | null): {line: number[]; times: (number | null)[]} {
	if (!Array.isArray(points)) return {line: [], times: []}
	const line: number[] = []
	const times: (number | null)[] = []
	for (const point of points) {
		const rate = directionRate(point?.netRx, point?.netTx)
		if (rate == null) continue
		const stamp = point?.t ?? point?.at
		const when = typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : null
		if (megabits != null && megabits > 0) {
			const used = linkUtilization({rx: rate, tx: 0, megabits})
			if (used.percent == null) continue
			line.push(used.percent)
			times.push(when)
		} else {
			line.push(rate)
			times.push(when)
		}
	}
	return {line, times}
}

function ranksAbove(a: BusiestPort, b: BusiestPort): boolean {
	const aKnown = a.percent != null
	const bKnown = b.percent != null
	if (aKnown !== bKnown) return aKnown
	if (aKnown && bKnown && a.percent !== b.percent) return (a.percent ?? 0) > (b.percent ?? 0)
	if (!aKnown && a.rate !== b.rate) return (a.rate ?? 0) > (b.rate ?? 0)
	if (a.name !== b.name) return a.name < b.name
	return a.machineId < b.machineId
}

export function busiestPort(ports: readonly PortSample[] | null | undefined): BusiestPort | null {
	if (!Array.isArray(ports)) return null
	let best: BusiestPort | null = null
	for (const port of ports) {
		if (!port || typeof port.machineId !== 'string' || typeof port.name !== 'string') continue
		const megabits = effectiveMegabits(port.reportedMegabits, port.adminMegabits)
		const used = linkUtilization({rx: port.rx, tx: port.tx, megabits})
		if (used.rate == null || used.rate <= 0) continue
		const traced = portLine(port.points, megabits)
		const row: BusiestPort = {
			machineId: port.machineId,
			name: port.name,
			percent: used.percent,
			rate: used.rate,
			megabits,
			saturated: used.saturated,
			line: traced.line,
			times: traced.times,
		}
		if (!best || ranksAbove(row, best)) best = row
	}
	return best
}

function trimTenths(value: number): string {
	const rounded = Math.round(value * 10) / 10
	return String(rounded)
}

function linkSize(megabits: number | null): string | null {
	if (typeof megabits !== 'number' || !Number.isFinite(megabits) || megabits <= 0) return null
	if (megabits >= 1000) return `${trimTenths(megabits / 1000)} Gbps`
	return `${trimTenths(megabits)} Mbps`
}

export function networkCaption(name: string, megabits: number | null): string {
	const size = linkSize(megabits)
	return size ? `${name} · ${size}` : name
}

export type NetworkReading = BusiestPort & {label: string; caption: string}

export function networkReading(ports: readonly PortSample[] | null | undefined): NetworkReading | null {
	const port = busiestPort(ports)
	if (!port || port.rate == null) return null
	const label = port.percent != null ? `${trimTenths(port.percent)}%` : `${port.rate} B/s`
	return {...port, label, caption: networkCaption(port.name, port.megabits)}
}
