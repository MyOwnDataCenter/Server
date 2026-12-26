// Where VMs and system containers should run: a plan of moves toward one goal the person picks.
//
// It works only from what My Own Data Center measures: each computer's memory, disk and CPU (live and
// over the last 24 hours), whether it is online, on battery, and allowed to run VMs or containers; and
// each guest's memory, disk and measured CPU. Nothing unknown is guessed: a guest whose CPU use isn't
// measured adds no CPU anywhere, and a computer whose memory or disk isn't known receives nothing.
// The plan only suggests. Each move goes through Move, which checks the real space and devices again.

export type OptimizeGoal = 'balance' | 'room' | 'fewer' | 'uptime'

export type PlanHost = {
	id: string
	name: string
	online: boolean
	server?: boolean
	vms: boolean
	containers: boolean
	arch: string | null
	cores: number | null
	cpuPct: number | null
	memTotalMb: number | null
	memUsedMb: number | null
	diskTotalMb: number | null
	diskUsedMb: number | null
	battery: boolean
	/** Share of the last 24 hours it answered (0–1); null when not known. This server is 1. */
	onlineShare: number | null
}

export type PlanGuest = {
	kind: 'vm' | 'container'
	/** The VM's id, or the container's name. */
	id: string
	name: string
	hostId: string
	running: boolean
	memMb: number | null
	diskMb: number | null
	/** Measured CPU use, in cores. Null when not measured. */
	cpuCores: number | null
	/** Starts on boot (VM) or autostarts (container). */
	important: boolean
	/** Installing, moving, or changing state: left where it is. */
	busy: boolean
}

export type PlanLoad = {cpu: number | null; mem: number | null; disk: number | null}

export type PlanMove = {kind: 'vm' | 'container'; id: string; name: string; from: string; to: string; fromName: string; toName: string; reason: string}

export type Plan = {
	goal: OptimizeGoal
	moves: PlanMove[]
	hosts: {id: string; name: string; before: PlanLoad; after: PlanLoad}[]
	/** Computers left with no VMs or containers (goal "fewer"). */
	freed: string[]
	notes: string[]
	/** Something the goal asks for can't be done: the notes say what. */
	blocked: boolean
}

export const OPTIMIZE_GOALS: {id: OptimizeGoal; label: string; detail: string}[] = [
	{id: 'balance', label: 'Balance the load', detail: 'Spread memory and CPU so no computer is overloaded while another sits idle.'},
	{id: 'room', label: 'Room to grow', detail: 'Keep spare memory and disk on every computer, moving things off the fullest.'},
	{id: 'fewer', label: 'Use fewer computers', detail: 'Put guests together so a computer is left free to sleep or switch off.'},
	{id: 'uptime', label: 'Keep important things up', detail: 'Move guests that start on boot to computers that are always on.'},
]

// Limits a computer is never pushed past by a move.
const MEM_LIMIT = 0.9
const DISK_LIMIT = 0.9
const CPU_LIMIT = 0.85
// Tighter limits when packing, so the computers that stay on aren't left full.
const PACK_MEM = 0.85
const PACK_DISK = 0.85
const PACK_CPU = 0.75
const MAX_MOVES = 5
const MAX_PACK_MOVES = 8
const MIN_GAIN = 0.01
// A move must shift at least this share of the source computer's memory, CPU or disk: no churn for crumbs.
const MIN_SHIFT = 0.03
// A computer that answered less than this share of the last day isn't counted as always on.
const ALWAYS_ON = 0.98

type State = {h: PlanHost; mem: number | null; disk: number | null; cpu: number | null}

const archOf = (a: string | null) => {
	if (!a) return null
	const x = a.toLowerCase()
	if (x === 'x86_64' || x === 'amd64' || x === 'x64') return 'amd64'
	if (x === 'aarch64' || x === 'arm64') return 'arm64'
	return x
}

const frac = (used: number | null, total: number | null) => (used == null || !total || total <= 0 ? null : Math.max(0, used) / total)

function load(s: State): PlanLoad {
	return {cpu: s.cpu == null || !s.h.cores ? null : Math.max(0, s.cpu) / s.h.cores, mem: frac(s.mem, s.h.memTotalMb), disk: frac(s.disk, s.h.diskTotalMb)}
}

const pct = (x: number | null) => (x == null ? null : Math.round(x * 100))

function states(hosts: readonly PlanHost[]): Map<string, State> {
	const out = new Map<string, State>()
	for (const h of hosts) out.set(h.id, {h, mem: h.memUsedMb, disk: h.diskUsedMb, cpu: h.cpuPct == null || !h.cores ? null : (h.cpuPct / 100) * h.cores})
	return out
}

function memDemand(g: PlanGuest) {
	return g.running ? (g.memMb ?? 0) : 0
}

function cpuDemand(g: PlanGuest) {
	return g.running ? (g.cpuCores ?? 0) : 0
}

/** Whether a guest may go to a computer, and fits there within the limits. */
function fits(g: PlanGuest, to: State, from: State, limits = {mem: MEM_LIMIT, disk: DISK_LIMIT, cpu: CPU_LIMIT}): boolean {
	const h = to.h
	if (h.id === g.hostId || !h.online || !from.h.online) return false
	if (g.kind === 'vm' ? !h.vms : !h.containers) return false
	const a = archOf(h.arch)
	const b = archOf(from.h.arch)
	if (a && b && a !== b) return false
	// Nothing goes where memory or disk isn't known: there'd be no telling it fits.
	if (to.mem == null || !h.memTotalMb || to.disk == null || !h.diskTotalMb) return false
	if (g.running && g.memMb == null) return false
	if (to.mem + memDemand(g) > limits.mem * h.memTotalMb) return false
	if (to.disk + (g.diskMb ?? 0) > limits.disk * h.diskTotalMb) return false
	if (to.cpu != null && h.cores && cpuDemand(g) > 0 && to.cpu + cpuDemand(g) > limits.cpu * h.cores) return false
	return true
}

function apply(g: PlanGuest, from: State, to: State) {
	if (from.mem != null) from.mem = Math.max(0, from.mem - memDemand(g))
	if (to.mem != null) to.mem += memDemand(g)
	if (from.disk != null) from.disk = Math.max(0, from.disk - (g.diskMb ?? 0))
	if (to.disk != null) to.disk += g.diskMb ?? 0
	if (cpuDemand(g) > 0) {
		if (from.cpu != null) from.cpu = Math.max(0, from.cpu - cpuDemand(g))
		if (to.cpu != null) to.cpu += cpuDemand(g)
	}
}

function undo(g: PlanGuest, from: State, to: State) {
	apply(g, to, from)
}

const over = (x: number | null, t: number) => (x == null || x <= t ? 0 : (x - t) * (x - t))
const sq = (x: number | null) => (x == null ? 0 : x * x)

function score(goal: 'balance' | 'room', all: Map<string, State>): number {
	let s = 0
	for (const st of all.values()) {
		if (!st.h.online) continue
		const l = load(st)
		if (goal === 'balance') s += sq(l.mem) + sq(l.cpu)
		else s += 10 * (over(l.mem, 0.75) + over(l.disk, 0.8) + over(l.cpu, 0.8)) + 0.01 * (sq(l.mem) + sq(l.disk))
	}
	return s
}

type Measure = 'memory' | 'CPU' | 'disk'
const reading = (l: PlanLoad, what: Measure) => (what === 'memory' ? l.mem : what === 'CPU' ? l.cpu : l.disk)

/** What a guest takes off a computer, as a share of it, by measure. */
function shares(g: PlanGuest, h: PlanHost): Record<Measure, number> {
	return {
		memory: h.memTotalMb ? memDemand(g) / h.memTotalMb : 0,
		CPU: h.cores ? cpuDemand(g) / h.cores : 0,
		disk: h.diskTotalMb ? (g.diskMb ?? 0) / h.diskTotalMb : 0,
	}
}

/** The source's fullest measure that this guest actually relieves, so a reason names what the move changes. */
function fullest(l: PlanLoad, goal: 'balance' | 'room', g: PlanGuest, h: PlanHost): Measure | null {
	const share = shares(g, h)
	const order: Measure[] = goal === 'room' ? ['disk', 'memory', 'CPU'] : ['memory', 'CPU']
	return order.filter((w) => reading(l, w) != null && share[w] > 0).sort((a, b) => (reading(l, b) ?? 0) - (reading(l, a) ?? 0))[0] ?? null
}

const said = (l: PlanLoad, what: Measure | null) => {
	const x = what ? reading(l, what) : null
	return x == null ? '' : ` (${pct(x)}% ${what})`
}

const peak = (l: PlanLoad, goal: 'balance' | 'room') => Math.max(l.mem ?? 0, l.cpu ?? 0, goal === 'room' ? (l.disk ?? 0) : 0)
// The gap that makes one computer "busier" than another, for balance.
const BUSIER = 0.1
const FULL = {mem: 0.75, disk: 0.8, cpu: 0.8}
const isFull = (l: PlanLoad) => (l.mem ?? 0) > FULL.mem || (l.disk ?? 0) > FULL.disk || (l.cpu ?? 0) > FULL.cpu

/** A move the reason can say truthfully: from the busier (or a full) computer, leaving the other no busier than it was. */
function honest(goal: 'balance' | 'room', fromBefore: PlanLoad, toBefore: PlanLoad, toAfter: PlanLoad): boolean {
	if (goal === 'room') return isFull(fromBefore) && !isFull(toAfter)
	return peak(fromBefore, goal) - peak(toBefore, goal) >= BUSIER && peak(toAfter, goal) < peak(fromBefore, goal)
}

function improve(goal: 'balance' | 'room', guests: readonly PlanGuest[], all: Map<string, State>, moves: PlanMove[]) {
	const moved = new Set<string>()
	while (moves.length < MAX_MOVES) {
		const base = score(goal, all)
		let best: {g: PlanGuest; to: State; gain: number} | null = null
		for (const g of guests) {
			if (g.busy || moved.has(key(g))) continue
			// Only what uses something there changes the balance; for room, a stopped guest's disk counts too.
			if (goal === 'balance' && (!g.running || (memDemand(g) === 0 && cpuDemand(g) === 0))) continue
			if (goal === 'room' && memDemand(g) === 0 && cpuDemand(g) === 0 && !g.diskMb) continue
			const from = all.get(g.hostId)
			if (!from) continue
			const share = shares(g, from.h)
			if (Math.max(share.memory, share.CPU, goal === 'room' ? share.disk : 0) < MIN_SHIFT) continue
			const fromBefore = load(from)
			for (const to of all.values()) {
				if (!fits(g, to, from)) continue
				const toBefore = load(to)
				apply(g, from, to)
				const gain = base - score(goal, all)
				const ok = honest(goal, fromBefore, toBefore, load(to))
				undo(g, from, to)
				if (!ok) continue
				if (gain > MIN_GAIN && (!best || gain > best.gain + 1e-9)) best = {g, to, gain}
			}
		}
		if (!best) return
		const from = all.get(best.g.hostId)!
		const before = load(from)
		const toBefore = load(best.to)
		apply(best.g, from, best.to)
		moved.add(key(best.g))
		const what = fullest(before, goal, best.g, from.h)
		moves.push(
			move(
				best.g,
				from,
				best.to,
				goal === 'balance'
					? `${from.h.name} is busier${said(before, what)} than ${best.to.h.name}${said(toBefore, what)}.`
					: `${from.h.name} is getting full${said(before, what)}; ${best.to.h.name} has room${said(toBefore, what)}.`,
			),
		)
	}
}

const key = (g: PlanGuest) => `${g.kind}:${g.hostId}:${g.id}`

function move(g: PlanGuest, from: State, to: State, reason: string): PlanMove {
	return {kind: g.kind, id: g.id, name: g.name, from: from.h.id, to: to.h.id, fromName: from.h.name, toName: to.h.name, reason}
}

function pack(guests: readonly PlanGuest[], all: Map<string, State>, moves: PlanMove[], freed: string[], notes: string[]): boolean {
	const on = (h: PlanHost) => guests.filter((g) => g.hostId === h.id)
	// Computers that could be emptied: online, not this server, with something on them. The least to move first.
	const size = (h: PlanHost) => on(h).reduce((n, g) => n + (g.memMb ?? 0) + (g.diskMb ?? 0) / 64, 0)
	const candidates = [...all.values()]
		.filter((s) => s.h.online && !s.h.server && on(s.h).length > 0)
		.sort((a, b) => size(a.h) - size(b.h) || on(a.h).length - on(b.h).length)
	const emptied = new Set<string>()
	for (const from of candidates) {
		const mine = on(from.h)
		if (mine.some((g) => g.busy)) continue
		if (moves.length + mine.length > MAX_PACK_MOVES) continue
		const planned: {g: PlanGuest; to: State}[] = []
		// Biggest first, each to the computer it leaves least room on (best fit), so more stays free.
		for (const g of [...mine].sort((a, b) => (b.memMb ?? 0) - (a.memMb ?? 0) || (b.diskMb ?? 0) - (a.diskMb ?? 0))) {
			let best: State | null = null
			let bestLeft = Infinity
			for (const to of all.values()) {
				if (to === from || emptied.has(to.h.id) || !fits(g, to, from, {mem: PACK_MEM, disk: PACK_DISK, cpu: PACK_CPU})) continue
				const left = (to.h.memTotalMb ?? 0) * PACK_MEM - ((to.mem ?? 0) + memDemand(g))
				if (left < bestLeft) {
					best = to
					bestLeft = left
				}
			}
			if (!best) break
			apply(g, from, best)
			planned.push({g, to: best})
		}
		if (planned.length !== mine.length) {
			for (const p of planned.reverse()) undo(p.g, from, p.to)
			continue
		}
		emptied.add(from.h.id)
		freed.push(from.h.name)
		for (const p of planned) moves.push(move(p.g, from, p.to, `Leaves ${from.h.name} with nothing on it, so it can sleep or switch off.`))
	}
	if (!freed.length && candidates.length) notes.push('No computer can be emptied without filling another past what’s safe.')
	return !freed.length && candidates.length > 0
}

function reliability(h: PlanHost): number {
	if (h.server) return 1
	return (h.onlineShare ?? 0.5) - (h.battery ? 0.3 : 0)
}

function why(h: PlanHost): string {
	if (h.battery) return `${h.name} runs on battery and may sleep`
	if (h.onlineShare != null && h.onlineShare < ALWAYS_ON) {
		const hours = Math.round((1 - h.onlineShare) * 24)
		return hours >= 1 ? `${h.name} was offline about ${hours} h of the last day` : `${h.name} was offline part of the last day`
	}
	return `${h.name} isn’t known to be always on`
}

function protect(guests: readonly PlanGuest[], all: Map<string, State>, moves: PlanMove[], notes: string[]): boolean {
	const important = guests.filter((g) => g.important && !g.busy)
	if (!important.length) {
		notes.push('Nothing is set to start on boot, so nothing is marked important. Turn on Start on boot for the guests that matter.')
		return false
	}
	let blocked = false
	const placed = important.flatMap((g) => {
		const from = all.get(g.hostId)
		return from ? [{g, from}] : []
	})
	// The least reliable first: they need it most.
	for (const {g, from} of placed.sort((a, b) => reliability(a.from.h) - reliability(b.from.h))) {
		if (moves.length >= MAX_MOVES) break
		const r = reliability(from.h)
		if (r >= ALWAYS_ON) continue
		const best = [...all.values()].filter((to) => reliability(to.h) >= ALWAYS_ON && fits(g, to, from)).sort((a, b) => reliability(b.h) - reliability(a.h) || (load(a).mem ?? 1) - (load(b).mem ?? 1))[0]
		if (!best) {
			notes.push(`${g.name} starts on boot, but no computer known to be always on has room for it.`)
			blocked = true
			continue
		}
		apply(g, from, best)
		moves.push(move(g, from, best, `${g.name} starts on boot, but ${why(from.h)}. ${best.h.name} is always on.`))
	}
	return blocked
}

export function planPlacement(goal: OptimizeGoal, hosts: readonly PlanHost[], guests: readonly PlanGuest[]): Plan {
	const all = states(hosts)
	const before = new Map([...all].map(([id, s]) => [id, load(s)]))
	const moves: PlanMove[] = []
	const freed: string[] = []
	const notes: string[] = []
	const known = guests.filter((g) => all.has(g.hostId))
	const online = hosts.filter((h) => h.online)
	let blocked = false
	if (online.length < 2) {
		notes.push('Join another computer, and allow it to run VMs or containers, to have somewhere to move things.')
		blocked = true
	} else if (!online.some((h) => !h.server && (h.vms || h.containers))) {
		notes.push('No joined computer is allowed to run VMs or containers. Allow it on the computer’s page.')
		blocked = true
	}
	if (goal === 'balance' || goal === 'room') improve(goal, known, all, moves)
	else if (goal === 'fewer') blocked = pack(known, all, moves, freed, notes) || blocked
	else blocked = protect(known, all, moves, notes) || blocked
	const offline = hosts.filter((h) => !h.online && known.some((g) => g.hostId === h.id))
	if (offline.length) notes.push(`Left out because ${offline.length === 1 ? 'it’s' : 'they’re'} offline: ${offline.map((h) => h.name).join(', ')}.`)
	if (known.some((g) => g.running && g.cpuCores == null)) notes.push('Some guests have no connector, so their CPU use isn’t measured: memory and disk are planned, CPU only where it’s known.')
	const touched = new Set(moves.flatMap((m) => [m.from, m.to]))
	return {
		goal,
		moves,
		hosts: hosts.filter((h) => touched.has(h.id)).map((h) => ({id: h.id, name: h.name, before: before.get(h.id)!, after: load(all.get(h.id)!)})),
		freed,
		notes,
		blocked,
	}
}
