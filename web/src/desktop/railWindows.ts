// Pure helpers for correlating, placing, stacking, and restoring focus for secondary RAIL windows, modals, and portal dialogs.
import type {WindowRect} from './windowGeometry'

export const RAIL_DEFAULT_W = 1120
export const RAIL_DEFAULT_H = 740
export const RAIL_DIALOG_MIN_W = 320
export const RAIL_DIALOG_MIN_H = 180
const RAIL_MAIN_MIN_W = 380
const RAIL_MAIN_MIN_H = 260

const PORTAL_DIALOG_PATTERNS = [
	/^xdg-desktop-portal/i,
	/^org\.freedesktop\.impl\.portal\./i,
	/^zenity$/i,
	/^kdialog$/i,
	/^polkit/i,
	/authentication-agent/i,
	/^gcr-prompter$/i,
	/^pinentry/i,
	/^lxqt-policykit/i,
	/^hyprpolkitagent$/i,
]

export type RailOpenEvent = {
	address: string
	workspace?: string | number | null
	class?: string | null
	title?: string | null
	railWorkspace?: number | null
	onRail?: boolean
	claimedByLaunch?: boolean
	pid?: number | null
	size?: [number, number] | null
	at?: [number, number] | null
	floating?: boolean
	initiallyFloating?: boolean
}

export type OpenRailWinLike = {
	id: string
	kind: string
	z: number
	min: boolean
	workspace?: number
	x: number
	y: number
	w: number
	h: number
	payload?: {
		rail?: {
			address: string
			title: string
			appId?: string
			class?: string
			hasIcon?: boolean
			pid?: number
			parentId?: string
			dialog?: boolean
			nativeSize?: [number, number]
		}
	}
}

export type RailMatchKind = 'pid' | 'class' | 'portal' | 'rail-active'

export function isPortalDialogClass(cls?: string | null): boolean {
	const name = String(cls ?? '').trim()
	if (!name) return false
	return PORTAL_DIALOG_PATTERNS.some((re) => re.test(name))
}

export function matchRailSecondaryParent<T extends OpenRailWinLike>(
	evt: RailOpenEvent,
	wins: readonly T[],
	opts: {cachedRailWs?: number | null; activeWorkspace?: number | null; hyprShell?: boolean} = {},
): {parent: T; matchKind: RailMatchKind} | null {
	const addr = String(evt.address ?? '').trim().toLowerCase()
	if (!addr || evt.claimedByLaunch === true) return null

	let onRail: boolean
	if (typeof evt.onRail === 'boolean') {
		onRail = evt.onRail
	} else {
		const railWs = evt.railWorkspace ?? opts.cachedRailWs
		const msgWs = Number(evt.workspace)
		onRail = railWs != null && Number.isInteger(msgWs) && msgWs === railWs
	}
	if (!onRail) return null

	const railWins = wins.filter((w) => w.kind === 'rail' && w.payload?.rail?.address)
	if (railWins.length === 0) return null
	if (railWins.some((w) => w.payload!.rail!.address.toLowerCase() === addr)) return null

	const activeWs = opts.hyprShell && Number.isInteger(opts.activeWorkspace) ? Number(opts.activeWorkspace) : null
	const rank = (w: T) => {
		if (w.min) return 2
		if (activeWs != null && (w.workspace ?? 1) !== activeWs) return 1
		return 0
	}
	const ordered = [...railWins].sort((a, b) => rank(a) - rank(b) || b.z - a.z)

	if (typeof evt.pid === 'number' && Number.isInteger(evt.pid) && evt.pid > 0) {
		const byPid = ordered.find((w) => w.payload?.rail?.pid === evt.pid)
		if (byPid) return {parent: byPid, matchKind: 'pid'}
	}

	const cls = String(evt.class ?? '').trim().toLowerCase()
	if (cls) {
		const byClass = ordered.find((w) => w.payload?.rail?.class?.toLowerCase() === cls)
		if (byClass) return {parent: byClass, matchKind: 'class'}
	}

	// Cross-class portal/fallback: in Hyprland tiling shell, restrict to visible RAIL windows on the active workspace
	// so a portal dialog never opens invisibly on a background workspace.
	const fallbackCandidates =
		activeWs != null ? ordered.filter((w) => !w.min && (w.workspace ?? 1) === activeWs) : ordered.filter((w) => !w.min)
	const fallback = fallbackCandidates[0] ?? (activeWs == null ? ordered[0] : undefined)
	if (!fallback) return null

	return {
		parent: fallback,
		matchKind: isPortalDialogClass(cls) ? 'portal' : 'rail-active',
	}
}

export function computeRailSecondaryPlacement(
	evt: RailOpenEvent,
	parentRect: WindowRect,
	workArea: WindowRect,
	opts: {shell: 'gnome' | 'hyprland'; matchKind: RailMatchKind},
): {rect: WindowRect; isDialog: boolean; float: boolean; nativeSize?: [number, number]} {
	const rawW = Array.isArray(evt.size) ? Number(evt.size[0]) : Number.NaN
	const rawH = Array.isArray(evt.size) ? Number(evt.size[1]) : Number.NaN
	const hasNativeSize = Number.isFinite(rawW) && Number.isFinite(rawH) && rawW >= 160 && rawH >= 120

	// For unrelated cross-class windows (rail-active), only treat as a dialog when Hyprland natively floated it
	// or it is a known portal/dialog helper, so a small unrelated app window is not misclassified as a modal.
	const isDialog =
		opts.matchKind === 'portal' ||
		isPortalDialogClass(evt.class) ||
		evt.initiallyFloating === true ||
		(opts.matchKind !== 'rail-active' && hasNativeSize && rawW < RAIL_DEFAULT_W * 0.85 && rawH < RAIL_DEFAULT_H * 0.85)

	const marginX = isDialog ? 32 : 48
	const marginY = isDialog ? 32 : 40
	const maxW = Math.max(160, Math.min(workArea.w, workArea.w - marginX))
	const maxH = Math.max(120, Math.min(workArea.h, workArea.h - marginY))
	const minW = Math.min(isDialog ? RAIL_DIALOG_MIN_W : RAIL_MAIN_MIN_W, maxW)
	const minH = Math.min(isDialog ? RAIL_DIALOG_MIN_H : RAIL_MAIN_MIN_H, maxH)

	const baseW = hasNativeSize ? rawW : isDialog ? 720 : RAIL_DEFAULT_W
	const baseH = hasNativeSize ? rawH : isDialog ? 520 : RAIL_DEFAULT_H
	const w = Math.round(Math.max(minW, Math.min(maxW, baseW)))
	const h = Math.round(Math.max(minH, Math.min(maxH, baseH)))

	const rawX = isDialog ? Math.round(parentRect.x + (parentRect.w - w) / 2) : Math.round(parentRect.x + 28)
	const rawY = isDialog ? Math.round(parentRect.y + (parentRect.h - h) / 2) : Math.round(parentRect.y + 28)

	const padX = Math.min(8, Math.floor(Math.max(0, workArea.w - w) / 2))
	const padY = Math.min(8, Math.floor(Math.max(0, workArea.h - h) / 2))
	const x = Math.max(workArea.x + padX, Math.min(workArea.x + workArea.w - w - padX, rawX))
	const y = Math.max(workArea.y + padY, Math.min(workArea.y + workArea.h - h - padY, rawY))

	return {
		rect: {x, y, w, h},
		isDialog,
		float: opts.shell === 'hyprland' ? isDialog : false,
		nativeSize: hasNativeSize ? [Math.round(rawW), Math.round(rawH)] : undefined,
	}
}

// Collect descendant RAIL dialog window IDs owned by `rootId` (cycle-safe, ordered by ascending z
// so raising them after the parent keeps transient modals above their parent in their relative order).
export function collectRailDialogDescendants<T extends OpenRailWinLike>(
	wins: readonly T[],
	rootId: string,
	{includeMinimized = false}: {includeMinimized?: boolean} = {},
): string[] {
	const visited = new Set<string>([rootId])
	const queue: string[] = [rootId]
	const found: T[] = []
	while (queue.length > 0) {
		const cur = queue.shift()!
		for (const w of wins) {
			if (visited.has(w.id)) continue
			if (w.kind !== 'rail' || w.payload?.rail?.dialog !== true) continue
			if (w.payload.rail.parentId !== cur) continue
			if (!includeMinimized && w.min) continue
			visited.add(w.id)
			found.push(w)
			queue.push(w.id)
		}
	}
	found.sort((a, b) => a.z - b.z)
	return found.map((w) => w.id)
}

// Unified browser + native focus restoration decision when a window closes.
// Prefers topmost remaining sibling dialog before parent, and never steals native Hyprland focus
// when the closing window was unfocused or cleaned up after a compositor restart.
export function pickRailCloseFocusTarget<T extends OpenRailWinLike>(
	closing: T,
	wins: readonly T[],
	opts: {hadBrowserFocus: boolean; hyprShell: boolean; activeWorkspace: number; remoteInstanceChanged?: boolean},
): {browserNextId: string | null; preferNextOverOpener: boolean; nativeFocusAddress: string | null} {
	const remaining = wins
		.filter((x) => x.id !== closing.id && !x.min && (!opts.hyprShell || (x.workspace ?? 1) === opts.activeWorkspace))
		.sort((a, b) => b.z - a.z)

	if (!opts.hadBrowserFocus || opts.remoteInstanceChanged) {
		return {browserNextId: null, preferNextOverOpener: false, nativeFocusAddress: null}
	}

	const parentId = closing.kind === 'rail' ? closing.payload?.rail?.parentId : undefined
	if (parentId) {
		const sibling = remaining.find((x) => x.kind === 'rail' && x.payload?.rail?.parentId === parentId)
		const parent = remaining.find((x) => x.id === parentId)
		const preferred = sibling ?? parent
		if (preferred) {
			return {
				browserNextId: preferred.id,
				preferNextOverOpener: true,
				nativeFocusAddress: preferred.kind === 'rail' ? (preferred.payload?.rail?.address ?? null) : null,
			}
		}
	}

	return {
		browserNextId: remaining[0]?.id ?? null,
		preferNextOverOpener: false,
		nativeFocusAddress: null,
	}
}
