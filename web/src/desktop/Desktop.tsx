// Desktop mode: Ubuntu (GNOME) by default — top bar, dock, icons, floating windows, Activities.
// Square tiles those same windows over the dock. Omarchy Super chords stay off until enabled.
import {serverPower} from '../power'
import {createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode} from 'react'
import {useAppTab} from '../appTab'
import {createPortal} from 'react-dom'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {SERVER_DESKTOP, logout, mutate, query, type Bootstrap, type Machine, type UserApp} from '../api'
import {HyprlandView, supportsWebCodecs, type HyprlandApp, type HyprlandStatus, type HyprlandWindow} from '../HyprlandView'
import {StreamProfilerSheet} from '../screens/StreamProfiler'
import {AppSheet} from '../AppSheet'
import {appFramePolicy} from '../appFrame'
import {askApp, explainProbe} from '../openApp'
import {appUrl, useAction, useApps, useBootstrap, useCpu, useMachines, useMemory, useNotifications, useUpdates, useUser} from '../data'
import {useServerReachable} from '../connection'
import {entrypointHost} from '../entrypointHost'
import {isOwner} from '../isOwner'
import {Icon, type IconName} from '../icons'
import {Apps} from '../screens/Apps'
import {OPEN_STORE, type StoreBinding} from '../fleet/openStore'
import {OPEN_TERMINAL, terminalRequest} from '../terminalEvent'
import {osLook} from '../osLook'
import {closeAssistantView, keepAssistantWindow, openAssistantView, resetAssistantTurn} from '../assistantTurn'
import {AssistantCharacterWidget} from '../character/widgets'
import {hasOpenDialog, pickFocusTarget, useDialogFocus, useInert, useMenuFocus} from '../focus'
import {rovingKeyDown, rovingTabIndex, TAB_SELECTOR} from '../roving'
import {ScreenErrorBoundary} from '../screenBoundary'
import {queryClearsOnSignOut} from '../signOutQueries'
import {ThemeModeButton} from '../theme/ThemeModeButton'
import {backgroundFitClass, nextWallLayers, settledWallLayers, wallLayerBackgroundSize, type WallLayer} from '../backgroundFit'
import {appOmarchyBackground} from '../omarchyAppTheme'
import {AppIcon, AssistantIcon, InWindow, PortalRoot, StatChip, StoreIcon, TerminalIcon, TerminalsIcon, VersionTag, customBackgroundUrl, omarchyBackgroundUrl, setLayoutPref, useConfirm, useOmarchyThemes, useToast, wallpaperUrl, type Prefs} from '../ui'
import {resetDeskConfig, solidOf, useDeskConfig, withTerminals, type DeskConfig, type DeskIcon} from './config'
import {placeableKeys} from './places'
import {OPEN_TOAST_PLACE, OPEN_TRANSFER, toastDeskKind} from '../toasts/open'
import {desktopIconKeyOpens, desktopIconKeysApply, iconSelectionClearsOnFocus} from './iconKeys'
import {iconsInView} from './iconsInView'
import {desktopMachineStatus, machineOpenAction} from './machineOpen'
import {agentIdFromScreen, joinedComputerScreen, openMachineTerminal} from './openScreen'
import {startAlreadyPending} from './startPending'
import {dockLabel} from './dockLabel'
import {extraWindowAction} from './extraWindow'
import {ignoreRepeatedDesktopShortcut} from './shortcutRepeat'
import {nextStarting, type StartingWatch} from './startingWatch'
import {LockChip, WorkspacePills} from './hyprland/Bar'
import {Cheatsheet} from './hyprland/Cheatsheet'
import {guestHasKeyboard, injectConsoleKey, keysymFromEvent, lastMinimizedOn, releaseConsoleSuper, topVisibleWindow} from './hyprland/consoleBridge'
import {CAPTURE_KEY, ONBOARDING_KEY, canUseKeyboardLock, chipIntent, grabToggleReleasesKeyboardLock, keyboardLockApi, onCaptureModeChange, onFullscreenChange, releaseKeyboardLock, resolveMode, toggleLock, type GrabState} from './hyprland/grab'
import {isSuper, resolveHyprKey, type Action} from './hyprland/keymap'
import {Launcher} from './hyprland/Launcher'
import {GAP, MIN_PANE, collapse, contains, dividers, firstLeaf, flipSplit, focusDir, insert as insertTile, isNode, moveWorkspace, placeTarget, ratioAt, reconcile, rects as tileRectsOf, remove as removeTile, setRatio, swapDir, swapIds, type Divider, type Node, type Path, type PlaceHit} from './hyprland/layout'
import {Onboarding} from './hyprland/Onboarding'
import {restoreWindows} from './restoreWindows'
import {loadWallpaper} from './wallpaperLoader'
import {sameShellWindows} from './extraWindow'
import {overviewEnterOpensApp} from './overviewEnter'
import {OPEN_SETTINGS, SHOW_SHELL_KEY, rememberAppearanceFocus, rememberSettingsPage, settingsPayloadFor, settingsRemountKey} from './settingsPage'
import {clampDragY, clampWindowRect} from './windowGeometry'
import {
	RAIL_DIALOG_MIN_H,
	RAIL_DIALOG_MIN_W,
	collectRailDialogDescendants,
	computeRailSecondaryPlacement,
	matchRailSecondaryParent,
	pickRailCloseFocusTarget,
	type RailOpenEvent,
} from './railWindows'
import {nextMaximizeSnap} from './windowSnap'
import {bindWindowScrollReset} from './winScroll'
import {startMinuteClock} from './clock'
import {sameWindowContent} from './windowContent'

const HINT_KEY = 'omarchy-server:desk-hint-closed'

const Files = lazy(() => import('../screens/Files').then((m) => ({default: m.Files})))
const TransferDetail = lazy(() => import('../transfers/TransferJobs').then((m) => ({default: m.TransferDetail})))
const ShareSheet = lazy(() => import('../screens/Files').then((m) => ({default: m.ShareSheet})))
const Store = lazy(() => import('../screens/Store').then((m) => ({default: m.Store})))
const Machines = lazy(() => import('../screens/Machines').then((m) => ({default: m.Machines})))
const MachineWindow = lazy(() => import('../screens/MachineWindow').then((m) => ({default: m.MachineWindow})))
const Terminals = lazy(() => import('../fleet/Terminals').then((m) => ({default: m.Terminals})))
const Home = lazy(() => import('../screens/Home').then((m) => ({default: m.Home})))
const Clips = lazy(() => import('../screens/Clips').then((m) => ({default: m.Clips})))
const More = lazy(() => import('../screens/More').then((m) => ({default: m.More})))
const Settings = lazy(() => import('../screens/Settings').then((m) => ({default: m.Settings})))
const TerminalTabs = lazy(() => import('../TerminalTabs').then((m) => ({default: m.TerminalTabs})))
const Assistant = lazy(() => import('../screens/Assistant').then((m) => ({default: m.Assistant})))
const Personalize = lazy(() => import('./Personalize').then((m) => ({default: m.Personalize})))
const Console = lazy(() => import('../Console').then((m) => ({default: m.Console})))
const SectionWindow = lazy(() => import('../machines/page/SectionWindow').then((m) => ({default: m.SectionWindow})))

function WinFallback() {
	return (
		<div className="win-empty">
			<span className="spinner" role="status" aria-label="Loading" />
		</div>
	)
}

// ---- model ---------------------------------------------------------------------------------
type RailPayload = {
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
type Kind = 'home' | 'files' | 'apps' | 'store' | 'terminal' | 'machines' | 'machine' | 'terminals' | 'system' | 'settings' | 'personalize' | 'assistant' | 'console' | 'clips' | 'transfer' | 'section' | 'app' | 'rail'
type Payload = {appId?: string; machineId?: string; name?: string; flat?: boolean; machine?: {kind: 'server' | 'computer' | 'guest' | 'container'; id: string}; machineIds?: string[]; rail?: RailPayload; path?: string; pinned?: boolean; transferId?: string; tab?: string; page?: string; pageNonce?: number; term?: {id: string; name?: string; icon?: string}; agent?: {id: string; name: string}; input?: string; store?: StoreBinding; section?: 'storage' | 'services' | 'backups'; host?: boolean}
type Snap = 'max' | 'left' | 'right' | null
type Rect = {x: number; y: number; w: number; h: number}
type Win = Rect & {id: string; kind: Kind; key: string; payload?: Payload; z: number; min: boolean; snap: Snap; born: number; workspace?: number; float?: boolean; minAt?: number}
type SysKind = Exclude<Kind, 'app' | 'console' | 'rail'>

const TOP = 34 // top bar height
const MIN_W = 380
const MIN_H = 260
const CELL_W = 104
const CELL_H = 112

// `bg` is the icon in the colourful themes; `tone` is the palette colour it takes in the others
// (Midnight, Neon, Ember, Daylight and the Omarchy desktop's own theme), see .sys-ico in styles.css.
export const SYS: Record<SysKind, {title: string; icon?: IconName; bg?: string; tone?: string; w: number; h: number}> = {
	home: {title: 'Home', icon: 'home-filled', bg: 'linear-gradient(150deg,#93c5fd,#1d4ed8 70%)', tone: 'var(--blue)', w: 860, h: 720},
	files: {title: 'Files', icon: 'folder-filled', bg: 'linear-gradient(150deg,#7cb4ff,#2563eb 70%)', tone: 'var(--blue)', w: 960, h: 660},
	apps: {title: 'Apps', icon: 'apps-filled', bg: 'linear-gradient(150deg,#c4b5fd,#7c3aed 70%)', tone: 'var(--mauve)', w: 800, h: 680},
	store: {title: 'App Store', w: 1040, h: 720},
	terminal: {title: 'Terminal', w: 860, h: 540},
	machines: {title: 'Machines', icon: 'machine-filled', bg: 'linear-gradient(150deg,#5eead4,#0f766e 70%)', tone: 'var(--teal)', w: 1180, h: 760},
	machine: {title: 'Machine', icon: 'machine-filled', bg: 'linear-gradient(150deg,#5eead4,#0f766e 70%)', tone: 'var(--teal)', w: 1040, h: 760},
	terminals: {title: 'Orchestrator', icon: 'terminals', bg: 'linear-gradient(150deg,#86efac,#15803d 70%)', tone: 'var(--green)', w: 980, h: 760},
	system: {title: 'System', icon: 'activity-filled', bg: 'linear-gradient(150deg,#fdba74,#c2410c 70%)', tone: 'var(--peach)', w: 820, h: 720},
	settings: {title: 'Settings', icon: 'settings', bg: 'linear-gradient(150deg,#cbd5e1,#475569 70%)', tone: 'var(--fg)', w: 760, h: 720},
	personalize: {title: 'Appearance', icon: 'palette', bg: 'linear-gradient(150deg,#f9a8d4,#be185d 70%)', tone: 'var(--pink)', w: 880, h: 720},
	assistant: {title: 'Assistant', icon: 'sparkle', bg: 'linear-gradient(150deg,#c4b5fd,#7c3aed 70%)', tone: 'var(--mauve)', w: 720, h: 640},
	clips: {title: 'Clip book', icon: 'clipboard', bg: 'linear-gradient(150deg,#5eead4,#0f766e 70%)', tone: 'var(--teal)', w: 760, h: 720},
	transfer: {title: 'Transfer', icon: 'move', bg: 'linear-gradient(150deg,#7cb4ff,#2563eb 70%)', tone: 'var(--blue)', w: 480, h: 560},
	section: {title: 'Section', icon: 'disk', bg: 'linear-gradient(150deg,#5eead4,#0f766e 70%)', tone: 'var(--teal)', w: 960, h: 720},
}
const isSys = (k: string): k is SysKind => Object.hasOwn(SYS, k)
const keyOf = (kind: Kind, p?: Payload) =>
	kind === 'app' ? `app:${p?.appId}` : kind === 'console' ? `console:${p?.machineId}` : kind === 'rail' ? `rail:${p?.rail?.address}` : kind === 'transfer' ? `transfer:${p?.transferId ?? ''}` : kind === 'section' ? `section:${p?.section ?? ''}:${p?.agent?.id ?? ''}` : kind === 'machines' && p?.flat ? 'machines:flat' : kind === 'machine' ? `machine:${p?.machine?.kind ?? ''}:${p?.machine?.id ?? ''}` : kind
// Dock/desktop items and windows: machines run as console windows, RAIL windows map to their native Linux app or address.
const itemOfWin = (w: Win) =>
	w.kind === 'console'
		? `machine:${w.payload?.machineId}`
		: w.kind === 'rail'
			? w.payload?.rail?.appId
				? `rail-app:${w.payload.rail.appId}`
				: `rail-win:${w.payload?.rail?.address}`
			: w.key

// The usable area (between the top bar and the dock). Updated as the dock moves or resizes.
let AREA = {t: TOP, l: 74, r: 0, b: 0}
const area = () => ({x: AREA.l, y: AREA.t, w: window.innerWidth - AREA.l - AREA.r, h: window.innerHeight - AREA.t - AREA.b})
const snapRect = (snap: Exclude<Snap, null>): Rect => {
	const a = area()
	if (snap === 'left') return {x: a.x, y: a.y, w: Math.floor(a.w / 2), h: a.h}
	if (snap === 'right') return {x: a.x + Math.floor(a.w / 2), y: a.y, w: Math.ceil(a.w / 2), h: a.h}
	return a
}
const isRailDialog = (win: Win) => win.kind === 'rail' && win.payload?.rail?.dialog === true
const minSizeOf = (win: Win) => (isRailDialog(win) ? {minW: RAIL_DIALOG_MIN_W, minH: RAIL_DIALOG_MIN_H} : {minW: MIN_W, minH: MIN_H})
const rectOf = (win: Win): Rect => (win.snap ? snapRect(win.snap) : clampWindowRect({x: win.x, y: win.y, w: win.w, h: win.h}, area(), minSizeOf(win)))

const dockThickness = (cfg: DeskConfig) => cfg.dock.iconSize + 26 + (cfg.dock.floating ? 14 : 0)
const reducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const LAYOUT_KEY = 'omarchy-server:hypr-layout'
const usable = () => ({x: AREA.l + GAP, y: AREA.t + GAP, w: Math.max(0, window.innerWidth - AREA.l - AREA.r - GAP * 2), h: Math.max(0, window.innerHeight - AREA.t - AREA.b - GAP * 2)})
function loadLayout(): {workspace: number; trees: Record<number, Node | null>} {
	try {
		const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '')
		const workspace = Number(raw?.workspace)
		const trees: Record<number, Node | null> = {}
		if (raw?.trees && typeof raw.trees === 'object') {
			for (const [k, v] of Object.entries(raw.trees as Record<string, unknown>)) {
				const n = Number(k)
				if (n >= 1 && n <= 9 && Number.isInteger(n)) trees[n] = isNode(v) ? v : null
			}
		}
		return {workspace: workspace >= 1 && workspace <= 9 ? workspace : 1, trees}
	} catch {
		return {workspace: 1, trees: {}}
	}
}

export function SysIcon({kind, size = 44}: {kind: string; size?: number}) {
	if (kind === 'store') return <StoreIcon size={size} />
	if (kind === 'terminal') return <TerminalIcon size={size} />
	if (kind === 'terminals') return <TerminalsIcon size={size} />
	if (kind === 'assistant') return <AssistantIcon size={size} />
	const s = isSys(kind) ? SYS[kind] : undefined
	return (
		<span className="app-icon sys-ico" style={{width: size, height: size, '--grad': s?.bg ?? '#555', '--tone': s?.tone ?? 'var(--fg)'} as CSSProperties}>
			<Icon name={s?.icon ?? 'window'} size={size * 0.52} stroke={1.8} />
		</span>
	)
}
function FolderIcon({path, size}: {path: string; size: number}) {
	const trash = path === '/Trash'
	return (
		<span className="app-icon folder-icon sys-ico" style={{width: size, height: size, '--grad': trash ? 'linear-gradient(150deg,#a1a1aa,#52525b 70%)' : 'linear-gradient(150deg,#93c5fd,#3b82f6 70%)', '--tone': trash ? 'var(--muted)' : 'var(--blue)'} as CSSProperties}>
			<Icon name={trash ? 'trash' : 'folder-filled'} size={size * 0.52} stroke={1.8} />
		</span>
	)
}
export const DESKTOP_KEY = 'machine:desktop'
export function MachineIcon({m, size}: {m?: Machine; size: number}) {
	const look = osLook(m?.osId)
	return (
		<span className="app-icon sys-ico os-ico" style={{width: size, height: size, '--grad': look.bg, '--tone': 'var(--accent)'} as CSSProperties}>
			<Icon name={look.icon} size={size * 0.52} stroke={1.8} />
		</span>
	)
}
function RailAppIcon({appId, name, hasIcon, size}: {appId?: string; name: string; hasIcon?: boolean; size: number}) {
	const [broken, setBroken] = useState(false)
	if (appId && hasIcon && !broken) {
		return (
			<img
				className="app-icon"
				src={`/api/hyprland/app-icon?id=${encodeURIComponent(appId)}`}
				alt={name}
				width={size}
				height={size}
				style={{width: size, height: size, objectFit: 'contain', borderRadius: Math.round(size * 0.22)}}
				onError={() => setBroken(true)}
			/>
		)
	}
	return (
		<span className="app-icon sys-ico" style={{width: size, height: size, '--grad': 'linear-gradient(150deg,#38bdf8,#4f46e5 70%)', '--tone': 'var(--accent)'} as CSSProperties}>
			<Icon name="gpu" size={size * 0.52} stroke={1.8} />
		</span>
	)
}

// ---- items: the things a dock slot or a desktop icon can point at ----------------------------------
export type ItemInfo = {key: string; label: string; icon: (size: number) => ReactNode; status?: 'running' | 'stopped' | 'busy'; missing?: boolean}
export function useItems() {
	const apps = useApps()
	const machines = useMachines()
	const user = useUser()
	const owner = isOwner(user.data)
	const canRail = owner && supportsWebCodecs()
	const hyprStatus = useQuery({
		queryKey: ['hyprland.status'],
		queryFn: () => query<HyprlandStatus>('hyprland.status'),
		enabled: canRail,
		staleTime: 60_000,
		retry: false,
	})
	const railReady = !!(canRail && hyprStatus.data?.available)
	const railAppsQ = useQuery({
		queryKey: ['hyprland.apps'],
		queryFn: () => query<HyprlandApp[]>('hyprland.apps'),
		enabled: railReady,
		staleTime: 60_000,
		retry: false,
	})
	const railWinsQ = useQuery({
		queryKey: ['hyprland.windows'],
		queryFn: () => query<HyprlandWindow[]>('hyprland.windows'),
		enabled: railReady,
		staleTime: 5_000,
		refetchInterval: 10_000,
		retry: false,
	})
	const appList = useMemo(() => apps.data ?? [], [apps.data])
	const machineList = useMemo(() => machines.data ?? [], [machines.data])
	const railApps = useMemo(() => railAppsQ.data ?? [], [railAppsQ.data])
	const railWindows = useMemo(() => railWinsQ.data ?? [], [railWinsQ.data])
	const info = useCallback(
		(key: string): ItemInfo => {
			if (isSys(key)) return {key, label: SYS[key].title, icon: (s) => <SysIcon kind={key} size={s} />, missing: (key === 'terminal' || key === 'terminals') && !owner}
			if (key.startsWith('app:')) {
				const a = appList.find((x) => x.id === key.slice(4))
				const up = !!a && (a.state === 'ready' || a.state === 'running')
				return {
					key,
					label: a?.name ?? key.slice(4),
					icon: (s) => <AppIcon src={a?.icon} name={a?.name ?? key.slice(4)} size={s} dim={!!a && !up} />,
					status: !a ? undefined : up ? 'running' : a.state === 'stopped' ? 'stopped' : 'busy',
					missing: apps.isSuccess && !a,
				}
			}
			if (key.startsWith('rail-app:')) {
				const id = key.slice(9)
				const a = railApps.find((x) => x.id === id)
				return {
					key,
					label: a?.name ?? id,
					icon: (s) => <RailAppIcon appId={id} name={a?.name ?? id} hasIcon={a?.hasIcon} size={s} />,
					missing: !owner || (railAppsQ.isSuccess && !a),
				}
			}
			if (key.startsWith('rail-win:')) {
				const addr = key.slice(9)
				const rw = railWindows.find((x) => x.address === addr)
				const matchedApp = rw ? railApps.find((a) => a.wmClass && a.wmClass.toLowerCase() === rw.class.toLowerCase()) : undefined
				return {
					key,
					label: rw?.title ?? 'Linux Window',
					icon: (s) => <RailAppIcon appId={matchedApp?.id} name={rw?.title ?? 'Linux Window'} hasIcon={matchedApp?.hasIcon} size={s} />,
					status: rw ? 'running' : undefined,
				}
			}
			// The server's own Omarchy desktop (Machines → Consoles), for a quick icon or dock slot.
			if (key === DESKTOP_KEY) return {key, label: 'Desktop', icon: (s) => <MachineIcon m={SERVER_DESKTOP} size={s} />, status: 'running', missing: !owner}
			if (key.startsWith('machine:')) {
				const m = machineList.find((x) => x.id === key.slice(8))
				return {
					key,
					label: m?.name ?? 'Machine',
					icon: (s) => <MachineIcon m={m} size={s} />,
					status: desktopMachineStatus(m?.state),
					missing: machines.isSuccess && !m,
				}
			}
			if (key.startsWith('section:')) {
				const part = key.split(':')[1] ?? ''
				const label = part === 'storage' ? 'Storage' : part === 'backups' ? 'Backups' : part === 'services' ? 'Services' : 'Section'
				return {key, label, icon: (s) => <SysIcon kind="section" size={s} />}
			}
			if (key.startsWith('folder:')) {
				const path = key.slice(7)
				const label = path === '/Home' ? 'Home folder' : path === '/Trash' ? 'Trash' : path.slice(path.lastIndexOf('/') + 1)
				return {key, label, icon: (s) => <FolderIcon path={path} size={s} />}
			}
			return {key, label: key, icon: (s) => <SysIcon kind="window" size={s} />, missing: true}
		},
		[appList, machineList, railApps, railWindows, owner, apps.isSuccess, machines.isSuccess, railAppsQ.isSuccess],
	)
	return {info, appList, machineList, railApps, railWindows, railReady, owner}
}

// ---- can an app be shown inside a window? --------------------------------------------------------
export type FrameVerdict = 'window' | 'tab' | 'signin' | 'unknown'
type FrameInfo = {results: Record<string, FrameVerdict>; relay: Record<string, boolean>; sso: boolean; remote: boolean}
export function useAppFrame(ids: string[]) {
	const key = [...ids].sort().join(',')
	return useQuery({
		queryKey: ['app-frame', key],
		queryFn: () =>
			fetch(`/api/app-frame?apps=${encodeURIComponent(key)}`, {credentials: 'same-origin'})
				.then((r) => (r.ok ? r.json() : {}))
				.then((b: Partial<FrameInfo>): FrameInfo => ({results: b?.results ?? {}, relay: b?.relay ?? {}, sso: !!b?.sso, remote: !!b?.remote})),
		enabled: ids.length > 0,
		staleTime: 5 * 60 * 1000,
		refetchOnWindowFocus: true,
	})
}

// ---- context: lets screens open things as windows ----------------------------------------------
type OpenOpts = {newWindow?: boolean; rect?: Rect; float?: boolean; workspace?: number}
type DesktopApi = {
	open: (kind: Kind, payload?: Payload, opts?: OpenOpts) => void
	launch: (app: UserApp) => void
	/** A Desktop window. Machine buttons open it through openRemoteDesktop. */
	openConsole: (machineId: string, name?: string) => void
	openTerminal: (app?: {id: string; name?: string; icon?: string}, input?: string, agent?: {id: string; name: string}) => void
	openItem: (key: string) => void
	close: (id: string) => void
	addIcon: (key: string, at?: {x: number; y: number}) => void
	removeIcon: (key: string) => void
	pin: (key: string) => void
	unpin: (key: string) => void
}
const DesktopContext = createContext<DesktopApi | null>(null)
export const useDesktop = () => useContext(DesktopContext)

function load<T>(key: string, fallback: T): T {
	try {
		const v = localStorage.getItem(key)
		return v ? (JSON.parse(v) as T) : fallback
	} catch {
		return fallback
	}
}
function save(key: string, v: unknown) {
	try {
		localStorage.setItem(key, JSON.stringify(v))
	} catch {
		/* storage full or private mode */
	}
}
const STORE_KEY = 'omarchy-server:desktop'

function useViewport() {
	const [vp, setVp] = useState({w: window.innerWidth, h: window.innerHeight})
	useEffect(() => {
		const on = () => setVp({w: window.innerWidth, h: window.innerHeight})
		window.addEventListener('resize', on)
		return () => window.removeEventListener('resize', on)
	}, [])
	return vp
}

// Desktop icon grid (column by column from the top-left, like Ubuntu).
const gridOrigin = () => ({x: AREA.l + 14, y: AREA.t + 14})
const gridSize = () => ({cols: Math.max(1, Math.floor((area().w - 28) / CELL_W)), rows: Math.max(1, Math.floor((area().h - 28) / CELL_H))})
function freeCell(icons: DeskIcon[], near?: {col: number; row: number}) {
	const {cols, rows} = gridSize()
	const taken = new Set(icons.map((i) => `${i.col},${i.row}`))
	if (near) {
		let best: {col: number; row: number; d: number} | null = null
		for (let c = 0; c < cols; c++)
			for (let r = 0; r < rows; r++) {
				if (taken.has(`${c},${r}`)) continue
				const d = (c - near.col) ** 2 + (r - near.row) ** 2
				if (!best || d < best.d) best = {col: c, row: r, d}
			}
		if (best) return {col: best.col, row: best.row}
	}
	for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) if (!taken.has(`${c},${r}`)) return {col: c, row: r}
	return {col: 0, row: icons.length}
}
const cellAt = (x: number, y: number) => {
	const o = gridOrigin()
	const {cols, rows} = gridSize()
	return {col: Math.max(0, Math.min(cols - 1, Math.round((x - o.x - CELL_W / 2) / CELL_W))), row: Math.max(0, Math.min(rows - 1, Math.round((y - o.y - CELL_H / 2) / CELL_H)))}
}

type MenuItem = {label: string; icon?: IconName; onClick: () => void; danger?: boolean; disabled?: boolean} | 'sep'
type Menu = {x: number; y: number; title?: string; items: MenuItem[]; opener?: HTMLElement | null}

// ---- the desktop -------------------------------------------------------------------------------
export function Desktop({boot, prefs, setPrefs, onSignedOut, reopenAssistant}: {boot: Bootstrap; prefs: Prefs; setPrefs: (p: Prefs) => void; onSignedOut: () => void; reopenAssistant?: boolean}) {
	useViewport()
	const user = useUser()
	const [cfg, setCfg] = useDeskConfig()
	const {info, appList, machineList, railApps, railWindows, railReady, owner} = useItems()
	const [wins, setWins] = useState<Win[]>(() => restoreWindows<Win>(load<unknown>(STORE_KEY, [])))
	const [overview, setOverview] = useState<null | 'windows' | 'apps'>(null)
	const [topMenu, setTopMenu] = useState<null | 'clock' | 'system'>(null)
	const [menu, setMenu] = useState<Menu | null>(null)
	// A desktop folder's network sharing (right-click → Share on network).
	const [shareFor, setShareFor] = useState<{path: string; name: string} | null>(null)
	const [preview, setPreview] = useState<Rect | null>(null)
	const [dragging, setDragging] = useState(false)
	const [placeOver, setPlaceOver] = useState<string | null>(null)
	const [starting, setStarting] = useState<StartingWatch[]>([])
	const startingRef = useRef(starting)
	startingRef.current = starting
	const startingFlightRef = useRef(new Set<string>())
	const hypr = cfg.shell === 'hyprland'
	const superKeys = hypr && cfg.omarchySuperKeys === true
	const [shellGen, setShellGen] = useState(0)
	const [hyprWs, setHyprWs] = useState(() => loadLayout().workspace)
	const [trees, setTrees] = useState<Record<number, Node | null>>(() => loadLayout().trees)
	const [grab, setGrab] = useState<GrabState>(() => {
		const secure = typeof window !== 'undefined' && window.isSecureContext
		const hasLock = typeof navigator !== 'undefined' && !!keyboardLockApi()
		let stored: string | null = null
		try {
			stored = localStorage.getItem(CAPTURE_KEY)
		} catch {
			/* private */
		}
		return {keysLocked: false, method: 'none', mode: resolveMode(stored, secure, hasLock)}
	})
	const [launcher, setLauncher] = useState(false)
	// Single shared desktop audio mute state: PipeWire @DEFAULT_MONITOR@ is global, so at most one RAIL window streams PCM audio.
	const [railAudioMuted, setRailAudioMuted] = useState(false)
	const [streamProfilerOpen, setStreamProfilerOpen] = useState(false)
	const toggleRailMute = useCallback(() => {
		setRailAudioMuted((m) => !m)
	}, [])
	const primaryRailAudioId = useMemo(() => {
		if (railAudioMuted) return null
		const railWins = wins.filter((w) => w.kind === 'rail' && !w.min)
		if (!railWins.length) return null
		railWins.sort((a, b) => b.z - a.z)
		return railWins[0].id
	}, [wins, railAudioMuted])
	const [cheatsheet, setCheatsheet] = useState(false)
	const [onboard, setOnboard] = useState(() => {
		try {
			return superKeys && !localStorage.getItem(ONBOARDING_KEY)
		} catch {
			return superKeys
		}
	})
	const zTop = useRef(Math.max(10, ...wins.map((w) => w.z)))
	const minSeq = useRef(Math.max(0, ...wins.map((w) => w.minAt ?? 0)))
	const winsRef = useRef(wins)
	winsRef.current = wins
	const winElsRef = useRef(new Map<string, HTMLDivElement>())
	const winOpenersRef = useRef(new Map<string, HTMLElement | null>())
	const overviewOpenerRef = useRef<HTMLElement | null>(null)
	const focusSeqRef = useRef(0)
	const [focusReq, setFocusReq] = useState<{id: string; seq: number} | null>(null)
	const pendingRestoreRef = useRef<{opener: HTMLElement | null; nextId: string | null; itemKey: string} | null>(null)
	const [restoreSeq, setRestoreSeq] = useState(0)
	const hyprWsRef = useRef(hyprWs)
	hyprWsRef.current = hyprWs
	const treesRef = useRef(trees)
	treesRef.current = trees
	const runHyprRef = useRef<(act: Action) => void>(() => {})
	const hyprRef = useRef(hypr)
	hyprRef.current = hypr
	const hyprPrev = useRef(hypr)
	const superKeysPrev = useRef(superKeys)
	// The focused tile on a workspace: the top tiled window there (what a new window splits).
	const topTileOn = (ws: number, except?: string) =>
		winsRef.current.filter((x) => x.id !== except && !x.min && !x.float && (x.workspace ?? 1) === ws).sort((a, b) => b.z - a.z)[0]
	const lastConsoleRef = useRef<string | null>(null)
	const releaseLastConsole = () => {
		if (!lastConsoleRef.current) return
		releaseConsoleSuper(lastConsoleRef.current)
		lastConsoleRef.current = null
	}
	const toast = useToast()
	const confirm = useConfirm()
	const qc = useQueryClient()

	// Reserve space for the dock (unless it hides itself). Square tiles over the same dock.
	const thick = dockThickness(cfg)
	const reserve = cfg.dock.autohide ? 0 : thick
	AREA = {t: TOP + (cfg.dock.position === 'top' ? reserve : 0), l: cfg.dock.position === 'left' ? reserve : 0, r: cfg.dock.position === 'right' ? reserve : 0, b: cfg.dock.position === 'bottom' ? reserve : 0}

	useEffect(() => save(STORE_KEY, wins.filter((w) => w.kind !== 'terminal' && w.kind !== 'console' && w.kind !== 'rail')), [wins])
	useEffect(() => {
		try {
			localStorage.setItem(LAYOUT_KEY, JSON.stringify({workspace: hyprWs, trees}))
		} catch {
			/* private */
		}
	}, [hyprWs, trees])
	useEffect(() => {
		try {
			localStorage.setItem(CAPTURE_KEY, grab.mode)
		} catch {
			/* private */
		}
	}, [grab.mode])
	useEffect(() => {
		document.documentElement.classList.add('desk-mode')
		return () => document.documentElement.classList.remove('desk-mode')
	}, [])
	useEffect(() => {
		if (superKeys) {
			try {
				if (!localStorage.getItem(ONBOARDING_KEY)) setOnboard(true)
			} catch {
				setOnboard(true)
			}
		}
	}, [superKeys])
	useEffect(() => {
		if (superKeysPrev.current && !superKeys) {
			setGrab((s) => {
				if (s.method === 'keyboard-lock') void releaseKeyboardLock()
				if (!s.keysLocked && s.method === 'none') return s
				return {...s, keysLocked: false, method: 'none'}
			})
		}
		superKeysPrev.current = superKeys
	}, [superKeys])

	const onWs = (w: Win) => (w.workspace ?? 1) === hyprWs
	const visible = wins.filter((w) => !w.min && (!hypr || onWs(w)))
	const active = visible.length ? visible.reduce((a, b) => (b.z > a.z ? b : a)) : null
	const hiddenIds = (workspace: number, list = winsRef.current) => new Set(list.filter((w) => (w.min || w.float) && (w.workspace ?? 1) === workspace).map((w) => w.id))
	const tiled = hypr ? tileRectsOf(collapse(isNode(trees[hyprWs]) ? trees[hyprWs] : null, hiddenIds(hyprWs, wins)), usable()) : {}
	const tileBoxes = () => {
		const ws = hyprWsRef.current
		return tileRectsOf(collapse(isNode(treesRef.current[ws]) ? treesRef.current[ws] : null, hiddenIds(ws)), usable())
	}
	const placeHits = (): PlaceHit[] => {
		const ws = hyprWsRef.current
		const boxes = tileBoxes()
		const hits: PlaceHit[] = []
		for (const w of winsRef.current) {
			if (w.min || (w.workspace ?? 1) !== ws) continue
			if (w.float || w.snap === 'max') hits.push({id: null, z: w.z, rect: rectOf(w)})
			else if (boxes[w.id]) hits.push({id: w.id, z: w.z, rect: boxes[w.id]})
		}
		return hits
	}
	const beginPlace = (id: string, e: ReactPointerEvent) => {
		if (!superKeys || e.button !== 0) return
		e.preventDefault()
		const origin = {x: e.clientX, y: e.clientY}
		let moved = false
		let done = false
		setDragging(true)
		try {
			e.currentTarget.setPointerCapture(e.pointerId)
		} catch {
			/* capture is best-effort */
		}
		const finish = (commit: boolean, x: number, y: number) => {
			if (done) return
			done = true
			window.removeEventListener('pointermove', move)
			window.removeEventListener('pointerup', up)
			window.removeEventListener('pointercancel', cancel)
			setDragging(false)
			setPlaceOver(null)
			if (!commit || !moved) return
			const onto = placeTarget(placeHits(), x, y)
			if (!onto || onto === id) return
			const ws = hyprWsRef.current
			setTrees((ts) => {
				const next = swapIds(ts[ws] ?? null, id, onto)
				return next === (ts[ws] ?? null) ? ts : {...ts, [ws]: next}
			})
			focus(id)
		}
		const move = (ev: PointerEvent) => {
			if (Math.abs(ev.clientX - origin.x) + Math.abs(ev.clientY - origin.y) > 4) moved = true
			const onto = placeTarget(placeHits(), ev.clientX, ev.clientY)
			setPlaceOver(onto && onto !== id ? onto : null)
		}
		const up = (ev: PointerEvent) => finish(true, ev.clientX, ev.clientY)
		const cancel = () => finish(false, 0, 0)
		window.addEventListener('pointermove', move)
		window.addEventListener('pointerup', up)
		window.addEventListener('pointercancel', cancel)
	}
	const tiledRef = useRef(tiled)
	tiledRef.current = tiled
	const railAppsRef = useRef(railApps)
	railAppsRef.current = railApps

	// -- window operations --
	const registerWinEl = useCallback((id: string, node: HTMLDivElement | null) => {
		if (node) winElsRef.current.set(id, node)
		else winElsRef.current.delete(id)
	}, [])
	const captureWindowOpener = useCallback(() => {
		const activeEl = document.activeElement
		if (activeEl instanceof HTMLElement && activeEl.closest('.ov-layer')) return overviewOpenerRef.current
		return activeEl instanceof HTMLElement && activeEl !== document.body ? activeEl : null
	}, [])
	const dropFromTrees = (id: string) =>
		setTrees((ts) => {
			const next = {...ts}
			for (const k of Object.keys(next)) next[Number(k)] = removeTile(next[Number(k)] ?? null, id)
			return next
		})
	const focus = useCallback((id: string, opts?: {moveFocus?: boolean}) => {
		const found = winsRef.current.find((x) => x.id === id)
		if (found?.kind === 'assistant') openAssistantView()
		if (hyprRef.current && found) {
			if ((found.workspace ?? 1) !== hyprWsRef.current) setHyprWs(found.workspace ?? 1)
			if (found.min && !found.float) {
				const ws = found.workspace ?? 1
				const focused = topTileOn(ws, id)
				setTrees((ts) => {
					const t = ts[ws] ?? null
					if (contains(t, id)) return ts
					return {...ts, [ws]: insertTile(t, focused?.id ?? firstLeaf(t), id, usable(), GAP, hiddenIds(ws))}
				})
			}
		}
		// Keep transient RAIL dialogs stacked above their parent (and restore them together when unminimizing a parent).
		const childDialogIds =
			found?.kind === 'rail' ? collectRailDialogDescendants(winsRef.current, id, {includeMinimized: !!found.min}) : []
		const childDialogSet = new Set(childDialogIds)
		const topDialogId = childDialogIds.length ? childDialogIds[childDialogIds.length - 1] : null
		setWins((ws) => {
			const w = ws.find((x) => x.id === id)
			if (!w) return ws
			const allIds = new Set([id, ...childDialogIds])
			const top =
				ws.every((x) => allIds.has(x.id) || x.min || x.z < w.z) &&
				childDialogIds.every((cid) => {
					const cw = ws.find((x) => x.id === cid)
					return !cw || (!cw.min && cw.z > w.z)
				})
			if (top && !w.min) return ws
			zTop.current += 1
			const zMap = new Map<string, number>([[id, zTop.current]])
			for (const cid of childDialogIds) {
				zTop.current += 1
				zMap.set(cid, zTop.current)
			}
			return ws.map((x) => {
				const nextZ = zMap.get(x.id)
				if (nextZ == null) return x
				if (x.id === id || childDialogSet.has(x.id)) return {...x, z: nextZ, min: false, minAt: undefined}
				return x
			})
		})
		if (opts?.moveFocus && found) {
			setFocusReq({id: topDialogId ?? id, seq: ++focusSeqRef.current})
		}
	}, [])
	const update = useCallback((id: string, patch: Partial<Win>) => setWins((ws) => ws.map((w) => (w.id === id ? {...w, ...patch} : w))), [])
	const scheduleRestore = (id: string, opts?: {remoteInstanceChanged?: boolean}) => {
		const w = winsRef.current.find((x) => x.id === id)
		if (!w) return null
		const winEl = winElsRef.current.get(id)
		const activeEl = document.activeElement
		const hadFocus = !activeEl || activeEl === document.body || (winEl?.contains(activeEl) ?? false)
		const decision = pickRailCloseFocusTarget(w, winsRef.current, {
			hadBrowserFocus: hadFocus,
			hyprShell: hyprRef.current,
			activeWorkspace: hyprWsRef.current,
			remoteInstanceChanged: opts?.remoteInstanceChanged,
		})
		if (!hadFocus || opts?.remoteInstanceChanged) return decision
		pendingRestoreRef.current = {
			opener: decision.preferNextOverOpener ? null : (winOpenersRef.current.get(id) ?? null),
			nextId: decision.browserNextId,
			itemKey: itemOfWin(w),
		}
		setRestoreSeq((n) => n + 1)
		return decision
	}
	const scheduleRestoreRef = useRef(scheduleRestore)
	scheduleRestoreRef.current = scheduleRestore
	const lastHyprInstanceRef = useRef<string | null>(null)
	const pendingRailModalsRef = useRef<{evt: RailOpenEvent; at: number}[]>([])
	const removeWinLocally = useCallback((id: string, opts?: {remoteInstanceChanged?: boolean}) => {
		const decision = scheduleRestoreRef.current(id, opts)
		winOpenersRef.current.delete(id)
		dropFromTrees(id)
		setWins((ws) => ws.filter((x) => x.id !== id))
		if (decision?.nativeFocusAddress) {
			mutate('hyprland.dispatch', {action: 'focus', address: decision.nativeFocusAddress}).catch(() => {})
		}
	}, [])
	const close = useCallback((id: string, opts?: {remote?: boolean; remoteInstanceChanged?: boolean}) => {
		const w = winsRef.current.find((x) => x.id === id)
		if (w && keepAssistantWindow(w.kind)) {
			scheduleRestoreRef.current(id)
			minSeq.current += 1
			update(id, {min: true, minAt: minSeq.current})
			closeAssistantView()
			return
		}
		if (w?.kind === 'rail' && w.payload?.rail?.address && !opts?.remote) {
			const addr = w.payload.rail.address
			// Keep wrapper alive until Hyprland confirms close (via closewindow SSE or strict inventory) so unsaved-changes prompts or dispatch errors never orphan the native window.
			mutate('hyprland.dispatch', {action: 'close', address: addr})
				.then(() => {
					window.setTimeout(() => {
						if (!winsRef.current.some((x) => x.id === id)) return
						query<HyprlandWindow[]>('hyprland.windows', {strict: true})
							.then((list) => {
								if (!list.some((rw) => rw.address.toLowerCase() === addr.toLowerCase())) {
									removeWinLocally(id)
								}
							})
							.catch(() => {})
					}, 350)
				})
				.catch((e: Error) => toast(e.message, true))
			return
		}
		removeWinLocally(id, {remoteInstanceChanged: opts?.remoteInstanceChanged})
	}, [update, removeWinLocally, toast])
	const fleetMachines = useMachines()
	const swarmAgents = useQuery({queryKey: ['swarm.list'], queryFn: () => query<{id: string}[]>('swarm.list'), refetchInterval: 5000})
	useEffect(() => {
		const gone: string[] = []
		for (const w of winsRef.current) {
			if (w.kind === 'section') {
				const section = w.payload?.section
				const host = w.payload?.host === true
				const agentId = w.payload?.agent?.id
				if (!section || (!host && !agentId)) {
					gone.push(w.id)
					continue
				}
				if (agentId && swarmAgents.isSuccess && !swarmAgents.data?.some((a) => a.id === agentId)) gone.push(w.id)
			} else if (w.kind === 'console') {
				const id = w.payload?.machineId
				if (!id || id === 'desktop') continue
				const agentId = agentIdFromScreen(id)
				if (agentId) {
					if (swarmAgents.isSuccess && !swarmAgents.data?.some((a) => a.id === agentId)) gone.push(w.id)
				} else if (fleetMachines.isSuccess && !fleetMachines.data?.some((m) => m.id === id)) gone.push(w.id)
			}
		}
		for (const id of gone) close(id)
	}, [close, fleetMachines.isSuccess, fleetMachines.data, swarmAgents.isSuccess, swarmAgents.data])
	const minimize = useCallback((id: string) => {
		const w = winsRef.current.find((x) => x.id === id)
		if (w?.kind === 'assistant') closeAssistantView()
		const childDialogIds = w?.kind === 'rail' ? collectRailDialogDescendants(winsRef.current, id) : []
		scheduleRestoreRef.current(id)
		minSeq.current += 1
		const seq = minSeq.current
		if (childDialogIds.length > 0) {
			const toMin = new Set([id, ...childDialogIds])
			setWins((ws) => ws.map((x) => (toMin.has(x.id) ? {...x, min: true, minAt: seq} : x)))
			return
		}
		update(id, {min: true, minAt: seq})
	}, [update])

	useEffect(() => {
		if (!focusReq) return
		const node = winElsRef.current.get(focusReq.id)
		if (node && !node.contains(document.activeElement)) {
			node.focus({preventScroll: true})
		}
	}, [focusReq])
	useEffect(() => {
		if (!restoreSeq) return
		const req = pendingRestoreRef.current
		pendingRestoreRef.current = null
		if (!req) return
		const escapeCss = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape : (s: string) => s.replace(/["\\]/g, '\\$&')
		const target = pickFocusTarget([
			req.opener,
			req.nextId ? winElsRef.current.get(req.nextId) : null,
			document.querySelector<HTMLElement>(`.dock-item[data-key="${escapeCss(req.itemKey)}"]`),
			document.querySelector<HTMLElement>('.desk-surface'),
			document.querySelector<HTMLElement>('.activities'),
		])
		target?.focus?.({preventScroll: true})
	}, [restoreSeq])

	const open = useCallback<DesktopApi['open']>(
		(kind, payload, opts) => {
			const opener = captureWindowOpener()
			setOverview(null)
			setMenu(null)
			setTopMenu(null)
			const settingsPayload = kind === 'settings' && payload?.page ? settingsPayloadFor(payload.page, Date.now()) : null
			if (settingsPayload) {
				try {
					rememberSettingsPage(sessionStorage, settingsPayload.page)
				} catch {
					/* private mode */
				}
			}
			const storedPayload = settingsPayload ?? payload
			const key = keyOf(kind, storedPayload)
			const multi = kind === 'files' || kind === 'terminal'
			const sameKey = winsRef.current.filter((w) => w.key === key)
			const existing = (kind === 'terminal' ? sameShellWindows(sameKey, payload?.term, payload?.agent) : sameKey).sort((a, b) => b.z - a.z)[0]
			if (existing && !(multi && opts?.newWindow)) {
				if (kind === 'personalize' && payload?.tab) update(existing.id, {payload})
				if (kind === 'store') update(existing.id, {payload: storedPayload})
				if (kind === 'machines') update(existing.id, {payload: storedPayload ?? {}})
				if (settingsPayload) update(existing.id, {payload: settingsPayload})
				if (opener && !winElsRef.current.get(existing.id)?.contains(opener)) {
					winOpenersRef.current.set(existing.id, opener)
				}
				focus(existing.id, {moveFocus: true})
				return
			}
			const def = kind === 'app' ? {w: 1140, h: 760} : kind === 'console' ? {w: 1060, h: 720} : kind === 'rail' ? {w: 1120, h: 740} : SYS[kind]
			const a = area()
			const railDlg = kind === 'rail' && payload?.rail?.dialog === true
			const minW = railDlg ? RAIL_DIALOG_MIN_W : MIN_W
			const minH = railDlg ? RAIL_DIALOG_MIN_H : MIN_H
			const maxW = Math.max(160, Math.min(a.w, a.w - (opts?.rect ? 16 : 48)))
			const maxH = Math.max(120, Math.min(a.h, a.h - (opts?.rect ? 16 : 40)))
			const w = Math.max(Math.min(minW, maxW), Math.min(opts?.rect?.w ?? def.w, maxW))
			const h = Math.max(Math.min(minH, maxH), Math.min(opts?.rect?.h ?? def.h, maxH))
			const n = winsRef.current.filter((x) => !x.min).length
			const off = (n % 6) * 30
			const padX = Math.min(8, Math.floor(Math.max(0, a.w - w) / 2))
			const padY = Math.min(8, Math.floor(Math.max(0, a.h - h) / 2))
			const rawX = opts?.rect ? opts.rect.x : a.x + Math.max(16, (a.w - w) / 2) + off - 60
			const rawY = opts?.rect ? opts.rect.y : a.y + Math.max(12, (a.h - h) / 2) + off - 30
			const x = Math.max(a.x + padX, Math.min(rawX, a.x + a.w - w - padX))
			const y = Math.max(a.y + padY, Math.min(rawY, a.y + a.h - h - padY))
			zTop.current += 1
			const id = Math.random().toString(36).slice(2, 10)
			const workspace = opts?.workspace ?? hyprWsRef.current
			const floatWin = opts?.float === true
			const win: Win = {id, kind, key, payload: storedPayload, x, y, w, h, z: zTop.current, min: false, snap: null, born: Date.now(), workspace, float: floatWin}
			if (cfg.shell === 'hyprland' && !floatWin) {
				const focused = topTileOn(workspace)
				setTrees((ts) => ({...ts, [workspace]: insertTile(ts[workspace] ?? null, focused?.id ?? firstLeaf(ts[workspace] ?? null), id, usable(), GAP, hiddenIds(workspace))}))
			}
			winOpenersRef.current.set(id, opener)
			setWins((ws) => [...ws, win])
			setFocusReq({id, seq: ++focusSeqRef.current})
		},
		[focus, update, cfg.shell, captureWindowOpener],
	)

	useEffect(() => {
		const onPlace = (event: Event) => {
			const kind = toastDeskKind(String((event as CustomEvent<string>).detail ?? ''))
			if (kind && isSys(kind)) open(kind)
		}
		const onTransfer = (event: Event) => {
			const id = String((event as CustomEvent<string>).detail ?? '')
			if (/^[0-9a-f]{16}$/.test(id)) open('transfer', {transferId: id, name: 'Transfer'})
		}
		window.addEventListener(OPEN_TOAST_PLACE, onPlace)
		window.addEventListener(OPEN_TRANSFER, onTransfer)
		return () => {
			window.removeEventListener(OPEN_TOAST_PLACE, onPlace)
			window.removeEventListener(OPEN_TRANSFER, onTransfer)
		}
	}, [open])

	const didReopenAssistant = useRef(false)
	useEffect(() => {
		if (!reopenAssistant || didReopenAssistant.current) return
		didReopenAssistant.current = true
		open('assistant')
	}, [reopenAssistant, open])

	// Starting a stopped machine from its icon: start it, then open the console once it's running.
	useEffect(() => {
		if (!starting.length) return
		const query = qc.getQueryState<Machine[]>(['machines.list'])
		const {keep, open: ready} = nextStarting(starting, query?.data, query?.dataUpdatedAt ?? 0)
		if (keep.length !== starting.length) setStarting(keep)
		ready.forEach((id) => open('console', {machineId: id}))
	}, [machineList, starting, open, qc])
	useEffect(() => {
		if (!starting.length) return
		const t = window.setInterval(() => qc.invalidateQueries({queryKey: ['machines.list']}), 3000)
		return () => window.clearInterval(t)
	}, [starting.length, qc])
	useEffect(() => {
		const flying = startingFlightRef.current
		for (const watch of starting) flying.delete(watch.id)
	}, [starting])

	// Which apps must open in a browser tab (they refuse to be shown inside a window).
	const runningAppIds = useMemo(() => appList.filter((a) => a.port && (a.state === 'ready' || a.state === 'running')).map((a) => a.id), [appList])
	const frames = useAppFrame(runningAppIds)
	const framesRef = useRef(frames.data)
	framesRef.current = frames.data
	const cfgRef = useRef(cfg)
	cfgRef.current = cfg
	// Opening an app in its own browser tab: the right address from this page (see appTab.ts).
	const appTab = useAppTab()
	const appTabRef = useRef(appTab)
	appTabRef.current = appTab

	const api = useMemo<DesktopApi>(() => {
		const launch = (app: UserApp) => {
			mutate('apps.trackOpen', {appId: app.id}).catch(() => {})
			const url = appUrl(app, boot.server!.host)
			const verdict = framesRef.current?.results[app.id]
			if (url && (cfgRef.current.appsOpenIn === 'tab' || (app.requiresHttps && location.protocol !== 'https:') || verdict === 'tab')) {
				// Same as My Own Data Center: the app gets its own browser tab.
				setOverview(null)
				setMenu(null)
				appTabRef.current.openTab(app)
				return
			}
			open('app', {appId: app.id})
		}
		const openConsole = (machineId: string, name?: string) => open('console', name ? {machineId, name} : {machineId})
		return {
			open,
			launch,
			openConsole,
			openTerminal: (term, input, agent) => {
				const action = extraWindowAction('terminal', sameShellWindows(winsRef.current, term, agent).length > 0)
				open('terminal', term || input || agent ? {...(term ? {term} : {}), ...(agent ? {agent} : {}), ...(input ? {input} : {})} : undefined, {newWindow: action === 'open'})
			},
			close,
			openItem: (key) => {
				if (isSys(key)) {
					if (key !== 'terminal') return open(key)
					const action = extraWindowAction('terminal', sameShellWindows(winsRef.current, null).length > 0)
					return open('terminal', undefined, {newWindow: action === 'open'})
				}
				if (key.startsWith('folder:')) return open('files', {path: key.slice(7)}, {newWindow: true})
				if (key.startsWith('app:')) {
					const a = appList.find((x) => x.id === key.slice(4))
					if (a) launch(a)
					else toast('That app is no longer installed', true)
					return
				}
				if (key === DESKTOP_KEY) return openConsole('desktop')
				if (key.startsWith('rail-win:')) {
					const addr = key.slice(9)
					const rw = railWindows.find((x) => x.address === addr)
					const matchedApp = rw ? railApps.find((a) => a.wmClass && a.wmClass.toLowerCase() === rw.class.toLowerCase()) : undefined
					const nativeSize: [number, number] | undefined = rw && rw.size[0] >= 160 && rw.size[1] >= 120 ? [rw.size[0], rw.size[1]] : undefined
					open('rail', {
						rail: {
							address: addr,
							title: rw?.title ?? 'Linux Window',
							appId: matchedApp?.id,
							class: rw?.class,
							hasIcon: matchedApp?.hasIcon,
							pid: rw?.pid,
							nativeSize,
						},
					})
					return
				}
				if (key.startsWith('rail-app:')) {
					const id = key.slice(9)
					const a = railApps.find((x) => x.id === id)
					setOverview(null)
					setMenu(null)
					const areaBox = area()
					const reqW = Math.max(480, Math.min(1120, areaBox.w - 64))
					const reqH = Math.max(360, Math.min(740, areaBox.h - 64))
					toast(`Launching ${a?.name ?? id}…`)
					mutate<{launched: boolean; app?: HyprlandApp; window: HyprlandWindow | null}>('hyprland.launch', {id, width: reqW, height: reqH})
						.then((res) => {
							qc.invalidateQueries({queryKey: ['hyprland.windows']})
							qc.invalidateQueries({queryKey: ['hyprland.status']})
							if (res.window) {
								const nativeSize: [number, number] | undefined =
									res.window.size[0] >= 160 && res.window.size[1] >= 120 ? [res.window.size[0], res.window.size[1]] : undefined
								open('rail', {
									rail: {
										address: res.window.address,
										title: res.window.title || a?.name || id,
										appId: id,
										class: res.window.class,
										hasIcon: a?.hasIcon ?? res.app?.hasIcon,
										pid: res.window.pid,
										nativeSize,
									},
								})
							} else {
								toast(`${a?.name ?? id} launched on Hyprland`)
							}
						})
						.catch((e: Error) => toast(e.message, true))
					return
				}
				if (key.startsWith('machine:')) {
					const id = key.slice(8)
					const m = machineList.find((x) => x.id === id)
					if (!m) return void toast('That machine no longer exists', true)
					const action = machineOpenAction(m.state)
					if (action === 'open') return openConsole(id)
					if (action === 'start') {
						if (startAlreadyPending(startingFlightRef.current, startingRef.current, id)) {
							toast(`${m.name} is already starting.`)
							return
						}
						startingFlightRef.current.add(id)
						mutate('machines.start', {id})
							.then(() => {
								const listUpdatedAt = qc.getQueryState<Machine[]>(['machines.list'])?.dataUpdatedAt ?? 0
								toast(`Starting ${m.name}. Desktop opens when it’s ready.`)
								setStarting((s) => (s.some((w) => w.id === id) ? s : [...s, {id, listUpdatedAt}]))
							})
							.catch((e) => {
								startingFlightRef.current.delete(id)
								toast((e as Error).message, true)
							})
						return
					}
					toast(`${m.name} is ${m.state}. Try again in a moment.`)
				}
			},
			addIcon: (key, at) =>
				setCfg((c) => {
					if (c.icons.some((i) => i.key === key)) return c
					const cell = freeCell(c.icons, at ? cellAt(at.x, at.y) : undefined)
					return {...c, showIcons: true, icons: [...c.icons, {key, ...cell}]}
				}),
			removeIcon: (key) => setCfg((c) => ({...c, icons: c.icons.filter((i) => i.key !== key)})),
			pin: (key) => setCfg((c) => (c.dock.items.includes(key) ? c : {...c, dock: {...c.dock, items: [...c.dock.items, key]}})),
			unpin: (key) => setCfg((c) => ({...c, dock: {...c.dock, items: c.dock.items.filter((k) => k !== key)}})),
		}
	}, [open, close, appList, machineList, railApps, railWindows, setCfg, toast, boot.server, qc])
	// "Open Terminal" buttons elsewhere (e.g. a one-time fix for network shares): a new terminal window.
	useEffect(() => {
		const onOpen = (e: Event) => {
			const req = terminalRequest((e as CustomEvent<Parameters<typeof terminalRequest>[0]>).detail)
			api.openTerminal(undefined, req.input, req.agent)
		}
		window.addEventListener(OPEN_TERMINAL, onOpen)
		return () => window.removeEventListener(OPEN_TERMINAL, onOpen)
	}, [api])
	useEffect(() => {
		const onOpen = (e: Event) => {
			const bound = (e as CustomEvent<StoreBinding>).detail
			if (!bound || (bound.kind !== 'server' && bound.kind !== 'computer' && bound.kind !== 'guest')) return
			if (!bound.id || !bound.name) return
			open('store', {store: bound})
		}
		window.addEventListener(OPEN_STORE, onOpen)
		return () => window.removeEventListener(OPEN_STORE, onOpen)
	}, [open])
	useEffect(() => {
		const onOpen = (e: Event) => open('settings', {page: String((e as CustomEvent<string>).detail || 'main')})
		window.addEventListener(OPEN_SETTINGS, onOpen)
		return () => window.removeEventListener(OPEN_SETTINGS, onOpen)
	}, [open])

	// Clicking into an app's iframe doesn't reach our handlers; notice the focus moving to it.
	useEffect(() => {
		const onBlur = () =>
			window.setTimeout(() => {
				const el = document.activeElement
				if (el?.tagName === 'IFRAME') {
					const id = (el.closest('.win') as HTMLElement | null)?.dataset.id
					if (id) focus(id)
				}
			}, 0)
		window.addEventListener('blur', onBlur)
		return () => window.removeEventListener('blur', onBlur)
	}, [focus])

	const runHyprAction = (act: Action) => {
		const current = winsRef.current.filter((w) => !w.min && (w.workspace ?? 1) === hyprWsRef.current)
		const focused = current.sort((a, b) => b.z - a.z)[0]
		const ws = hyprWsRef.current
		if (act.type === 'terminal') return void api.openTerminal()
		if (act.type === 'files') return void open('files')
		if (act.type === 'apps') return void open('apps')
		if (act.type === 'launcher') return void setLauncher(true)
		if (act.type === 'system-menu') return void setTopMenu((m) => (m === 'system' ? null : 'system'))
		if (act.type === 'cheatsheet') return void setCheatsheet(true)
		if (act.type === 'close' && focused) return void close(focused.id)
		if (act.type === 'fullscreen' && focused) return void update(focused.id, {snap: focused.snap === 'max' ? null : 'max'})
		if (act.type === 'minimize') {
			if (focused) return void minimize(focused.id)
			const minned = lastMinimizedOn(winsRef.current, ws)
			if (minned) return void focus(minned.id, {moveFocus: true})
			return
		}
		if (act.type === 'restore') {
			const minned = lastMinimizedOn(winsRef.current, ws)
			if (minned) return void focus(minned.id, {moveFocus: true})
			return
		}
		if (act.type === 'split' && focused) return void setTrees((ts) => ({...ts, [ws]: flipSplit(ts[ws] ?? null, focused.id)}))
		if (act.type === 'focus' && focused) return void focus(focusDir(treesRef.current[ws] ?? null, focused.id, act.dir, usable(), GAP, hiddenIds(ws)), {moveFocus: true})
		if (act.type === 'swap' && focused) return void setTrees((ts) => ({...ts, [ws]: swapDir(ts[ws] ?? null, focused.id, act.dir, usable(), GAP, hiddenIds(ws))}))
		if (act.type === 'workspace') {
			releaseLastConsole()
			return void setHyprWs(act.n)
		}
		if (act.type === 'workspace-next') {
			releaseLastConsole()
			return void setHyprWs((n) => (n === 9 ? 1 : n + 1))
		}
		if (act.type === 'workspace-prev') {
			releaseLastConsole()
			return void setHyprWs((n) => (n === 1 ? 9 : n - 1))
		}
		if (act.type === 'move-workspace' && focused) {
			if (act.n === ws) return
			update(focused.id, {workspace: act.n})
			setTrees((ts) =>
				moveWorkspace(ts, focused.id, ws, act.n, {
					floating: focused.float,
					targetFocusId: topTileOn(act.n, focused.id)?.id,
					area: usable(),
					gap: GAP,
					hidden: hiddenIds(act.n),
				}),
			)
			setHyprWs(act.n)
			return
		}
		if (act.type === 'float' && focused) {
			if (focused.float) {
				update(focused.id, {float: false, snap: null})
				setTrees((ts) => {
					const t = ts[ws] ?? null
					const other = topTileOn(ws, focused.id)
					return {...ts, [ws]: insertTile(t, other?.id ?? firstLeaf(t), focused.id, usable(), GAP, hiddenIds(ws))}
				})
			} else {
				dropFromTrees(focused.id)
				update(focused.id, {float: true, snap: null})
			}
		}
	}
	runHyprRef.current = runHyprAction

	// Square without Super keybindings matches Round: Super tap toggles Activities, Ctrl+Alt+T opens a terminal.
	// Omarchy Super keybindings listen first, so those shortcuts win over a focused window.
	useEffect(() => {
		let superAlone = false
		const down = (e: KeyboardEvent) => {
			superAlone = e.key === 'Meta' || e.key === 'OS'
			const terminalChord = e.ctrlKey && e.altKey && e.key.toLowerCase() === 't' && owner
			if (terminalChord) {
				if (ignoreRepeatedDesktopShortcut({repeat: e.repeat, terminalChord: true, action: null, forwardsToConsole: false})) return
				e.preventDefault()
				api.openTerminal()
				if (superKeys) return
			}
			if (superKeys) {
				const top = topVisibleWindow(winsRef.current, hyprWsRef.current, true)
				const activeEl = document.activeElement
				const activeWin = activeEl instanceof Element ? activeEl.closest('.win') : null
				const consoleFocused = guestHasKeyboard(top, {
					winId: activeWin instanceof HTMLElement ? (activeWin.dataset.id ?? null) : null,
					inGuest: activeEl instanceof Element && !!activeEl.closest('.console-canvas, canvas'),
				})
				const res = resolveHyprKey(e, {consoleFocused: !!consoleFocused})
				const act = res?.kind === 'grab-toggle' ? {type: 'grab-toggle' as const} : res?.kind === 'action' ? res.action : null
				const forwardsToConsole = !!(res?.kind === 'console-forward' && top && keysymFromEvent(e))
				if (ignoreRepeatedDesktopShortcut({repeat: e.repeat, terminalChord: false, action: act, forwardsToConsole})) return
				if (res?.kind === 'grab-toggle') {
					e.preventDefault()
					e.stopPropagation()
					releaseLastConsole()
					setGrab((s) => {
						const next = toggleLock(s, e.code === 'F12' ? 'f12' : 'scroll')
						if (grabToggleReleasesKeyboardLock(s, next)) void releaseKeyboardLock()
						return next
					})
					return
				}
				if (res?.kind === 'console-forward' && top) {
					if (!keysymFromEvent(e)) return
					e.preventDefault()
					e.stopPropagation()
					if (lastConsoleRef.current && lastConsoleRef.current !== top.id) releaseConsoleSuper(lastConsoleRef.current)
					lastConsoleRef.current = top.id
					injectConsoleKey(top.id, e)
					return
				}
				if (res?.kind === 'action') {
					e.preventDefault()
					e.stopPropagation()
					runHyprRef.current(res.action)
					return
				}
			}
			if (e.key === 'Escape') {
				if (hasOpenDialog()) return
				setLauncher(false)
				setCheatsheet(false)
			}
		}
		const up = (e: KeyboardEvent) => {
			if (!superKeys && (e.key === 'Meta' || e.key === 'OS') && superAlone)
				setOverview((o) => {
					if (!o) overviewOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
					return o ? null : 'windows'
				})
			superAlone = false
			if (superKeys && lastConsoleRef.current && (isSuper({code: e.code, key: e.key, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey}) || keysymFromEvent(e))) {
				injectConsoleKey(lastConsoleRef.current, e)
			}
		}
		// Super keybindings listen before the page (capture), so they win over a focused window.
		// Round, and Square without them, keep listening after the page, as before.
		const capture = superKeys
		window.addEventListener('keydown', down, capture)
		window.addEventListener('keyup', up, capture)
		return () => {
			window.removeEventListener('keydown', down, capture)
			window.removeEventListener('keyup', up, capture)
		}
	}, [api, owner, superKeys])

	// -- dock --
	const pinned = cfg.dock.items.filter((k) => !info(k).missing)
	const runningKeys = [...new Set(wins.map(itemOfWin))]
	const dockKeys = withTerminals([...pinned, ...(cfg.dock.showRunning ? runningKeys.filter((k) => !pinned.includes(k)) : [])], owner)
	const winsOf = (key: string) => wins.filter((w) => itemOfWin(w) === key)
	const dockClick = (key: string) => {
		setMenu(null)
		setOverview(null)
		const mine = winsOf(key)
		if (!mine.length || key.startsWith('folder:')) return api.openItem(key)
		const top = mine.reduce((a, b) => (b.z > a.z ? b : a))
		if (active && itemOfWin(active) === key && !top.min) mine.forEach((w) => minimize(w.id))
		else {
			const opener = captureWindowOpener()
			const sorted = [...mine].sort((a, b) => a.z - b.z)
			if (opener && !winElsRef.current.get(top.id)?.contains(opener)) {
				winOpenersRef.current.set(top.id, opener)
			}
			sorted.forEach((w, idx) => focus(w.id, {moveFocus: idx === sorted.length - 1}))
		}
	}
	const railWinsForApp = (id: string) => {
		const a = railApps.find((x) => x.id === id)
		const idLow = id.toLowerCase()
		const wmLow = a?.wmClass?.toLowerCase() ?? ''
		const nameLow = a?.name?.toLowerCase() ?? ''
		const openAddrs = new Set(wins.filter((w) => w.kind === 'rail' && w.payload?.rail?.appId === id && w.payload?.rail?.address).map((w) => w.payload!.rail!.address.toLowerCase()))
		return railWindows.filter((rw) => {
			if (openAddrs.has(rw.address.toLowerCase())) return true
			const cls = rw.class.toLowerCase()
			return (!!wmLow && cls === wmLow) || cls === idLow || (!!cls && (cls.endsWith(`.${idLow}`) || idLow.endsWith(`.${cls}`))) || (!!nameLow && cls === nameLow)
		})
	}
	const closeRailAddress = (addr: string) => {
		const target = addr.toLowerCase()
		const local = winsRef.current.filter((w) => w.kind === 'rail' && w.payload?.rail?.address?.toLowerCase() === target)
		if (local.length) {
			local.forEach((w) => close(w.id))
		} else {
			mutate('hyprland.dispatch', {action: 'close', address: addr}).catch((e) => toast((e as Error).message, true))
		}
		window.setTimeout(() => qc.invalidateQueries({queryKey: ['hyprland.windows']}), 150)
	}
	const itemMenu = (key: string, x: number, y: number, where: 'dock' | 'desktop' | 'overview', opener?: HTMLElement | null) => {
		const it = info(key)
		if (key.startsWith('rail-win:')) {
			const addr = key.slice(9)
			const local = wins.filter((w) => w.kind === 'rail' && w.payload?.rail?.address?.toLowerCase() === addr.toLowerCase())
			const items: MenuItem[] = [
				{
					label: local.length ? 'Show window' : 'Pull window',
					icon: 'open',
					onClick: () => {
						setLauncher(false)
						api.openItem(key)
					},
				},
				'sep',
				{
					label: 'Close window',
					icon: 'close',
					danger: true,
					onClick: () => closeRailAddress(addr),
				},
			]
			setMenu({x, y, title: it.label, items, opener})
			return
		}
		const app = key.startsWith('app:') ? appList.find((a) => a.id === key.slice(4)) : undefined
		const machine = key.startsWith('machine:') ? machineList.find((m) => m.id === key.slice(8)) : undefined
		const mine = winsOf(key)
		const items: MenuItem[] = [
			{
				label: mine.length && where === 'dock' && !key.startsWith('folder:') ? 'Show' : 'Open',
				icon: 'open',
				onClick: () => {
					setLauncher(false)
					if (mine.length && where === 'dock') dockClick(key)
					else api.openItem(key)
				},
			},
		]
		if (key.startsWith('folder:/Home/') && owner) items.push({label: 'Share on your home LAN…', icon: 'folder-share', onClick: () => setShareFor({path: key.slice(7), name: it.label})})
		if (key === 'files' || key === 'terminal' || key.startsWith('rail-app:'))
			items.push({
				label: 'New window',
				icon: 'plus',
				onClick: () => {
					setLauncher(false)
					if (key === 'terminal') return api.openTerminal()
					if (key.startsWith('rail-app:')) return api.openItem(key)
					const action = extraWindowAction('files', winsRef.current.some((w) => w.kind === 'files'))
					open('files', undefined, {newWindow: action === 'open'})
				},
			})
		if (app && appUrl(app, boot.server!.host)) items.push({label: 'Open in a browser tab', icon: 'open', onClick: () => appTab.openTab(app)})
		if (machine && machine.state === 'running')
			items.push({
				label: 'Shut down',
				icon: 'power',
				onClick: async () => {
					if (await confirm({title: `Shut down ${machine.name}?`, body: 'The machine is asked to shut down, like pressing its power button.', confirm: 'Shut down', icon: 'power'}))
						mutate('machines.stop', {id: machine.id}).then(
							() => toast(`${machine.name} is shutting down`),
							(e) => toast((e as Error).message, true),
						)
				},
			})
		items.push('sep')
		if (key !== 'terminals') items.push(cfg.dock.items.includes(key) ? {label: 'Remove from dock', icon: 'close', onClick: () => api.unpin(key)} : {label: 'Pin to dock', icon: 'star', onClick: () => api.pin(key)})
		items.push(cfg.icons.some((i) => i.key === key) ? {label: 'Remove from desktop', icon: 'close', onClick: () => api.removeIcon(key)} : {label: 'Add to desktop', icon: 'plus', onClick: () => api.addIcon(key)})
		if (key.startsWith('rail-app:')) {
			// Scope bulk close strictly to explicitly associated RAIL browser wrappers for this app (never sweeping unmatched physical windows by class).
			if (mine.length) {
				items.push('sep', {
					label: mine.length > 1 ? `Close ${mine.length} windows` : 'Close window',
					icon: 'close',
					danger: true,
					onClick: () => {
						mine.forEach((w) => close(w.id))
					},
				})
			}
		} else if (mine.length && !key.startsWith('folder:')) {
			items.push('sep', {label: mine.length > 1 ? `Close ${mine.length} windows` : 'Close window', icon: 'close', danger: true, onClick: () => mine.forEach((w) => close(w.id))})
		}
		setMenu({x, y, title: it.label, items, opener})
	}
	const windowMenu = (id: string, x: number, y: number, opener?: HTMLElement | null) => {
		const w = winsRef.current.find((win) => win.id === id)
		if (!w) return
		setMenu({
			x,
			y,
			title: winTitle(w, appList, machineList),
			opener,
			items: [
				{
					label: 'Show window',
					icon: 'open',
					onClick: () => {
						focus(id, {moveFocus: true})
						setOverview(null)
					},
				},
				'sep',
				{
					label: 'Close window',
					icon: 'close',
					danger: true,
					onClick: () => close(id),
				},
			],
		})
	}

	const power = async (kind: 'restart' | 'shutdown') => {
		setTopMenu(null)
		await serverPower(kind, confirm, toast)
	}
	const signOut = async () => {
		setTopMenu(null)
		if (!(await confirm({title: 'Sign out?', body: 'This browser is signed out and removed from your server’s devices.', confirm: 'Sign out', icon: 'signout'}))) return
		try {
			await logout()
		} catch (e) {
			toast((e as Error).message, true)
			return
		}
		qc.removeQueries({predicate: (q) => queryClearsOnSignOut(q.queryKey)})
		resetDeskConfig()
		resetAssistantTurn()
		onSignedOut()
	}

	// -- wallpaper + accent for the desktop (scoped to the desktop; the phone keeps its own) --
	const omarchy = useOmarchyThemes(cfg.wallpaper === 'omarchy')
	const wallUrl =
		cfg.wallpaper === 'omarchy'
			? omarchyBackgroundUrl(appOmarchyBackground(prefs, omarchy.data?.groups), omarchy.data?.current)
			: cfg.wallpaper === 'photo'
				? (customBackgroundUrl(prefs.backgroundVersion) ?? wallpaperUrl(user.data?.wallpaper))
				: cfg.wallpaper === 'server'
					? wallpaperUrl(user.data?.wallpaper)
					: null
	const deskStyle: Record<string, string> = {'--dock-thick': `${thick}px`, '--dock-icon': `${cfg.dock.iconSize}px`}
	const solid = prefs.solidColor ?? solidOf(cfg.wallpaper)

	const arrangeIcons = () =>
		setCfg((c) => {
			const {rows} = gridSize()
			const sorted = [...c.icons].sort((a, b) => {
				const fa = a.key.startsWith('folder:') ? 0 : 1
				const fb = b.key.startsWith('folder:') ? 0 : 1
				return fa - fb || info(a.key).label.localeCompare(info(b.key).label)
			})
			return {...c, icons: sorted.map((i, n) => ({...i, col: Math.floor(n / rows), row: n % rows}))}
		})
	// Appearance is its own window on the desktop so Settings can be focused without closing it.
	const openAppearance = (tab?: string) => {
		try {
			if (tab) rememberAppearanceFocus(sessionStorage, tab)
		} catch {
			/* private */
		}
		open('personalize', tab ? {tab} : undefined)
	}
	const desktopMenu = (x: number, y: number, opener?: HTMLElement | null) =>
		setMenu({
			x,
			y,
			opener,
			items: [
				{label: 'Add icons to the desktop…', icon: 'plus', onClick: () => openAppearance('desktop')},
				{label: 'Arrange icons by name', icon: 'sort', onClick: arrangeIcons},
				{label: cfg.showIcons ? 'Hide desktop icons' : 'Show desktop icons', icon: 'grid', onClick: () => setCfg((c) => ({...c, showIcons: !c.showIcons}))},
				'sep',
				{label: 'Open Home folder', icon: 'folder', onClick: () => api.openItem('folder:/Home')},
				...(owner ? [{label: 'Open Terminal', icon: 'terminal' as IconName, onClick: () => api.openTerminal()}] : []),
				'sep',
				{label: 'Change background…', icon: 'image', onClick: () => openAppearance('background')},
				{label: 'Appearance…', icon: 'palette', onClick: () => openAppearance('themes')},
				{label: 'Dock settings…', icon: 'apps', onClick: () => openAppearance('dock')},
			],
		})

	useEffect(() => bindWindowScrollReset(window, document), [])
	useEffect(() => {
		const onFs = () => {
			const fs = !!document.fullscreenElement
			if (!fs) {
				try {
					keyboardLockApi()?.unlock()
				} catch {
					/* already unlocked */
				}
			}
			setGrab((s) => onFullscreenChange(s, fs))
		}
		document.addEventListener('fullscreenchange', onFs)
		return () => document.removeEventListener('fullscreenchange', onFs)
	}, [])
	useEffect(() => {
		if (!window.isSecureContext && grab.mode === 'keyboard-lock') setGrab((s) => ({...s, mode: 'host'}))
	}, [grab.mode])
	useEffect(() => {
		const on = (e: Event) => {
			const mode = (e as CustomEvent<GrabState['mode']>).detail
			setGrab((s) => {
				const next = onCaptureModeChange(s, mode)
				if (s.method === 'keyboard-lock' && next.method === 'none') {
					try {
						keyboardLockApi()?.unlock()
					} catch {
						/* already unlocked */
					}
					try {
						document.exitFullscreen()
					} catch {
						/* already out */
					}
				}
				return next
			})
		}
		window.addEventListener('omarchy:key-capture', on)
		return () => window.removeEventListener('omarchy:key-capture', on)
	}, [])
	const shellShown = useRef(false)
	useEffect(() => {
		if (shellShown.current) return
		let flag: string | null = null
		try {
			flag = sessionStorage.getItem(SHOW_SHELL_KEY)
			if (flag) sessionStorage.removeItem(SHOW_SHELL_KEY)
		} catch {
			return
		}
		if (!flag) return
		shellShown.current = true
		setShellGen((n) => n + 1)
		if (flag === 'appearance') {
			try {
				rememberAppearanceFocus(sessionStorage, 'layout')
			} catch {
				/* private */
			}
			open('personalize')
		}
	}, [open])
	useEffect(() => {
		if (!hypr) {
			if (hyprPrev.current) {
				setWins((ws) => (ws.some((w) => w.float) ? ws.map((w) => (w.float ? {...w, float: false} : w)) : ws))
			}
			hyprPrev.current = false
			return
		}
		const entered = !hyprPrev.current
		hyprPrev.current = true
		const force = entered || shellGen > 0
		const source = winsRef.current.map((w) => ({
			...w,
			workspace: w.workspace ?? 1,
			...(force ? {snap: null, float: w.kind === 'rail' && w.payload?.rail?.dialog === true} : {}),
		}))
		if (force || source.some((w) => !winsRef.current.find((o) => o.id === w.id && o.workspace))) setWins(source)
		setTrees((ts) => {
			const groups: Record<number, string[]> = {}
			for (const w of [...source].sort((a, b) => a.z - b.z)) {
				if (w.min || w.float) continue
				const n = w.workspace ?? 1
				;(groups[n] ??= []).push(w.id)
			}
			const next = {...ts}
			for (let n = 1; n <= 9; n++) next[n] = reconcile(ts[n], groups[n] ?? [], usable())
			return next
		})
	}, [hypr, shellGen])
	useEffect(() => {
		const top = topVisibleWindow(wins, hyprWs, hypr)
		const id = top?.kind === 'console' ? top.id : null
		if (lastConsoleRef.current && lastConsoleRef.current !== id) {
			releaseConsoleSuper(lastConsoleRef.current)
			lastConsoleRef.current = null
		}
	}, [wins, hyprWs, hypr])

	const tryOpenSecondaryRail = useCallback(
		(msg: RailOpenEvent, winsSnapshot: readonly Win[]) => {
			const cachedRailWs = qc.getQueryData<HyprlandStatus>(['hyprland.status'])?.monitors?.find((m) => m.name === 'RAIL-1')?.activeWorkspace
			const matched = matchRailSecondaryParent(msg, winsSnapshot, {
				cachedRailWs,
				activeWorkspace: hyprWsRef.current,
				hyprShell: hyprRef.current,
			})
			if (!matched) return false
			const {parent, matchKind} = matched
			const parentWs = parent.workspace ?? 1
			if (hyprRef.current && parentWs !== hyprWsRef.current) {
				setHyprWs(parentWs)
			}
			if (parent.min) {
				focus(parent.id)
			}
			const workArea = hyprRef.current ? usable() : area()
			const parentRect =
				hyprRef.current && !parent.float && !parent.min && parent.snap !== 'max' && tiledRef.current[parent.id]
					? tiledRef.current[parent.id]
					: rectOf(parent)
			const placement = computeRailSecondaryPlacement(msg, parentRect, workArea, {
				shell: cfgRef.current.shell,
				matchKind,
			})
			const cls = String(msg.class || '')
			const ownApp =
				matchKind === 'rail-active' && cls
					? railAppsRef.current.find((a) => a.wmClass && a.wmClass.toLowerCase() === cls.toLowerCase())
					: undefined
			const isChildOfParent = matchKind !== 'rail-active'
			open(
				'rail',
				{
					rail: {
						address: String(msg.address),
						title: String(msg.title || (isChildOfParent ? parent.payload?.rail?.title : null) || 'Window'),
						appId: isChildOfParent ? parent.payload?.rail?.appId : ownApp?.id,
						class: cls,
						hasIcon: isChildOfParent ? parent.payload?.rail?.hasIcon : ownApp?.hasIcon,
						pid: typeof msg.pid === 'number' && msg.pid > 0 ? msg.pid : undefined,
						parentId: isChildOfParent ? parent.id : undefined,
						dialog: placement.isDialog,
						nativeSize: placement.nativeSize,
					},
				},
				{
					rect: placement.rect,
					float: placement.float,
					workspace: parentWs,
				},
			)
			return true
		},
		[focus, open, qc],
	)

	// Flush any startup RAIL modal that arrived right before hyprland.launch created its parent wrapper.
	const railWinKey = wins
		.filter((w) => w.kind === 'rail')
		.map((w) => w.id)
		.join(',')
	useEffect(() => {
		if (!pendingRailModalsRef.current.length || !railWinKey) return
		const now = Date.now()
		const remaining: {evt: RailOpenEvent; at: number}[] = []
		for (const item of pendingRailModalsRef.current) {
			if (now - item.at > 10_000) continue
			if (!tryOpenSecondaryRail(item.evt, winsRef.current)) {
				remaining.push(item)
			}
		}
		pendingRailModalsRef.current = remaining
	}, [railWinKey, tryOpenSecondaryRail])

	// Real-time Hyprland .socket2.sock SSE lifecycle sync for RAIL windows (title updates, closes, child dialogs).
	useEffect(() => {
		if (!railReady || typeof EventSource === 'undefined') return
		const es = new EventSource('/api/hyprland/events')
		es.onmessage = (ev) => {
			try {
				const msg = JSON.parse(ev.data)
				if (msg.type === 'windows' && msg.authoritative === true && Array.isArray(msg.windows)) {
					// If the compositor restarted with a new instanceId, invalidate all open RAIL wrappers from the previous instance immediately.
					const nextInst = typeof msg.instanceId === 'string' && msg.instanceId ? msg.instanceId : null
					const instanceChanged = !!(nextInst && lastHyprInstanceRef.current && nextInst !== lastHyprInstanceRef.current)
					if (nextInst) lastHyprInstanceRef.current = nextInst
					const liveAddrs = new Set(
						msg.windows
							.map((w: {address?: unknown}) => String(w?.address ?? '').toLowerCase())
							.filter(Boolean),
					)
					if (instanceChanged) {
						pendingRailModalsRef.current = []
					} else if (pendingRailModalsRef.current.length) {
						const now = Date.now()
						const keep: {evt: RailOpenEvent; at: number}[] = []
						for (const item of pendingRailModalsRef.current) {
							const addr = String(item.evt.address ?? '').toLowerCase()
							if (now - item.at > 10_000 || !liveAddrs.has(addr)) continue
							if (!tryOpenSecondaryRail(item.evt, winsRef.current)) keep.push(item)
						}
						pendingRailModalsRef.current = keep
					}
					for (const localWin of winsRef.current) {
						if (localWin.kind !== 'rail') continue
						const addr = localWin.payload?.rail?.address?.toLowerCase()
						if (instanceChanged || (addr && !liveAddrs.has(addr))) {
							close(localWin.id, {remote: true, remoteInstanceChanged: instanceChanged})
						}
					}
					qc.invalidateQueries({queryKey: ['hyprland.windows']})
				} else if (msg.type === 'windowtitle' && msg.address) {
					const target = String(msg.address).toLowerCase()
					setWins((ws) =>
						ws.map((w) =>
							w.kind === 'rail' && w.payload?.rail?.address.toLowerCase() === target
								? {...w, payload: {...w.payload, rail: {...w.payload.rail, title: String(msg.title || w.payload.rail.title)}}}
								: w,
						),
					)
				} else if (msg.type === 'closewindow' && msg.address) {
					const target = String(msg.address).toLowerCase()
					if (pendingRailModalsRef.current.length) {
						pendingRailModalsRef.current = pendingRailModalsRef.current.filter(
							(item) => String(item.evt.address ?? '').toLowerCase() !== target,
						)
					}
					const match = winsRef.current.find((w) => w.kind === 'rail' && w.payload?.rail?.address.toLowerCase() === target)
					if (match) close(match.id, {remote: true})
					qc.invalidateQueries({queryKey: ['hyprland.windows']})
				} else if (msg.type === 'openwindow' && msg.address) {
					qc.invalidateQueries({queryKey: ['hyprland.windows']})
					const cachedRailWs = qc.getQueryData<HyprlandStatus>(['hyprland.status'])?.monitors?.find((m) => m.name === 'RAIL-1')?.activeWorkspace
					if (msg.railWorkspace != null && cachedRailWs == null) {
						qc.invalidateQueries({queryKey: ['hyprland.status']})
					}
					const opened = tryOpenSecondaryRail(msg, winsRef.current)
					if (!opened && msg.onRail === true && msg.claimedByLaunch !== true) {
						const addrLower = String(msg.address).toLowerCase()
						const alreadyOpen = winsRef.current.some((w) => w.kind === 'rail' && w.payload?.rail?.address.toLowerCase() === addrLower)
						if (!alreadyOpen) {
							const now = Date.now()
							const next = pendingRailModalsRef.current.filter(
								(item) => now - item.at <= 10_000 && String(item.evt.address ?? '').toLowerCase() !== addrLower,
							)
							next.push({evt: msg, at: now})
							pendingRailModalsRef.current = next.slice(-16)
						}
					}
				}
			} catch {}
		}
		return () => es.close()
	}, [railReady, close, tryOpenSecondaryRail, qc])

	const occupied = new Set(wins.filter((w) => !w.min).map((w) => w.workspace ?? 1))
	const minimizedWs = new Set(wins.filter((w) => w.min).map((w) => w.workspace ?? 1))
	const onLockChip = async () => {
		const intent = chipIntent(grab)
		const secure = window.isSecureContext
		const kb = keyboardLockApi()
		if (intent === 'request-keyboard-lock') {
			if (!canUseKeyboardLock(secure, !!kb)) {
				toast('Open the https:// address in Chrome, Edge or Brave, or use host passthrough and the snippet.', true)
				return
			}
			try {
				await document.documentElement.requestFullscreen({navigationUI: 'hide'})
				await kb!.lock()
				setGrab((s) => toggleLock(s, 'chip'))
			} catch {
				toast('Couldn’t take Super. Open https://, or paste the Hyprland snippet.', true)
			}
			return
		}
		if (intent === 'unlock-keyboard-lock') {
			await releaseKeyboardLock()
			setGrab((s) => toggleLock(s, 'chip'))
			return
		}
		setGrab((s) => toggleLock(s, 'chip'))
	}
	const lockTitle = grab.keysLocked
		? 'Keys stay in this window. Scroll Lock or Super+F12 returns them to the desktop.'
		: grab.mode === 'keyboard-lock'
			? 'Lock Super to this window (full screen). Scroll Lock does the same on Omarchy after you paste the snippet.'
			: 'Mark keys as locked to this window. On Omarchy, press Scroll Lock after pasting the snippet.'

	const overviewWindows =
		overview === 'windows'
			? [...visible]
					.sort((a, b) => a.born - b.born)
					.flatMap((w) => {
						const slot = overviewSlot(w, visible)
						return slot ? [{id: w.id, title: winTitle(w, appList, machineList), rect: slot.rect}] : []
					})
			: []

	return (
		<DesktopContext.Provider value={api}>
			<div
				className={`desk style-${cfg.style} dock-${cfg.dock.position}${cfg.dock.floating ? ' dock-floating' : ''}${cfg.dock.autohide ? ' dock-autohide' : ''} dock-hover-${cfg.dock.hover}${dragging ? ' dragging' : ''}${overview ? ` overview-on ov-${overview}` : ''}${hypr ? ' shell-hypr' : ''}${grab.keysLocked ? ' keys-locked' : ''}`}
				style={deskStyle as CSSProperties}
			>
				{solid ? <div className="desk-wall" aria-hidden="true" style={{background: solid}} /> : wallUrl && <Wall url={wallUrl} fit={backgroundFitClass(prefs.backgroundFit)} />}
				{/* The assistant's floating character: opens (or brings forward) the Assistant window. */}
				{!overview && !wins.some((w) => w.kind === 'assistant' && !w.min) && <AssistantCharacterWidget onOpen={() => open('assistant')} />}
				<TopBar
					boot={boot}
					prefs={prefs}
					setPrefs={setPrefs}
					activeTitle={active ? winTitle(active, appList, machineList) : null}
					overview={!!overview}
					menu={topMenu}
					setMenu={setTopMenu}
					toggleOverview={() =>
						setOverview((o) => {
							if (!o) overviewOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
							return o ? null : 'windows'
						})
					}
					onPower={power}
					onSignOut={signOut}
					onSettings={() => open('settings')}
					onSystem={() => open('system')}
					onPersonalize={() => openAppearance()}
					left={
						hypr ? (
							<WorkspacePills
								current={hyprWs}
								occupied={occupied}
								minimized={minimizedWs}
								onSwitch={(n) => {
									if (n === hyprWs && minimizedWs.has(n) && !occupied.has(n)) {
										const minned = lastMinimizedOn(wins, n)
										if (minned) focus(minned.id, {moveFocus: true})
										return
									}
									releaseLastConsole()
									setHyprWs(n)
								}}
								onMenu={() => setLauncher(true)}
							/>
						) : undefined
					}
					lockChip={superKeys ? <LockChip locked={grab.keysLocked} onClick={onLockChip} title={lockTitle} /> : undefined}
					winControls={
						active?.kind === 'rail' && !overview ? (
							<span className="top-win-ctrls" role="group" aria-label="Window controls">
								<button
									type="button"
									className={`top-win-btn${streamProfilerOpen ? ' on' : ''}`}
									aria-label="Stream profiles"
									title="Stream profiles"
									onClick={() => setStreamProfilerOpen(true)}
								>
									<Icon name="gpu" size={12} />
								</button>
								<button
									type="button"
									className={`top-win-btn${railAudioMuted ? ' muted' : ''}`}
									aria-label={railAudioMuted ? 'Unmute desktop audio' : 'Mute desktop audio'}
									title={railAudioMuted ? 'Unmute desktop audio' : 'Mute desktop audio'}
									onClick={toggleRailMute}
								>
									<AudioGlyph muted={railAudioMuted} size={12} />
								</button>
								{!isRailDialog(active) && (
									<>
										<button type="button" className="top-win-btn" aria-label="Minimize" title="Minimize" onClick={() => minimize(active.id)}>
											<Icon name="win-min" size={12} stroke={2.4} />
										</button>
										<button
											type="button"
											className="top-win-btn"
											aria-label={active.snap === 'max' ? 'Restore' : 'Maximize'}
											title={active.snap === 'max' ? 'Restore' : 'Maximize'}
											onClick={() => update(active.id, {snap: nextMaximizeSnap(active.snap)})}
										>
											<Icon name={active.snap === 'max' ? 'win-restore' : 'win-max'} size={11} stroke={2.4} />
										</button>
									</>
								)}
								<button type="button" className="top-win-btn close" aria-label="Close" title="Close" onClick={() => close(active.id)}>
									<Icon name="close" size={12} stroke={2.6} />
								</button>
							</span>
						) : undefined
					}
				/>

				<DesktopIcons
					cfg={cfg}
					setCfg={setCfg}
					info={info}
					onOpen={api.openItem}
					onItemMenu={(key, x, y, opener) => itemMenu(key, x, y, 'desktop', opener)}
					onDesktopMenu={desktopMenu}
					onBackgroundClick={() => {
						setMenu(null)
						setTopMenu(null)
					}}
					empty={wins.length === 0}
					deviceName={boot.server?.device ?? 'server'}
					inert={!!overview}
				/>

				{wins.map((w) => {
					const baseTitle = winTitle(w, appList, machineList)
					const parentWin =
						w.kind === 'rail' && w.payload?.rail?.dialog && w.payload?.rail?.parentId
							? wins.find((x) => x.id === w.payload?.rail?.parentId)
							: undefined
					const parentTitle = parentWin ? winTitle(parentWin, appList, machineList) : undefined
					const frameTitle = parentTitle && parentTitle !== baseTitle ? `${baseTitle}, ${parentTitle}` : baseTitle
					return (
						<WindowFrame
							key={w.id}
							win={w}
							active={active?.id === w.id}
							overviewSlot={overview === 'windows' ? (overviewSlot(w, visible)?.transform ?? null) : null}
							inert={!!overview}
							title={frameTitle}
							appList={appList}
							machineList={machineList}
							onFocus={focus}
							onUpdate={update}
							onClose={close}
							onMinimize={minimize}
							onPreview={setPreview}
							onDragging={setDragging}
							onMountEl={registerWinEl}
							tile={hypr && !w.float && !w.min && w.snap !== 'max' ? tiled[w.id] ?? null : null}
							hidden={hypr && (w.workspace ?? 1) !== hyprWs}
							muted={railAudioMuted}
							onToggleMute={toggleRailMute}
							onOpenProfiles={w.kind === 'rail' && !isRailDialog(w) ? () => setStreamProfilerOpen(true) : undefined}
							placeTarget={placeOver === w.id}
							onPlaceTile={superKeys ? (ev) => beginPlace(w.id, ev) : undefined}
						>
							<WindowContent win={w} prefs={prefs} setPrefs={setPrefs} onSignedOut={onSignedOut} owner={owner} muted={railAudioMuted || w.id !== primaryRailAudioId} onToggleMute={toggleRailMute} />
						</WindowFrame>
					)
				})}

				{hypr && !overview && (
					<TileSplits
						tree={isNode(trees[hyprWs]) ? trees[hyprWs] : null}
						area={usable()}
						hidden={hiddenIds(hyprWs, wins)}
						blockers={wins.filter((w) => !w.min && onWs(w) && (w.float || w.snap === 'max')).map(rectOf)}
						onRatio={(path, ratio) => {
							const ws = hyprWsRef.current
							setTrees((ts) => {
								const cur = ts[ws] ?? null
								const next = setRatio(cur, path, ratio)
								return next === cur ? ts : {...ts, [ws]: next}
							})
						}}
						onDragging={setDragging}
					/>
				)}

				{preview && <div className="snap-preview" style={{left: preview.x, top: preview.y, width: preview.w, height: preview.h}} />}

				<Dock
					cfg={cfg}
					keys={dockKeys}
					info={info}
					counts={(k) => winsOf(k).length}
					focusedKey={active ? itemOfWin(active) : null}
					showAppsOn={overview === 'apps'}
					forceShow={!!overview || !!menu || wins.every((w) => w.min)}
					onClick={dockClick}
					onMenu={(k, x, y, opener) => itemMenu(k, x, y, 'dock', opener)}
					onShowApps={() =>
						setOverview((o) => {
							if (o !== 'apps') overviewOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
							return o === 'apps' ? null : 'apps'
						})
					}
					onReorder={(keys) => setCfg((c) => ({...c, dock: {...c.dock, items: keys}}))}
					onDropToDesktop={(k, x, y) => api.addIcon(k, {x, y})}
					onDockMenu={(x, y, opener) =>
						setMenu({
							x,
							y,
							title: 'Dock',
							opener,
							items: [
								{label: 'Dock settings…', icon: 'settings', onClick: () => openAppearance('dock')},
								{label: cfg.dock.autohide ? 'Always show the dock' : 'Auto-hide the dock', icon: 'apps', onClick: () => setCfg((c) => ({...c, dock: {...c.dock, autohide: !c.dock.autohide}}))},
							],
						})
					}
				/>

				{overview && (
					<Overview
						mode={overview}
						setMode={setOverview}
						info={info}
						appList={appList}
						machineList={machineList}
						railApps={railApps}
						railWindows={railWindows}
						railReady={railReady}
						owner={owner}
						showTerminals={owner}
						hasWindows={visible.length > 0}
						windows={overviewWindows}
						onPickWindow={(id) => {
							focus(id, {moveFocus: true})
							setOverview(null)
						}}
						onWindowMenu={windowMenu}
						isRunning={(key) => (key.startsWith('rail-app:') ? railWinsForApp(key.slice(9)).length > 0 : winsOf(key).length > 0)}
						onOpen={(key) => api.openItem(key)}
						onMenu={(k, x, y, opener) => itemMenu(k, x, y, 'overview', opener)}
					/>
				)}

				{menu && <ContextMenu key={`${menu.x}:${menu.y}:${menu.title ?? ''}`} menu={menu} onClose={() => setMenu(null)} />}
				{shareFor && (
					<ScreenErrorBoundary>
						<Suspense fallback={<WinFallback />}>
							<ShareSheet path={shareFor.path} name={shareFor.name} host={boot.server?.host ?? ''} username={user.data?.sambaUsername} onClose={() => setShareFor(null)} />
						</Suspense>
					</ScreenErrorBoundary>
				)}
				{hypr && launcher && (
					<Launcher
						onClose={() => setLauncher(false)}
						onOpen={(key) => api.openItem(key)}
						onMenu={(k, x, y, opener) => itemMenu(k, x, y, 'overview', opener)}
						items={withTerminals(
							[
								'files',
								'apps',
								'store',
								'terminal',
								'machines',
								'system',
								'settings',
								'assistant',
								'personalize',
								...appList.map((a) => `app:${a.id}`),
								...(railReady ? railApps.map((a) => `rail-app:${a.id}`) : []),
								...(railReady ? railWindows.map((w) => `rail-win:${w.address}`) : []),
								...machineList.map((m) => `machine:${m.id}`),
							],
							true,
						)
							.map((key) => info(key))
							.filter((it) => !it.missing)}
					/>
				)}
				{superKeys && cheatsheet && <Cheatsheet onClose={() => setCheatsheet(false)} />}
				<StreamProfilerSheet open={streamProfilerOpen} onClose={() => setStreamProfilerOpen(false)} />
				{superKeys && onboard && (
					<Onboarding
						onDismiss={() => {
							try {
								localStorage.setItem(ONBOARDING_KEY, '1')
							} catch {
								/* private */
							}
							setOnboard(false)
						}}
					/>
				)}
			</div>
		</DesktopContext.Provider>
	)
}

function Wall({url, fit}: {url: string; fit: string}) {
	const [layers, setLayers] = useState<WallLayer[]>([])
	const [screen, setScreen] = useState(() => ({width: window.innerWidth, height: window.innerHeight}))
	useEffect(() => {
		const onResize = () => setScreen({width: window.innerWidth, height: window.innerHeight})
		window.addEventListener('resize', onResize)
		return () => window.removeEventListener('resize', onResize)
	}, [])
	useEffect(
		() =>
			loadWallpaper(url, {
				onLoad: (u, size) => setLayers((l) => nextWallLayers(l, u, size)),
			}),
		[url],
	)
	// Once the new picture has faded in, the old one goes. Two full-screen pictures held at once cost
	// the browser's graphics memory, and running short of it makes Chrome drop everything drawn over
	// the wallpaper for a frame (the whole desktop flickers). Without the fade (reduced motion) the
	// timer does it.
	const settle = () => setLayers((l) => settledWallLayers(l))
	useEffect(() => {
		if (layers.length < 2) return
		const t = setTimeout(settle, 1200)
		return () => clearTimeout(t)
	}, [layers])
	return (
		<div className="desk-wall" aria-hidden="true">
			{layers.map((layer, i) => {
				const tile = wallLayerBackgroundSize(fit, layer.size, screen)
				const last = i === layers.length - 1
				return <div key={layer.url} className={`wall-layer${last ? ' in' : ''}${fit ? ` ${fit}` : ''}`} style={{backgroundImage: `url(${layer.url})`, ...(tile ? {backgroundSize: tile} : {})}} onAnimationEnd={last ? settle : undefined} />
			})}
		</div>
	)
}

function ContextMenu({menu, onClose}: {menu: Menu; onClose: () => void}) {
	const ref = useRef<HTMLDivElement>(null)
	const [pos, setPos] = useState({x: menu.x, y: menu.y})
	const runAction = useMenuFocus(true, ref, onClose, menu.opener)
	useEffect(() => {
		const el = ref.current
		if (!el) return
		const r = el.getBoundingClientRect()
		setPos({x: Math.max(8, Math.min(menu.x, window.innerWidth - r.width - 8)), y: Math.max(TOP + 4, Math.min(menu.y, window.innerHeight - r.height - 8))})
	}, [menu])
	const items = menu.items.filter((it, i, all) => it !== 'sep' || (i > 0 && i < all.length - 1 && all[i - 1] !== 'sep'))
	return (
		<>
			<button className="menu-scrim" aria-label="Close menu" tabIndex={-1} onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
			<div ref={ref} className="ctx-menu" style={{left: pos.x, top: pos.y}} role="menu" aria-label={menu.title ?? 'Menu'} tabIndex={-1}>
				{menu.title && <b className="ctx-title">{menu.title}</b>}
				{items.map((it, i) =>
					it === 'sep' ? (
						<hr key={i} />
					) : (
						<button
							key={i}
							role="menuitem"
							className={it.danger ? 'danger' : undefined}
							disabled={it.disabled}
							onClick={() => runAction(it.onClick)}
						>
							{it.icon && <Icon name={it.icon} size={16} />}
							<span>{it.label}</span>
						</button>
					),
				)}
			</div>
		</>
	)
}

// ---- tooltips (rendered at the desktop root so nothing can clip them) ---------------------------------
type TipSide = 'right' | 'left' | 'top' | 'bottom'
type TipPoint = {x: number; y: number}
function useTooltip(root: React.RefObject<HTMLElement>, side: TipSide, measure: (item: HTMLElement) => TipPoint, layoutKey: string) {
	const [tip, setTip] = useState<({label: string; side: TipSide} & TipPoint) | null>(null)
	const t = useRef<number>()
	const showing = useRef(false)
	const el = useRef<HTMLDivElement>(null)
	const anchorEl = useRef<HTMLElement | null>(null)
	const live = useRef({side, measure})
	live.current = {side, measure}
	const open = Boolean(tip)
	const clamp = useCallback((anchor?: {x: number; y: number; side: TipSide} | null) => {
		const node = el.current
		if (!node) return
		const m = 8
		const curSide = anchor?.side ?? live.current.side
		const ax = anchor?.x ?? parseFloat(node.style.left)
		// On side docks, bound tooltip width to the remaining space between the artwork edge and viewport edge
		// before clamping so long labels ellipsize instead of shifting back over a magnified icon.
		if (curSide === 'right' && Number.isFinite(ax)) {
			node.style.maxWidth = `${Math.max(64, Math.min(320, Math.floor(window.innerWidth - m - ax)))}px`
		} else if (curSide === 'left' && Number.isFinite(ax)) {
			node.style.maxWidth = `${Math.max(64, Math.min(320, Math.floor(ax - m)))}px`
		} else {
			node.style.maxWidth = ''
		}
		node.style.translate = ''
		const r = node.getBoundingClientRect()
		const dx = r.left < m ? m - r.left : r.right > window.innerWidth - m ? window.innerWidth - m - r.right : 0
		const dy = r.top < m ? m - r.top : r.bottom > window.innerHeight - m ? window.innerHeight - m - r.bottom : 0
		if (dx || dy) node.style.translate = `${dx}px ${dy}px`
	}, [])
	const refresh = useCallback(() => {
		const item = anchorEl.current
		if (!item || !item.isConnected) return
		const {side: curSide, measure: curMeasure} = live.current
		const next = curMeasure(item)
		setTip((cur) => (cur && (cur.x !== next.x || cur.y !== next.y || cur.side !== curSide) ? {...cur, ...next, side: curSide} : cur))
		clamp({x: next.x, y: next.y, side: curSide})
	}, [clamp])
	// Measured when the tip appears, after any hover scale or dock reveal has settled.
	const show = (label: string, item: HTMLElement) => {
		window.clearTimeout(t.current)
		anchorEl.current = item
		// The first tooltip waits a moment; moving along the dock then switches instantly.
		t.current = window.setTimeout(
			() => {
				showing.current = true
				const curItem = anchorEl.current ?? item
				const {side: curSide, measure: curMeasure} = live.current
				setTip({label, ...curMeasure(curItem), side: curSide})
			},
			showing.current ? 0 : 250,
		)
	}
	const hide = () => {
		window.clearTimeout(t.current)
		anchorEl.current = null
		setTip(null)
		t.current = window.setTimeout(() => (showing.current = false), 300)
	}
	useEffect(() => () => window.clearTimeout(t.current), [])
	// Remeasure and re-clamp when viewport resizes, dock scrolls/moves/reconfigures, or auto-hidden dock reveals.
	useEffect(() => {
		if (!open) return
		const dock = root.current
		const onTransition = (e: TransitionEvent) => {
			if (e.target === dock && e.propertyName === 'transform') refresh()
		}
		window.addEventListener('resize', refresh)
		window.addEventListener('scroll', refresh, true)
		dock?.addEventListener('transitionend', onTransition)
		const raf = requestAnimationFrame(refresh)
		return () => {
			cancelAnimationFrame(raf)
			window.removeEventListener('resize', refresh)
			window.removeEventListener('scroll', refresh, true)
			dock?.removeEventListener('transitionend', onTransition)
		}
	}, [open, layoutKey, side, refresh, root])
	// Keep the tip on screen: a long label at the end of a full dock would otherwise run off the edge.
	useLayoutEffect(() => {
		clamp(tip)
	}, [tip, layoutKey, side, clamp])
	// Inside .desk (not <body>) so the desktop style's tooltip colours apply.
	const host = root.current?.closest('.desk') ?? document.body
	const node = tip
		? createPortal(
				<div ref={el} className={`dock-tip tip-${tip.side}`} style={{left: tip.x, top: tip.y}} role="tooltip">
					{tip.label}
				</div>,
				host,
			)
		: null
	return {show, hide, refresh, node}
}

// ---- dock ------------------------------------------------------------------------------------------
function Dock(p: {
	cfg: DeskConfig
	keys: string[]
	info: (k: string) => ItemInfo
	counts: (k: string) => number
	focusedKey: string | null
	showAppsOn: boolean
	forceShow: boolean
	onClick: (k: string) => void
	onMenu: (k: string, x: number, y: number, opener?: HTMLElement | null) => void
	onShowApps: () => void
	onReorder: (keys: string[]) => void
	onDropToDesktop: (k: string, x: number, y: number) => void
	onDockMenu: (x: number, y: number, opener?: HTMLElement | null) => void
}) {
	const pos = p.cfg.dock.position
	const vertical = pos === 'left' || pos === 'right'
	const side: TipSide = pos === 'left' ? 'right' : pos === 'right' ? 'left' : pos === 'top' ? 'bottom' : 'top'
	const ref = useRef<HTMLElement>(null)
	const [drag, setDrag] = useState<{key: string; x: number; y: number; order: string[]; outside: boolean} | null>(null)
	const [hover, setHover] = useState(false)
	const [focusWithin, setFocusWithin] = useState(false)
	const suppressClick = useRef(false)
	const size = p.cfg.dock.iconSize
	const hidden = p.cfg.dock.autohide && !hover && !focusWithin && !p.forceShow && !drag
	// Tooltips sit a fixed gap off the dock's edge (or the rendered artwork's edge if magnified past it).
	const tipAt = (item: HTMLElement): TipPoint => {
		const gap = 10
		const d = ref.current?.getBoundingClientRect() ?? item.getBoundingClientRect()
		const r = item.getBoundingClientRect()
		const art = item.querySelector<HTMLElement>('.dock-art, .show-apps')?.getBoundingClientRect() ?? r
		const cx = r.left + r.width / 2
		const cy = r.top + r.height / 2
		if (side === 'right') return {x: Math.max(d.right, art.right) + gap, y: cy}
		if (side === 'left') return {x: Math.min(d.left, art.left) - gap, y: cy}
		if (side === 'bottom') return {x: cx, y: Math.max(d.bottom, art.bottom) + gap}
		return {x: cx, y: Math.min(d.top, art.top) - gap}
	}
	const tip = useTooltip(ref, side, tipAt, `${pos}:${p.cfg.dock.floating}:${size}:${hidden}`)
	// Bounce: an app that wasn't open bounces while it opens.
	const [bouncing, setBouncing] = useState<string | null>(null)
	const open = (k: string) => {
		if (p.cfg.dock.bounce && !p.counts(k) && !reducedMotion()) {
			setBouncing(k)
			window.setTimeout(() => setBouncing((b) => (b === k ? null : b)), 1300)
		}
		p.onClick(k)
	}
	// Magnify: icons near the pointer grow (and push their neighbours apart), like macOS.
	const magnifyOn = p.cfg.dock.hover === 'magnify' && !reducedMotion()
	const tipProps = (label: string) => ({
		onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
			if (e.pointerType === 'mouse') tip.show(label, e.currentTarget)
		},
		onPointerLeave: (e: React.PointerEvent<HTMLElement>) => {
			if (e.pointerType === 'mouse' && !e.currentTarget.matches(':focus-visible')) tip.hide()
		},
		// Keyboard focus gets the label too; a click that only moves focus doesn't.
		onFocus: (e: React.FocusEvent<HTMLElement>) => e.currentTarget.matches(':focus-visible') && tip.show(label, e.currentTarget),
		onBlur: tip.hide,
	})
	const frame = useRef(0)
	const magnifyAt = (x: number | null, y: number | null) => {
		cancelAnimationFrame(frame.current)
		frame.current = requestAnimationFrame(() => {
			const max = p.cfg.dock.magnify
			const range = (size + 12) * 2.6
			for (const el of ref.current?.querySelectorAll<HTMLElement>('.dock-item') ?? []) {
				const art = el.querySelector<HTMLElement>('.dock-art, .show-apps')
				if (!art) continue
				let scale = 1
				if (x !== null && y !== null) {
					const r = el.getBoundingClientRect()
					const d = vertical ? Math.abs(y - (r.top + r.height / 2)) : Math.abs(x - (r.left + r.width / 2))
					const t = Math.max(0, 1 - d / range)
					scale = 1 + (max - 1) * (t * t * (3 - 2 * t))
				}
				art.style.transform = scale === 1 ? '' : `scale(${scale.toFixed(3)})`
				const grow = ((scale - 1) * size) / 2
				el.style.margin = grow ? (vertical ? `${grow.toFixed(1)}px 0` : `0 ${grow.toFixed(1)}px`) : ''
			}
			tip.refresh()
		})
	}
	useEffect(() => {
		if (!magnifyOn) magnifyAt(null, null)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [magnifyOn, size, pos])

	const isOutside = (x: number, y: number) => {
		const r = ref.current!.getBoundingClientRect()
		return x < r.left - 40 || x > r.right + 40 || y < r.top - 40 || y > r.bottom + 40
	}
	// Drag to reorder (the dragged item becomes pinned there), or out onto the desktop to add an icon.
	const startDrag = (key: string) => (e: React.PointerEvent) => {
		if (e.button !== 0) return
		const start = {x: e.clientX, y: e.clientY}
		let moved = false
		let order = [...p.keys]
		const move = (ev: PointerEvent) => {
			if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return
			if (!moved) {
				moved = true
				tip.hide()
			}
			const outside = isOutside(ev.clientX, ev.clientY)
			if (!outside) {
				const els = [...ref.current!.querySelectorAll<HTMLElement>('.dock-item[data-key]')].filter((x) => x.dataset.key !== key)
				const along = vertical ? ev.clientY : ev.clientX
				let idx = els.findIndex((x) => {
					const r = x.getBoundingClientRect()
					return along < (vertical ? r.top + r.height / 2 : r.left + r.width / 2)
				})
				if (idx < 0) idx = els.length
				const rest = els.map((x) => x.dataset.key!)
				order = [...rest.slice(0, idx), key, ...rest.slice(idx)]
			}
			setDrag({key, x: ev.clientX, y: ev.clientY, order, outside})
		}
		const up = (ev: PointerEvent) => {
			window.removeEventListener('pointermove', move)
			window.removeEventListener('pointerup', up)
			setDrag(null)
			if (!moved) return
			suppressClick.current = true
			window.setTimeout(() => (suppressClick.current = false), 50)
			if (isOutside(ev.clientX, ev.clientY)) {
				const under = document.elementFromPoint(ev.clientX, ev.clientY)
				if (under?.closest('.desk-surface')) p.onDropToDesktop(key, ev.clientX, ev.clientY)
				return
			}
			const pinnedNow = new Set([...p.cfg.dock.items, key])
			p.onReorder(order.filter((k) => pinnedNow.has(k)))
		}
		window.addEventListener('pointermove', move)
		window.addEventListener('pointerup', up)
	}

	const keys = drag && !drag.outside ? drag.order : p.keys
	return (
		<>
			{p.cfg.dock.autohide && <div className={`dock-hotzone hz-${pos}`} onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)} />}
			<nav
				ref={ref}
				className={`desk-dock${hidden ? ' hidden' : ''}${magnifyOn ? ' magnify' : ''}`}
				aria-label="Dock"
				onFocus={() => setFocusWithin(true)}
				onBlur={(e) => {
					if (!(e.relatedTarget instanceof globalThis.Node) || !e.currentTarget.contains(e.relatedTarget)) setFocusWithin(false)
				}}
				onPointerEnter={() => setHover(true)}
				onPointerMove={(e) => magnifyOn && !drag && e.pointerType === 'mouse' && magnifyAt(e.clientX, e.clientY)}
				onPointerLeave={() => {
					setHover(false)
					if (magnifyOn) magnifyAt(null, null)
				}}
				onContextMenu={(e) => {
					if ((e.target as HTMLElement).closest('.dock-item')) return
					e.preventDefault()
					p.onDockMenu(e.clientX + 4, e.clientY, e.currentTarget)
				}}
			>
				<div className="dock-apps">
					{keys.map((k, i) => {
						const it = p.info(k)
						const pinned = p.cfg.dock.items.includes(k)
						const prevPinned = i > 0 && p.cfg.dock.items.includes(keys[i - 1])
						const count = p.counts(k)
						return (
							<div key={k} className="dock-slot">
								{!pinned && prevPinned && <span className="dock-sep" />}
								<button
									data-key={k}
									className={`dock-item${p.focusedKey === k ? ' focused' : ''}${count ? ' running' : ''}${drag?.key === k ? ' dragging' : ''}${bouncing === k ? ' bouncing' : ''}`}
									aria-label={dockLabel(it.label, count, it.status, k.startsWith('machine:'))}
									aria-current={p.focusedKey === k ? 'true' : undefined}
									onPointerDown={(e) => {
										tip.hide()
										startDrag(k)(e)
									}}
									onClick={() => !suppressClick.current && open(k)}
									{...tipProps(it.label + (it.status === 'stopped' ? ` · ${k.startsWith('machine:') ? 'Offline' : 'stopped'}` : ''))}
									onContextMenu={(e) => {
										e.preventDefault()
										tip.hide()
										p.onMenu(k, e.clientX + 6, e.clientY, e.currentTarget)
									}}
								>
									{count > 0 && (
										<span className="dots" aria-hidden="true">
											{Array.from({length: Math.min(count, 3)}, (_, n) => (
												<i key={n} />
											))}
										</span>
									)}
									<span className="dock-art">
										{it.icon(size)}
										{it.status === 'running' && k.startsWith('machine:') && <span className="state-dot running" />}
									</span>
								</button>
							</div>
						)
					})}
				</div>
				<button
					className={`dock-item show-apps-btn${p.showAppsOn ? ' focused' : ''}`}
					aria-label="Show Applications"
					aria-pressed={!!p.showAppsOn}
					onPointerDown={tip.hide}
					onClick={p.onShowApps}
					{...tipProps('Show Applications')}
				>
					<span className="show-apps" style={{width: size, height: size}}>
						<Icon name="show-apps" size={size * 0.55} />
					</span>
				</button>
			</nav>
			{drag && (
				<div className={`dock-ghost${drag.outside ? ' out' : ''}`} style={{left: drag.x, top: drag.y}}>
					{p.info(drag.key).icon(size)}
					{drag.outside && <small>Add to desktop</small>}
				</div>
			)}
			{tip.node}
		</>
	)
}

// ---- desktop icons ----------------------------------------------------------------------------------
function DesktopIcons(p: {
	cfg: DeskConfig
	setCfg: (fn: (c: DeskConfig) => DeskConfig) => void
	info: (k: string) => ItemInfo
	onOpen: (k: string) => void
	onItemMenu: (k: string, x: number, y: number, opener?: HTMLElement | null) => void
	onDesktopMenu: (x: number, y: number, opener?: HTMLElement | null) => void
	onBackgroundClick: () => void
	empty: boolean
	deviceName: string
	inert?: boolean
}) {
	const surfaceRef = useRef<HTMLDivElement>(null)
	useInert(surfaceRef, !!p.inert)
	const [sel, setSel] = useState<Set<string>>(new Set())
	// The "right-click the desktop" tip: gone for good once closed, a window has been open, or the
	// desktop menu used (on this device).
	const [hintGone, setHintGone] = useState(() => {
		try {
			return localStorage.getItem(HINT_KEY) === '1'
		} catch {
			return false
		}
	})
	const dropHint = () => {
		setHintGone(true)
		try {
			localStorage.setItem(HINT_KEY, '1')
		} catch {}
	}
	useEffect(() => {
		if (!p.empty && !hintGone) dropHint()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [p.empty])
	const [band, setBand] = useState<Rect | null>(null)
	const [move, setMove] = useState<{dx: number; dy: number} | null>(null)
	const storedIcons = p.cfg.showIcons ? p.cfg.icons.filter((i) => !p.info(i.key).missing) : []
	const {cols, rows} = gridSize()
	const icons = iconsInView(storedIcons, cols, rows)
	const shown = new Map(icons.map((i) => [i.key, i]))
	const o = gridOrigin()
	const posOf = (i: DeskIcon) => {
		const v = shown.get(i.key) ?? i
		return {x: o.x + v.col * CELL_W, y: o.y + v.row * CELL_H}
	}

	// Keyboard on the desktop itself (nothing else focused): open, remove, select all.
	useEffect(() => {
		const onFocus = (e: FocusEvent) => {
			if (iconSelectionClearsOnFocus(e.target as HTMLElement | null)) setSel(new Set())
		}
		document.addEventListener('focusin', onFocus)
		return () => document.removeEventListener('focusin', onFocus)
	}, [])
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!desktopIconKeysApply(document.activeElement as HTMLElement | null)) return
			if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
				e.preventDefault()
				setSel(new Set(icons.map((i) => i.key)))
				return
			}
			if (!sel.size) return
			if (e.key === 'Enter') sel.forEach((k) => p.onOpen(k))
			else if (e.key === 'Delete' || e.key === 'Backspace') {
				p.setCfg((c) => ({...c, icons: c.icons.filter((i) => !sel.has(i.key))}))
				setSel(new Set())
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	})

	// Drag on the empty desktop to select icons with a rubber band.
	const startBand = (e: React.PointerEvent) => {
		if (e.button !== 0 || (e.target as HTMLElement).closest('.desk-icon')) return
		p.onBackgroundClick()
		;(e.currentTarget as HTMLElement).focus({preventScroll: true})
		const start = {x: e.clientX, y: e.clientY}
		const base = e.ctrlKey || e.shiftKey ? new Set(sel) : new Set<string>()
		setSel(base)
		const mv = (ev: PointerEvent) => {
			const r = {x: Math.min(start.x, ev.clientX), y: Math.min(start.y, ev.clientY), w: Math.abs(ev.clientX - start.x), h: Math.abs(ev.clientY - start.y)}
			setBand(r)
			const hit = new Set(base)
			for (const i of icons) {
				const q = posOf(i)
				if (q.x + 8 < r.x + r.w && q.x + CELL_W - 8 > r.x && q.y + 4 < r.y + r.h && q.y + CELL_H - 8 > r.y) hit.add(i.key)
			}
			setSel(hit)
		}
		const up = () => {
			window.removeEventListener('pointermove', mv)
			window.removeEventListener('pointerup', up)
			setBand(null)
		}
		window.addEventListener('pointermove', mv)
		window.addEventListener('pointerup', up)
	}

	// Drag icons around; they snap to the grid and never land on each other.
	const startMove = (key: string) => (e: React.PointerEvent) => {
		if (e.button !== 0) return
		e.stopPropagation()
		p.onBackgroundClick()
		;(e.currentTarget.closest('.desk-surface') as HTMLElement | null)?.focus({preventScroll: true})
		if (e.ctrlKey || e.metaKey) {
			const next = new Set(sel)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			setSel(next)
			return
		}
		const group = sel.has(key) ? sel : new Set([key])
		if (!sel.has(key)) setSel(group)
		const start = {x: e.clientX, y: e.clientY}
		let moved = false
		const mv = (ev: PointerEvent) => {
			const dx = ev.clientX - start.x
			const dy = ev.clientY - start.y
			if (!moved && Math.hypot(dx, dy) < 5) return
			moved = true
			setMove({dx, dy})
		}
		const up = (ev: PointerEvent) => {
			window.removeEventListener('pointermove', mv)
			window.removeEventListener('pointerup', up)
			setMove(null)
			if (!moved) return
			const dx = ev.clientX - start.x
			const dy = ev.clientY - start.y
			p.setCfg((c) => {
				const moving = c.icons.filter((i) => group.has(i.key))
				let rest = c.icons.filter((i) => !group.has(i.key))
				for (const i of moving) {
					const q = posOf(i)
					const cell = freeCell(rest, cellAt(q.x + dx + CELL_W / 2, q.y + dy + CELL_H / 2))
					rest = [...rest, {...i, ...cell}]
				}
				return {...c, icons: rest}
			})
		}
		window.addEventListener('pointermove', mv)
		window.addEventListener('pointerup', up)
	}

	return (
		<div
			ref={surfaceRef}
			className="desk-surface"
			tabIndex={-1}
			onPointerDown={startBand}
			onContextMenu={(e) => {
				e.preventDefault()
				if ((e.target as HTMLElement).closest('.desk-icon')) return
				setSel(new Set())
				dropHint()
				p.onDesktopMenu(e.clientX, e.clientY, e.currentTarget)
			}}
		>
			{p.empty && icons.length <= 2 && !hintGone && (
				<div className="desk-hint">
					<Icon name="info" size={16} />
					<span>
						<b>{p.deviceName}</b> · Right-click the desktop to add icons for apps, machines and folders.
					</span>
					<button type="button" className="desk-hint-close" aria-label="Close this tip" onClick={dropHint}>
						<Icon name="close" size={15} />
					</button>
				</div>
			)}
			{icons.map((i) => {
				const it = p.info(i.key)
				const q = posOf(i)
				const selected = sel.has(i.key)
				const off = move && selected ? move : null
				return (
					<button
						key={i.key}
						className={`desk-icon${selected ? ' selected' : ''}${off ? ' moving' : ''}`}
						style={{left: q.x, top: q.y, transform: off ? `translate(${off.dx}px, ${off.dy}px)` : undefined}}
						onPointerDown={startMove(i.key)}
						onDoubleClick={() => p.onOpen(i.key)}
						onKeyDown={(e) => {
							if (!desktopIconKeyOpens(e.key)) return
							e.preventDefault()
							e.stopPropagation()
							p.onOpen(i.key)
						}}
						onContextMenu={(e) => {
							e.preventDefault()
							e.stopPropagation()
							if (!sel.has(i.key)) setSel(new Set([i.key]))
							p.onItemMenu(i.key, e.clientX, e.clientY, e.currentTarget)
						}}
						title={it.status ? `${it.label} · ${i.key.startsWith('machine:') ? (it.status === 'running' ? 'Online' : it.status === 'stopped' ? 'Offline' : 'busy') : it.status === 'running' ? 'running' : it.status === 'stopped' ? 'stopped' : 'busy'}` : it.label}
					>
						<span className="desk-icon-art">
							{it.icon(56)}
							{it.status && (i.key.startsWith('machine:') || i.key.startsWith('app:')) && <span className={`state-dot ${it.status}`} />}
						</span>
						<span className="desk-icon-label">{it.label}</span>
					</button>
				)
			})}
			{band && <div className="rubber-band" style={{left: band.x, top: band.y, width: band.w, height: band.h}} />}
		</div>
	)
}

// ---- top bar ----------------------------------------------------------------------------------------
function useClock() {
	const [now, setNow] = useState(() => new Date())
	useEffect(() => {
		let stop = startMinuteClock(setNow)
		const onVisible = () => {
			if (document.visibilityState !== 'visible') return
			setNow(new Date())
			stop()
			stop = startMinuteClock(setNow)
		}
		document.addEventListener('visibilitychange', onVisible)
		return () => {
			stop()
			document.removeEventListener('visibilitychange', onVisible)
		}
	}, [])
	return now
}

const NOTIFICATION_TEXT: Record<string, string> = {
	'update-available': 'A new version of My Own Data Center is available',
	migration: 'Your data migration finished',
}
const noteText = (n: string) => NOTIFICATION_TEXT[n] ?? n.replace(/[-_]/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

function TopBar(p: {
	boot: Bootstrap
	prefs: Prefs
	setPrefs: (p: Prefs) => void
	activeTitle: string | null
	overview: boolean
	menu: 'clock' | 'system' | null
	setMenu: (m: 'clock' | 'system' | null) => void
	toggleOverview: () => void
	onPower: (k: 'restart' | 'shutdown') => void
	onSignOut: () => void
	onSettings: () => void
	onSystem: () => void
	onPersonalize: () => void
	left?: ReactNode
	lockChip?: ReactNode
	winControls?: ReactNode
}) {
	const now = useClock()
	const notes = useNotifications().data ?? []
	const updates = useUpdates().data ?? []
	const cpu = useCpu()
	const mem = useMemory()
	const user = useUser()
	const action = useAction()
	const conn = useServerReachable()
	const online = conn.reachable
	const cpuPct = cpu.data ? Math.round(cpu.data.totalUsed) : null
	const memPct = mem.data ? Math.round((mem.data.totalUsed / mem.data.size) * 100) : null
	const clockRef = useRef<HTMLDivElement>(null)
	const sysRef = useRef<HTMLDivElement>(null)
	const closeTopMenu = () => p.setMenu(null)
	useDialogFocus(p.menu === 'clock', clockRef, closeTopMenu)
	const runSysAction = useMenuFocus(p.menu === 'system', sysRef, closeTopMenu)
	// Clicking blank bar space or another bar control (e.g. Activities) also closes an open menu,
	// while keeping the popover, its switching triggers, and the scrim (which closes on click) intact.
	useEffect(() => {
		if (!p.menu) return
		const onDown = (e: PointerEvent) => {
			const el = e.target as HTMLElement | null
			if (el?.closest('.top-pop, .top-clock, .top-bell, .top-sys, .menu-scrim')) return
			p.setMenu(null)
		}
		document.addEventListener('pointerdown', onDown, true)
		return () => document.removeEventListener('pointerdown', onDown, true)
	}, [p.menu, p.setMenu])
	return (
		<>
		{/* Outside the header: its backdrop-filter makes it the containing block for fixed children,
		    which would shrink the scrim to the bar, and its button rules would size it to 26px. */}
		{p.menu && <button className="menu-scrim top-scrim" aria-label="Close menu" tabIndex={-1} onClick={() => p.setMenu(null)} />}
		<header className="desk-top">
			<div className="top-left">
				{p.left ?? (
					<button className={`activities${p.overview ? ' on' : ''}`} onClick={p.toggleOverview} aria-pressed={p.overview}>
						<span className="act-dots" aria-hidden="true">
							<i />
							<i />
							<i />
						</span>
						Activities
					</button>
				)}
				{p.activeTitle && !p.overview && <span className="top-title">{p.activeTitle}</span>}
				{p.winControls}
			</div>
			<button className={`top-clock${p.menu === 'clock' ? ' on' : ''}`} onClick={() => p.setMenu(p.menu === 'clock' ? null : 'clock')}>
				{now.toLocaleDateString(undefined, {weekday: 'short', month: 'short', day: 'numeric'})}
				<b>{now.toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'})}</b>
				{notes.length + updates.length > 0 && <span className="note-dot" />}
			</button>
			<div className="top-right">
				{p.lockChip}
				{cpuPct !== null && (
					<StatChip icon="cpu" label={online ? 'CPU' : 'CPU (last reading — server unreachable)'} className={`top-stat${online ? '' : ' stale'}`} size={15}>
						{cpuPct}%
					</StatChip>
				)}
				{memPct !== null && (
					<StatChip icon="memory" label={online ? 'Memory' : 'Memory (last reading — server unreachable)'} className={`top-stat${online ? '' : ' stale'}`} size={15}>
						{memPct}%
					</StatChip>
				)}
				<ThemeModeButton prefs={p.prefs} setPrefs={p.setPrefs} className="top-mode" size={16} />
				{(() => {
					const count = notes.length + (updates.length > 0 ? 1 : 0)
					const serverUpdate = notes.includes('update-available')
					return (
						<button
							className={`top-bell${count ? ' lit' : ''}${serverUpdate ? ' ringing' : ''}${p.menu === 'clock' ? ' on' : ''}`}
							onClick={() => p.setMenu(p.menu === 'clock' ? null : 'clock')}
							aria-label={count ? `${count} notification${count > 1 ? 's' : ''}${serverUpdate ? ', an update is ready' : ''}` : 'Notifications'}
							title={serverUpdate ? 'An update is ready' : 'Notifications'}
						>
							<Icon name="bell" size={16} />
							{count > 0 && <span className="badge-n">{count}</span>}
						</button>
					)
				})()}
				<button
					className={`top-sys${p.menu === 'system' ? ' on' : ''}${online ? '' : ' offline'}`}
					onClick={() => p.setMenu(p.menu === 'system' ? null : 'system')}
					aria-label={online ? 'System menu' : `System menu — ${conn.message}`}
					title={conn.message ?? undefined}
				>
					<span className={`dot ${online ? 'live' : 'down'}`} />
					{!online && <span className="top-offline">{conn.status === 'offline' ? 'Offline' : 'Lost contact'}</span>}
					<Icon name="power" size={16} />
					<Icon name="chevron-down" size={13} />
				</button>
			</div>

			{p.menu === 'clock' && (
				<div ref={clockRef} className="top-pop clock-pop" role="dialog" aria-modal="true" aria-label="Notifications and calendar" tabIndex={-1}>
					<div className="pop-notes">
						<h4>Notifications</h4>
						{notes.length === 0 && updates.length === 0 ? (
							<p className="muted pop-empty">
								<Icon name="bell" size={30} />
								No notifications
							</p>
						) : (
							<>
								{updates.length > 0 && (
									<div className="pop-note">
										<Icon name="download" size={18} />
										<span>
											{updates.length} app update{updates.length > 1 ? 's' : ''} available
										</span>
									</div>
								)}
								{notes.map((n) => (
									<div key={n} className={`pop-note${n === 'update-available' ? ' update' : ''}`}>
										<Icon name={n === 'update-available' ? 'download' : 'bell'} size={18} />
										{n === 'update-available' ? (
											<button className="pop-note-go" onClick={() => (p.setMenu(null), p.onSettings())}>
												<b>{noteText(n)}</b>
												<small>See what’s new and update in Settings</small>
											</button>
										) : (
											<span>{noteText(n)}</span>
										)}
										<button className="icon-btn" aria-label="Dismiss" onClick={() => action.mutate({path: 'notifications.clear', input: n})}>
											<Icon name="close" size={14} stroke={2.2} />
										</button>
									</div>
								))}
							</>
						)}
					</div>
					<MiniCalendar now={now} />
				</div>
			)}
			{p.menu === 'system' && (
				<div ref={sysRef} className="top-pop sys-pop" role="menu" aria-label="System menu" tabIndex={-1}>
					<div className="sys-head">
						<span className={`dot ${online ? 'live' : 'down'}`} />
						<span>
							<b>{p.boot.server?.device ?? 'server'}</b>
							<span className="mono muted">{entrypointHost(p.boot.server)}</span>
							<span className="muted">
								<VersionTag prefix="MODC " version={p.boot.touch.version} info={p.boot.server} />
							</span>
						</span>
					</div>
					{!online && (
						<div className="sys-offline" role="alert">
							<Icon name="alert" size={15} />
							<span>{conn.message}</span>
						</div>
					)}
					<div className="sys-user muted">Signed in as {user.data?.name ?? 'you'}</div>
					<button role="menuitem" onClick={() => runSysAction(p.onSettings)}>
						<Icon name="settings" size={17} /> Settings
					</button>
					<button role="menuitem" onClick={() => runSysAction(p.onPersonalize)}>
						<Icon name="palette" size={17} /> Appearance
					</button>
					<button role="menuitem" onClick={() => runSysAction(p.onSystem)}>
						<Icon name="activity" size={17} /> System
					</button>
					<button role="menuitem" onClick={() => runSysAction(() => setLayoutPref('phone'))}>
						<Icon name="phone" size={17} /> Switch to phone layout
					</button>
					<hr />
					<button role="menuitem" onClick={() => runSysAction(p.onSignOut)}>
						<Icon name="signout" size={17} /> Sign out
					</button>
					<button role="menuitem" onClick={() => runSysAction(() => p.onPower('restart'))}>
						<Icon name="restart" size={17} /> Restart…
					</button>
					<button role="menuitem" className="danger" onClick={() => runSysAction(() => p.onPower('shutdown'))}>
						<Icon name="power" size={17} /> Shut down…
					</button>
				</div>
			)}
		</header>
		{!online && (
			<div className="error desk-offline-banner" role="alert">
				<Icon name="alert" size={16} />
				<span>{conn.message}</span>
			</div>
		)}
		</>
	)
}

function MiniCalendar({now}: {now: Date}) {
	const [month, setMonth] = useState(() => new Date(now.getFullYear(), now.getMonth(), 1))
	const first = new Date(month.getFullYear(), month.getMonth(), 1)
	const start = (first.getDay() + 6) % 7 // weeks start Monday, like GNOME in most locales
	const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
	const cells = Array.from({length: Math.ceil((start + days) / 7) * 7}, (_, i) => i - start + 1)
	const today = (d: number) => d === now.getDate() && month.getMonth() === now.getMonth() && month.getFullYear() === now.getFullYear()
	return (
		<div className="pop-cal">
			<div className="cal-head">
				<b>{now.toLocaleDateString(undefined, {weekday: 'long'})}</b>
				<span>{now.toLocaleDateString(undefined, {month: 'long', day: 'numeric', year: 'numeric'})}</span>
			</div>
			<div className="cal-nav">
				<button className="icon-btn" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
					<Icon name="back" size={15} />
				</button>
				<b>{month.toLocaleDateString(undefined, {month: 'long', year: 'numeric'})}</b>
				<button className="icon-btn" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
					<Icon name="chevron" size={15} />
				</button>
			</div>
			<div className="cal-grid">
				{['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
					<span key={i} className="cal-dow">
						{d}
					</span>
				))}
				{cells.map((d, i) => (
					<span key={i} className={`cal-day${d < 1 || d > days ? ' out' : ''}${today(d) ? ' today' : ''}`}>
						{d >= 1 && d <= days ? d : ''}
					</span>
				))}
			</div>
		</div>
	)
}

// ---- overview (Activities / Show Applications) -----------------------------------------------------------
function overviewSlot(w: Win, visible: Win[]) {
	if (w.min) return null
	const list = [...visible].sort((a, b) => a.born - b.born)
	const i = list.findIndex((x) => x.id === w.id)
	const n = list.length
	const a = area()
	const areaX = a.x + 40
	const areaY = a.y + 76
	const areaW = a.w - 80
	const areaH = a.h - 110
	const cols = Math.ceil(Math.sqrt((n * areaW) / areaH / 1.4))
	const rows = Math.ceil(n / cols)
	const cw = areaW / cols
	const ch = areaH / rows
	const r = rectOf(w)
	const s = Math.min(1, (cw - 36) / r.w, (ch - 44) / r.h)
	const col = i % cols
	const row = Math.floor(i / cols)
	const inRow = row === rows - 1 ? n - row * cols : cols
	const rowOffset = ((cols - inRow) * cw) / 2
	const cx = areaX + rowOffset + col * cw + cw / 2
	const cy = areaY + row * ch + ch / 2
	return {
		transform: `translate(${cx - (r.x + r.w / 2)}px, ${cy - (r.y + r.h / 2)}px) scale(${s})`,
		rect: {left: cx - a.x - (r.w * s) / 2, top: cy - a.y - (r.h * s) / 2, width: r.w * s, height: r.h * s},
	}
}

function Overview({
	mode,
	setMode,
	info,
	appList,
	machineList,
	railApps,
	railWindows,
	railReady,
	owner,
	showTerminals,
	hasWindows,
	windows,
	onPickWindow,
	onWindowMenu,
	isRunning,
	onOpen,
	onMenu,
}: {
	mode: 'windows' | 'apps'
	setMode: (m: null | 'windows' | 'apps') => void
	info: (k: string) => ItemInfo
	appList: UserApp[]
	machineList: Machine[]
	railApps: HyprlandApp[]
	railWindows: HyprlandWindow[]
	railReady: boolean
	owner: boolean
	showTerminals: boolean
	hasWindows: boolean
	windows: {id: string; title: string; rect: {left: number; top: number; width: number; height: number}}[]
	onPickWindow: (id: string) => void
	onWindowMenu: (id: string, x: number, y: number, opener?: HTMLElement | null) => void
	isRunning: (key: string) => boolean
	onOpen: (key: string) => void
	onMenu: (key: string, x: number, y: number, opener?: HTMLElement | null) => void
}) {
	const [q, setQ] = useState('')
	const [tab, setTab] = useState<'all' | 'web' | 'linux'>('all')
	const ref = useRef<HTMLInputElement>(null)
	const layerRef = useRef<HTMLDivElement>(null)
	useDialogFocus(true, layerRef, () => setMode(null), {initialFocus: ref})
	const showApps = mode === 'apps' || q.trim() !== '' || !hasWindows
	const webKeys = withTerminals(placeableKeys(appList, machineList, owner), showTerminals)
	const linuxKeys = railReady ? railApps.filter((a) => !a.terminal).map((a) => `rail-app:${a.id}`) : []
	const keys = tab === 'web' ? webKeys : tab === 'linux' ? linuxKeys : [...webKeys, ...linuxKeys]
	const items = keys.map(info).filter((x) => !q.trim() || x.label.toLowerCase().includes(q.trim().toLowerCase()))
	return (
		<>
			<div className="ov-backdrop" onClick={() => setMode(null)} />
			<div
				ref={layerRef}
				className={`ov-layer${showApps ? ' apps' : ''}`}
				role="dialog"
				aria-modal="true"
				aria-label={showApps ? 'Applications' : 'Activities overview'}
				tabIndex={-1}
				onClick={(e) => e.target === e.currentTarget && setMode(null)}
			>
				<div className="ov-search">
					<Icon name="search" size={18} />
					<input
						ref={ref}
						value={q}
						onChange={(e) => setQ(e.target.value)}
						placeholder={railReady ? 'Search web & native Linux apps…' : 'Type to search'}
						aria-label="Search apps"
						onKeyDown={(e) => {
							if (overviewEnterOpensApp(e.key, showApps, items.length, e.nativeEvent.isComposing)) onOpen(items[0].key)
						}}
					/>
				</div>
				{showApps && railReady && (
					<>
						<div className="ov-tabs" role="tablist" aria-label="App category" onKeyDown={(e) => rovingKeyDown(e, TAB_SELECTOR, 'horizontal')}>
							<button type="button" role="tab" aria-selected={tab === 'all'} tabIndex={rovingTabIndex(tab === 'all', 0, true)} className={`ov-tab${tab === 'all' ? ' on' : ''}`} onClick={() => setTab('all')}>
								All ({webKeys.length + linuxKeys.length})
							</button>
							<button type="button" role="tab" aria-selected={tab === 'linux'} tabIndex={rovingTabIndex(tab === 'linux', 1, true)} className={`ov-tab${tab === 'linux' ? ' on' : ''}`} onClick={() => setTab('linux')}>
								Linux Apps (60 FPS GPU · {linuxKeys.length})
							</button>
							<button type="button" role="tab" aria-selected={tab === 'web'} tabIndex={rovingTabIndex(tab === 'web', 2, true)} className={`ov-tab${tab === 'web' ? ' on' : ''}`} onClick={() => setTab('web')}>
								Server & Web ({webKeys.length})
							</button>
						</div>
						{railWindows.length > 0 && tab !== 'web' && !q.trim() && (
							<div className="ov-running-rail" aria-label="Running Hyprland windows">
								{railWindows.map((rw) => (
									<button
										key={rw.address}
										type="button"
										className="ov-rail-chip"
										onClick={() => onOpen(`rail-win:${rw.address}`)}
										onContextMenu={(e) => {
											e.preventDefault()
											onMenu(`rail-win:${rw.address}`, e.clientX, e.clientY, e.currentTarget)
										}}
									>
										<Icon name="gpu" size={14} />
										<span>Pull window: {rw.title}</span>
									</button>
								))}
							</div>
						)}
					</>
				)}
				{!showApps && windows.length > 0 && (
					<div className="ov-windows" role="group" aria-label="Open windows">
						{windows.map((w) => (
							<button
								key={w.id}
								className="win-pick"
								aria-label={`Switch to ${w.title}`}
								style={{left: w.rect.left, top: w.rect.top, width: w.rect.width, height: w.rect.height}}
								onClick={() => onPickWindow(w.id)}
								onContextMenu={(e) => {
									e.preventDefault()
									onWindowMenu(w.id, e.clientX, e.clientY, e.currentTarget)
								}}
							/>
						))}
					</div>
				)}
				{showApps && (
					<div className="ov-grid" onClick={(e) => e.target === e.currentTarget && setMode(null)}>
						{items.map((x) => (
							<button
								key={x.key}
								className="ov-app"
								onClick={() => onOpen(x.key)}
								onContextMenu={(e) => {
									e.preventDefault()
									onMenu(x.key, e.clientX, e.clientY, e.currentTarget)
								}}
							>
								<span className="desk-icon-art">
									{x.icon(72)}
									{((x.status === 'running' && x.key.startsWith('machine:')) || isRunning(x.key)) && <span className="state-dot running" />}
								</span>
								<span>{x.label}</span>
							</button>
						))}
						{items.length === 0 && <p className="muted">Nothing matches “{q}”</p>}
					</div>
				)}
				{showApps && <p className="ov-tip">Right-click an app or running window to pin, add to desktop, or close it.</p>}
			</div>
		</>
	)
}

function rectsOverlap(a: Rect, b: Rect) {
	return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function TileSplits({
	tree,
	area,
	hidden,
	blockers,
	onRatio,
	onDragging,
}: {
	tree: Node | null
	area: Rect
	hidden: Iterable<string>
	blockers: Rect[]
	onRatio: (path: Path, ratio: number) => void
	onDragging: (v: boolean) => void
}) {
	const list = dividers(tree, area, GAP, MIN_PANE, hidden).filter((d) => !blockers.some((b) => rectsOverlap(d.hit, b)))
	const [heldKey, setHeldKey] = useState<string | null>(null)
	const start = (d: Divider) => (e: React.PointerEvent<HTMLButtonElement>) => {
		if (e.button !== 0) return
		e.preventDefault()
		e.stopPropagation()
		const key = d.path.join('') || 'root'
		setHeldKey(key)
		onDragging(true)
		try {
			e.currentTarget.setPointerCapture(e.pointerId)
		} catch {
			/* capture is best-effort */
		}
		const move = (ev: PointerEvent) => {
			onRatio(d.path, ratioAt(d, ev.clientX, ev.clientY))
		}
		const up = () => {
			setHeldKey(null)
			window.removeEventListener('pointermove', move)
			window.removeEventListener('pointerup', up)
			window.removeEventListener('pointercancel', up)
			onDragging(false)
		}
		window.addEventListener('pointermove', move)
		window.addEventListener('pointerup', up)
		window.addEventListener('pointercancel', up)
	}
	return (
		<>
			{list.map((d) => {
				const key = d.path.join('') || 'root'
				const r = d.hit
				return (
					<button
						key={key}
						type="button"
						tabIndex={-1}
						className={`tile-split tile-split-${d.axis}${heldKey === key ? ' held' : ''}`}
						aria-label={d.axis === 'h' ? 'Resize panes left and right' : 'Resize panes up and down'}
						style={{left: r.x, top: r.y, width: r.w, height: r.h}}
						onPointerDown={start(d)}
					/>
				)
			})}
		</>
	)
}

// ---- a window ------------------------------------------------------------------------------------
function winTitle(w: Win, appList: UserApp[], machineList: Machine[]) {
	if (w.kind === 'app') {
		const a = appList.find((x) => x.id === w.payload?.appId)
		return a?.name ?? w.payload?.appId ?? 'App'
	}
	if (w.kind === 'console') {
		const m = machineList.find((x) => x.id === w.payload?.machineId)
		const name = m?.name ?? w.payload?.name
		return name ? `${name} — Desktop` : 'Desktop'
	}
	if (w.kind === 'rail') return w.payload?.rail?.title || 'Linux App'
	if (w.kind === 'terminal' && w.payload?.agent) return `Terminal — ${w.payload.agent.name}`
	if (w.kind === 'terminal' && w.payload?.term) return `Terminal — ${w.payload.term.name ?? w.payload.term.id}`
	if (w.kind === 'files' && w.payload?.name) return w.payload.name
	if (w.kind === 'transfer' && w.payload?.name) return w.payload.name
	if (w.kind === 'section' && w.payload?.name) return w.payload.name
	if (w.kind === 'machine') return w.payload?.name || 'Machine'
	if (w.kind === 'machines' && w.payload?.flat) return 'Flat'
	if (w.kind === 'store') {
		const name = w.payload?.store?.name?.trim()
		return name ? `App Store for ${name}` : SYS.store.title
	}
	return SYS[w.kind].title
}

type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const EDGES: Edge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

function AudioGlyph({muted, size = 13}: {muted: boolean; size?: number}) {
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M11 5L6 9H2v6h4l5 4V5z" />
			{muted ? (
				<>
					<line x1="22" y1="9" x2="16" y2="15" />
					<line x1="16" y1="9" x2="22" y2="15" />
				</>
			) : (
				<>
					<path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
					<path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
				</>
			)}
		</svg>
	)
}

function WindowFrame({
	win,
	overviewSlot,
	inert,
	active,
	title,
	appList,
	machineList,
	onFocus,
	onUpdate,
	onClose,
	onMinimize,
	onPreview,
	onDragging,
	onMountEl,
	tile,
	hidden,
	muted,
	onToggleMute,
	onOpenProfiles,
	placeTarget,
	onPlaceTile,
	children,
}: {
	win: Win
	active: boolean
	overviewSlot: string | null
	inert?: boolean
	title: string
	appList: UserApp[]
	machineList: Machine[]
	onFocus: (id: string) => void
	onUpdate: (id: string, patch: Partial<Win>) => void
	onClose: (id: string) => void
	onMinimize: (id: string) => void
	onPreview: (r: Rect | null) => void
	onDragging: (b: boolean) => void
	onMountEl: (id: string, el: HTMLDivElement | null) => void
	tile?: Rect | null
	hidden?: boolean
	muted?: boolean
	onToggleMute?: () => void
	onOpenProfiles?: () => void
	placeTarget?: boolean
	onPlaceTile?: (e: ReactPointerEvent) => void
	children: ReactNode
}) {
	const el = useRef<HTMLDivElement>(null)
	useInert(el, !!inert)
	useEffect(() => {
		onMountEl(win.id, el.current)
		return () => onMountEl(win.id, null)
	}, [win.id, onMountEl])
	const [portal, setPortal] = useState<HTMLDivElement | null>(null)
	const [reload, setReload] = useState(0)
	const r = tile ?? rectOf(win)
	const app = win.kind === 'app' ? appList.find((a) => a.id === win.payload?.appId) : undefined
	const machine = win.kind === 'console' ? machineList.find((m) => m.id === win.payload?.machineId) : undefined
	const boot = useBootstrap()
	const url = app ? appUrl(app, boot.server!.host) : null
	const {openTab} = useAppTab()

	const toggleMax = () => onUpdate(win.id, {snap: nextMaximizeSnap(win.snap)})

	// Move: drag the title bar. Snap to the top edge to maximize, to a side to tile half the screen.
	const startMove = (e: React.PointerEvent) => {
		if (tile) return
		if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return
		e.preventDefault() // no text selection while dragging a window
		window.getSelection()?.removeAllRanges()
		const node = el.current!
		const start = {px: e.clientX, py: e.clientY}
		let rect = {...r}
		let unsnapped = !win.snap
		let moved = false
		let snap: Snap = null
		const move = (ev: PointerEvent) => {
			const dx = ev.clientX - start.px
			const dy = ev.clientY - start.py
			if (!moved && Math.hypot(dx, dy) < 4) return
			if (!moved) {
				moved = true
				onDragging(true)
			}
			if (!unsnapped) {
				// Pull a maximized/tiled window out: restore its size under the pointer.
				const ratio = (start.px - rect.x) / rect.w
				rect = {x: start.px - ratio * win.w, y: rect.y, w: win.w, h: win.h}
				unsnapped = true
				node.style.width = `${rect.w}px`
				node.style.height = `${rect.h}px`
			}
			const a = area()
			const x = rect.x + dx
			const y = clampDragY(rect.y + dy, a)
			node.style.left = `${x}px`
			node.style.top = `${y}px`
			snap = ev.clientY <= TOP + 2 ? 'max' : ev.clientX <= a.x + 4 ? 'left' : ev.clientX >= a.x + a.w - 5 ? 'right' : null
			onPreview(snap ? snapRect(snap) : null)
		}
		const up = (ev: PointerEvent) => {
			window.removeEventListener('pointermove', move)
			window.removeEventListener('pointerup', up)
			onPreview(null)
			onDragging(false)
			if (!moved) return
			const a = area()
			const x = rect.x + (ev.clientX - start.px)
			const y = clampDragY(rect.y + (ev.clientY - start.py), a)
			onUpdate(win.id, snap ? {snap, x, y, w: rect.w, h: rect.h} : {snap: null, x, y, w: rect.w, h: rect.h})
		}
		window.addEventListener('pointermove', move)
		window.addEventListener('pointerup', up)
	}

	// Resize: any edge or corner.
	const startResize = (edge: Edge) => (e: React.PointerEvent) => {
		if (e.button !== 0) return
		e.preventDefault()
		e.stopPropagation()
		onFocus(win.id)
		const node = el.current!
		const start = {px: e.clientX, py: e.clientY, ...r}
		let next = {...r}
		onDragging(true)
		const minW = isRailDialog(win) ? RAIL_DIALOG_MIN_W : MIN_W
		const minH = isRailDialog(win) ? RAIL_DIALOG_MIN_H : MIN_H
		const move = (ev: PointerEvent) => {
			const dx = ev.clientX - start.px
			const dy = ev.clientY - start.py
			let {x, y, w, h} = start
			if (edge.includes('e')) w = Math.max(minW, start.w + dx)
			if (edge.includes('s')) h = Math.max(minH, Math.min(start.h + dy, window.innerHeight - start.y))
			if (edge.includes('w')) {
				w = Math.max(minW, start.w - dx)
				x = start.x + start.w - w
			}
			if (edge.includes('n')) {
				const ny = Math.max(TOP, start.y + dy)
				h = Math.max(minH, start.h + (start.y - ny))
				y = start.y + start.h - h
			}
			next = {x, y, w, h}
			Object.assign(node.style, {left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`})
		}
		const up = () => {
			window.removeEventListener('pointermove', move)
			window.removeEventListener('pointerup', up)
			onDragging(false)
			onUpdate(win.id, {snap: null, ...next})
		}
		window.addEventListener('pointermove', move)
		window.addEventListener('pointerup', up)
	}

	const seamless = win.kind === 'rail'
	const railDialog = isRailDialog(win)
	const style: CSSProperties = {left: r.x, top: r.y, width: r.w, height: r.h, zIndex: win.z, transform: overviewSlot ?? undefined}
	return (
		<div
			ref={el}
			data-id={win.id}
			className={`win${seamless ? ' rail-seamless' : ''}${railDialog ? ' rail-dialog' : ''}${active ? ' active' : ''}${win.snap ? ` snapped snap-${win.snap}` : ''}${win.min ? ' minimized' : ''}${overviewSlot ? ' in-overview' : ''}${tile ? ' tiled' : ''}${placeTarget ? ' place-target' : ''}${hidden ? ' off-workspace' : ''}${win.float ? ' floated' : ''}`}
			style={style}
			role="dialog"
			aria-label={title}
			tabIndex={-1}
			onPointerDownCapture={(e) => {
				onFocus(win.id)
				if (tile && e.metaKey && e.button === 0 && onPlaceTile && !(e.target as HTMLElement).closest('button, a, input, textarea, select')) {
					e.stopPropagation()
					onPlaceTile(e)
					return
				}
				if (seamless && e.altKey && e.button === 0 && !tile) startMove(e)
			}}
		>
			{seamless ? (
				!overviewSlot && (
					<div
						className={`win-rail-grab${win.snap === 'max' ? ' maxed' : ''}`}
						onPointerDown={startMove}
						onDoubleClick={(e) => !railDialog && !(e.target as HTMLElement).closest('button') && toggleMax()}
						title={railDialog ? 'Drag to move · Hover to close' : 'Drag to move · Hover for window controls · Double-click to maximize'}
					>
						<span className="rail-grab-bar" aria-hidden="true" />
						<span className="rail-grab-actions" role="group" aria-label={`${title} window controls`}>
							{!tile && (
								<span className="rail-grab-grip" aria-hidden="true">
									<i />
									<i />
									<i />
								</span>
							)}
							{!railDialog && onOpenProfiles && (
								<button
									type="button"
									className="rail-pill-btn"
									aria-label="Stream profiles"
									title="Stream profiles"
									onClick={(e) => {
										e.stopPropagation()
										onOpenProfiles()
									}}
								>
									<Icon name="gpu" size={12} />
								</button>
							)}
							{!railDialog && onToggleMute && (
								<button
									type="button"
									className={`rail-pill-btn${muted ? ' muted' : ''}`}
									aria-label={muted ? 'Unmute audio' : 'Mute audio'}
									title={muted ? 'Unmute audio' : 'Mute audio'}
									onClick={(e) => {
										e.stopPropagation()
										onToggleMute()
									}}
								>
									<AudioGlyph muted={!!muted} size={12} />
								</button>
							)}
							{!railDialog && (
								<>
									<button
										type="button"
										className="rail-pill-btn"
										aria-label="Minimize"
										title="Minimize"
										onClick={(e) => {
											e.stopPropagation()
											onMinimize(win.id)
										}}
									>
										<Icon name="win-min" size={12} stroke={2.4} />
									</button>
									<button
										type="button"
										className="rail-pill-btn"
										aria-label={win.snap === 'max' ? 'Restore' : 'Maximize'}
										title={win.snap === 'max' ? 'Restore' : 'Maximize'}
										onClick={(e) => {
											e.stopPropagation()
											toggleMax()
										}}
									>
										<Icon name={win.snap === 'max' ? 'win-restore' : 'win-max'} size={11} stroke={2.4} />
									</button>
								</>
							)}
							<button
								type="button"
								className="rail-pill-btn close"
								aria-label="Close"
								title="Close"
								onClick={(e) => {
									e.stopPropagation()
									onClose(win.id)
								}}
							>
								<Icon name="close" size={12} stroke={2.6} />
							</button>
						</span>
					</div>
				)
			) : (
				<div className="win-bar" onPointerDown={startMove} onDoubleClick={(e) => !(e.target as HTMLElement).closest('button') && toggleMax()}>
					<span className="win-ico">
						{app ? (
							<AppIcon src={app.icon} name={title} size={20} />
						) : win.kind === 'console' ? (
							<MachineIcon m={machine} size={20} />
						) : (
							<SysIcon kind={win.kind} size={20} />
						)}
					</span>
					<span className="win-title">{title}</span>
					<span className="win-tools">
						{win.kind === 'app' && (
							<>
								<button className="win-btn ghost" aria-label="Reload" data-tip="Reload" onClick={() => setReload((n) => n + 1)}>
									<Icon name="restart" size={15} />
								</button>
								{url && (
									<button className="win-btn ghost" aria-label="Open in a browser tab" data-tip="Open in a browser tab" onClick={() => app && openTab(app)}>
										<Icon name="open" size={15} />
									</button>
								)}
							</>
						)}
						<button className="win-btn" aria-label="Minimize" data-tip="Minimize" onClick={() => onMinimize(win.id)}>
							<Icon name="win-min" size={14} stroke={2.4} />
						</button>
						<button className="win-btn" aria-label={win.snap === 'max' ? 'Restore' : 'Maximize'} data-tip={win.snap === 'max' ? 'Restore' : 'Maximize'} onClick={toggleMax}>
							<Icon name={win.snap === 'max' ? 'win-restore' : 'win-max'} size={13} stroke={2.4} />
						</button>
						<button className="win-btn close" aria-label="Close" data-tip="Close" onClick={() => onClose(win.id)}>
							<Icon name="close" size={14} stroke={2.6} />
						</button>
					</span>
				</div>
			)}
			<div className="win-body">
				<PortalRoot.Provider value={portal}>
					<InWindow.Provider value={true}>{portal && (win.kind === 'app' ? <AppFrame key={reload} app={app} url={url} onClose={() => onClose(win.id)} /> : children)}</InWindow.Provider>
				</PortalRoot.Provider>
				<div className="win-portal" ref={setPortal} />
			</div>
			{!win.snap && !overviewSlot && !tile && EDGES.map((edge) => <span key={edge} className={`win-edge e-${edge}`} onPointerDown={startResize(edge)} />)}
		</div>
	)
}

type Access = 'checking' | 'ok' | 'signin' | 'not-shared' | 'unknown'
const checkAccess = (appId: string): Promise<Access> =>
	fetch(`/api/app-access?app=${encodeURIComponent(appId)}`, {credentials: 'same-origin'})
		.then((r) => (r.ok ? r.json() : {state: 'unknown'}))
		.then((b) => (['ok', 'signin', 'not-shared'].includes(b?.state) ? b.state : 'unknown'))
		.catch(() => 'unknown' as const)

// An installed app in a desktop window or the phone viewer. Not the sign-in hand-off.
function InstalledAppFrame({src, title, onLoad}: {src: string; title: string; onLoad: () => void}) {
	const {sandbox, allow} = appFramePolicy(src, location.href)
	return (
		<iframe
			className="app-frame"
			src={src}
			title={title}
			onLoad={onLoad}
			sandbox={sandbox}
			allow={allow}
			allowFullScreen
		/>
	)
}

// An app through Touch's relay: ask for its address, check it's reachable, then show it.
function RelayedFrame({app}: {app: UserApp}) {
	const [src, setSrc] = useState<string | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [loaded, setLoaded] = useState(false)
	const [attempt, setAttempt] = useState(0)
	const name = app.name ?? app.id
	useEffect(() => {
		let alive = true
		setProblem(null)
		setSrc(null)
		fetch(`/api/app-open?app=${encodeURIComponent(app.id)}`, {credentials: 'same-origin'})
			.then(async (r) => {
				const b = await r.json().catch(() => null)
				if (!r.ok) throw new Error(b?.error?.message ?? 'Couldn’t open the app')
				return b as {url: string; ping: string}
			})
			.then(
				(b) =>
					new Promise<string>((resolve, reject) => {
						// Is the relay reachable from this browser (firewall, tunnel routes)?
						const img = new Image()
						const t = window.setTimeout(() => reject(new Error('unreachable')), 6000)
						img.onload = () => (window.clearTimeout(t), resolve(b.url))
						img.onerror = () => (window.clearTimeout(t), reject(new Error('unreachable')))
						img.src = `${b.ping}?${Date.now()}`
					}),
			)
			.then((url) => alive && setSrc(url))
			.catch((e: Error) => alive && setProblem(e.message))
		return () => {
			alive = false
		}
	}, [app.id, attempt])
	if (problem)
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} dim />
				<b>Couldn’t reach {name}</b>
				<span>
					{problem === 'unreachable'
						? location.protocol === 'https:'
							? 'This app’s address didn’t answer. Check that your tunnel also routes the app addresses to this server.'
							: 'This server couldn’t reach this app’s window. If a firewall runs on this server, allow ports 7800 to 7899.'
						: problem}
				</span>
				<div className="app-gate-actions">
					<button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>
						<Icon name="restart" size={17} />
						Try again
					</button>
				</div>
			</div>
		)
	return (
		<>
			{(!src || !loaded) && (
				<div className="frame-loading">
					<AppIcon src={app.icon} name={name} size={64} />
					<span className="spinner" />
				</div>
			)}
			{src && <InstalledAppFrame src={src} title={name} onLoad={() => setLoaded(true)} />}
		</>
	)
}

// The loading screen for an app window. If the app hasn't shown anything after a while, say so
// and offer a way forward instead of spinning forever.
function SlowLoad({app, url, onRetry}: {app: UserApp; url: string | null; onRetry?: () => void}) {
	const {openTab} = useAppTab()
	const [slow, setSlow] = useState(false)
	useEffect(() => {
		const t = window.setTimeout(() => setSlow(true), 8000)
		return () => window.clearTimeout(t)
	}, [])
	const name = app.name ?? app.id
	// Ask the server whether the app answers at all, so the message can say what's going on.
	const probe = useQuery({
		queryKey: ['apps.probe', app.id],
		queryFn: () => askApp(app),
		enabled: slow,
		staleTime: 0,
	})
	const why = !probe.data
		? null
		: explainProbe(name, probe.data)
			? explainProbe(name, probe.data)
			: probe.data.result === 'refused'
			? `${name} isn’t listening yet. It may still be starting up (some apps take several minutes the first time), or it stopped: check its logs on the app’s page.`
			: probe.data.result === 'timeout'
				? `${name} accepted the connection but hasn’t answered in 6 seconds. It’s probably still starting.`
				: probe.data.result === 'answered'
					? `${name} answered (${probe.data.status}${probe.data.location ? `, sending the browser to ${probe.data.location}` : ''}), so it’s likely your browser won’t show it in a window here. Open it in its own tab.`
					: probe.data.result === 'error'
						? `Couldn’t reach ${name}: ${probe.data.error}.`
						: null
	if (!slow)
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
			</div>
		)
	return (
		<div className="win-empty app-gate frame-slow">
			<AppIcon src={app.icon} name={name} size={64} />
			<b>{name} is taking a while</b>
			<span>
				{why ??
					'It may still be starting (some apps need a few minutes the first time), or it may not allow being shown in a window here. You can keep waiting, try again, or open it in its own tab.'}
			</span>
			<div className="app-gate-actions">
				<button className="btn" onClick={() => (onRetry ? onRetry() : location.reload())}>
					<Icon name="restart" size={17} />
					Try again
				</button>
				{url && (
					<button className="btn primary" onClick={() => openTab(app)}>
						<Icon name="open" size={17} />
						Open in a tab
					</button>
				)}
			</div>
		</div>
	)
}

// A My Own Data Center app in a window. My Own Data Center asks each browser to sign in before it opens apps, and its
// sign-in page refuses to load inside another page, so that one step happens in a normal tab.
// The session it creates covers all of this browser's apps (30 days); the window then loads.
export function AppFrame({app, url, onClose}: {app?: UserApp; url: string | null; onClose: () => void}) {
	const {openTab: openAppTab} = useAppTab()
	const openTab = (a?: UserApp) => a && openAppTab(a)
	const [loaded, setLoaded] = useState(false)
	const [reloadKey, setReloadKey] = useState(0)
	const qc = useQueryClient()
	const [access, setAccess] = useState<Access>('checking')
	const [waiting, setWaiting] = useState(false)
	const [handover, setHandover] = useState<'trying' | 'failed'>('trying')
	// The invisible hand-over gets 12 seconds before the sign-in tab is offered instead.
	useEffect(() => {
		if (access !== 'signin' || handover !== 'trying') return
		const t = window.setTimeout(() => setHandover('failed'), 12000)
		return () => window.clearTimeout(t)
	}, [access, handover])
	// On your own network (plain http) the window simply loads the app's address: the app's
	// gateway signs this browser in by itself (a quick hand-over through My Own Data Center) and lets
	// the app be shown here. The checks below are only for remote HTTPS access.
	// The same goes for https:// straight to this server (its own address and port, not a tunnel).
	const lanHttps = location.protocol === 'https:' && location.port !== ''
	const direct = !!app && !!url && (lanHttps || (location.protocol === 'http:' && !app.requiresHttps))
	// How this app opens: through the relay (in a window, signed in by My Own Data Center) or directly.
	const frame = useAppFrame(app && !direct ? [app.id] : [])
	const relayed = !!app && !!frame.data?.relay[app.id]
	const touchSignsIn = relayed && !!frame.data?.sso
	const appId = app?.id
	useEffect(() => {
		if (!appId || direct || frame.isLoading || touchSignsIn) return
		let alive = true
		checkAccess(appId).then((s) => alive && setAccess(s))
		return () => {
			alive = false
		}
	}, [appId, direct, frame.isLoading, touchSignsIn])
	// While the sign-in tab is open: check again every couple of seconds and on returning here.
	useEffect(() => {
		if (!waiting || !appId) return
		let alive = true
		const again = () =>
			checkAccess(appId).then((s) => {
				if (!alive) return
				if (s === 'ok' || s === 'not-shared') {
					setAccess(s)
					setWaiting(false)
				}
			})
		const t = window.setInterval(again, 2000)
		window.addEventListener('focus', again)
		return () => {
			alive = false
			window.clearInterval(t)
			window.removeEventListener('focus', again)
		}
	}, [waiting, appId])

	if (!app) return <div className="win-empty">This app is no longer installed.</div>
	if (!url) return <div className="win-empty">{app.name ?? app.id} doesn’t have a web interface.</div>
	const name = app.name ?? app.id
	if (app.state && app.state !== 'ready' && app.state !== 'running')
		return (
			<div className="win-empty">
				<AppIcon src={app.icon} name={app.name} size={64} dim />
				<b>{name} isn’t running</b>
				<span>Start it from Apps, then reload this window.</span>
			</div>
		)
	if (app.requiresHttps && location.protocol !== 'https:')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{name} needs a secure connection</b>
				<span>
					It only works on an https:// page. Switch to the secure address to use it in a window, or open it in its own tab. The first time, your
					browser may warn about the certificate until you trust this server (Settings → Secure connection).
				</span>
				<div className="app-gate-actions">
					<button className="btn primary" onClick={() => location.assign(`https://${location.host}${location.pathname}${location.search}`)}>
						<Icon name="key" size={17} />
						Use the secure address
					</button>
					<button className="btn" onClick={() => openTab(app)}>
						<Icon name="open" size={17} />
						Open in a tab
					</button>
				</div>
			</div>
		)
	if (direct) {
		const src = app.viewPort && app.port ? url.replace(`:${app.port}`, `:${app.viewPort}`) : url
		return (
			<>
				{!loaded && <SlowLoad key={`slow-${reloadKey}`} app={app} url={url} onRetry={() => (setLoaded(false), setReloadKey((n) => n + 1))} />}
				<InstalledAppFrame key={`frame-${reloadKey}`} src={src} title={name} onLoad={() => setLoaded(true)} />
			</>
		)
	}
	if (frame.isLoading || (!touchSignsIn && access === 'checking'))
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
			</div>
		)
	if (touchSignsIn) return <RelayedFrame app={app} />
	if (frame.data?.remote && !relayed)
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>Apps need their own addresses for remote access</b>
				<span>
					You’re using this server over HTTPS (for example through a Cloudflare tunnel), where the app’s own port can’t be reached. Set app addresses (see the README) so each app
					gets an address like {name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.your-domain.
				</span>
			</div>
		)
	// Not signed in to the app gateway yet: hand this browser a session invisibly (My Own Data Center's
	// one-time ticket through the app's own port), then load the app here. Only if that fails
	// does the sign-in step fall back to a browser tab.
	if (access === 'signin' && handover !== 'failed' && !waiting)
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
				<iframe
					title={`${name} sign-in`}
					src={`/api/app-enter?app=${encodeURIComponent(app.id)}&r=${encodeURIComponent(app.path || '/')}`}
					style={{display: 'none'}}
					onLoad={() =>
						checkAccess(app.id).then((s) => {
							if (s === 'signin') return setHandover('failed')
							qc.invalidateQueries({queryKey: ['app-frame']})
							setAccess(s)
						})
					}
				/>
			</div>
		)
	if (access === 'signin')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{waiting ? 'Waiting for you to sign in…' : `Sign in to open ${name}`}</b>
				<span>
					{waiting
						? `Sign in in the tab that opened. ${name} then loads here by itself; you can close that tab.`
						: 'This server asks each browser to sign in once before it opens your apps. Its sign-in page can’t be shown inside a window, so it opens in a new tab. Afterwards every app opens here for the next 30 days.'}
				</span>
				<div className="app-gate-actions">
					<button
						className="btn primary"
						onClick={() => {
							openTab(app)
							setWaiting(true)
						}}
					>
						<Icon name="open" size={17} />
						{waiting ? 'Open sign-in again' : 'Sign in'}
					</button>
					{waiting && (
						<button className="btn" onClick={() => checkAccess(app.id).then((s) => (s === 'signin' ? undefined : (setAccess(s), setWaiting(false))))}>
							I’ve signed in
						</button>
					)}
				</div>
			</div>
		)
	if (relayed && access === 'ok') return <RelayedFrame app={app} />
	const verdict = access === 'ok' ? frame.data?.results[app.id] : undefined
	if (verdict === 'tab')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{name} opens in a browser tab</b>
				<span>
					{name} doesn’t allow itself to be shown inside other pages (one of its own security settings), so it opens in its own tab, just like from the dashboard. From now on it goes straight there.
				</span>
				<div className="app-gate-actions">
					<button
						className="btn primary"
						onClick={() => {
							openTab(app)
							qc.invalidateQueries({queryKey: ['app-frame']})
							onClose()
						}}
					>
						<Icon name="open" size={17} />
						Open {name}
					</button>
				</div>
			</div>
		)
	if (access === 'not-shared')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} dim />
				<b>{name} isn’t shared with you</b>
				<span>Ask the server’s owner to share it with your account.</span>
			</div>
		)
	// Apps that hold their own port are shown through their view gateway (which allows the window).
	const src = app.viewPort && app.port ? url.replace(`:${app.port}`, `:${app.viewPort}`) : url
	return (
		<>
			{!loaded && <SlowLoad key={`slow-${reloadKey}`} app={app} url={url} onRetry={() => (setLoaded(false), setReloadKey((n) => n + 1))} />}
			<InstalledAppFrame key={`frame-${reloadKey}`} src={src} title={name} onLoad={() => setLoaded(true)} />
		</>
	)
}

// ---- what goes inside a window ----------------------------------------------------------------------
const WindowContent = memo(
	function WindowContent({win, prefs, setPrefs, onSignedOut, owner, muted, onToggleMute}: {win: Win; prefs: Prefs; setPrefs: (p: Prefs) => void; onSignedOut: () => void; owner: boolean; muted?: boolean; onToggleMute?: () => void}) {
		const desk = useDesktop()!
		const scrollRef = useRef<HTMLDivElement>(null)
		const settingsKey = win.kind === 'settings' ? settingsRemountKey(win.payload) : ''
		useEffect(() => {
			if (scrollRef.current) scrollRef.current.scrollTop = 0
		}, [settingsKey])
		const close = () => desk.close(win.id)
		const body = (() => {
			switch (win.kind) {
				case 'home':
					return (
						<Home
							onOpenApp={(a) => desk.launch(a)}
							go={(tab) => (tab === 'more' ? desk.open('system') : desk.open(tab))}
							onTerminal={() => openMachineTerminal(desk, {kind: 'server'})}
							onAssistant={() => desk.open('assistant')}
						/>
					)
				case 'files':
					return <Files windowId={win.id} initialPath={win.payload?.path} pinned={win.payload?.pinned === true} />
				case 'apps':
					return <AppsWindow />
				case 'store':
					return <Store bound={win.payload?.store ?? null} onOpenInstalled={(a) => desk.launch(a)} />
				case 'machines':
					return <Machines flat={win.payload?.flat === true} onlyIds={win.payload?.machineIds ?? null} windowId={win.id} prefs={prefs} setPrefs={setPrefs} onOpenApp={(a) => desk.launch(a)} onTerminal={() => openMachineTerminal(desk, {kind: 'server'})} />
				case 'machine': {
					const member = win.payload?.machine
					if (!member?.id || !member.kind) return null
					return <MachineWindow kind={member.kind} id={member.id} onClose={close} />
				}
				case 'terminals':
					return owner ? <Terminals /> : <div className="win-empty">Only the server’s owner can open a terminal.</div>
				case 'system':
					return <More prefs={prefs} setPrefs={setPrefs} onSignedOut={onSignedOut} onOpen={(place) => desk.open(place)} />
				case 'settings':
					return (
						<Settings
							key={settingsRemountKey(win.payload)}
							prefs={prefs}
							setPrefs={setPrefs}
							onSignedOut={onSignedOut}
							onBack={close}
							onOpenAppearance={() => desk.open('personalize')}
						/>
					)
				case 'personalize':
					return <Personalize tab={win.payload?.tab} prefs={prefs} setPrefs={setPrefs} onOpenThemes={() => desk.open('settings', {page: 'omarchy-themes'})} />
				case 'assistant':
					return (
						<Assistant
							active={!win.min}
							onSettings={() => {
								desk.open('settings', {page: 'assistant'})
							}}
							prefs={prefs}
							setPrefs={setPrefs}
						/>
					)
				case 'terminal':
					if (!owner) return <div className="win-empty">Only the server’s owner can open a terminal.</div>
					return <TerminalTabs embedded app={win.payload?.term} agent={win.payload?.agent} input={win.payload?.input} onClose={close} />
				case 'console':
					return <ConsoleWindow machineId={win.payload!.machineId!} windowId={win.id} onClose={close} />
				case 'rail':
					return win.payload?.rail?.address ? (
						<HyprlandView
							key={win.payload.rail.address}
							mode="window"
							address={win.payload.rail.address}
							fps={60}
							bitrate={22000}
							chrome="rail"
							muted={muted}
							onToggleMute={onToggleMute}
							title={win.payload.rail.title}
							initialSize={win.payload.rail.nativeSize}
							onResize={(w, h) => {
								mutate('hyprland.dispatch', {action: 'resize', address: win.payload!.rail!.address, width: w, height: h}).catch(() => {})
							}}
							onClose={close}
						/>
					) : null
				case 'transfer':
					return (
						<TransferDetail
							id={win.payload?.transferId ?? ''}
							onClose={close}
							onOpenFolder={(folder) => desk.open('files', {path: folder, name: folder.split('/').pop() || 'Files'}, {newWindow: true})}
						/>
					)
				case 'clips':
					return <Clips />
				case 'section': {
					const section = win.payload?.section
					const agent = win.payload?.agent
					const host = win.payload?.host === true
					if (!section || (!host && !agent?.id)) return null
					return <SectionWindow section={section} id={agent?.id ?? ''} name={agent?.name ?? win.payload?.name ?? ''} host={host} onClose={close} />
				}
				default:
					return null
			}
		})()
		const content = (
			<ScreenErrorBoundary>
				<Suspense fallback={<WinFallback />}>{body}</Suspense>
			</ScreenErrorBoundary>
		)
		if (win.kind === 'terminal' || win.kind === 'console' || win.kind === 'rail' || win.kind === 'assistant') return content
		return (
			<div className="win-scroll" ref={scrollRef}>
				<main className="screen win-screen">{content}</main>
			</div>
		)
	},
	(a, b) =>
		sameWindowContent(a.win, b.win) &&
		a.prefs === b.prefs &&
		a.owner === b.owner &&
		a.muted === b.muted,
)

function AppsWindow() {
	const desk = useDesktop()!
	const apps = useApps()
	const updates = useUpdates()
	const [appId, setAppId] = useState<string | null>(null)
	const app = apps.data?.find((a) => a.id === appId) ?? null
	const update = updates.data?.find((u) => u.id === appId)
	return (
		<>
			<Apps onOpenApp={(a) => setAppId(a.id)} onStore={() => desk.open('store')} />
			<AppSheet app={app} update={update} onClose={() => setAppId(null)} onTerminal={(t) => (setAppId(null), desk.openTerminal({id: t.id, name: t.name, icon: t.icon}, undefined, t.agent))} />
		</>
	)
}

function ConsoleWindow({machineId, windowId, onClose}: {machineId: string; windowId: string; onClose: () => void}) {
	if (machineId === 'desktop') return <Console embedded machine={SERVER_DESKTOP} windowId={windowId} onClose={onClose} />
	if (agentIdFromScreen(machineId)) return <ComputerConsoleWindow machineId={machineId} windowId={windowId} onClose={onClose} />
	return <MachineConsoleWindow machineId={machineId} windowId={windowId} onClose={onClose} />
}
// A joined computer's screen inside a Desktop window. The button that opens it is openRemoteDesktop.
function ComputerConsoleWindow({machineId, windowId, onClose}: {machineId: string; windowId: string; onClose: () => void}) {
	const agentId = agentIdFromScreen(machineId)
	const swarm = useQuery({queryKey: ['swarm.list'], queryFn: () => query<{id: string; name: string}[]>('swarm.list'), refetchInterval: 3000})
	const a = agentId ? swarm.data?.find((x) => x.id === agentId) : undefined
	if (swarm.isLoading)
		return (
			<div className="win-empty">
				<span className="spinner" />
			</div>
		)
	if (!a) return <div className="win-empty">This computer isn’t connected to the server any more.</div>
	return <Console embedded machine={joinedComputerScreen(a.id, a.name)} windowId={windowId} onClose={onClose} />
}
function MachineConsoleWindow({machineId, windowId, onClose}: {machineId: string; windowId: string; onClose: () => void}) {
	const machines = useMachines()
	const m = machines.data?.find((x) => x.id === machineId)
	if (machines.isLoading)
		return (
			<div className="win-empty">
				<span className="spinner" />
			</div>
		)
	if (!m) return <div className="win-empty">This machine no longer exists.</div>
	if (m.state !== 'running')
		return (
			<div className="win-empty">
				<MachineIcon m={m} size={64} />
				<b>{m.name} isn’t online</b>
				<span>{m.state === 'starting' ? 'It’s starting. The desktop connects once it’s up.' : 'Start it from its desktop icon or from Machines.'}</span>
			</div>
		)
	return <Console embedded machine={m} windowId={windowId} onClose={onClose} />
}
