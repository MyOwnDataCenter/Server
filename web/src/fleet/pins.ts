
export type PinKind = 'machine' | 'vm' | 'app'

export type DashboardPin = {
	kind: PinKind
	id: string
	computer: string
}

export const PINS_KEY = 'omarchy-server:pins'

export function pinKey(pin: DashboardPin) {
	return `${pin.kind}:${pin.computer}:${pin.id}`
}

function isPin(value: unknown): value is DashboardPin {
	if (!value || typeof value !== 'object') return false
	const pin = value as DashboardPin
	return (pin.kind === 'machine' || pin.kind === 'vm' || pin.kind === 'app') && typeof pin.id === 'string' && pin.id.length > 0 && typeof pin.computer === 'string'
}

export function loadPins(raw: string | null): DashboardPin[] {
	if (!raw) return []
	try {
		const data = JSON.parse(raw) as unknown
		if (!Array.isArray(data)) return []
		return data.filter(isPin)
	} catch {
		return []
	}
}

const hasControl = (value: string) => [...value].some((ch) => {
	const code = ch.charCodeAt(0)
	return code < 32 || code === 127
})

export function cleanPins(value: unknown): DashboardPin[] | null {
	if (value == null) return null
	if (!Array.isArray(value)) return null
	const out: DashboardPin[] = []
	for (const row of value) {
		if (!isPin(row) || row.id.length > 200 || row.computer.length > 200) continue
		if (hasControl(row.id) || hasControl(row.computer)) continue
		const pin = {kind: row.kind, id: row.id, computer: row.computer}
		if (out.some((item) => pinKey(item) === pinKey(pin))) continue
		out.push(pin)
		if (out.length >= 40) break
	}
	return out
}

export function pinsToUpload(account: DashboardPin[] | null, local: readonly DashboardPin[]): DashboardPin[] | null {
	if (account != null) return null
	const kept = cleanPins([...local])
	if (!kept?.length) return null
	return kept
}

export function queuePinEdit(pending: {seen: DashboardPin[]; wanted: DashboardPin[]} | null, seen: readonly DashboardPin[], wanted: readonly DashboardPin[]) {
	if (!pending) return {seen: seen.map((pin) => ({...pin})), wanted: wanted.map((pin) => ({...pin}))}
	return {seen: pending.seen, wanted: wanted.map((pin) => ({...pin}))}
}

export function pinsAfterWait(account: readonly DashboardPin[] | null, seen: readonly DashboardPin[], wanted: readonly DashboardPin[]): {pins: DashboardPin[]; merge: boolean} | null {
	if (account == null) {
		if (!wanted.length) return null
		return {pins: wanted.map((pin) => ({...pin})), merge: true}
	}
	return {pins: rebasePins(seen, wanted, account), merge: false}
}

export function rebasePins(seen: readonly DashboardPin[], next: readonly DashboardPin[], account: readonly DashboardPin[]): DashboardPin[] {
	const seenKeys = new Set(seen.map(pinKey))
	const nextKeys = new Set(next.map(pinKey))
	const removed = new Set([...seenKeys].filter((key) => !nextKeys.has(key)))
	const added = next.filter((pin) => !seenKeys.has(pinKey(pin)))
	const out: DashboardPin[] = []
	const have = new Set<string>()
	for (const row of [...account, ...added]) {
		const key = pinKey(row)
		if (removed.has(key) || have.has(key)) continue
		have.add(key)
		out.push({kind: row.kind, id: row.id, computer: row.computer})
		if (out.length >= 40) break
	}
	return out
}

export function hasPin(pins: readonly DashboardPin[], pin: DashboardPin) {
	const key = pinKey(pin)
	return pins.some((row) => pinKey(row) === key)
}

export function togglePin(pins: readonly DashboardPin[], pin: DashboardPin): DashboardPin[] {
	const key = pinKey(pin)
	if (pins.some((row) => pinKey(row) === key)) return pins.filter((row) => pinKey(row) !== key)
	return [...pins, {kind: pin.kind, id: pin.id, computer: pin.computer}]
}

export function pinsStillThere(pins: readonly DashboardPin[], liveIds: ReadonlySet<string> | null): DashboardPin[] {
	if (!liveIds) return [...pins]
	return pins.filter((pin) => pin.kind === 'app' || liveIds.has(pin.id))
}

const COMPUTER_PIN_ID = /^[0-9a-f]{12}$/

export function visiblePins(pins: readonly DashboardPin[], liveIds: ReadonlySet<string> | null, containersListed: boolean): DashboardPin[] {
	if (!liveIds || containersListed) return pinsStillThere(pins, liveIds)
	const held = new Set(liveIds)
	for (const pin of pins) {
		if (pin.kind === 'machine' && !COMPUTER_PIN_ID.test(pin.id)) held.add(pin.id)
	}
	return pinsStillThere(pins, held)
}

export function removePin(pins: readonly DashboardPin[], pin: DashboardPin): DashboardPin[] {
	const key = pinKey(pin)
	return pins.filter((row) => pinKey(row) !== key)
}

export function replacePin(pins: readonly DashboardPin[], from: DashboardPin, to: DashboardPin): DashboardPin[] {
	if (!hasPin(pins, from) || pinKey(from) === pinKey(to)) return pins as DashboardPin[]
	const without = removePin(pins, from)
	if (hasPin(without, to)) return without
	return [...without, {kind: to.kind, id: to.id, computer: to.computer}]
}

const MOVE_JOB = /^[0-9a-f]{16}$/
export type PendingMovePin = {from: DashboardPin; to: DashboardPin}

export function rememberMove(pending: Record<string, PendingMovePin>, jobId: string, from: DashboardPin, to: DashboardPin): Record<string, PendingMovePin> {
	if (!MOVE_JOB.test(jobId) || !isPin(from) || !isPin(to)) return pending
	return {...pending, [jobId]: {from, to}}
}

type MoveJob = {id: string; state: string; kind?: string}

export function settleMovePins(pending: Record<string, PendingMovePin>, jobs: readonly MoveJob[], pins: readonly DashboardPin[]) {
	let next = pins as DashboardPin[]
	const left = {...pending}
	let dropped = false
	for (const [id, move] of Object.entries(pending)) {
		const job = jobs.find((row) => row.id === id)
		if (!job) continue
		if (job.state === 'running' || job.state === 'queued' || job.state === 'paused') continue
		if (job.state === 'done' && job.kind === 'guest') next = replacePin(next, move.from, move.to)
		delete left[id]
		dropped = true
	}
	return {pending: dropped ? left : pending, pins: next}
}
