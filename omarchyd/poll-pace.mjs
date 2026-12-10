// How often this server checks its machines. One system level, and an optional
// rule on a machine: fixed, only if more often (above), or only if less often
// (below). A rule applies only when it is strictly faster or strictly slower.
// The numbers live here. The browser reads them back so it cannot invent a pace.
import {plainObject, readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

export const LEVELS = ['normal', 'low', 'ultra']
export const WHENS = ['fixed', 'above', 'below']
export const RANK = {normal: 3, low: 2, ultra: 1}
export const LEVEL_NAME = {normal: 'Normal', low: 'Low frequency', ultra: 'Ultra low frequency'}

// This server's own sampler, in milliseconds. Network is not here: that rate is
// taken once per look, which is what the sampler already does.
export const HARDWARE_MS = {
	normal: {cpu: 1_000, memory: 1_000, gpu: 1_000, temp: 5_000, battery: 5_000, disk: 30_000, uptime: 60_000, breakdown: 15_000, cpuPower: 2_000},
	low: {cpu: 5_000, memory: 5_000, gpu: 5_000, temp: 15_000, battery: 15_000, disk: 120_000, uptime: 300_000, breakdown: 60_000, cpuPower: 10_000},
	ultra: {cpu: 30_000, memory: 30_000, gpu: 30_000, temp: 60_000, battery: 60_000, disk: 600_000, uptime: 900_000, breakdown: 300_000, cpuPower: 60_000},
}

// Joined computers, in seconds. Package watts stay at 5s on Normal. The server's
// own package reading is 2s and is not this table.
export const CONNECTOR_S = {
	normal: {cpu: 1, memory: 1, gpu: 1, net: 2, temp: 5, battery: 5, disk: 30, uptime: 60, package: 5},
	low: {cpu: 5, memory: 5, gpu: 5, net: 10, temp: 15, battery: 15, disk: 120, uptime: 300, package: 15},
	ultra: {cpu: 30, memory: 30, gpu: 30, net: 30, temp: 60, battery: 60, disk: 600, uptime: 900, package: 60},
}
export const REPORT_S = {normal: 3, low: 15, ultra: 60}

export const VM_MS = {
	normal: {sample: 1_000, series: 10_000},
	low: {sample: 10_000, series: 30_000},
	ultra: {sample: 60_000, series: 60_000},
}

export const WATCH_MS = {normal: 2_000, low: 15_000, ultra: 60_000}
export const CONTAINER_MS = {normal: 4_000, low: 15_000, ultra: 60_000}
export const VM_STATE_BUSY_MS = 2_000

// The fleet list stays on the fastest machine. A busy machine list stays at 2s
// at every level so Start and Stop do not look stuck. Ultra low still asks the
// swarm list at the connector's 25s ping, so Offline does not lag past that.
export const BROWSER_MS = {
	normal: {stats: 3_000, swarm: 3_000, machines: 8_000, machinesBusy: 2_000, alerts: 10_000, machineStats: 3_000, charts: 10_000, details: 5_000, detailsBusy: 5_000, container: 5_000},
	low: {stats: 15_000, swarm: 15_000, machines: 30_000, machinesBusy: 2_000, alerts: 30_000, machineStats: 15_000, charts: 30_000, details: 15_000, detailsBusy: 5_000, container: 15_000},
	ultra: {stats: 60_000, swarm: 25_000, machines: 120_000, machinesBusy: 2_000, alerts: 120_000, machineStats: 60_000, charts: 60_000, details: 60_000, detailsBusy: 5_000, container: 60_000},
}

const CONTAINER_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const CHOOSE_LEVEL = 'Choose Normal, Low frequency, or Ultra low frequency.'
const CHOOSE_WHEN = 'Choose Fixed, More often, or Less often.'
const NO_OVERRIDE = 'That machine doesn’t have its own check rate.'

export function knownLevel(level, fallback = 'ultra') {
	return LEVELS.includes(level) ? level : fallback
}

// Unknown input never speeds the fleet up. A missing rule follows the system.
export function resolvePace(systemLevel, override) {
	const system = knownLevel(systemLevel, 'ultra')
	if (!override || typeof override !== 'object') return system
	if (!LEVELS.includes(override.level) || !WHENS.includes(override.when)) return system
	if (override.when === 'fixed') return override.level
	if (override.when === 'above') return RANK[override.level] > RANK[system] ? override.level : system
	if (override.when === 'below') return RANK[override.level] < RANK[system] ? override.level : system
	return system
}

export function freshMs(level) {
	return pointFresh(level, level)
}

// How old a guest's last counter may be and still count in this server's
// breakdown. The breakdown runs on the server's pace. The counter runs on the
// guest's. A point about one breakdown period old has to stay.
export function pointFresh(serverLevel, machineLevel) {
	const server = knownLevel(serverLevel, 'ultra')
	const machine = knownLevel(machineLevel, 'ultra')
	return Math.max(30_000, HARDWARE_MS[server].breakdown + VM_MS[machine].sample)
}

export function containerPaceId(name, hostId) {
	const n = String(name ?? '')
	if (!CONTAINER_NAME.test(n)) return ''
	const host = !hostId || hostId === 'server' ? '' : String(hostId)
	if (host && !/^[0-9a-f]{12}$/.test(host)) return ''
	return host ? `c:${host}:${n}` : `c:${n}`
}

export function containerHost(id) {
	if (paceIdShape(id) !== 'container') return ''
	const rest = String(id).slice(2)
	const hosted = /^([0-9a-f]{12}):/.exec(rest)
	return hosted ? hosted[1] : 'server'
}

export function paceIdShape(id) {
	if (id === 'server') return 'server'
	if (typeof id !== 'string') return ''
	if (/^[0-9a-f]{8}$/.test(id)) return 'vm'
	if (/^[0-9a-f]{12}$/.test(id)) return 'agent'
	if (!id.startsWith('c:')) return ''
	const rest = id.slice(2)
	if (CONTAINER_NAME.test(rest)) return 'container'
	const hosted = /^([0-9a-f]{12}):([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(rest)
	return hosted ? 'container' : ''
}

// ok, unknown, or guest-agent (a connector that belongs to a virtual machine
// or a system container). The rate is set on the machine, not on that connector.
export function classifyTarget(id, roster = {}) {
	const shape = paceIdShape(id)
	if (shape === 'server') return 'ok'
	if (shape === 'vm') return roster.vmIds?.has?.(id) ? 'ok' : 'unknown'
	if (shape === 'agent') {
		const agent = (roster.agents ?? []).find((row) => row?.id === id)
		if (!agent) return 'unknown'
		if (agent.guestOf || agent.containerOf) return 'guest-agent'
		return 'ok'
	}
	if (shape === 'container') return roster.containerIds?.has?.(id) ? 'ok' : 'unknown'
	return 'unknown'
}

function validOverride(value) {
	return plainObject(value) && LEVELS.includes(value.level) && WHENS.includes(value.when)
}

function validPace(value) {
	if (!plainObject(value) || !LEVELS.includes(value.level) || !plainObject(value.overrides)) return false
	for (const [id, ov] of Object.entries(value.overrides)) {
		if (!paceIdShape(id) || !validOverride(ov)) return false
	}
	return true
}

export function createPollPace({file} = {}) {
	let level = 'normal'
	let overrides = {}
	let damaged = false
	const listeners = new Set()

	function systemLevel() {
		return knownLevel(level, 'ultra')
	}
	function effective(id) {
		return resolvePace(systemLevel(), overrides[id] ?? null)
	}
	function listLevel() {
		let best = systemLevel()
		for (const id of Object.keys(overrides)) {
			const next = effective(id)
			if (RANK[next] > RANK[best]) best = next
		}
		return best
	}
	function fastest(ids) {
		let best = null
		for (const id of ids ?? []) {
			const next = effective(id)
			if (!best || RANK[next] > RANK[best]) best = next
		}
		return best ?? systemLevel()
	}
	function hardware(id) {
		return {...HARDWARE_MS[effective(id)]}
	}
	function vm(lv) {
		return {...VM_MS[knownLevel(lv, 'ultra')]}
	}
	function containerMs(lv) {
		return CONTAINER_MS[knownLevel(lv, 'ultra')]
	}
	function watchMs(id) {
		return WATCH_MS[effective(id)]
	}
	function connectorFields(id) {
		const lv = effective(id)
		return {level: lv, intervals: {...CONNECTOR_S[lv]}, report: REPORT_S[lv]}
	}
	function pointFreshMs(machineId) {
		// The breakdown is this server's own sampler. A server fixed slower than the system
		// still publishes that breakdown, so the guest window follows the server, not the system.
		return pointFresh(effective('server'), effective(machineId))
	}
	function snapshot() {
		const stored = {}
		for (const [id, ov] of Object.entries(overrides)) stored[id] = {level: ov.level, when: ov.when}
		return {level: systemLevel(), damaged, overrides: stored, listLevel: listLevel(), browser: BROWSER_MS}
	}
	function emit() {
		const snap = snapshot()
		for (const fn of listeners) {
			try {
				fn(snap)
			} catch {
				/* a listener must not block the save */
			}
		}
	}
	function canonical() {
		const stored = {}
		for (const [id, ov] of Object.entries(overrides)) stored[id] = {level: ov.level, when: ov.when}
		return `${JSON.stringify({level: systemLevel(), overrides: stored})}\n`
	}
	function capture() {
		return {level, overrides: {...overrides}, damaged}
	}
	function restore(prev) {
		level = prev.level
		overrides = prev.overrides
		damaged = prev.damaged
	}
	function apply(value) {
		level = value.level
		overrides = {}
		for (const [id, ov] of Object.entries(value.overrides)) overrides[id] = {level: ov.level, when: ov.when}
	}
	async function persist() {
		const text = canonical()
		await writeAtomic(file, text)
		await writeAtomic(`${file}.last`, text)
		damaged = false
		emit()
	}
	async function commit(prev) {
		try {
			await persist()
		} catch (error) {
			restore(prev)
			throw error
		}
	}

	async function load() {
		const quiet = {validate: validPace, label: 'omarchyd', log: () => {}}
		const main = await readJsonState(file, quiet)
		if (main.status === 'missing') {
			level = 'normal'
			overrides = {}
			damaged = false
			return snapshot()
		}
		if (main.status === 'ok') {
			apply(main.value)
			damaged = false
			const last = await readJsonState(`${file}.last`, quiet)
			if (last.status !== 'ok') await writeAtomic(`${file}.last`, canonical()).catch(() => {})
			return snapshot()
		}
		const last = await readJsonState(`${file}.last`, quiet)
		if (last.status === 'ok') {
			apply(last.value)
			damaged = false
			await writeAtomic(file, canonical()).catch(() => {})
			return snapshot()
		}
		level = 'ultra'
		overrides = {}
		damaged = true
		return snapshot()
	}

	async function setSystem(next) {
		if (!LEVELS.includes(next)) throw new RpcError('BAD_REQUEST', CHOOSE_LEVEL)
		const prev = capture()
		level = next
		await commit(prev)
		return snapshot()
	}
	async function setOverride(id, input) {
		if (!paceIdShape(id)) throw new RpcError('NOT_FOUND', NO_OVERRIDE)
		if (!LEVELS.includes(input?.level)) throw new RpcError('BAD_REQUEST', CHOOSE_LEVEL)
		if (!WHENS.includes(input?.when)) throw new RpcError('BAD_REQUEST', CHOOSE_WHEN)
		const prev = capture()
		overrides = {...overrides, [id]: {level: input.level, when: input.when}}
		await commit(prev)
		return snapshot()
	}
	async function clear(id) {
		if (!overrides[id]) throw new RpcError('NOT_FOUND', NO_OVERRIDE)
		const prev = capture()
		overrides = {...overrides}
		delete overrides[id]
		await commit(prev)
		return snapshot()
	}
	async function forget(id) {
		if (!overrides[id]) return false
		const prev = capture()
		overrides = {...overrides}
		delete overrides[id]
		await commit(prev)
		return true
	}
	// A container move keeps the moving container's rule, including over a rule
	// already stored on the destination.
	async function retarget(from, to) {
		if (!overrides[from] || from === to) return false
		if (!paceIdShape(to)) throw new RpcError('BAD_REQUEST', NO_OVERRIDE)
		const prev = capture()
		overrides = {...overrides, [to]: {...overrides[from]}}
		delete overrides[from]
		await commit(prev)
		return true
	}
	function subscribe(fn) {
		listeners.add(fn)
		return () => listeners.delete(fn)
	}

	return {
		load,
		snapshot,
		setSystem,
		setOverride,
		clear,
		forget,
		retarget,
		has: (id) => Boolean(overrides[id]),
		effective,
		hardware,
		fastest,
		vm,
		containerMs,
		watchMs,
		systemLevel,
		connectorFields,
		pointFreshMs,
		subscribe,
	}
}
