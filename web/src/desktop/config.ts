import {useCallback, useEffect, useState} from 'react'

export type WallpaperId = 'server' | 'photo' | 'omarchy' | `color:#${string}`
export const solidOf = (w: string) => (/^color:#[0-9a-f]{6}$/i.test(w) ? w.slice(6).toLowerCase() : null)

export type DeskStyle = 'yaru' | 'glass' | 'graphite' | 'daylight'
export const STYLES: {id: DeskStyle; name: string; note: string}[] = [
	{id: 'yaru', name: 'Yaru', note: 'Ubuntu’s look: solid dark panels'},
	{id: 'glass', name: 'Glass', note: 'Frosted, see-through panels'},
	{id: 'graphite', name: 'Graphite', note: 'Flat and crisp, no blur'},
	{id: 'daylight', name: 'Daylight', note: 'Light top bar, dock and menus'},
]
export type DeskAccent = 'app' | 'wallpaper' | 'blue' | 'mauve' | 'teal' | 'peach' | 'green' | 'pink'
export type DockPos = 'left' | 'bottom' | 'right' | 'top'
export type DockHover = 'none' | 'lift' | 'magnify'
export const DOCK_ICON_MIN = 28
export const DOCK_ICON_MAX = 80
const LEGACY_SIZE: Record<string, number> = {small: 38, medium: 46, large: 56}
export type DeskIcon = {key: string; col: number; row: number}

export type DeskShell = 'gnome' | 'hyprland'
export type DeskConfig = {
	v: 1
	preset: string | null
	wallpaper: WallpaperId
	style: DeskStyle
	accent: DeskAccent
	shell: DeskShell
	omarchySuperKeys: boolean
	dock: {position: DockPos; iconSize: number; hover: DockHover; magnify: number; bounce: boolean; floating: boolean; autohide: boolean; showRunning: boolean; items: string[]; homeAdded?: boolean}
	icons: DeskIcon[]
	homePageIcon?: boolean
	showIcons: boolean
	appsOpenIn: 'auto' | 'tab'
}

const PREVIOUS_SYSTEM_DOCK = ['files', 'apps', 'store', 'terminal', 'machines', 'system', 'settings'] as const
export const SYSTEM_DOCK = ['home', ...PREVIOUS_SYSTEM_DOCK] as const

export function withTerminals(keys: readonly string[], show: boolean): string[] {
	if (!show || keys.includes('terminals')) return [...keys]
	const next = [...keys]
	const at = next.indexOf('machines')
	next.splice(at < 0 ? next.length : at + 1, 0, 'terminals')
	return next
}

const KEY = 'omarchy-server:desktop-config'

function isDeskIcon(i: unknown): i is DeskIcon {
	return !!i && typeof i === 'object' && typeof (i as DeskIcon).key === 'string' && Number.isInteger((i as DeskIcon).col) && Number.isInteger((i as DeskIcon).row)
}

function desktopIcons(raw: unknown, homePageIcon: boolean): DeskIcon[] {
	const icons = Array.isArray(raw) ? raw.filter(isDeskIcon) : DEFAULT_CONFIG.icons.map((i) => ({...i}))
	if (homePageIcon) return icons
	let seenHome = icons.some((i) => i.key === 'home')
	return icons.flatMap((i) => {
		if (i.key !== 'folder:/Home') return [i]
		if (seenHome) return []
		seenHome = true
		return [{...i, key: 'home'}]
	})
}

export const DEFAULT_CONFIG: DeskConfig = {
	v: 1,
	preset: null,
	wallpaper: 'omarchy',
	style: 'glass',
	accent: 'wallpaper',
	shell: 'gnome',
	omarchySuperKeys: false,
	dock: {position: 'left', iconSize: 46, hover: 'lift', magnify: 1.6, bounce: true, floating: false, autohide: false, showRunning: true, items: [...SYSTEM_DOCK]},
	icons: [
		{key: 'home', col: 0, row: 0},
		{key: 'folder:/Trash', col: 0, row: 1},
	],
	homePageIcon: true,
	showIcons: true,
	appsOpenIn: 'auto',
}

function clean(raw: unknown): DeskConfig {
	const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<DeskConfig>
	const d = DEFAULT_CONFIG
	const dock = {...d.dock, ...(c.dock ?? {})} as DeskConfig['dock'] & {size?: string}
	const okWall = (w: unknown): w is WallpaperId => w === 'server' || w === 'photo' || w === 'omarchy' || (typeof w === 'string' && !!solidOf(w))
	let legacyPins: string[] = []
	try {
		legacyPins = JSON.parse(localStorage.getItem('omarchy-server:desktop-pins') ?? '[]').map((id: string) => `app:${id}`)
	} catch {
	}
	const items = Array.isArray(dock.items) ? dock.items.filter((k) => typeof k === 'string') : d.dock.items
	const previousDefault = c.dock?.homeAdded !== true && items.length === PREVIOUS_SYSTEM_DOCK.length && PREVIOUS_SYSTEM_DOCK.every((key, index) => items[index] === key)
	const dockItems = previousDefault ? ['home', ...items] : items
	return {
		v: 1,
		preset: typeof c.preset === 'string' ? c.preset : null,
		wallpaper: okWall(c.wallpaper) ? c.wallpaper : d.wallpaper,
		style: STYLES.some((s) => s.id === c.style) ? (c.style as DeskStyle) : d.style,
		shell: c.shell === 'hyprland' ? 'hyprland' : 'gnome',
		omarchySuperKeys: c.omarchySuperKeys === true,
		accent: (['app', 'wallpaper', 'blue', 'mauve', 'teal', 'peach', 'green', 'pink'] as const).includes(c.accent as DeskAccent) ? (c.accent as DeskAccent) : d.accent,
		dock: {
			position: (['left', 'bottom', 'right', 'top'] as const).includes(dock.position) ? dock.position : 'left',
			iconSize: Math.round(Math.min(DOCK_ICON_MAX, Math.max(DOCK_ICON_MIN, Number.isFinite(c.dock?.iconSize) ? Number(c.dock!.iconSize) : (LEGACY_SIZE[dock.size ?? ''] ?? 46)))),
			hover: (['none', 'lift', 'magnify'] as const).includes(dock.hover) ? dock.hover : 'lift',
			magnify: Math.min(2.2, Math.max(1.2, Number.isFinite(dock.magnify) ? Number(dock.magnify) : 1.6)),
			bounce: dock.bounce !== false,
			floating: !!dock.floating,
			autohide: !!dock.autohide,
			showRunning: dock.showRunning !== false,
			items: [...new Set([...dockItems, ...(c.dock ? [] : legacyPins)])],
			homeAdded: true,
		},
		icons: desktopIcons(c.icons, c.homePageIcon === true),
		homePageIcon: true,
		showIcons: c.showIcons !== false,
		appsOpenIn: c.appsOpenIn === 'tab' ? 'tab' : 'auto',
	}
}

export function loadConfig(): DeskConfig {
	try {
		const raw = localStorage.getItem(KEY)
		return clean(raw ? JSON.parse(raw) : null)
	} catch {
		return DEFAULT_CONFIG
	}
}

let current: DeskConfig | null = null
const listeners = new Set<(c: DeskConfig) => void>()
const REV_KEY = `${KEY}:rev`
const DIRTY_KEY = `${KEY}:dirty`
const stored = (k: string) => {
	try {
		return localStorage.getItem(k)
	} catch {
		return null
	}
}
const store = (k: string, v: string | null) => {
	try {
		if (v === null) localStorage.removeItem(k)
		else localStorage.setItem(k, v)
	} catch {
	}
}
const knownRev = () => Number(stored(REV_KEY)) || 0
const keepLocal = (c: DeskConfig) => store(KEY, JSON.stringify(c))
let appliedRev = stored(KEY) !== null ? knownRev() : 0
let edits = stored(DIRTY_KEY) ? 1 : 0
let pushTimer: number | undefined
let epoch = 0
function push() {
	window.clearTimeout(pushTimer)
	pushTimer = window.setTimeout(async () => {
		const mine = epoch
		if (!current || mine !== epoch) return
		const sent = edits
		const config = current
		try {
			const r = await fetch('/api/desktop', {
				method: 'POST',
				credentials: 'same-origin',
				headers: {'content-type': 'application/json', 'x-omarchy-server': '1'},
				body: JSON.stringify({config}),
			})
			if (mine !== epoch || !r.ok) return
			const saved = (await r.json())?.desktop as {rev?: number} | null
			if (mine !== epoch) return
			if (saved?.rev) {
				appliedRev = Number(saved.rev) || appliedRev
				store(REV_KEY, String(saved.rev))
			}
			if (edits === sent) (edits = 0), store(DIRTY_KEY, null)
		} catch {
		}
	}, 600)
}
let lastPull = 0
let syncing = false
let pullAgain = false
async function pull() {
	if (syncing) {
		pullAgain = true
		return
	}
	if (Date.now() - lastPull < 3000) return
	const mine = epoch
	syncing = true
	try {
		const r = await fetch('/api/desktop', {credentials: 'same-origin'})
		if (mine !== epoch || !r.ok) return
		const saved = (await r.json())?.desktop as {config: unknown; rev?: number; updatedAt?: number} | null
		if (mine !== epoch) return
		lastPull = Date.now()
		const rev = saved ? Number(saved.rev) || 1 : 0
		if (edits) {
			current ??= loadConfig()
			push()
		} else if (saved && rev !== appliedRev) {
			current = clean(saved.config)
			appliedRev = rev
			keepLocal(current)
			store(REV_KEY, String(rev))
			listeners.forEach((l) => l(current!))
		} else if (!saved) {
			current ??= loadConfig()
			push()
		}
	} catch {
	} finally {
		syncing = false
		if (pullAgain) {
			pullAgain = false
			void pull()
		}
	}
}
function clearTabState() {
	epoch++
	window.clearTimeout(pushTimer)
	pushTimer = undefined
	current = null
	appliedRev = 0
	edits = 0
	lastPull = 0
	pullAgain = false
	listeners.forEach((l) => l(DEFAULT_CONFIG))
}
function onStorage(e: StorageEvent) {
	try {
		if (e.storageArea && e.storageArea !== localStorage) return
	} catch {
		return
	}
	if (e.key !== KEY && e.key !== REV_KEY && e.key !== null) return
	if (e.key === null || (e.key === KEY && e.newValue === null)) {
		clearTabState()
		return
	}
	if (edits) return
	const raw = stored(KEY)
	if (raw === null) return
	try {
		current = clean(JSON.parse(raw))
	} catch {
		return
	}
	appliedRev = knownRev()
	listeners.forEach((l) => l(current!))
}
let started = false
export function syncDeskConfig() {
	if (!started) {
		started = true
		store(`${KEY}:at`, null)
		window.addEventListener('focus', () => pull())
		window.addEventListener('storage', onStorage)
		document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && pull())
		window.setInterval(() => document.visibilityState === 'visible' && pull(), 20_000)
	}
	pull()
}
export function resetDeskConfig() {
	store(KEY, null)
	store(REV_KEY, null)
	store(DIRTY_KEY, null)
	clearTabState()
}
export function patchDeskConfig(patch: Partial<DeskConfig>) {
	current = clean({...(current ?? loadConfig()), ...patch})
	keepLocal(current)
	edits++
	store(DIRTY_KEY, '1')
	listeners.forEach((l) => l(current!))
	push()
}

export function useDeskConfig() {
	const [cfg, setCfg] = useState<DeskConfig>(() => (current ??= loadConfig()))
	if (typeof document !== 'undefined') document.documentElement.dataset.shape = cfg.shell === 'hyprland' ? 'square' : 'round'
	useEffect(() => {
		listeners.add(setCfg)
		syncDeskConfig()
		return () => void listeners.delete(setCfg)
	}, [])
	const update = useCallback((fn: (c: DeskConfig) => DeskConfig) => {
		patchDeskConfig(fn(current ?? loadConfig()))
	}, [])
	return [cfg, update] as const
}
