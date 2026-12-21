export const OVERLAY_HISTORY_KEY = 'omarchyOverlay'

export function popstateClosesOverlay(revealed: Record<string, unknown> | null | undefined, id: string): boolean {
	return revealed?.[OVERLAY_HISTORY_KEY] !== id
}

export function overlayBackUsesHistory(closed: boolean, current: Record<string, unknown> | null | undefined, id: string): boolean {
	return !closed && current?.[OVERLAY_HISTORY_KEY] === id
}

const HANDOFF_KEY = 'modcOverlayHandoff'
let handOffToken: string | null = null

export function handOffToOverlay(): void {
	const nav = globalThis.history
	const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
	const prev = nav.state && typeof nav.state === 'object' ? nav.state : {}
	nav.replaceState({...prev, [HANDOFF_KEY]: token}, '', globalThis.location?.href ?? '')
	handOffToken = token
}

export function historyIsOverlay(state: unknown): boolean {
	return !!state && typeof state === 'object' && typeof (state as Record<string, unknown>)[OVERLAY_HISTORY_KEY] === 'string'
}

export function pushOverlayHistory(id: string): void {
	const nav = globalThis.history
	const here = globalThis.location?.href ?? ''
	if (nav.state?.[OVERLAY_HISTORY_KEY] === id) {
		handOffToken = null
		return
	}
	const replace = historyIsOverlay(nav.state) || (handOffToken != null && nav.state?.[HANDOFF_KEY] === handOffToken)
	handOffToken = null
	const state = {[OVERLAY_HISTORY_KEY]: id}
	if (replace) nav.replaceState(state, '', here)
	else nav.pushState(state, '', here)
}
