// What the placement planner is given: this server, each joined computer, and each VM and system
// container, from what My Own Data Center already reads. Usage is the average of the last 24 hours when
// that history is there, and the live reading when it isn't.

import type {PlanGuest, PlanHost} from './optimize.ts'
import {isContainerAgent, isGuestAgent} from '../swarm/guestLink.ts'

type Metrics = {
	cpu?: number | null
	cores?: number | null
	mem?: {total: number; used: number} | null
	disks?: {mount: string; total: number; used: number}[]
	batteries?: unknown[]
}

export type InvAgent = {
	id: string
	name: string
	online: boolean
	enrolledAt: number
	guestOf?: string
	containerOf?: string
	containerHost?: string
	allowed: {vms?: boolean; containers?: boolean}
	on: {vms?: boolean; containers?: boolean}
	/** false when the computer said it has no libvirt for VMs. */
	libvirt?: boolean
	info: {arch?: string} | null
	metrics: Metrics | null
}

export type InvMachine = {id: string; name: string; hostId?: string; cores?: number; memoryMb?: number; memoryGb?: number; diskSizeGb?: number; state: string; pending?: boolean; onBoot?: boolean}

export type InvContainer = {name: string; hostId?: string; status: string; job: string | null; pending?: boolean; memory: string | null; memoryUsedGiB: number | null; disk: string | null; cpus: number | null; autostart: boolean}

export type InvPoint = {at: number; cpu: number | null; memPct: number | null; diskPct: number | null}

export type Inventory = {
	/** vms / containers: whether this server can run them (libvirt, Incus); null when not known yet. */
	server: {name: string; arch: string | null; metrics: Metrics; vms?: boolean | null; containers?: boolean | null}
	agents: readonly InvAgent[]
	machines: readonly InvMachine[]
	containers: readonly InvContainer[]
	/** 24 hours of points, by computer ("server" for this one). */
	history?: Record<string, readonly InvPoint[]>
	now?: number
}

const MB = 1024 * 1024
const DAY = 24 * 3600 * 1000

/** "2GiB", "512MiB", "1.5GB", "100M" as MB; null when not a size. */
export function sizeMb(text: string | null | undefined): number | null {
	const m = /^\s*([\d.]+)\s*([KMGT]?)(i?)B?\s*$/i.exec(text ?? '')
	if (!m) return null
	const n = Number(m[1])
	if (!Number.isFinite(n)) return null
	const unit = m[2].toUpperCase()
	const base = m[3] ? 1024 : 1000
	const bytes = n * (unit === 'K' ? base : unit === 'M' ? base ** 2 : unit === 'G' ? base ** 3 : unit === 'T' ? base ** 4 : 1)
	return bytes / MB
}

const avg = (xs: (number | null)[]) => {
	const known = xs.filter((x): x is number => x != null && Number.isFinite(x))
	return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null
}

// Less history than this, and whether a computer stays on isn't known.
const ENOUGH = 6 * 3600 * 1000

/**
 * Share of the time its history covers that a computer answered, from the gaps in it. The history starts
 * when this server began keeping it (it's kept in memory, so a restart starts it again): time before the
 * first reading isn't counted as offline.
 */
export function onlineShare(points: readonly InvPoint[] | undefined, now: number, since: number): number | null {
	if (!points || points.length < 2) return null
	const at = points.map((p) => p.at).filter((t) => t >= now - DAY).sort((a, b) => a - b)
	if (at.length < 2) return null
	const gaps = at.slice(1).map((t, i) => t - at[i])
	const step = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]
	if (!step) return null
	const start = Math.max(now - DAY, since, at[0])
	const span = now - start
	if (span < ENOUGH) return null
	// A gap of more than three readings counts as offline; the time after the last reading too.
	let covered = step
	for (const g of gaps) covered += g <= 3 * step ? g : step
	covered += Math.min(now - at[at.length - 1], 3 * step)
	return Math.max(0, Math.min(1, covered / span))
}

function rootDisk(disks: Metrics['disks']) {
	return (disks ?? []).find((d) => d.mount === '/') ?? (disks ?? [])[0] ?? null
}

function hostFrom(id: string, name: string, m: Metrics | null, points: readonly InvPoint[] | undefined, extra: Partial<PlanHost> & {online: boolean}): PlanHost {
	const memTotal = m?.mem?.total ? m.mem.total / MB : null
	const disk = rootDisk(m?.disks)
	const memPct = avg((points ?? []).map((p) => p.memPct))
	const diskPct = avg((points ?? []).map((p) => p.diskPct))
	const cpu = avg((points ?? []).map((p) => p.cpu))
	return {
		id,
		name,
		vms: false,
		containers: false,
		arch: null,
		battery: (m?.batteries?.length ?? 0) > 0,
		onlineShare: null,
		cores: m?.cores ?? null,
		cpuPct: cpu ?? m?.cpu ?? null,
		memTotalMb: memTotal,
		memUsedMb: memTotal == null ? null : memPct != null ? (memPct / 100) * memTotal : m?.mem ? m.mem.used / MB : null,
		diskTotalMb: disk ? disk.total / MB : null,
		diskUsedMb: disk ? (diskPct != null ? (diskPct / 100) * disk.total : disk.used) / MB : null,
		...extra,
	}
}

const isGuest = (a: InvAgent) => isGuestAgent(a) || isContainerAgent(a)

export function inventoryOf(inv: Inventory): {hosts: PlanHost[]; guests: PlanGuest[]} {
	const now = inv.now ?? Date.now()
	const hosts: PlanHost[] = [
		hostFrom('server', inv.server.name, inv.server.metrics, inv.history?.server, {online: true, server: true, vms: inv.server.vms !== false, containers: inv.server.containers !== false, arch: inv.server.arch, onlineShare: 1}),
	]
	for (const a of inv.agents) {
		if (isGuest(a)) continue
		hosts.push(
			hostFrom(a.id, a.name, a.metrics, inv.history?.[a.id], {
				online: a.online,
				vms: !!(a.allowed?.vms && a.on?.vms) && a.libvirt !== false,
				containers: !!(a.allowed?.containers && a.on?.containers),
				arch: a.info?.arch ?? null,
				onlineShare: onlineShare(inv.history?.[a.id], now, a.enrolledAt),
			}),
		)
	}
	const byGuest = new Map(inv.agents.filter((a) => isGuestAgent(a) && a.online).map((a) => [a.guestOf as string, a]))
	const byContainer = new Map(inv.agents.filter((a) => isContainerAgent(a) && a.online).map((a) => [`${a.containerHost || 'server'}:${a.containerOf}`, a]))
	const guests: PlanGuest[] = []
	for (const m of inv.machines) {
		const running = m.state === 'running' || m.state === 'suspended'
		const cores = m.cores ?? null
		const agent = byGuest.get(m.id)
		const cpu = agent?.metrics?.cpu
		guests.push({
			kind: 'vm',
			id: m.id,
			name: m.name,
			hostId: m.hostId || 'server',
			running,
			memMb: m.memoryMb ?? (m.memoryGb != null ? m.memoryGb * 1024 : null),
			diskMb: m.diskSizeGb != null ? m.diskSizeGb * 1024 : null,
			cpuCores: running && cpu != null && (agent?.metrics?.cores ?? cores) ? (cpu / 100) * (agent?.metrics?.cores ?? cores ?? 0) : null,
			important: !!m.onBoot,
			// (pending means settings waiting for a restart, not a move.)
			busy: !['running', 'stopped', 'suspended', 'hibernated'].includes(m.state),
		})
	}
	for (const c of inv.containers) {
		// Paused (frozen) still holds its memory.
		const running = c.status === 'running' || c.status === 'frozen'
		const hostId = c.hostId || 'server'
		const agent = byContainer.get(`${hostId}:${c.name}`)
		const cpu = agent?.metrics?.cpu
		const cores = agent?.metrics?.cores ?? c.cpus
		guests.push({
			kind: 'container',
			id: c.name,
			name: c.name,
			hostId,
			running,
			// A container's memory is what it uses (its limit is only a cap), measured when it can be.
			memMb: c.memoryUsedGiB != null ? c.memoryUsedGiB * 1024 : sizeMb(c.memory),
			diskMb: sizeMb(c.disk),
			cpuCores: running && cpu != null && cores ? (cpu / 100) * cores : null,
			important: !!c.autostart,
			busy: !!c.pending || !!c.job || !['running', 'stopped', 'frozen'].includes(c.status),
		})
	}
	return {hosts, guests}
}
