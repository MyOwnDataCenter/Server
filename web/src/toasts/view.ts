
export const TOAST_NOTE_MS = 3_250

export const TOAST_LONG_PRESS_MS = 500
export const TOAST_LINGER_MS = 15_000
export const TOAST_HOLD_MS = 60_000

export function toastExpireAt(at: number, error = false): number | null {
	if (error) return null
	return at + TOAST_NOTE_MS
}

export type ToastLevel = 'note' | 'problem'

export type ToastRecord = {
	id: string
	text: string
	at: number
	href: string | null
	expireAt: number | null
	level: ToastLevel
}

export function sameWaitingProblem(rows: readonly ToastRecord[], next: Pick<ToastRecord, 'text' | 'level' | 'expireAt' | 'href'>): boolean {
	if (next.level !== 'problem' || next.expireAt != null) return false
	const href = next.href ?? null
	return rows.some((row) => row.level === 'problem' && row.expireAt == null && row.text === next.text && (row.href ?? null) === href)
}

export type ProblemFlight = {id: string, again: boolean}

export function skipWaitingProblem(flight: ProblemFlight): ProblemFlight {
	return {id: flight.id, again: true}
}

export function retryOwnedProblem(flight: ProblemFlight | undefined, id: string, sameSession: boolean): boolean {
	return !!flight && flight.id === id && flight.again === true && sameSession
}

export function liveToasts(rows: readonly ToastRecord[], now: number): ToastRecord[] {
	return rows
		.filter((row) => row.expireAt == null || row.expireAt > now)
		.slice()
		.sort((a, b) => {
			const level = Number(b.level === 'problem') - Number(a.level === 'problem')
			return level || b.at - a.at
		})
}

export function toastSurface(input: {floating: boolean; covered: boolean}): 'bubble' | 'box' {
	return input.floating && !input.covered ? 'bubble' : 'box'
}

export function toastBar(row: {at: number; expireAt: number | null}, now: number): {from: number; ms: number} | null {
	if (row.expireAt == null) return null
	const ms = row.expireAt - now
	if (!(ms > 0)) return null
	const span = row.expireAt - row.at
	if (!(span > 0)) return null
	return {from: Math.min(1, ms / span), ms}
}

export function toastAfterHold(remaining: number, extra: number, now: number): number {
	return now + Math.max(0, remaining) + Math.max(0, extra)
}

export function applyToastHolds(rows: readonly ToastRecord[], holds: Readonly<Record<string, number>>): readonly ToastRecord[] {
	let next: ToastRecord[] | null = null
	rows.forEach((row, index) => {
		const held = holds[row.id]
		if (held == null || row.expireAt == null || held === row.expireAt) {
			if (next) next.push(row)
			return
		}
		if (!next) next = rows.slice(0, index)
		next.push({...row, expireAt: held})
	})
	return next ?? rows
}
