// One history entry for a full-screen phone overlay (terminal or VM console).
// The system back gesture pops it. The on-screen Back button pops it only while that entry is still on top.
export const OVERLAY_HISTORY_KEY = 'omarchyOverlay'

// A popstate reveals the entry underneath. It closed us when that entry is not ours
// (a child entry popping back onto us must leave us open).
export function popstateClosesOverlay(revealed: Record<string, unknown> | null | undefined, id: string): boolean {
	return revealed?.[OVERLAY_HISTORY_KEY] !== id
}

// history.back() only when we have not already closed and our entry is still the current one.
export function overlayBackUsesHistory(closed: boolean, current: Record<string, unknown> | null | undefined, id: string): boolean {
	return !closed && current?.[OVERLAY_HISTORY_KEY] === id
}

// A machine page closed itself and a terminal or desktop is about to open.
// That overlay replaces the page's history entry. history.back() would run
// after the overlay's own entry and undo it. A rewrite to the parent first
// leaves the parent in history twice when nothing replaces it.
let handOffLength: number | null = null

export function handOffToOverlay(): void {
	handOffLength = globalThis.history.length
}

export function pushOverlayHistory(id: string): void {
	const nav = globalThis.history
	const here = globalThis.location?.href ?? ''
	if (nav.state?.[OVERLAY_HISTORY_KEY] === id) {
		handOffLength = null
		return
	}
	const replace = handOffLength != null && nav.length === handOffLength
	handOffLength = null
	const state = {[OVERLAY_HISTORY_KEY]: id}
	if (replace) nav.replaceState(state, '', here)
	else nav.pushState(state, '', here)
}
