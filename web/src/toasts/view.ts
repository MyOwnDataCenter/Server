// Rules for toasts. The screen renders these. It does not decide them.

// A short note used to leave after 2.6s. A quarter longer, so it can be read.
export const TOAST_NOTE_MS = 3_250

// A long press is half a second. Letting go then leaves the toast up for 15 seconds.
// While the pointer is down or resting on it, the server is asked to hold it for a minute
// so a refresh does not drop it before the person lets go.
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

// A problem that is still waiting, on screen or already on its way, is the same toast when
// the sentence and the link match. A note is never this, so it can be said again.
export function sameWaitingProblem(rows: readonly ToastRecord[], next: Pick<ToastRecord, 'text' | 'level' | 'expireAt' | 'href'>): boolean {
	if (next.level !== 'problem' || next.expireAt != null) return false
	const href = next.href ?? null
	return rows.some((row) => row.level === 'problem' && row.expireAt == null && row.text === next.text && (row.href ?? null) === href)
}

// A second report of a problem already on its way. If that save fails, one of them is sent.
// `id` is the provisional toast that owns the save. A note or an older save does not.
export type ProblemFlight = {id: string, again: boolean}

export function skipWaitingProblem(flight: ProblemFlight): ProblemFlight {
	return {id: flight.id, again: true}
}

// The save that started this flight may try once more, and only during the same sign-in.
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

// Where the countdown line starts, and how many milliseconds it has left to shrink to nothing.
export function toastBar(row: {at: number; expireAt: number | null}, now: number): {from: number; ms: number} | null {
	if (row.expireAt == null) return null
	const ms = row.expireAt - now
	if (!(ms > 0)) return null
	const span = row.expireAt - row.at
	if (!(span > 0)) return null
	return {from: Math.min(1, ms / span), ms}
}

// The moment a paused toast should disappear. `extra` is the linger after a long press.
export function toastAfterHold(remaining: number, extra: number, now: number): number {
	return now + Math.max(0, remaining) + Math.max(0, extra)
}

// A local hold wins over the server's time, including when the person lets go and the
// hold gets shorter than the minute we asked the server to keep.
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
