export const BTN = {left: 1, middle: 2, right: 4, wheelUp: 8, wheelDown: 16, wheelLeft: 32, wheelRight: 64}

export type DisconnectAction = 'ignore' | 'superseded' | 'reconnect'

// Decide what the console should do when noVNC fires a disconnect event.
export function consoleDisconnectAction({disposed, superseded}: {disposed: boolean; superseded: boolean; clean?: boolean}): DisconnectAction {
	if (disposed) return 'ignore'
	if (superseded) return 'superseded'
	return 'reconnect'
}

/** Why a screen never appeared: what the server or computer said, or a plain fallback. */
export function consoleFailureMessage(reason: string): string {
	const said = reason.trim()
	return said || 'The screen didn’t come up. The computer may be asleep, signed out of its desktop, or its screen sharing isn’t running.'
}

export type DesktopLimit = {id: string; text: string}

// What a connected desktop cannot do, and the short reason. A full picture with a pointer has none.
const DESKTOP_LIMITS: Record<string, string> = {
	software: 'Mouse and keyboard aren’t available. The screen is copied on the CPU because the usual program for this desktop isn’t running.',
	portal: 'Mouse and keyboard aren’t available. This desktop can only show a picture, and someone at the computer has to allow it.',
	macos: 'Mouse and keyboard aren’t available, and only the main display is shown.',
	'cpu-encode': 'Hardware encoding isn’t available, so the picture is encoded on the CPU.',
	picture: 'Desktop audio isn’t on this connection. The graphics stream stopped, so only the picture is shown.',
}

export function desktopOperationNotice(input: {capture?: string | null; encoder?: string | null; handoff?: boolean}): DesktopLimit | null {
	const capture = input.capture || ''
	if (capture === 'software' || capture === 'portal' || capture === 'macos') return {id: capture, text: DESKTOP_LIMITS[capture]}
	if (input.handoff) return {id: 'picture', text: DESKTOP_LIMITS.picture}
	if (input.encoder === 'libx264') return {id: 'cpu-encode', text: DESKTOP_LIMITS['cpu-encode']}
	return null
}

export type SeatCapture = 'direct' | 'vnc'

// This server's Hyprland can draw with the GPU first. Everything else, including a virtual
// machine, is one picture socket; the computer chooses the program behind it.
export function seatCaptureOrder(input: {machineId: string; webCodecs: boolean; hyprlandAvailable: boolean}): SeatCapture[] {
	if (input.machineId === 'desktop' && input.webCodecs && input.hyprlandAvailable) return ['direct', 'vnc']
	return ['vnc']
}

export type ViewerNext = {action: 'reconnect'} | {action: 'switch'; to: SeatCapture} | {action: 'error'}

// What to do when the picture's current program stops.
// A close with no reason after a picture is a dropped connection: open the same program again.
// A direct GPU failure moves on to the computer's picture. That picture reconnects so the computer
// can start its next program. Three tries that never show a picture, or a 1011, stop.
export function nextViewerAction(input: {
	order: SeatCapture[]
	current: SeatCapture
	failed: SeatCapture[]
	everShown: boolean
	shown: boolean
	closeReason: string
	closeCode?: number
	failedStarts: number
}): ViewerNext {
	const reason = input.closeReason.trim()
	const pictured = input.shown || input.everShown
	const next = input.order.find((kind, index) => index > input.order.indexOf(input.current) && !input.failed.includes(kind))
	if (input.current === 'direct') {
		if (pictured && reason === '') return {action: 'reconnect'}
		return next ? {action: 'switch', to: next} : {action: 'error'}
	}
	if (!input.shown && input.closeCode === 1011) return {action: 'error'}
	if (!pictured && input.failedStarts >= 3) return {action: 'error'}
	return {action: 'reconnect'}
}

// Map browser wheel deltas to VNC mouse wheel button masks.
export function wheelButtons(deltaX: number, deltaY: number): number[] {
	const out: number[] = []
	if (deltaY > 0) out.push(BTN.wheelDown)
	else if (deltaY < 0) out.push(BTN.wheelUp)
	if (deltaX > 0) out.push(BTN.wheelRight)
	else if (deltaX < 0) out.push(BTN.wheelLeft)
	return out
}

export type LocalDateLike = Pick<Date, 'getFullYear' | 'getMonth' | 'getDate' | 'getHours' | 'getMinutes' | 'getSeconds'>

// Build a screenshot filename keeping Unicode letters and using local wall-clock time.
export function screenshotFilename(name: string, now: LocalDateLike = new Date()): string {
	const base = name.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '') || 'desktop'
	const pad = (n: number) => String(n).padStart(2, '0')
	const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
	return `${base}-${stamp}.png`
}

export type ConsoleWheelEvent = {
	ctrlKey: boolean
	clientX: number
	clientY: number
	deltaX: number
	deltaY: number
	preventDefault: () => void
}

// Handle wheel zoom and scroll events in the console touch layer.
export function handleConsoleWheel(
	e: ConsoleWheelEvent,
	opts: {
		connected: boolean
		onZoom: (deltaY: number, p: {x: number; y: number}) => void
		onScroll: (buttons: number[], p: {x: number; y: number}) => void
	},
) {
	const p = {x: e.clientX, y: e.clientY}
	if (e.ctrlKey) {
		e.preventDefault()
		if (opts.connected) opts.onZoom(e.deltaY, p)
		return
	}
	if (!opts.connected) return
	const buttons = wheelButtons(e.deltaX, e.deltaY)
	if (!buttons.length) return
	e.preventDefault()
	opts.onScroll(buttons, p)
}

// Register a native wheel listener with passive: false so preventDefault works.
export function bindConsoleWheel(
	el: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>,
	onWheel: (e: WheelEvent) => void,
) {
	el.addEventListener('wheel', onWheel, {passive: false})
	return () => el.removeEventListener('wheel', onWheel)
}

export type ConsoleScale = 'fit' | 'actual' | 'remote'

// Saved Resize VM stays selected until we know the machine cannot resize. Then the picture is fitted.
export function effectiveConsoleScale(saved: ConsoleScale, canResize: boolean | null): ConsoleScale {
	if (saved === 'remote' && canResize === false) return 'fit'
	return saved
}

// noVNC fits the desktop into this box. clientWidth is the layout size. getBoundingClientRect includes
// the CSS zoom on the picture, and fitting into that on-screen slice leaves nothing further to pan.
export function rfbScreenSize(el: {clientWidth: number; clientHeight: number}): {w: number; h: number} {
	return {w: Math.max(0, el.clientWidth), h: Math.max(0, el.clientHeight)}
}

export type ScreenZoom = {z: number; x: number; y: number}

// One console page shows several monitors. Each keeps the zoom it had. A monitor that has not been zoomed starts fitted.
export function screenZoom(views: ReadonlyMap<string, ScreenZoom>, id: string): ScreenZoom {
	const saved = views.get(id)
	return saved ? {z: saved.z, x: saved.x, y: saved.y} : {z: 1, x: 0, y: 0}
}

export function rememberScreenZoom(views: Map<string, ScreenZoom>, id: string, view: ScreenZoom): void {
	views.set(id, {z: view.z, x: view.x, y: view.y})
}

// Phones: when only the height of the screen area changed (the on-screen keyboard or the address bar
// coming or going) and noVNC rescaled the picture from `before` to `after`, the zoom to multiply by so
// the picture stays the size it was on screen (no shrinking into black bars). null: refit as usual.
export function keepSizeZoom(widthBefore: number, widthAfter: number, before: number | undefined, after: number | undefined): number | null {
	if (Math.abs(widthAfter - widthBefore) >= 1) return null
	if (!before || !after || !Number.isFinite(before) || !Number.isFinite(after)) return null
	if (Math.abs(after - before) <= 0.001) return null
	return before / after
}

// Phone typing: an input event mid-IME is not committed text. compositionend is.
export function shouldSendConsoleInput(event: {type: 'input' | 'compositionend'; isComposing: boolean}): boolean {
	if (event.type === 'compositionend') return true
	return !event.isComposing
}

// Read the current framebuffer size and whether the remote desktop supports resizing.
export function readConsoleMetrics(rfb: {_fbWidth?: number; _fbHeight?: number; _supportsSetDesktopSize?: boolean} | null | undefined) {
	const res = rfb?._fbWidth && rfb?._fbHeight ? {w: rfb._fbWidth, h: rfb._fbHeight} : null
	return {res, canResize: !!rfb?._supportsSetDesktopSize}
}

export type Pt = {x: number; y: number}
export type Rect = {left: number; top: number; right: number; bottom: number; width: number; height: number}
export type Size = {w: number; h: number}

// Convert a screen coordinate to a framebuffer pixel, returning null outside the picture unless clamp is set.
export function pointToFb(p: Pt, rect: Rect | null, fb: Size | null, {clamp = true}: {clamp?: boolean} = {}): Pt | null {
	if (!fb || !rect || !rect.width || !rect.height) return null
	if (!clamp && (p.x < rect.left || p.x > rect.right || p.y < rect.top || p.y > rect.bottom)) return null
	return {
		x: Math.round(Math.min(fb.w - 1, Math.max(0, ((p.x - rect.left) / rect.width) * fb.w))),
		y: Math.round(Math.min(fb.h - 1, Math.max(0, ((p.y - rect.top) / rect.height) * fb.h))),
	}
}

export type SuperKey = 'meta' | 'altright' | 'ctrlright'

// Resolve the Super key setting without hijacking Right Alt / AltGr by default.
export function resolveSuperKey(stored: string | null | undefined): SuperKey {
	return stored === 'altright' || stored === 'ctrlright' || stored === 'meta' ? stored : 'meta'
}

export type TouchReleaseInput = {
	cancelled: boolean
	mode: 'touch' | 'mouse'
	kind: 'none' | 'one' | 'two' | 'mouse'
	wasCount: number
	remaining: number
	moved: boolean
	held: boolean
	dragging: boolean
	quick: boolean
	maxPointers: number
}

export type TouchReleaseOutcome =
	| {action: 'none'}
	| {action: 'release-drag'}
	| {action: 'click'; target: 'start' | 'cursor' | 'mid'; button: number; haptic: number; updateLastTap: boolean}

// Decide what a touch release or pointercancel should do at the end of a gesture.
export function touchReleaseAction(input: TouchReleaseInput): TouchReleaseOutcome {
	if (input.kind === 'one' && input.wasCount === 1) {
		if (input.dragging) return {action: 'release-drag'}
		if (!input.cancelled && !input.moved) {
			if (input.mode === 'touch') return {action: 'click', target: 'start', button: input.held ? BTN.right : BTN.left, haptic: 5, updateLastTap: false}
			if (input.quick) return {action: 'click', target: 'cursor', button: BTN.left, haptic: 5, updateLastTap: true}
		}
		return {action: 'none'}
	}
	if (input.kind === 'two' && input.remaining === 0 && !input.cancelled && !input.moved && input.quick) {
		return {action: 'click', target: 'mid', button: input.maxPointers >= 3 ? BTN.middle : BTN.right, haptic: 10, updateLastTap: false}
	}
	return {action: 'none'}
}

export type TwoFingerType = 'undecided' | 'pinch' | 'scroll'

// A phone pinch often slides a little before the fingers spread. Locking that slide into
// "scroll" for the rest of the gesture is why zoom seems to stop. A later spread can still
// become a pinch. The baseline is taken again (rebase) so the picture does not jump.
const PINCH_START = 0.08
const SCROLL_TRAVEL = 24
const PINCH_PROMOTE = 0.12

export function nextTwoFingerGesture(
	type: TwoFingerType,
	startDist: number,
	startMid: Pt,
	dist: number,
	mid: Pt,
	scrollDist: number,
): {type: TwoFingerType; rebase: boolean} {
	if (type === 'pinch') return {type: 'pinch', rebase: false}
	const base = type === 'scroll' ? scrollDist : startDist
	const ratio = dist / Math.max(1, base)
	if (type === 'undecided') {
		if (Math.abs(ratio - 1) > PINCH_START) return {type: 'pinch', rebase: false}
		if (Math.hypot(mid.x - startMid.x, mid.y - startMid.y) > SCROLL_TRAVEL) return {type: 'scroll', rebase: false}
		return {type: 'undecided', rebase: false}
	}
	if (Math.abs(ratio - 1) > PINCH_PROMOTE) return {type: 'pinch', rebase: true}
	return {type: 'scroll', rebase: false}
}

const PHONE_TAP_MS = 280

export type PhoneFingerLift = 'right' | 'left' | 'release' | 'arm' | 'none'

// A two-finger tap in mouse mode is a right click, sent once the last finger is up.
// Pinch, scroll, or a slow gesture does not arm one, and it must not also left-click.
export function phoneFingerLift(input: {
	mode: 'mouse' | 'touch'
	fingersAfter: number
	pinch: {type: string; elapsedMs: number; tap?: boolean} | null
	pendingRight: boolean
	moved: boolean
	panning: boolean
	holding: boolean
	elapsedMs: number
}): PhoneFingerLift {
	if (input.pinch) {
		const quick = input.pinch.tap !== false && input.pinch.elapsedMs < PHONE_TAP_MS && input.pinch.type === 'undecided' && input.mode === 'mouse'
		if (!quick) return 'none'
		return input.fingersAfter === 0 ? 'right' : input.fingersAfter === 1 ? 'arm' : 'none'
	}
	if (input.holding) return 'release'
	if (input.pendingRight && input.mode === 'mouse') return 'right'
	if (input.moved || input.panning) return 'none'
	if (input.mode === 'mouse' && input.elapsedMs >= PHONE_TAP_MS) return 'none'
	return 'left'
}

// A second finger on a tap that has not moved can still be a right click.
// A drag, a held button, a pan, or a finger that has already rested is not a tap.
export function phoneSecondFingerTap(prior: {moved: boolean; down: boolean; panning: boolean; elapsedMs: number} | null): boolean {
	if (!prior) return true
	if (prior.moved || prior.down || prior.panning) return false
	return prior.elapsedMs < PHONE_TAP_MS
}

// Dismiss hides the explanation. A control that is the only way to do the thing stays.
export function limitBannerRest(dismissed: boolean, hasAction: boolean): 'all' | 'action' | 'none' {
	if (!dismissed) return 'all'
	return hasAction ? 'action' : 'none'
}

// A landscape menu sits on its button. The height is the list that opened, not the tallest it is allowed to be.
export function dockedMenuBox(buttonTop: number, buttonRight: number, menuHeight: number, viewportHeight: number): {top: number; left: number; maxHeight: number} {
	const maxHeight = Math.min(320, Math.max(0, viewportHeight - 16))
	const height = Math.min(maxHeight, Math.max(0, menuHeight))
	let top = buttonTop
	if (top + height > viewportHeight - 8) top = Math.max(8, viewportHeight - 8 - height)
	return {top, left: buttonRight + 6, maxHeight}
}

// Touch.identifier and PointerEvent.pointerId usually match. When they do, drop ids the
// screen is no longer touching. When they don't, only drop extras by age: wiping the
// whole gesture would cancel a live pinch.
export function reconcilePointerIds(trackedOldestFirst: number[], liveTouchIds: number[]): number[] | null {
	if (liveTouchIds.length === 0) return trackedOldestFirst.length === 0 ? null : []
	const live = new Set(liveTouchIds)
	const tracked = new Set(trackedOldestFirst)
	const idsMatch = trackedOldestFirst.every((id) => live.has(id)) || liveTouchIds.every((id) => tracked.has(id))
	if (idsMatch) {
		const kept = trackedOldestFirst.filter((id) => live.has(id))
		return kept.length === trackedOldestFirst.length ? null : kept
	}
	if (trackedOldestFirst.length <= liveTouchIds.length) return null
	return trackedOldestFirst.slice(trackedOldestFirst.length - liveTouchIds.length)
}

// A new primary pointer while older ids are still tracked means those older touches
// never sent pointerup (iOS drops them after capture, the keyboard, or an app switch).
export function stalePointersOnPrimary(isPrimary: boolean, tracked: number): boolean {
	return isPrimary && tracked > 0
}

// Fit at 1. Past that, keep the picture inside the view: x and y are translations of a
// scale about the top-left, so both stay <= 0 and >= size * (1 - z).
export function clampZoom(z: number, x: number, y: number, width: number, height: number, min = 1, max = 5) {
	const zz = Math.min(max, Math.max(min, z))
	if (zz <= 1 || width <= 0 || height <= 0) return {z: 1, x: 0, y: 0}
	return {
		z: zz,
		x: Math.min(0, Math.max(width * (1 - zz), x)),
		y: Math.min(0, Math.max(height * (1 - zz), y)),
	}
}

export type PasteKeyStep = {keysym: number; code: string; down: boolean}

// Build the V keystroke sequence for delayed clipboard paste, ensuring Ctrl/Shift are held if already released.
export function pasteKeySequence({
	meta,
	shift = false,
	ctrlHeld,
	shiftHeld = false,
}: {
	meta: boolean
	shift?: boolean
	ctrlHeld: boolean
	shiftHeld?: boolean
}): {releaseSuper: boolean; keys: PasteKeyStep[]} {
	const needCtrl = meta || !ctrlHeld
	const needShift = shift && !shiftHeld
	const keys: PasteKeyStep[] = []
	if (needCtrl) keys.push({keysym: 0xffe3, code: 'ControlLeft', down: true})
	if (needShift) keys.push({keysym: 0xffe1, code: 'ShiftLeft', down: true})
	const vSym = shift ? 0x56 : 0x76
	keys.push({keysym: vSym, code: 'KeyV', down: true})
	keys.push({keysym: vSym, code: 'KeyV', down: false})
	if (needShift) keys.push({keysym: 0xffe1, code: 'ShiftLeft', down: false})
	if (needCtrl) keys.push({keysym: 0xffe3, code: 'ControlLeft', down: false})
	return {releaseSuper: meta, keys}
}

// Characters a US keyboard types with Shift. The keysym is the character itself; Shift is
// what makes QEMU's keyboard produce it instead of the unshifted key.
const NEEDS_SHIFT = /^[A-Z~!@#$%^&*()_+{}|:"<>?]$/
export const PASTE_SHIFT = 0xffe1
export const PASTE_ENTER = 0xff0d
export const PASTE_TAB = 0xff09

export function keysymOfChar(ch: string): number {
	const cp = ch.codePointAt(0) ?? 0
	return cp < 0x100 ? cp : (0x01000000 | cp)
}

// The latest text this Desktop just wrote or pasted. The machine can report that same text
// back. Ignore it for a short deadline so the clip book does not fill. An echo does not move
// the deadline. Text this screen did not write is kept.
const CLIP_ECHO_MS = 1000

const clipNewlines = (text: string) => text.replace(/\r\n?/g, '\n')

export function createClipEchoFilter() {
	let remembered: string | null = null
	let until = 0
	return {
		wrote(text: string, now: number) {
			remembered = clipNewlines(text)
			until = now + CLIP_ECHO_MS
		},
		isEcho(text: string, now: number) {
			return remembered != null && clipNewlines(text) === remembered && now < until
		},
	}
}

// One typed character as key down then key up, with Shift around it when the character needs it.
// US evdev code for one character typed on the phone keyboard. mods bit 0 is Shift.
const EVDEV_UNSHIFTED: Record<string, number> = {
	'`': 41, '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11, '-': 12, '=': 13,
	q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25, '[': 26, ']': 27,
	a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38, ';': 39, "'": 40, '\\': 43,
	z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50, ',': 51, '.': 52, '/': 53, ' ': 57,
}
const EVDEV_SHIFTED: Record<string, number> = {
	'~': 41, '!': 2, '@': 3, '#': 4, $: 5, '%': 6, '^': 7, '&': 8, '*': 9, '(': 10, ')': 11, _: 12, '+': 13,
	'{': 26, '}': 27, '|': 43, ':': 39, '"': 40, '<': 51, '>': 52, '?': 53,
}
const EVDEV_NAMED: Record<string, number> = {
	Escape: 1, Backspace: 14, Tab: 15, Enter: 28,
	ArrowUp: 103, ArrowDown: 108, ArrowLeft: 105, ArrowRight: 106,
}

// The characters of the server's Desktop keyboard layout, when it is not US: [evdev code, mods, key to
// press next]. Mods bit 0 is Shift and bit 7 is AltGr. The third is the key that finishes a dead key.
export type LayoutKeys = Record<string, number[]> | null | undefined
type EvdevStep = {code: number; mods: number; then?: number}

export function evdevOfChar(ch: string, layoutKeys?: LayoutKeys): EvdevStep | null {
	if (ch === '\n') return {code: EVDEV_NAMED.Enter, mods: 0}
	if (ch === '\t') return {code: EVDEV_NAMED.Tab, mods: 0}
	if (layoutKeys) {
		const key = Object.hasOwn(layoutKeys, ch) ? layoutKeys[ch] : null
		return key ? {code: key[0], mods: key[1], ...(key[2] ? {then: key[2]} : {})} : null
	}
	const plain = EVDEV_UNSHIFTED[ch]
	if (plain) return {code: plain, mods: 0}
	if (ch.length === 1 && ch >= 'A' && ch <= 'Z') {
		const code = EVDEV_UNSHIFTED[ch.toLowerCase()]
		if (code) return {code, mods: 1}
	}
	const shifted = EVDEV_SHIFTED[ch]
	if (shifted) return {code: shifted, mods: 1}
	return null
}

export function evdevOfKey(name: string): number | null {
	return EVDEV_NAMED[name] ?? null
}

// The key table a desktop stream types with. It arrives in the stream's keyboard message, which is
// the layout the capture engine loaded. A later layout query is not that message, so an open stream
// keeps its table until the socket is replaced.
export type StreamKeyboard = {ready: boolean; keys: LayoutKeys}

export function freshStreamKeyboard(): StreamKeyboard {
	return {ready: false, keys: null}
}

export function noteStreamKeyboard(state: StreamKeyboard, msg: {type?: unknown; keys?: unknown} | null | undefined): StreamKeyboard {
	if (!msg || msg.type !== 'keyboard') return state
	const keys = msg.keys
	if (keys == null) return {ready: true, keys: null}
	if (typeof keys !== 'object' || Array.isArray(keys)) return {ready: true, keys: null}
	return {ready: true, keys: keys as LayoutKeys}
}

// How much of the layout viewport the phone keyboard covers. The phone's own Hide key
// often leaves the typing field focused, so the highlight follows this inset, not focus.
// The address bar moves the viewport by less than the threshold; a keyboard is taller.
export function phoneKeyboardInset(innerHeight: number, viewportHeight: number, offsetTop = 0): number {
	return Math.max(0, innerHeight - viewportHeight - Math.max(0, offsetTop))
}

export function phoneKeyboardVisible(inset: number): boolean {
	return inset > 120
}

function fitBacking(w: number, h: number, maxW: number, maxH: number): {w: number; h: number} {
	const sx = w > 0 && maxW > 0 ? Math.min(1, maxW / w) : 1
	const sy = h > 0 && maxH > 0 ? Math.min(1, maxH / h) : 1
	const s = Math.min(sx, sy)
	return {w: Math.max(2, Math.round(w * s)), h: Math.max(2, Math.round(h * s))}
}

// Off keeps the pixels on the screen, so zoom stays blocky. Crisp grows that store with the zoom,
// in quarter steps, and never past the desktop frame. Max keeps the desktop's own pixels.
export function renderBackingSize(input: {
	sharpness: number
	zoom: number
	screenW: number
	screenH: number
	frameW: number
	frameH: number
	maxTex?: number
	contain?: boolean
}): {w: number; h: number} {
	const frameW = Math.max(0, Math.round(input.frameW) || 0)
	const frameH = Math.max(0, Math.round(input.frameH) || 0)
	const screenW = Math.max(0, Math.round(input.screenW) || 0)
	const screenH = Math.max(0, Math.round(input.screenH) || 0)
	const maxTex = input.maxTex && input.maxTex >= 2 ? Math.round(input.maxTex) : 8192
	const contain = input.contain !== false
	if (frameW < 2 || frameH < 2) {
		return fitBacking(screenW >= 2 ? screenW : 2, screenH >= 2 ? screenH : 2, maxTex, maxTex)
	}
	let baseW = frameW
	let baseH = frameH
	if (screenW >= 2 && screenH >= 2) {
		if (contain) {
			const scale = Math.min(screenW / frameW, screenH / frameH)
			baseW = Math.max(2, Math.round(frameW * scale))
			baseH = Math.max(2, Math.round(frameH * scale))
		} else {
			baseW = screenW
			baseH = screenH
		}
	}
	const sharp = Number(input.sharpness) || 0
	let wantW = frameW
	let wantH = frameH
	if (sharp < 0.55 && screenW >= 2 && screenH >= 2) {
		const zoom = sharp > 0.01 ? Math.min(8, Math.ceil(Math.max(1, Number(input.zoom) || 1) * 4) / 4) : 1
		wantW = Math.max(2, Math.round(baseW * zoom))
		wantH = Math.max(2, Math.round(baseH * zoom))
	}
	const framed = fitBacking(wantW, wantH, frameW, frameH)
	return fitBacking(framed.w, framed.h, maxTex, maxTex)
}

const PROBE_CODEC_ORDER = ['hevc444', 'hevc', 'hevc10', 'h264'] as const

// A phone that is already showing the picture can fail a strict decoder probe.
// An existing VideoDecoder still means H.264 is safe to ask the server for.
export function codecsFromProbeResults(found: Iterable<string>, decoderPresent: boolean): Array<(typeof PROBE_CODEC_ORDER)[number]> {
	const have = new Set(found)
	const supported = PROBE_CODEC_ORDER.filter((id) => have.has(id))
	if (supported.length) return supported
	if (decoderPresent) return ['h264']
	return []
}

// One typed character as key down then key up, with Shift around it when the character needs it.
export function charKeySteps(ch: string, shiftHeld = false): {keysym: number; down: boolean}[] {
	const keysym = ch === '\n' ? PASTE_ENTER : ch === '\t' ? PASTE_TAB : keysymOfChar(ch)
	const shift = !shiftHeld && ch !== '\n' && ch !== '\t' && NEEDS_SHIFT.test(ch)
	const steps: {keysym: number; down: boolean}[] = []
	if (shift) steps.push({keysym: PASTE_SHIFT, down: true})
	steps.push({keysym, down: true}, {keysym, down: false})
	if (shift) steps.push({keysym: PASTE_SHIFT, down: false})
	return steps
}

// Gap between key events of a paste. QEMU's keyboard queue is 16 bytes and it does not
// let the guest run while it drains one burst. The guest terminal pauses when the cursor
// reaches the right edge, the queue drops the next key-up, and that character repeats.
export const PASTE_STEP_MS = 20

// Every key-down and key-up of a paste, in order. The sender must wait PASTE_STEP_MS
// between steps so each key-up lands before the next character.
export function pasteKeySteps(text: string): {keysym: number; down: boolean}[] {
	const steps: {keysym: number; down: boolean}[] = []
	for (const ch of text.replace(/\r\n?/g, '\n')) steps.push(...charKeySteps(ch))
	return steps
}

// Map DOM mouse button numbers (0..2) to VNC button masks; ignore extra buttons like Back/Forward.
export function mouseButtonFromEvent(button: number): number | null {
	if (button === 0) return BTN.left
	if (button === 1) return BTN.middle
	if (button === 2) return BTN.right
	return null
}
