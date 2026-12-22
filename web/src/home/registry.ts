
import {fleetDayLine, type DayPoint, type DaySample, type FleetDayLine} from '../fleet/dayLine.ts'
import {linkUtilization, networkReading, type PortSample} from './network.ts'
import {peopleReading, type SignInSession} from './people.ts'
import {performanceReading, type PerformanceDial} from './performance.ts'
import {namedPlaces, stackPlaces, unplacedCount, type Place, type PlacePin} from './places.ts'
import {requestsInLastHour} from './requests.ts'
import {transferWidget} from './transfers.ts'
import {dashboardShown, type DashboardWidgetId, type DashboardWidgets} from './widgets.ts'

export type HomeSection = 'performance' | 'activity' | 'places'

export const WIDGET_SECTIONS: Record<DashboardWidgetId, HomeSection> = {
	cpu: 'performance',
	memory: 'performance',
	storage: 'performance',
	network: 'performance',
	gpu: 'performance',
	battery: 'performance',
	power: 'performance',
	machines: 'activity',
	vms: 'activity',
	containers: 'activity',
	apps: 'activity',
	people: 'activity',
	requests: 'activity',
	transfers: 'activity',
	map: 'places',
}

export function shownReading<T>(id: DashboardWidgetId, picks: DashboardWidgets, reading: T | null): T | null {
	if (!dashboardShown(id, picks) || reading == null) return null
	return reading
}

export function performanceWidget(id: PerformanceDial, caption: string | null, present = true) {
	return performanceReading(id, caption, present)
}

export function networkWidget(ports: readonly PortSample[] | null | undefined) {
	return networkReading(ports)
}

export type NetworkListRank = {value: number | null; group: number}

export function networkListRank({rx, tx, megabits}: {rx: number | null; tx: number | null; megabits: number | null}): NetworkListRank {
	const used = linkUtilization({rx, tx, megabits})
	if (used.percent != null) return {value: used.percent, group: 0}
	if (used.rate != null && used.rate > 0) return {value: used.rate, group: 1}
	return {value: null, group: 2}
}

export function memoryCaption(busiest: string | null, swap: {name: string; used: number} | null): string | null {
	if (busiest && swap) return swap.name === busiest ? `${busiest} · swapping` : `${busiest} · ${swap.name} swapping`
	if (swap) return `${swap.name} swapping`
	return busiest
}

export function machinesCount(computers: readonly {online: boolean}[] | null | undefined): string | null {
	if (!computers?.length) return null
	const online = computers.filter((computer) => computer.online).length
	return `${online}/${computers.length}`
}

export function graphicsWatts(groups: readonly (readonly {power?: number | null}[] | null | undefined)[]): number | null {
	let sum = 0
	let any = false
	for (const group of groups) {
		for (const gpu of group ?? []) {
			const watts = gpu?.power
			if (watts == null || !Number.isFinite(watts) || watts < 0) continue
			sum += watts
			any = true
		}
	}
	if (!any) return null
	return Math.round(sum * 10) / 10
}

export function wattsText(watts: number): string {
	const rounded = Math.round(watts * 10) / 10
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

export function addWatts(values: readonly (number | null | undefined)[]): number | null {
	let sum = 0
	let any = false
	for (const watts of values) {
		if (watts == null || !Number.isFinite(watts) || watts < 0) continue
		sum += watts
		any = true
	}
	if (!any) return null
	return Math.round(sum * 10) / 10
}

export function powerCaption(gpu: number | null, processor: number | null): string | null {
	const cards = gpu != null
	const cpu = processor != null
	if (cards && cpu) return 'Processor and graphics cards'
	if (cpu) return 'Processor'
	if (cards) return 'Graphics cards'
	return null
}

export function appsWidget(apps: readonly {name?: string; state?: string; error?: string | null}[] | null): {value: string; caption: string | null} | null {
	if (!apps?.length) return null
	const running = apps.filter((app) => app.state === 'running' && !app.error).length
	const failed = apps.filter((app) => !!app.error || app.state === 'unknown')
	const names = failed.map((app) => app.name).filter((name): name is string => !!name)
	return {value: `${running}/${apps.length}`, caption: names.length ? names.join(', ') : null}
}

export function peopleWidget(sessions: readonly SignInSession[] | null | undefined) {
	return peopleReading(sessions)
}

export function requestsWidget(events: {appId: string; appName: string; at: number}[] | null, now = Date.now()): {value: string; caption: string | null} | null {
	if (events == null) return null
	const row = requestsInLastHour(events, now)
	if (row.count === 0) return null
	return {value: String(row.count), caption: row.busiest}
}

export function transfersReading(jobs: Parameters<typeof transferWidget>[0] | null): {value: string; caption: string | null} | null {
	if (jobs == null) return null
	const row = transferWidget(jobs)
	if (row.hide) return null
	return {value: String(row.count), caption: row.caption}
}

export function mapWidget(machineIds: readonly string[], places: readonly Place[] | null): {pins: PlacePin[]; caption: string | null} | null {
	if (places == null) return null
	const mine = new Set(machineIds)
	const known = places.filter((place) => mine.has(place.machineId))
	const pins = [...stackPlaces(known), ...namedPlaces(known)]
	const missing = unplacedCount(machineIds, places)
	if (!pins.length && missing === 0) return null
	const caption = missing <= 0 ? null : missing === 1 ? '1 machine has no place' : `${missing} machines have no place`
	return {pins, caption}
}

export type DayMachine = {
	id: string
	name: string
	cores: number
	online: boolean
	guest?: boolean
	kind?: string
	memTotal?: number | null
	diskTotal?: number | null
	points: DayPoint[]
}

function daySample(machine: DayMachine): DaySample {
	const guest = machine.guest === true || machine.kind === 'guest' || machine.kind === 'container'
	return {
		id: machine.id,
		name: machine.name,
		cores: machine.cores,
		online: machine.online,
		guest,
		kind: machine.kind,
		memTotal: machine.memTotal ?? null,
		diskTotal: machine.diskTotal ?? null,
		points: machine.points,
	}
}

export function performanceLines(machines: readonly DayMachine[]): FleetDayLine {
	return fleetDayLine(machines.map(daySample))
}
