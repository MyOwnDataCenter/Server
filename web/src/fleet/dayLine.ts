// Fleet totals for the last day. Processor is weighted by cores.
// A guest or system container is already inside its host, so it is left out.
// Memory and storage are summed the same way as fleetRings.

import {fleetRings, type FleetSample} from './aggregate.ts'

export type DayPoint = {
	t?: number
	at?: number
	cpu?: number | null
	memPct?: number | null
	diskPct?: number | null
	netRx?: number | null
	netTx?: number | null
	gpuPct?: number | null
	power?: number | null
	memUsed?: number | null
	memTotal?: number | null
	diskUsed?: number | null
	diskTotal?: number | null
}

export type DaySample = {
	id: string
	name: string
	cores: number
	online: boolean
	/** True when this machine's processor is already inside its host. */
	guest?: boolean
	kind?: string
	memTotal?: number | null
	diskTotal?: number | null
	points: DayPoint[]
}

export type FleetDayLine = {
	cpu: number[]
	memory: number[]
	storage: number[]
	gpu: number[]
	cpuAt: number[]
	memoryAt: number[]
	storageAt: number[]
	gpuAt: number[]
	busiest: {cpu: string | null; memory: string | null; storage: string | null; gpu: string | null}
}

export type PowerPoint = {t: number; watts: number}

type Parts = {used: number; total: number}

// A stored percent has no byte size. Machines in that state share one weight.
const UNTOTALED = 100

type Held = {cpu: number | null; mem: Parts | null; disk: Parts | null; gpu: number | null}

function finite(n: unknown): n is number {
	return typeof n === 'number' && Number.isFinite(n)
}

function timeOf(point: DayPoint): number | null {
	const t = point.t ?? point.at
	return finite(t) ? t : null
}

/** A guest or system container is not added on top of the computer that runs it. */
function insideHost(sample: DaySample): boolean {
	return sample.guest === true || sample.kind === 'guest' || sample.kind === 'container'
}

function weighted(pct: number, total: number): Parts {
	return {used: (pct / 100) * total, total}
}

function memoryParts(sample: DaySample, point: DayPoint): Parts | null {
	if (finite(point.memUsed) && finite(point.memTotal) && point.memTotal > 0) return {used: point.memUsed, total: point.memTotal}
	if (!finite(point.memPct)) return null
	const total = finite(point.memTotal) && point.memTotal > 0 ? point.memTotal : finite(sample.memTotal) && sample.memTotal > 0 ? sample.memTotal : UNTOTALED
	return weighted(point.memPct, total)
}

function diskParts(sample: DaySample, point: DayPoint): Parts | null {
	if (finite(point.diskUsed) && finite(point.diskTotal) && point.diskTotal > 0) return {used: point.diskUsed, total: point.diskTotal}
	if (!finite(point.diskPct)) return null
	const total = finite(point.diskTotal) && point.diskTotal > 0 ? point.diskTotal : finite(sample.diskTotal) && sample.diskTotal > 0 ? sample.diskTotal : UNTOTALED
	return weighted(point.diskPct, total)
}

function toFleet(sample: DaySample, held: Held): FleetSample {
	return {
		id: sample.id,
		name: sample.name,
		online: true,
		cores: sample.cores,
		cpu: held.cpu,
		memUsed: held.mem?.used ?? null,
		memTotal: held.mem?.total ?? null,
		diskUsed: held.disk?.used ?? null,
		diskTotal: held.disk?.total ?? null,
		temp: null,
		gpus: held.gpu == null ? [] : [{id: sample.id, used: held.gpu}],
		battery: null,
	}
}

export function fleetDayLine(samples: readonly DaySample[]): FleetDayLine {
	const series = samples
		.filter((sample) => sample.online && !insideHost(sample))
		.map((sample) => ({
			sample,
			points: sample.points
				.map((point) => ({point, t: timeOf(point)}))
				.filter((row): row is {point: DayPoint; t: number} => row.t != null)
				.sort((a, b) => a.t - b.t),
		}))
	const times = [...new Set(series.flatMap((row) => row.points.map((point) => point.t)))].sort((a, b) => a - b)
	const cursor = series.map(() => 0)
	const held = series.map((): Held => ({cpu: null, mem: null, disk: null, gpu: null}))
	const cpu: number[] = []
	const memory: number[] = []
	const storage: number[] = []
	const gpu: number[] = []
	const cpuAt: number[] = []
	const memoryAt: number[] = []
	const storageAt: number[] = []
	const gpuAt: number[] = []
	let cpuBusiest: string | null = null
	let memoryBusiest: string | null = null
	let storageBusiest: string | null = null
	let gpuBusiest: string | null = null
	for (const t of times) {
		const snap: FleetSample[] = []
		for (let i = 0; i < series.length; i++) {
			const rows = series[i].points
			let at = cursor[i]
			while (at < rows.length && rows[at].t <= t) {
				const point = rows[at].point
				if (finite(point.cpu)) held[i].cpu = point.cpu
				const mem = memoryParts(series[i].sample, point)
				if (mem) held[i].mem = mem
				const disk = diskParts(series[i].sample, point)
				if (disk) held[i].disk = disk
				if ('gpuPct' in point) held[i].gpu = finite(point.gpuPct) ? point.gpuPct : null
				at++
			}
			cursor[i] = at
			if (held[i].cpu == null && !held[i].mem && !held[i].disk && held[i].gpu == null) continue
			snap.push(toFleet(series[i].sample, held[i]))
		}
		if (!snap.length) continue
		const rings = fleetRings(snap)
		if (rings.cpu.ready) {
			cpu.push(rings.cpu.percent)
			cpuAt.push(t)
			cpuBusiest = rings.cpu.busiest
		}
		if (rings.memory.ready) {
			memory.push(rings.memory.percent)
			memoryAt.push(t)
			memoryBusiest = rings.memory.busiest
		}
		if (rings.storage.ready) {
			storage.push(rings.storage.percent)
			storageAt.push(t)
			storageBusiest = rings.storage.busiest
		}
		if (rings.gpu) {
			gpu.push(rings.gpu.percent)
			gpuAt.push(t)
			gpuBusiest = rings.gpu.busiest
		}
	}
	return {cpu, memory, storage, gpu, cpuAt, memoryAt, storageAt, gpuAt, busiest: {cpu: cpuBusiest, memory: memoryBusiest, storage: storageBusiest, gpu: gpuBusiest}}
}

/** Fleet watts over the last day. A guest is already inside its host. The last reading is held. */
export function powerLine(samples: readonly DaySample[]): PowerPoint[] {
	const series = samples
		.filter((sample) => sample.online && !insideHost(sample))
		.map((sample) => ({
			points: sample.points
				.map((point) => ({point, t: timeOf(point)}))
				.filter((row): row is {point: DayPoint; t: number} => row.t != null)
				.sort((a, b) => a.t - b.t),
		}))
	const times = [...new Set(series.flatMap((row) => row.points.map((point) => point.t)))].sort((a, b) => a - b)
	const cursor = series.map(() => 0)
	const held = series.map((): number | null => null)
	const line: PowerPoint[] = []
	for (const t of times) {
		for (let i = 0; i < series.length; i++) {
			const rows = series[i].points
			let at = cursor[i]
			while (at < rows.length && rows[at].t <= t) {
				const point = rows[at].point
				if ('power' in point) held[i] = finite(point.power) && point.power >= 0 ? point.power : null
				at++
			}
			cursor[i] = at
		}
		let sum = 0
		let any = false
		for (const watts of held) {
			if (watts == null) continue
			sum += watts
			any = true
		}
		if (!any) continue
		line.push({t, watts: Math.round(sum * 10) / 10})
	}
	return line
}

/** The machine that is actually swapping, or null when nobody is. */
export function swapLine(machines: readonly {name: string; swapUsed: number; swapTotal: number}[]): {name: string; used: number} | null {
	const swapping = machines.filter((machine) => finite(machine.swapUsed) && machine.swapUsed > 0)
	if (!swapping.length) return null
	const top = [...swapping].sort((a, b) => b.swapUsed - a.swapUsed || a.name.localeCompare(b.name))[0]
	return {name: top.name, used: top.swapUsed}
}

function dialGroup(row: {value: number | null; group?: number}): number {
	if (typeof row.group === 'number' && Number.isFinite(row.group)) return row.group
	return finite(row.value) ? 0 : 1
}

/** Highest reading first inside a group. An earlier group comes first. No reading goes last. A tie follows the name. */
export function orderDialList<T extends {id: string; name: string; value: number | null; group?: number}>(rows: readonly T[]): T[] {
	return [...rows].sort((a, b) => {
		const ag = dialGroup(a)
		const bg = dialGroup(b)
		if (ag !== bg) return ag - bg
		const av = finite(a.value) ? a.value : null
		const bv = finite(b.value) ? b.value : null
		if (av == null && bv == null) return a.name.localeCompare(b.name)
		if (av == null) return 1
		if (bv == null) return -1
		return bv - av || a.name.localeCompare(b.name)
	})
}
