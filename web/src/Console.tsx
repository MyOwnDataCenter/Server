// Full-screen VM console.
//
// Picture: noVNC, over a WebSocket bridged by the Touch server to omarchyd.
// Input: our own gesture layer on top of the picture (noVNC never sees touches),
// modelled on RustDesk / RDP / RealVNC mobile clients:
//
//   Touch mode   tap = click where you tap · long-press = right-click
//                long-press then drag = drag · one finger drag = pan (zoomed) / drag
//   Mouse mode   the screen is a trackpad driving a cursor · tap = click
//                double-tap and hold then drag = drag · two-finger tap = right-click
//   Both         pinch = zoom · two-finger drag = scroll · zoom buttons and Fit
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import * as RFBModule from '@novnc/novnc/lib/rfb.js'

import {mutate, query, type Machine} from './api'
import {HyprlandView, supportsWebCodecs, type HyprlandStatus, type HyprlandWindow} from './HyprlandView'
import {isClipTarget, markClipTarget, unmarkClipTarget} from './clipPasteTarget'
import {clipImage, clipText} from './clips'
import {consoleFocusesHardwareKeyboard, consoleShouldTakeFocus} from './consoleFocus'
import {LAYOUT_POINTER} from './layout'
import {BTN, bindConsoleWheel, charKeySteps, consoleDisconnectAction, consoleFailureMessage, createClipEchoFilter, desktopOperationNotice, effectiveConsoleScale, handleConsoleWheel, keepSizeZoom, keysymOfChar, mouseButtonFromEvent, nextTwoFingerGesture, nextViewerAction, PASTE_STEP_MS, pasteKeySequence, pasteKeySteps, phoneKeyboardInset, phoneKeyboardVisible, pointToFb, readConsoleMetrics, reconcilePointerIds, rememberScreenZoom, resolveSuperKey, rfbScreenSize, screenshotFilename, screenZoom, seatCaptureOrder, shouldSendConsoleInput, stalePointersOnPrimary, touchReleaseAction, type Pt, type SeatCapture, type SuperKey} from './consoleHelpers'
import {DesktopLimitBanner} from './DesktopLimitBanner'
import {guestMonitorCount, guestScreenId} from './desktop/openScreen'
import {overlayBackUsesHistory, popstateClosesOverlay, pushOverlayHistory} from './overlayHistory'
import {Icon} from './icons'
import {RADIO_SELECTOR, rovingKeyDown, rovingTabIndex} from './roving'
import {SCREEN_RETRY_MS, bindScreenWake, screenIntervalRetry, screenShouldRetry, screenSocketDown, screenWakeDue} from './screenWake'
import {keysymFromEvent, setConsoleKeyHandler} from './desktop/hyprland/consoleBridge'
import {useMenuFocus} from './focus'
import {haptic, settleViewport, usePortalRoot, useScreenLock, useToast} from './ui'

type RFBClass = typeof import('@novnc/novnc/lib/rfb.js').default
// noVNC ships CommonJS; depending on the bundler the class is the default or default.default.
const RFB: RFBClass = ((RFBModule as any).default?.default ?? (RFBModule as any).default) as RFBClass

const SUPERSEDED = 4001
// Desktop (mouse + keyboard) console: how the picture fits the window.
type Scale = 'fit' | 'actual' | 'remote'
const readScale = (): Scale => {
	try {
		const v = localStorage.getItem('omarchy-server:console-scale')
		return v === 'actual' || v === 'remote' ? v : 'fit'
	} catch {
		return 'fit'
	}
}
// Which key on this computer acts as the machine's Super key. Many computers keep the Windows/⌘/
// Super key for themselves (an Omarchy or Windows desktop never hands Super+Enter to a browser),
// so Right Alt or Right Ctrl can be chosen in the Keys menu as a stand-in, keeping AltGr working by default.
const SUPER_CODES: Record<SuperKey, string[]> = {meta: ['MetaLeft', 'MetaRight', 'OSLeft', 'OSRight'], altright: ['AltRight'], ctrlright: ['ControlRight']}
const SUPER_LABEL: Record<SuperKey, string> = {meta: 'Windows / ⌘ key', altright: 'Right Alt', ctrlright: 'Right Ctrl'}
function readSuperKey(): SuperKey {
	try {
		return resolveSuperKey(localStorage.getItem('omarchy-server:console-super'))
	} catch {
		return 'meta'
	}
}
const F = (n: number) => 0xffbd + n // F1 = 0xffbe
const KEY = {Escape: 0xff1b, Tab: 0xff09, Enter: 0xff0d, Backspace: 0xff08, Up: 0xff52, Down: 0xff54, Left: 0xff51, Right: 0xff53, Ctrl: 0xffe3, Alt: 0xffe9, Super: 0xffeb, Shift: 0xffe1}
const MIN_ZOOM = 1
const MAX_ZOOM = 5
const LONG_PRESS_MS = 450
const TAP_SLOP = 9
type KeySender = {sendKey: (keysym: number, code: string | null, down?: boolean) => void}
// The VM's keyboard works in physical keys (US layout): '|' is Shift + backslash, 'A' is Shift + 'a'.
// Sending '|' alone types a backslash, so characters that need Shift are wrapped in a Shift press.
function sendChar(r: KeySender, ch: string, shiftHeld = false) {
	for (const step of charKeySteps(ch, shiftHeld)) r.sendKey(step.keysym, null, step.down)
}

type State = 'connecting' | 'connected' | 'lost' | 'superseded' | 'error'
type Mode = 'touch' | 'mouse'
type View = {z: number; x: number; y: number}

const HINT: Record<Mode, string> = {
	touch: 'Touch: tap to click · hold to right-click · pinch to zoom',
	mouse: 'Mouse: drag to move · tap to click · 2-finger tap to right-click',
}

const readMode = (): Mode => {
	try {
		return localStorage.getItem('omarchy-server:console-mode') === 'mouse' ? 'mouse' : 'touch'
	} catch {
		return 'touch'
	}
}

export function Console({machine, onClose, embedded, windowId, overSheet = false}: {machine: Machine; onClose: () => void; embedded?: boolean; windowId?: string; overSheet?: boolean}) {
	const portalRoot = usePortalRoot()
	const rootRef = useRef<HTMLDivElement>(null)
	const screenRef = useRef<HTMLDivElement>(null) // the visible viewport
	const stageRef = useRef<HTMLDivElement>(null) // zoomed/panned layer holding noVNC
	const canvasHost = useRef<HTMLDivElement>(null)
	const touchRef = useRef<HTMLDivElement>(null)
	const cursorRef = useRef<HTMLDivElement>(null)
	const input = useRef<HTMLTextAreaElement>(null)
	const rfbRef = useRef<InstanceType<RFBClass>>()
	const pasteTimer = useRef(0)
	const pasteGen = useRef(0)
	const pasteDown = useRef<number[]>([])
	useScreenLock(rootRef, false, !embedded)
	// In a desktop window with a mouse, noVNC gets the real mouse and keyboard directly
	// (like any desktop VNC client) and the console gets a desktop toolbar instead of touch controls.
	const deskUi = !!embedded && typeof matchMedia !== 'undefined' && matchMedia('(pointer: fine)').matches
	// A phone has one page. Tabs under the bar switch the guest's monitors. A desktop window is already one monitor, including a touch screen.
	const phoneMonitors = embedded ? 1 : guestMonitorCount(machine.monitors)
	const [monitor, setMonitor] = useState(1)
	const shownMonitor = Math.min(monitor, phoneMonitors)
	const screenId = phoneMonitors > 1 ? guestScreenId(machine.id, shownMonitor) : machine.id
	// A touchscreen PC still counts: any fine pointer or hover means a hardware keyboard can type.
	const hardwarePointer = typeof matchMedia !== 'undefined' && matchMedia(LAYOUT_POINTER).matches
	const [scale, setScaleState] = useState<Scale>(readScale)
	// null until a connected desktop reports whether it can change resolution. false is known-no.
	const [canResize, setCanResize] = useState<boolean | null>(null)
	const canResizeRef = useRef(canResize)
	canResizeRef.current = canResize
	const toldFitted = useRef(false)
	const shownScale = effectiveConsoleScale(scale, canResize)
	// Phone layout only. An embedded desktop window must not push its own history entry.
	const onCloseRef = useRef(onClose)
	onCloseRef.current = onClose
	const overlayClosed = useRef(false)
	useEffect(() => {
		if (embedded) return
		overlayClosed.current = false
		const id = 'console'
		pushOverlayHistory(id)
		const onPop = (e: PopStateEvent) => {
			if (!popstateClosesOverlay(e.state, id)) return
			overlayClosed.current = true
			onCloseRef.current()
		}
		window.addEventListener('popstate', onPop)
		return () => window.removeEventListener('popstate', onPop)
	}, [embedded])
	const back = () => {
		if (embedded) {
			onClose()
			return
		}
		haptic(6)
		if (overlayBackUsesHistory(overlayClosed.current, history.state, 'console')) history.back()
		else onClose()
	}
	const [res, setRes] = useState<{w: number; h: number} | null>(null)
	const [fullscreen, setFullscreen] = useState(false)
	const [barShown, setBarShown] = useState(true)
	const [keysOpen, setKeysOpen] = useState(false)
	const keysMenuRef = useRef<HTMLDivElement>(null)
	// Focus moves into the Keys menu when it opens; arrows, Home and End move between items, Escape or Tab close it and focus goes back to the button.
	useMenuFocus(keysOpen, keysMenuRef, () => setKeysOpen(false))
	const [typing, setTyping] = useState<string | null>(null)
	const [state, setState] = useState<State>('connecting')
	const [message, setMessage] = useState('')
	const [signedOut, setSignedOut] = useState(false)
	const [mods, setMods] = useState({Ctrl: false, Alt: false, Shift: false, Super: false})
	const [superKey, setSuperKeyState] = useState<SuperKey>(readSuperKey)
	const [superHeld, setSuperHeld] = useState(false) // the toolbar's Super button: held down until pressed again
	const superDown = useRef(false) // what the machine currently thinks
	const lastSuperTap = useRef(0)
	const remoteClip = useRef('') // what the machine's clipboard holds, as far as we know
	const clipEcho = useRef(createClipEchoFilter())
	const [attempt, setAttempt] = useState(0)
	const vncRetryPending = useRef(false)
	const checkFailed = useRef(false)
	const woke = useRef(false)
	const [hyprStatus, setHyprStatus] = useState<HyprlandStatus | null>(null)
	const [hyprWindows, setHyprWindows] = useState<HyprlandWindow[]>([])
	const [hyprTarget, setHyprTarget] = useState<{mode: 'output' | 'window'; address: string; title: string}>({mode: 'output', address: '', title: 'Full Desktop'})
	const [renderMode, setRenderMode] = useState<'auto' | 'direct' | 'vnc'>(() => {
		try {
			const v = localStorage.getItem('omarchy-server:desktop-render')
			return v === 'vnc' || v === 'direct' ? v : 'auto'
		} catch {
			return 'auto'
		}
	})
	const canDirectGpu = machine.id === 'desktop' && supportsWebCodecs() && !!hyprStatus?.available
	// An automatic switch is not saved. Direct GPU and Use VNC instead still are.
	const [handoff, setHandoff] = useState<SeatCapture | null>(null)
	const failedCaptures = useRef<SeatCapture[]>([])
	const [holdFrame, setHoldFrame] = useState<string | null>(null)
	const [liveCapture, setLiveCapture] = useState<string | null>(null)
	const directGpu = canDirectGpu && renderMode !== 'vnc' && handoff !== 'vnc'
	const switchRenderMode = (next: 'direct' | 'vnc') => {
		setRenderMode(next)
		setHandoff(null)
		failedCaptures.current = []
		if (next === 'direct') setHoldFrame(null)
		try {
			localStorage.setItem('omarchy-server:desktop-render', next)
		} catch {}
	}
	const retryDesktop = () => {
		setHandoff(null)
		failedCaptures.current = []
		setHoldFrame(null)
		setState('connecting')
		setAttempt((a) => a + 1)
	}
	const onStreamFailed = (info: {reason: string; everShown: boolean; snapshot: string | null}) => {
		const order = seatCaptureOrder({machineId: machine.id, webCodecs: supportsWebCodecs(), hyprlandAvailable: !!hyprStatus?.available})
		const action = nextViewerAction({
			order,
			current: 'direct',
			failed: failedCaptures.current,
			everShown: info.everShown,
			shown: info.everShown,
			closeReason: info.reason,
			failedStarts: 0,
		})
		if (info.snapshot) setHoldFrame(info.snapshot)
		if (action.action === 'switch') {
			failedCaptures.current = [...failedCaptures.current, 'direct']
			setState('connecting')
			setHandoff(action.to)
			return
		}
		if (action.action === 'reconnect') setAttempt((a) => a + 1)
	}
	useEffect(() => {
		if (machine.id !== 'desktop' || !supportsWebCodecs()) return
		let gone = false
		query<HyprlandStatus>('hyprland.status')
			.then((st) => {
				if (!gone) setHyprStatus(st)
			})
			.catch(() => {})
		return () => {
			gone = true
		}
	}, [machine.id])
	useEffect(() => {
		if (!directGpu) return
		let gone = false
		const load = () =>
			query<HyprlandWindow[]>('hyprland.windows')
				.then((list) => {
					if (!gone) setHyprWindows(list)
				})
				.catch(() => {})
		load()
		const t = window.setInterval(load, 5000)
		return () => {
			gone = true
			window.clearInterval(t)
		}
	}, [directGpu])
	const [mode, setModeState] = useState<Mode>(readMode)
	const [zoomLabel, setZoomLabel] = useState(100)
	const [keyboardOpen, setKeyboardOpen] = useState(false)
	// Phones: once the keyboard is opened with the keyboard button it stays up until that button
	// puts it away. Tapping or dragging on the screen used to close it (the tap took focus).
	const keyboardStays = useRef(false)
	const keyboardSuppress = useRef(false)
	const keyboardWasOpen = useRef(false)
	const touchLostKeyboard = useRef(false)
	const touching = useRef(false)
	const view = useRef<View>({z: 1, x: 0, y: 0})
	const views = useRef(new Map<string, View>())
	const screenKey = useRef(screenId)
	screenKey.current = screenId
	const cursor = useRef<Pt>({x: -1, y: -1}) // framebuffer coordinates
	// Put this screen's own zoom on the stage before the new picture is measured. The other screen's zoom would be measured as the picture size and crop this one.
	useLayoutEffect(() => {
		const next = screenZoom(views.current, screenId)
		view.current = next
		cursor.current = {x: -1, y: -1}
		const stage = stageRef.current
		if (stage) {
			stage.style.transition = 'none'
			stage.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.z})`
		}
		setZoomLabel(Math.round(next.z * 100))
	}, [screenId])
	const mask = useRef(0)

	const toast = useToast()
	const setMode = (m: Mode) => {
		haptic(6)
		setModeState(m)
		toast(HINT[m])
		try {
			localStorage.setItem('omarchy-server:console-mode', m)
		} catch {
			/* not saved */
		}
	}

	// ---- connection ---------------------------------------------------------------
	useEffect(() => {
		if (directGpu) return
		let disposed = false
		let retry: number | undefined
		let rfb: InstanceType<RFBClass> | undefined
		let socket: WebSocket | undefined
		let connects = 0
		// Tries in a row that never showed the screen. A computer that refuses (its screen sharing
		// won't start, say) says why; that's shown instead of reconnecting forever.
		let failedStarts = 0
		let everShown = false // once it has worked, a drop (a restart, Wi-Fi) just reconnects

		const connect = async () => {
			if (disposed || !canvasHost.current) return
			setLiveCapture(null)
			setState((s) => (s === 'lost' ? s : 'connecting'))
			setSignedOut(false)
			const keepPicture = () => {
				const canvas = canvasHost.current?.querySelector('canvas')
				if (!canvas || canvas.width < 2 || canvas.height < 2) return
				try {
					setHoldFrame(canvas.toDataURL('image/jpeg', 0.72))
				} catch {
					/* the picture stays with the canvas until it is replaced */
				}
			}
			// Ask first so a refusal comes back with a readable reason (sockets only give a code).
			const check = await fetch(`/api/console/check?machineId=${encodeURIComponent(screenId)}`, {credentials: 'same-origin', headers: {'x-omarchy-server': '1'}}).catch(() => null)
			if (disposed) return
			if (!check?.ok) {
				const body = await check?.json().catch(() => null)
				// Only an unreachable server (or one that couldn't reach the desktop) is worth retrying every
				// 2 seconds; a refusal stays on Try again.
				checkFailed.current = !check || check.status >= 500
				vncRetryPending.current = false
				setMessage((body?.error?.message ?? 'Can’t reach your server right now.').replace(/^DESKTOP_SIGNED_OUT: /, ''))
				setSignedOut(machine.id === 'desktop' && /^DESKTOP_SIGNED_OUT/.test(body?.error?.message ?? ''))
				setState('error')
				return
			}
			checkFailed.current = false
			let closeCode: number | undefined
			let closeReason = ''
			let shown = false
			const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
			socket = new WebSocket(`${scheme}//${location.host}/api/console?machineId=${encodeURIComponent(screenId)}`, ['binary'])
			socket.addEventListener('close', (e) => {
				closeCode = e.code
				closeReason = e.reason || ''
			})
			canvasHost.current.replaceChildren()
			const r = new RFB(canvasHost.current, socket, {shared: true})
			rfb = r
			rfbRef.current = r
			// Fit the whole desktop into the layout box. The on-screen box includes the CSS zoom, and fitting into that leaves only the visible slice, which the mouse can no longer pan.
			;(r as any)._screenSize = () => rfbScreenSize((r as any)._screen)
			r.scaleViewport = true
			r.resizeSession = false
			r.focusOnClick = false
			r.background = '#000'
			r.addEventListener('desktopname', (e: Event) => {
				setLiveCapture(String((e as CustomEvent<{name?: string}>).detail?.name ?? ''))
			})
			if (deskUi) {
				r.focusOnClick = true
				;(r as any).showDotCursor = true
				applyScale(r, effectiveConsoleScale(readScale(), canResizeRef.current))
			}
			// The machine copied something: put it on this computer's clipboard too (browsers allow
			// that on https:// while this page has focus). Writing it back can come round as a new
			// copy (this page open on the Desktop itself). Passing that on again would loop and fill
			// the clip book.
			r.addEventListener('clipboard', (e: Event) => {
				const text = (e as CustomEvent<{text: string}>).detail?.text
				if (!text) return
				const clean = text.replace(/\r\n?/g, '\n')
				const now = Date.now()
				const echo = clipEcho.current.isEcho(clean, now)
				remoteClip.current = clean
				if (echo) return
				clipEcho.current.wrote(clean, now)
				if (window.isSecureContext && document.hasFocus()) navigator.clipboard?.writeText(clean).catch(() => {})
				clipText(clean, 'desktop').catch((err: Error) => toast(err.message, true))
			})
			r.addEventListener('connect', () => {
				shown = true
				everShown = true
				failedStarts = 0
				setHoldFrame(null)
				connects += 1
				const connectCount = connects
				setState('connected')
				vncRetryPending.current = false
				haptic(8)
				// A desktop window can connect before it has a size. noVNC then keeps a zero scale
				// until something resizes the browser. Fit again once the box has a size.
				const refit = () => {
					if (disposed || rfbRef.current !== r) return
					const box = canvasHost.current?.getBoundingClientRect()
					if (!box || box.width < 2 || box.height < 2) return
					r.scaleViewport = r.scaleViewport
				}
				requestAnimationFrame(refit)
				if (deskUi) {
					window.setTimeout(() => {
						if (disposed || rfbRef.current !== r) return
						const metrics = readConsoleMetrics(r as any)
						setCanResize(metrics.canResize)
						applyScale(r, effectiveConsoleScale(readScale(), metrics.canResize))
						refit()
						const host = rootRef.current?.closest('.win') ?? rootRef.current
						if (consoleShouldTakeFocus({firstConnect: connectCount === 1, activeElement: document.activeElement, windowEl: host})) r.focus()
					}, 600)
				}
				try {
					if (!deskUi && !localStorage.getItem('omarchy-server:console-hint')) {
						localStorage.setItem('omarchy-server:console-hint', '1')
						toast(HINT[readMode()])
					}
				} catch {
					/* no storage */
				}
				window.setTimeout(() => {
					const fb = fbSize()
					if (fb && cursor.current.x < 0) cursor.current = {x: fb.w / 2, y: fb.h / 2}
					drawCursor()
				}, 300)
			})
			r.addEventListener('disconnect', (e) => {
				const action = consoleDisconnectAction({
					disposed: disposed || rfbRef.current !== r,
					superseded: closeCode === SUPERSEDED,
					clean: (e as CustomEvent<{clean: boolean}>).detail?.clean,
				})
				if (action === 'ignore') return
				if (action === 'superseded') {
					vncRetryPending.current = false
					return setState('superseded')
				}
				if (!shown) failedStarts += 1
				const next = nextViewerAction({
					order: seatCaptureOrder({machineId: machine.id, webCodecs: supportsWebCodecs(), hyprlandAvailable: !!hyprStatus?.available}),
					current: 'vnc',
					failed: failedCaptures.current,
					everShown,
					shown,
					closeReason,
					closeCode,
					failedStarts,
				})
				if (next.action === 'error') {
					checkFailed.current = false
					vncRetryPending.current = false
					setMessage(consoleFailureMessage(closeReason))
					setState('error')
					return
				}
				keepPicture()
				setState('lost')
				window.clearTimeout(retry)
				vncRetryPending.current = true
				retry = window.setTimeout(() => {
					connect()
				}, 1500)
			})
		}
		connect()

		return () => {
			disposed = true
			vncRetryPending.current = false
			window.clearTimeout(retry)
			try {
				rfb?.disconnect()
			} catch {
				/* already closed */
			}
			socket?.close()
			rfbRef.current = undefined
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [screenId, attempt, directGpu])

	// After the tab wakes, or while it stays visible and the VNC picture is down, reconnect unless this desktop is held.
	useEffect(() => {
		if (directGpu) return
		const flags = () => ({
			visible: document.visibilityState === 'visible',
			connected: state === 'connected',
			connecting: state === 'connecting' || (state === 'lost' && vncRetryPending.current),
			hold: state === 'superseded' || signedOut,
		})
		const retry = () => setAttempt((a) => a + 1)
		const onWake = () => {
			woke.current = true
			const sock = (rfbRef.current as { _sock?: {readyState?: number} } | undefined)?._sock
			if (screenWakeDue({...flags(), socketDown: state === 'connected' && screenSocketDown(sock)})) {
				woke.current = false
				retry()
			}
		}
		if (woke.current && screenShouldRetry(flags())) {
			woke.current = false
			retry()
		}
		const stop = bindScreenWake({onWake})
		const tick = () => screenIntervalRetry({...flags(), refused: state === 'error' && !checkFailed.current})
		const timer = tick() ? window.setInterval(() => {
			if (tick()) retry()
		}, SCREEN_RETRY_MS) : undefined
		return () => {
			stop()
			if (timer !== undefined) window.clearInterval(timer)
		}
	}, [state, signedOut, directGpu])

	// ---- desktop console ---------------------------------------------------------------
	function applyScale(r: InstanceType<RFBClass>, sc: Scale) {
		r.scaleViewport = sc === 'fit'
		;(r as any).clipViewport = sc === 'actual'
		r.resizeSession = sc === 'remote'
	}
	const setScale = (sc: Scale) => {
		setScaleState(sc)
		try {
			localStorage.setItem('omarchy-server:console-scale', sc)
		} catch {
			/* not saved */
		}
		const r = rfbRef.current
		const next = effectiveConsoleScale(sc, canResize)
		if (r) {
			applyScale(r, next)
			r.focus()
		}
		if (sc === 'remote' && canResize === false) noteFitted()
	}
	// One toast per time we have to show Fit in place of a saved or chosen Resize VM.
	const noteFitted = () => {
		if (toldFitted.current) return
		toldFitted.current = true
		toast('This machine can’t change its resolution from here; showing it fitted instead.')
	}
	// Saved Resize VM is fitted once the machine is known not to resize. The saved choice stays remote.
	useEffect(() => {
		if (!deskUi) return
		const r = rfbRef.current
		if (r) applyScale(r, shownScale)
		if (scale === 'remote' && canResize === false) noteFitted()
		else toldFitted.current = false
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deskUi, shownScale, scale, canResize])
	// Resolution readout and late resize-capability detection (noVNC has no public resize event).
	useEffect(() => {
		if (!deskUi) return
		const t = window.setInterval(() => {
			const rfb = rfbRef.current
			if (!rfb) return
			const next = readConsoleMetrics(rfb as any)
			setRes((cur) => (next.res && (cur?.w !== next.res.w || cur?.h !== next.res.h) ? next.res : cur))
			setCanResize((cur) => (cur === next.canResize ? cur : next.canResize))
		}, 1000)
		return () => window.clearInterval(t)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deskUi])
	// The Super key. noVNC never sees the chosen key: it's sent as Super_L here, so it works the
	// same on every computer (and a stand-in key like Right Alt doesn't also act as Alt).
	const setSuperKey = (k: SuperKey) => {
		setSuperKeyState(k)
		try {
			localStorage.setItem('omarchy-server:console-super', k)
		} catch {
			/* not saved */
		}
		toast(k === 'meta' ? 'Super is your Windows / ⌘ key' : `${SUPER_LABEL[k]} now works as Super`)
	}
	const sendSuper = (down: boolean) => {
		if (superDown.current === down) return
		superDown.current = down
		rfbRef.current?.sendKey(KEY.Super, 'MetaLeft', down)
	}
	useEffect(() => {
		const root = rootRef.current
		if (!root) return
		const codes = new Set([...SUPER_CODES.meta, ...SUPER_CODES[superKey]])
		const onKey = (e: KeyboardEvent) => {
			if (!codes.has(e.code) || !canvasHost.current?.contains(e.target as Node)) return
			e.preventDefault()
			e.stopImmediatePropagation()
			if (e.repeat) return
			sendSuper(e.type === 'keydown' || superHeld)
		}
		// Never leave Super stuck down on the machine when this window loses the keyboard.
		const release = () => {
			if (!superHeld) sendSuper(false)
		}
		root.addEventListener('keydown', onKey, true)
		root.addEventListener('keyup', onKey, true)
		window.addEventListener('blur', release)
		const onInject = (e: {type: string; code: string; key: string}) => {
			const mapped = keysymFromEvent(e)
			if (mapped === 'super') {
				// The Super button holds it down until clicked again, the same as a real Super key.
				sendSuper(e.type === 'keydown' || superHeld)
				return
			}
			if (!mapped) return
			rfbRef.current?.sendKey(mapped.keysym, mapped.code, e.type === 'keydown')
		}
		if (windowId) setConsoleKeyHandler(windowId, onInject)
		return () => {
			root.removeEventListener('keydown', onKey, true)
			root.removeEventListener('keyup', onKey, true)
			window.removeEventListener('blur', release)
			if (windowId) setConsoleKeyHandler(windowId, null)
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [superKey, superHeld, windowId])
	// Closing the console never leaves Super held down on the machine. (Only on close: this effect
	// above also re-runs when the Super button is toggled, and must not let go of a held Super then.)
	// eslint-disable-next-line react-hooks/exhaustive-deps
	useEffect(() => () => sendSuper(false), [])
	const toggleSuperHeld = () => {
		const next = !superHeld
		setSuperHeld(next)
		sendSuper(next)
		rfbRef.current?.focus()
		if (next) toast('Super is held down: press keys for Super shortcuts, then click Super again to let go')
	}
	// A dropped connection forgets keys held down.
	useEffect(() => {
		if (state !== 'connected') {
			superDown.current = false
			setSuperHeld(false)
		}
	}, [state])
	// Paste into the machine. Its apps paste from the machine's own clipboard, so this computer's
	// clipboard is handed over first:
	//  - Ctrl+V / Ctrl+Shift+V / ⌘V: the key waits until the browser gives us the clipboard (its
	//    paste event), then goes to the machine (⌘V arrives as Ctrl+V). Works on http:// too.
	//  - On https://, it's also handed over before a right-click (so the app's own Paste menu works)
	//    and whenever this window comes back to the front.
	const pushClipboard = (text: string) => {
		const r = rfbRef.current
		const clean = text.replace(/\r\n?/g, '\n')
		if (!r || !clean || clean === remoteClip.current) return
		remoteClip.current = clean
		clipEcho.current.wrote(clean, Date.now())
		r.clipboardPasteFrom(clean)
	}
	// A clip pasted as text goes to the screen used last, not to every open one.
	const clipTarget = useRef({})
	useEffect(() => {
		const me = clipTarget.current
		markClipTarget(me)
		// Listening on the document, because the screen's own element can be swapped out.
		const mark = (e: Event) => {
			if (e.target instanceof Node && rootRef.current?.contains(e.target)) markClipTarget(me)
		}
		document.addEventListener('focusin', mark)
		document.addEventListener('pointerdown', mark, true)
		const onClipPaste = (e: Event) => {
			const text = (e as CustomEvent<{text?: string}>).detail?.text
			if (!text || !isClipTarget(me)) return
			const r = rfbRef.current
			if (!r) return
			const clean = text.replace(/\r\n?/g, '\n')
			remoteClip.current = clean
			clipEcho.current.wrote(clean, Date.now())
			r.clipboardPasteFrom(clean)
		}
		window.addEventListener('omarchy-clip-paste', onClipPaste)
		return () => {
			window.removeEventListener('omarchy-clip-paste', onClipPaste)
			document.removeEventListener('focusin', mark)
			document.removeEventListener('pointerdown', mark, true)
			unmarkClipTarget(me)
		}
	}, [])
	const syncClipboard = () => {
		if (!window.isSecureContext || !navigator.clipboard?.readText || !document.hasFocus()) return
		navigator.clipboard.readText().then(pushClipboard, () => {})
	}
	useEffect(() => {
		const root = rootRef.current
		if (!root || !deskUi) return
		const heldCtrl = new Set<string>()
		const heldShift = new Set<string>()
		let pending: {meta: boolean; shift: boolean; timer: number} | null = null
		let sendTimer = 0
		const sendV = (meta: boolean, shift: boolean) => {
			const r = rfbRef.current
			if (!r) return
			const seq = pasteKeySequence({meta, shift, ctrlHeld: heldCtrl.size > 0, shiftHeld: heldShift.size > 0})
			if (seq.releaseSuper) sendSuper(false)
			for (const k of seq.keys) r.sendKey(k.keysym, k.code, k.down)
		}
		const finish = (text?: string) => {
			if (!pending) return
			const {meta, shift, timer} = pending
			window.clearTimeout(timer)
			pending = null
			if (text) pushClipboard(text)
			// A moment for the machine to take the new clipboard before the keystroke.
			window.clearTimeout(sendTimer)
			sendTimer = window.setTimeout(() => sendV(meta, shift), text ? 60 : 0)
		}
		const onKey = (e: KeyboardEvent) => {
			if (!canvasHost.current?.contains(e.target as Node)) return
			if (e.type === 'keydown') {
				if (e.code === 'ControlLeft' || e.code === 'ControlRight') heldCtrl.add(e.code)
				if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') heldShift.add(e.code)
			}
			if (e.code !== 'KeyV' || !(e.ctrlKey || e.metaKey) || e.altKey) return
			// noVNC mustn't send the V yet; the browser's default action stays, so it fires "paste".
			e.stopImmediatePropagation()
			if (e.type !== 'keydown' || e.repeat) return
			if (pending) window.clearTimeout(pending.timer)
			pending = {meta: e.metaKey && !e.ctrlKey, shift: e.shiftKey, timer: window.setTimeout(() => finish(), 400)}
		}
		const onWinKeyUp = (e: KeyboardEvent) => {
			heldCtrl.delete(e.code)
			heldShift.delete(e.code)
		}
		const clearHeld = () => {
			heldCtrl.clear()
			heldShift.clear()
		}
		const onPaste = (e: ClipboardEvent) => {
			if (!pending) return
			e.preventDefault()
			finish(e.clipboardData?.getData('text/plain') ?? '')
		}
		const onPointer = (e: PointerEvent) => {
			if (e.button === 2 && canvasHost.current?.contains(e.target as Node)) syncClipboard()
		}
		root.addEventListener('keydown', onKey, true)
		root.addEventListener('keyup', onKey, true)
		root.addEventListener('pointerdown', onPointer, true)
		root.addEventListener('pointerenter', syncClipboard)
		document.addEventListener('paste', onPaste, true)
		window.addEventListener('keyup', onWinKeyUp, true)
		window.addEventListener('blur', clearHeld)
		window.addEventListener('focus', syncClipboard)
		return () => {
			if (pending) window.clearTimeout(pending.timer)
			window.clearTimeout(sendTimer)
			root.removeEventListener('keydown', onKey, true)
			root.removeEventListener('keyup', onKey, true)
			root.removeEventListener('pointerdown', onPointer, true)
			root.removeEventListener('pointerenter', syncClipboard)
			document.removeEventListener('paste', onPaste, true)
			window.removeEventListener('keyup', onWinKeyUp, true)
			window.removeEventListener('blur', clearHeld)
			window.removeEventListener('focus', syncClipboard)
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deskUi])
	// Full screen: the console alone, edge to edge. Where the browser allows it (Chrome on
	// HTTPS), system keys like Esc, Alt+Tab and the Windows/Super key go to the machine too.
	useEffect(() => {
		if (!deskUi) return
		const on = () => {
			const fs = document.fullscreenElement === rootRef.current
			setFullscreen(fs)
			const kb = (navigator as Navigator & {keyboard?: {lock?: () => Promise<void>; unlock?: () => void}}).keyboard
			if (fs) {
				setBarShown(true)
				window.setTimeout(() => setBarShown(false), 2200)
				// Keyboard Lock (Chrome, Edge, Brave; only on https://) is what lets the Windows/Super
				// key, Alt+Tab and Esc reach the machine instead of this computer.
				const locked = kb?.lock ? kb.lock().then(() => true, () => false) : Promise.resolve(false)
				locked.then((ok) => {
					if (ok) return toast('Full screen · system keys go to the machine · hold Esc to exit')
					const alt = superKey === 'meta' ? 'choose Right Alt as Super in Keys' : `use ${SUPER_LABEL[superKey]} as Super`
					toast(
						window.isSecureContext
							? `Full screen · this browser keeps the Windows key here: ${alt}, or use the Super button · Esc exits`
							: `Full screen · on http:// your computer keeps the Windows key: ${alt}, use the Super button, or open https://${location.host} · Esc exits`,
					)
				})
				rfbRef.current?.focus()
			} else {
				kb?.unlock?.()
				setBarShown(true)
			}
		}
		document.addEventListener('fullscreenchange', on)
		return () => document.removeEventListener('fullscreenchange', on)
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deskUi, superKey])
	const toggleFullscreen = () => {
		if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
		else rootRef.current?.requestFullscreen({navigationUI: 'hide'}).catch(() => toast('Full screen isn’t available here', true))
	}
	const combo = (syms: number[]) => {
		const r = rfbRef.current
		if (!r) return
		for (const k of syms) r.sendKey(k, null, true)
		for (const k of [...syms].reverse()) r.sendKey(k, null, false)
		r.focus()
	}
	// One key event at a time. A burst overflows QEMU's keyboard queue when the guest terminal
	// pauses at the right edge, and the next character then repeats.
	const releasePasteDown = () => {
		const live = rfbRef.current
		const down = pasteDown.current
		pasteDown.current = []
		if (!live) return
		for (const keysym of [...down].reverse()) live.sendKey(keysym, null, false)
	}
	const typeText = (text: string) => {
		const r = rfbRef.current
		if (!r || !text) return
		window.clearTimeout(pasteTimer.current)
		releasePasteDown()
		const gen = ++pasteGen.current
		const steps = pasteKeySteps(text)
		let i = 0
		const tick = () => {
			if (pasteGen.current !== gen) return
			const live = rfbRef.current
			if (!live || i >= steps.length) return
			const step = steps[i++]
			live.sendKey(step.keysym, null, step.down)
			if (step.down) pasteDown.current = [...pasteDown.current, step.keysym]
			else pasteDown.current = pasteDown.current.filter((k) => k !== step.keysym)
			if (i < steps.length) pasteTimer.current = window.setTimeout(tick, PASTE_STEP_MS)
		}
		tick()
		r.focus()
	}
	useEffect(() => () => {
		window.clearTimeout(pasteTimer.current)
		pasteGen.current += 1
		releasePasteDown()
	}, [])
	const screenshot = async () => {
		const canvas = canvasHost.current?.querySelector('canvas')
		if (!canvas) return
		canvas.toBlob((blob) => {
			if (!blob) return
			const a = document.createElement('a')
			a.href = URL.createObjectURL(blob)
			a.download = screenshotFilename(machine.name)
			a.click()
			window.setTimeout(() => URL.revokeObjectURL(a.href), 2000)
			toast('Screenshot saved')
		}, 'image/png')
	}
	const clipShot = () => {
		const canvas = canvasHost.current?.querySelector('canvas')
		if (!canvas) return
		canvas.toBlob((blob) => {
			if (!blob) return
			clipImage(blob).then(() => toast('Saved to the clip book'), (err: Error) => toast(err.message, true))
		}, 'image/png')
	}
	const OMARCHY_COMBOS: {label: string; keys: number[]}[] = [
		{label: 'Super + Space · app launcher', keys: [KEY.Super, 0x20]},
		{label: 'Super + Alt + Space · Omarchy menu', keys: [KEY.Super, KEY.Alt, 0x20]},
		{label: 'Super + Enter · terminal', keys: [KEY.Super, KEY.Enter]},
		{label: 'Super + W · close window', keys: [KEY.Super, 0x77]},
		{label: 'Super + K · all shortcuts', keys: [KEY.Super, 0x6b]},
	]
	const KEY_COMBOS: {label: string; keys: number[] | 'cad'}[] = [
		{label: 'Ctrl + Alt + Delete', keys: 'cad'},
		{label: 'Ctrl + Alt + Backspace', keys: [KEY.Ctrl, KEY.Alt, KEY.Backspace]},
		{label: 'Alt + Tab', keys: [KEY.Alt, KEY.Tab]},
		{label: 'Alt + F4', keys: [KEY.Alt, F(4)]},
		{label: 'Super (Windows key)', keys: [KEY.Super]},
		{label: 'Escape', keys: [KEY.Escape]},
		{label: 'Print Screen', keys: [0xff61]},
		{label: 'Ctrl + Alt + F1', keys: [KEY.Ctrl, KEY.Alt, F(1)]},
		{label: 'Ctrl + Alt + F2', keys: [KEY.Ctrl, KEY.Alt, F(2)]},
		{label: 'Ctrl + Alt + F7', keys: [KEY.Ctrl, KEY.Alt, F(7)]},
	]

	// ---- geometry ----------------------------------------------------------------
	const fbSize = () => {
		const r = rfbRef.current as any
		return r?._fbWidth ? {w: r._fbWidth as number, h: r._fbHeight as number} : null
	}
	const canvasRect = () => canvasHost.current?.querySelector('canvas')?.getBoundingClientRect() ?? null
	// Screen (client) point -> framebuffer pixel. Works at any zoom because the
	// canvas's on-screen box already includes our transform.
	const toFb = (p: Pt, clamp = true): Pt | null => pointToFb(p, canvasRect(), fbSize(), {clamp})
	// Whether a point on screen is on the remote picture (not the bars around it).
	const onPicture = (p: Pt) => {
		const r = canvasRect()
		return !!r && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom
	}
	const toScreen = (p: Pt): Pt | null => {
		const fb = fbSize()
		const r = canvasRect()
		const s = screenRef.current?.getBoundingClientRect()
		if (!fb || !r || !s) return null
		return {x: r.left - s.left + (p.x / fb.w) * r.width, y: r.top - s.top + (p.y / fb.h) * r.height}
	}

	const drawCursor = useCallback(() => {
		const el = cursorRef.current
		if (!el) return
		const p = cursor.current.x >= 0 ? toScreen(cursor.current) : null
		if (!p) return void (el.style.opacity = '0')
		el.style.opacity = '1'
		el.style.transform = `translate(${p.x}px, ${p.y}px)`
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])

	// Where the remote picture sits in the screen area at 100% (it's fitted and centered, so a desktop
	// that isn't the phone's shape has bars around it). Measured from the canvas as it's shown now.
	const pictureAt100 = () => {
		const s = screenRef.current
		const canvas = s?.querySelector('canvas')
		if (!s || !canvas) return null
		const sr = s.getBoundingClientRect()
		const cr = canvas.getBoundingClientRect()
		const v = view.current
		if (!cr.width || !cr.height || !v.z) return null
		return {x: (cr.left - sr.left - v.x) / v.z, y: (cr.top - sr.top - v.y) / v.z, w: cr.width / v.z, h: cr.height / v.z}
	}
	// How far the view can move on one axis: a picture smaller than the screen can slide anywhere
	// inside it (up and out of the keyboard's way, say), a bigger one pans to its edges (issue #91).
	const span = (size: number, at: number, len: number, z: number) => {
		const a = -at * z
		const b = size - (at + len) * z
		return [Math.min(a, b), Math.max(a, b)]
	}
	const applyView = (v: View, animate = false) => {
		const s = screenRef.current
		const stage = stageRef.current
		if (!s || !stage) return
		const w = s.clientWidth
		const h = s.clientHeight
		const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.z))
		const pic = pictureAt100() ?? {x: 0, y: 0, w, h}
		const [x0, x1] = span(w, pic.x, pic.w, z)
		const [y0, y1] = span(h, pic.y, pic.h, z)
		const x = Math.min(x1, Math.max(x0, v.x))
		const y = Math.min(y1, Math.max(y0, v.y))
		view.current = {z, x, y}
		rememberScreenZoom(views.current, screenKey.current, view.current)
		stage.style.transition = animate ? 'transform .28s cubic-bezier(.2,.8,.2,1)' : 'none'
		stage.style.transform = `translate(${x}px, ${y}px) scale(${z})`
		setZoomLabel(Math.round(z * 100))
		requestAnimationFrame(drawCursor)
		if (animate) window.setTimeout(drawCursor, 300)
	}
	// Zoom about a point on screen (keeps what's under it still).
	const zoomAt = (z: number, at: Pt, animate = false) => {
		const v = view.current
		const s = screenRef.current!.getBoundingClientRect()
		const px = at.x - s.left
		const py = at.y - s.top
		const sx = (px - v.x) / v.z
		const sy = (py - v.y) / v.z
		const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))
		applyView({z: nz, x: px - sx * nz, y: py - sy * nz}, animate)
	}
	const zoomBy = (factor: number) => {
		haptic(5)
		const s = screenRef.current!.getBoundingClientRect()
		const c = mode === 'mouse' && cursor.current.x >= 0 ? toScreen(cursor.current) : null
		zoomAt(view.current.z * factor, c ? {x: s.left + c.x, y: s.top + c.y} : {x: s.left + s.width / 2, y: s.top + s.height / 2}, true)
	}
	const fit = () => {
		haptic(5)
		applyView({z: 1, x: 0, y: 0}, true)
	}
	// Fill the screen with the picture (no bars), centered; drag to see the rest.
	const fill = () => {
		haptic(5)
		const s = screenRef.current
		const pic = pictureAt100()
		if (!s || !pic) return
		const z = Math.min(MAX_ZOOM, Math.max(s.clientWidth / pic.w, s.clientHeight / pic.h))
		applyView({z, x: s.clientWidth / 2 - (pic.x + pic.w / 2) * z, y: s.clientHeight / 2 - (pic.y + pic.h / 2) * z}, true)
	}
	// After noVNC rescaled the picture by 1/f, zoom the view by f about the top middle of the screen, so
	// the picture stays the size and place it was on screen (what's under the keyboard can be dragged
	// into view). The pointer stays in view if it would be under the keyboard.
	const keepPictureSize = (f: number) => {
		const s = screenRef.current
		if (!s) return
		const v = view.current
		const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.z * f))
		const ax = s.clientWidth / 2
		const ay = 0
		const sx = (ax - v.x) / v.z
		const sy = (ay - v.y) / v.z
		applyView({z, x: ax - sx * z, y: ay - sy * z})
		const c = mode === 'mouse' && cursor.current.x >= 0 ? toScreen(cursor.current) : null
		if (c && c.y > s.clientHeight - 24) applyView({...view.current, y: view.current.y - (c.y - s.clientHeight + 48)})
	}
	// Refit whenever the screen area changes size (rotation, keyboard, window), not only on window resize.
	useEffect(() => {
		const el = screenRef.current
		if (!el) return
		const ro = new ResizeObserver(() => applyView(view.current))
		ro.observe(el)
		return () => ro.disconnect()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])
	// Phones: keep the console exactly the size of the visible area, so the on-screen keyboard
	// shrinks the picture instead of covering it, and nothing is left behind when it closes.
	// Always sized to the visual viewport (issue #93): guessing whether it's "the whole window" from
	// innerHeight is unreliable on iOS and left a bar. iOS doesn't always send a resize when the
	// keyboard or the address bar moves, so check again while they animate, and refit the remote
	// picture to the new size each time (noVNC only notices a change of its own element's size).
	useEffect(() => {
		if (deskUi || embedded) return
		const vv = window.visualViewport
		const root = rootRef.current
		if (!vv || !root) return
		let timers: number[] = []
		let last = ''
		let lastWidth = vv.width
		const sync = () => {
			const box = `${vv.offsetTop},${vv.offsetLeft},${vv.width},${vv.height}`
			root.style.top = `${vv.offsetTop}px`
			root.style.left = `${vv.offsetLeft}px`
			root.style.width = `${vv.width}px`
			root.style.height = `${vv.height}px`
			root.style.bottom = 'auto'
			root.style.right = 'auto'
			if (vv.offsetTop < 1 && (window.scrollY !== 0 || document.documentElement.scrollTop !== 0)) window.scrollTo(0, 0)
			if (box === last) return
			last = box
			const widthBefore = lastWidth
			const widthAfter = vv.width
			lastWidth = vv.width
			requestAnimationFrame(() => {
				// noVNC's own resize check can think nothing changed; refit directly.
				const r = rfbRef.current as any
				const before: number | undefined = r?._display?.scale
				r?._updateClip?.()
				r?._updateScale?.()
				const after: number | undefined = r?._display?.scale
				// Only the height changed (the on-screen keyboard, the address bar): keep the picture the
				// size it was, instead of shrinking the whole desktop into the shorter area with black
				// bars beside it. The keyboard covers the bottom; drag to see what's under it. When it
				// closes, the same sum brings the zoom back to where it was.
				const f = keepSizeZoom(widthBefore, widthAfter, before, after)
				if (f) keepPictureSize(f)
				else applyView(view.current)
			})
		}
		const settle = () => {
			sync()
			timers.forEach(window.clearTimeout)
			timers = [60, 180, 350, 600, 1000, 1600].map((ms) => window.setTimeout(sync, ms))
		}
		vv.addEventListener('resize', settle)
		vv.addEventListener('scroll', sync)
		window.addEventListener('orientationchange', settle)
		window.addEventListener('resize', settle)
		root.addEventListener('focusin', settle)
		root.addEventListener('focusout', settle)
		settle()
		return () => {
			timers.forEach(window.clearTimeout)
			vv.removeEventListener('resize', settle)
			vv.removeEventListener('scroll', sync)
			window.removeEventListener('orientationchange', settle)
			window.removeEventListener('resize', settle)
			root.removeEventListener('focusin', settle)
			root.removeEventListener('focusout', settle)
			for (const k of ['top', 'left', 'width', 'height', 'bottom', 'right'] as const) root.style[k] = ''
			window.scrollTo(0, 0)
			settleViewport()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [deskUi, embedded])

	// ---- sending input -----------------------------------------------------------
	const send = (p: Pt, m: number) => {
		const r = rfbRef.current as any
		if (!r || r._rfbConnectionState !== 'connected') return
		;(RFB as any).messages.pointerEvent(r._sock, p.x, p.y, m)
		mask.current = m
	}
	const moveTo = (p: Pt) => {
		cursor.current = p
		send(p, mask.current)
		drawCursor()
	}
	const click = (p: Pt, button = BTN.left, times = 1) => {
		cursor.current = p
		send(p, 0)
		for (let i = 0; i < times; i++) {
			send(p, button)
			send(p, 0)
		}
		drawCursor()
		ripple(p, button === BTN.right)
	}
	const press = (p: Pt, button: number) => send(p, mask.current | button)
	const release = (p: Pt, button: number) => send(p, mask.current & ~button)
	const wheel = (p: Pt, button: number) => {
		send(p, mask.current | button)
		send(p, mask.current & ~button)
	}
	const ripple = (fbPt: Pt, right: boolean) => {
		const p = toScreen(fbPt)
		const s = screenRef.current
		if (!p || !s) return
		const dot = document.createElement('span')
		dot.className = `tap-ripple${right ? ' right' : ''}`
		dot.style.left = `${p.x}px`
		dot.style.top = `${p.y}px`
		s.appendChild(dot)
		window.setTimeout(() => dot.remove(), 500)
	}

	// Keep the cursor visible while zoomed in mouse mode.
	const follow = () => {
		const s = screenRef.current
		const p = toScreen(cursor.current)
		if (!s || !p || view.current.z <= 1) return
		const margin = 40
		let {x, y} = view.current
		if (p.x < margin) x += margin - p.x
		if (p.x > s.clientWidth - margin) x -= p.x - (s.clientWidth - margin)
		if (p.y < margin) y += margin - p.y
		if (p.y > s.clientHeight - margin) y -= p.y - (s.clientHeight - margin)
		if (x !== view.current.x || y !== view.current.y) applyView({...view.current, x, y})
	}

	// ---- gestures ----------------------------------------------------------------
	const g = useRef({
		pointers: new Map<number, Pt>(),
		kind: 'none' as 'none' | 'one' | 'two' | 'mouse',
		start: {x: 0, y: 0},
		last: {x: 0, y: 0},
		startTime: 0,
		moved: false,
		held: false, // long-press fired
		dragging: false,
		panning: false,
		longTimer: 0,
		lastTapTime: 0,
		// two-finger
		two: {dist: 0, mid: {x: 0, y: 0}, view: {z: 1, x: 0, y: 0}, type: 'undecided' as 'undecided' | 'pinch' | 'scroll', scrollAcc: 0, scrollAccX: 0, lastMid: {x: 0, y: 0}, maxPointers: 2, scrollDist: 0},
	})
	const gestureApi = useRef<{
		down: (e: PointerEvent) => boolean
		move: (e: PointerEvent) => void
		up: (e: PointerEvent) => void
		abandon: () => void
		reconcile: (ids: number[]) => void
	}>({
		down: () => false,
		move: () => {},
		up: () => {},
		abandon: () => {},
		reconcile: () => {},
	})

	const two = () => {
		const pts = [...g.current.pointers.values()]
		const a = pts[0]
		const b = pts[1]
		if (!a || !b) return {dist: 0, mid: {x: 0, y: 0}}
		return {dist: Math.hypot(a.x - b.x, a.y - b.y), mid: {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2}}
	}

	const releaseDrag = () => {
		const st = g.current
		if (!st.dragging) return
		release(mode === 'touch' ? (toFb(st.last) ?? cursor.current) : cursor.current, BTN.left)
		st.dragging = false
	}

	// Drop every touch without clicking. A lost finger used to stay in the map forever, and the
	// next pinch was measured against that frozen point, so it always looked like a scroll.
	const abandonTouchGesture = () => {
		const st = g.current
		window.clearTimeout(st.longTimer)
		releaseDrag()
		st.pointers.clear()
		st.kind = 'none'
		st.held = false
		st.panning = false
		st.moved = false
	}

	const rebaselineTouches = () => {
		const st = g.current
		if (st.pointers.size === 0) {
			abandonTouchGesture()
			return
		}
		if (st.pointers.size === 1) {
			releaseDrag()
			window.clearTimeout(st.longTimer)
			const p = [...st.pointers.values()][0]
			st.kind = 'one'
			st.start = p
			st.last = p
			st.startTime = performance.now()
			st.moved = true
			st.held = false
			st.panning = view.current.z > 1.01
			return
		}
		st.kind = 'two'
		const t = two()
		st.two = {dist: t.dist, mid: t.mid, view: {...view.current}, type: 'undecided', scrollAcc: 0, scrollAccX: 0, lastMid: t.mid, maxPointers: Math.max(st.two.maxPointers, st.pointers.size), scrollDist: t.dist}
	}

	const reconcileTouches = (liveTouchIds: number[]) => {
		const st = g.current
		const keep = reconcilePointerIds([...st.pointers.keys()], liveTouchIds)
		if (!keep) return
		const next = new Map<number, Pt>()
		for (const id of keep) {
			const p = st.pointers.get(id)
			if (p) next.set(id, p)
		}
		st.pointers = next
		rebaselineTouches()
	}

	const onPointerDown = (e: React.PointerEvent) => {
		// With the on-screen keyboard up, touching the desktop mustn't take focus from it (that closes
		// the keyboard): the same as the dock's keys (issue #92).
		if (keyboardOpen && e.pointerType !== 'mouse') e.preventDefault()
		if (state !== 'connected') return
		const st = g.current
		const p = {x: e.clientX, y: e.clientY}
		// Clicking the picture gives the machine this computer's keyboard (noVNC),
		// including when Mobile layout is selected and there is no on-screen keyboard.
		if (consoleFocusesHardwareKeyboard({embedded: !!embedded, pointerType: e.pointerType, hardwarePointer, keyboardOpen})) {
			window.setTimeout(() => rfbRef.current?.focus(), 0)
		}

		// A real mouse (desktop) maps straight through.
		if (e.pointerType === 'mouse') {
			const button = mouseButtonFromEvent(e.button)
			if (button === null) return
			const fb = toFb(p, false)
			if (!fb) return
			st.kind = 'mouse'
			;(e.target as Element).setPointerCapture?.(e.pointerId)
			cursor.current = fb
			press(fb, button)
			return
		}

		// Don't capture a touch. On Safari, capturing the first finger cancels the second,
		// and a capture that outlives the finger leaves a stuck id. Window listeners
		// below follow the fingers when they slide onto the toolbar.
		if (stalePointersOnPrimary(e.isPrimary, st.pointers.size)) {
			window.clearTimeout(st.longTimer)
			releaseDrag()
			st.pointers.clear()
			st.kind = 'none'
			st.held = false
			st.panning = false
			st.moved = false
		}
		st.pointers.set(e.pointerId, p)
		if (st.pointers.size === 1) {
			st.kind = 'one'
			st.start = p
			st.last = p
			st.startTime = performance.now()
			st.moved = false
			st.held = false
			st.dragging = false
			st.panning = false
			window.clearTimeout(st.longTimer)
			if (mode === 'touch' && onPicture(p)) {
				st.longTimer = window.setTimeout(() => {
					if (st.kind !== 'one' || st.moved) return
					const fb = toFb(st.start, false)
					if (!fb) return
					st.held = true
					haptic(15)
					ripple(fb, true)
				}, LONG_PRESS_MS)
			} else if (mode === 'mouse' && performance.now() - st.lastTapTime < 320) {
				// Mouse mode: double-tap and hold = press the left button for dragging.
				st.dragging = true
				press(cursor.current, BTN.left)
				haptic(10)
			}
		} else if (st.pointers.size === 2) {
			window.clearTimeout(st.longTimer)
			if (st.dragging) release(mode === 'touch' ? (toFb(st.last) ?? cursor.current) : cursor.current, BTN.left)
			st.kind = 'two'
			st.dragging = false
			const t = two()
			st.two = {dist: t.dist, mid: t.mid, view: {...view.current}, type: 'undecided', scrollAcc: 0, scrollAccX: 0, lastMid: t.mid, maxPointers: 2, scrollDist: t.dist}
			st.startTime = performance.now()
			st.moved = false
		} else {
			st.two.maxPointers = Math.max(st.two.maxPointers, st.pointers.size)
		}
	}

	const onPointerMove = (e: React.PointerEvent) => {
		const st = g.current
		const p = {x: e.clientX, y: e.clientY}
		if (e.pointerType === 'mouse') {
			if (state !== 'connected') return
			const fb = toFb(p)
			if (fb) {
				cursor.current = fb
				send(fb, mask.current)
			}
			return
		}
		if (!st.pointers.has(e.pointerId)) return
		st.pointers.set(e.pointerId, p)

		if (st.kind === 'one') {
			const dx = p.x - st.last.x
			const dy = p.y - st.last.y
			if (!st.moved && Math.hypot(p.x - st.start.x, p.y - st.start.y) > TAP_SLOP) {
				st.moved = true
				window.clearTimeout(st.longTimer)
				if (mode === 'touch') {
					if (st.held) {
						// long-press then drag = drag with the left button
						st.dragging = true
						const fb = toFb(st.start)
						if (fb) {
							cursor.current = fb
							send(fb, 0)
							press(fb, BTN.left)
						}
					} else if (view.current.z > 1.01 || !onPicture(st.start)) st.panning = true
					else {
						st.dragging = true
						const fb = toFb(st.start)
						if (fb) {
							send(fb, 0)
							press(fb, BTN.left)
						}
					}
				}
			}
			if (st.moved) {
				if (mode === 'touch') {
					if (st.panning) applyView({...view.current, x: view.current.x + dx, y: view.current.y + dy})
					else if (st.dragging) {
						const fb = toFb(p)
						if (fb) moveTo(fb)
					}
				} else {
					// Trackpad: relative movement with a little acceleration.
					const fb = fbSize()
					const r = canvasRect()
					if (fb && r?.width) {
						const perPx = fb.w / r.width
						const speed = Math.hypot(dx, dy)
						const accel = 1.2 + Math.min(speed / 12, 1.6)
						const c = cursor.current.x >= 0 ? cursor.current : {x: fb.w / 2, y: fb.h / 2}
						moveTo({
							x: Math.round(Math.min(fb.w - 1, Math.max(0, c.x + dx * perPx * accel))),
							y: Math.round(Math.min(fb.h - 1, Math.max(0, c.y + dy * perPx * accel))),
						})
						follow()
					}
				}
			}
			st.last = p
		} else if (st.kind === 'two' && st.pointers.size >= 2) {
			const t = two()
			const tw = st.two
			const decision = nextTwoFingerGesture(tw.type, tw.dist, tw.mid, t.dist, t.mid, tw.scrollDist)
			if (decision.type === 'scroll' && tw.type !== 'scroll') tw.scrollDist = t.dist
			if (decision.rebase) {
				tw.view = {...view.current}
				tw.dist = t.dist
				tw.mid = t.mid
			}
			tw.type = decision.type
			if (tw.type !== 'undecided') st.moved = true
			const scale = t.dist / Math.max(1, tw.dist)
			if (tw.type === 'pinch') {
				// Zoom about the starting midpoint and follow the fingers as they move (pan).
				const s = screenRef.current!.getBoundingClientRect()
				const v = tw.view
				const sx = (tw.mid.x - s.left - v.x) / v.z
				const sy = (tw.mid.y - s.top - v.y) / v.z
				const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.z * scale))
				applyView({z, x: t.mid.x - s.left - sx * z, y: t.mid.y - s.top - sy * z})
			} else if (tw.type === 'scroll') {
				tw.scrollAcc += t.mid.y - tw.lastMid.y
				tw.scrollAccX += t.mid.x - tw.lastMid.x
				const at = mode === 'mouse' ? cursor.current : (toFb(t.mid) ?? cursor.current)
				const STEP = 26
				while (Math.abs(tw.scrollAcc) >= STEP) {
					// fingers up = content moves up = scroll down (natural scrolling)
					wheel(at, tw.scrollAcc < 0 ? BTN.wheelDown : BTN.wheelUp)
					tw.scrollAcc -= Math.sign(tw.scrollAcc) * STEP
				}
				while (Math.abs(tw.scrollAccX) >= STEP * 1.5) {
					wheel(at, tw.scrollAccX < 0 ? BTN.wheelRight : BTN.wheelLeft)
					tw.scrollAccX -= Math.sign(tw.scrollAccX) * STEP * 1.5
				}
			}
			tw.lastMid = t.mid
		}
	}

	const endPointer = (e: React.PointerEvent, cancelled: boolean) => {
		const st = g.current
		const p = {x: e.clientX, y: e.clientY}
		if (e.pointerType === 'mouse') {
			if (cancelled) {
				if (mask.current) send(toFb(p) ?? cursor.current, 0)
				return
			}
			const button = mouseButtonFromEvent(e.button)
			if (button === null || !(mask.current & button)) return
			const fb = toFb(p) ?? cursor.current
			release(fb, button)
			return
		}
		if (!st.pointers.has(e.pointerId)) return
		const wasCount = st.pointers.size
		st.pointers.delete(e.pointerId)
		const quick = performance.now() - st.startTime < 280
		if (cancelled && st.kind === 'two') st.moved = true
		if (st.kind === 'one' && wasCount === 1) window.clearTimeout(st.longTimer)

		const outcome = touchReleaseAction({
			cancelled,
			mode,
			kind: st.kind,
			wasCount,
			remaining: st.pointers.size,
			moved: st.moved,
			held: st.held,
			dragging: st.dragging,
			quick,
			maxPointers: st.two.maxPointers,
		})
		if (outcome.action === 'release-drag') {
			release(mode === 'touch' ? (toFb(p) ?? cursor.current) : cursor.current, BTN.left)
		} else if (outcome.action === 'click') {
			const at = outcome.target === 'cursor' ? cursor.current : outcome.target === 'start' ? toFb(st.start, false) : toFb(st.two.mid, false)
			if (at) {
				click(at, outcome.button)
				haptic(outcome.haptic)
				if (outcome.updateLastTap) st.lastTapTime = performance.now()
			}
		}
		if (st.kind === 'two' && st.pointers.size === 0 && view.current.z < 1.05) {
			// Snap back if the pinch left us just above 100%.
			applyView({...view.current, z: 1}, true)
		}
		if (st.pointers.size === 0) {
			st.dragging = false
			st.held = false
			st.panning = false
			st.kind = 'none'
		}
	}

	gestureApi.current.down = (e) => {
		const before = g.current.pointers.size
		onPointerDown(e as unknown as React.PointerEvent)
		return g.current.pointers.size > before
	}
	gestureApi.current.move = (e) => onPointerMove(e as unknown as React.PointerEvent)
	gestureApi.current.up = (e) => endPointer(e as unknown as React.PointerEvent, false)
	gestureApi.current.abandon = abandonTouchGesture
	gestureApi.current.reconcile = reconcileTouches

	// The touch layer does not capture pointers (that drops the second finger on Safari).
	// Capture on the window follows a finger onto the toolbar and lets a second finger
	// that lands there join the pinch, without the toolbar button also activating.
	useEffect(() => {
		const overTouch = (e: PointerEvent) => {
			const touch = touchRef.current
			return !!(touch && e.target instanceof Node && touch.contains(e.target))
		}
		const down = (e: PointerEvent) => {
			if (e.pointerType === 'mouse' || overTouch(e)) return
			const root = rootRef.current
			if (!root || !(e.target instanceof Node) || !root.contains(e.target)) return
			if (g.current.pointers.size === 0) return
			if (!gestureApi.current.down(e)) return
			e.preventDefault()
			e.stopPropagation()
		}
		const move = (e: PointerEvent) => {
			if (e.pointerType === 'mouse' || overTouch(e) || !g.current.pointers.has(e.pointerId)) return
			e.stopPropagation()
			gestureApi.current.move(e)
		}
		const up = (e: PointerEvent) => {
			if (e.pointerType === 'mouse' || overTouch(e) || !g.current.pointers.has(e.pointerId)) return
			e.preventDefault()
			e.stopPropagation()
			gestureApi.current.up(e)
		}
		const cancel = (e: PointerEvent) => {
			if (e.pointerType === 'mouse') return
			if (!g.current.pointers.has(e.pointerId) && g.current.pointers.size === 0) return
			gestureApi.current.abandon()
		}
		const hide = () => {
			if (document.visibilityState === 'hidden' && g.current.pointers.size) gestureApi.current.abandon()
		}
		window.addEventListener('pointerdown', down, true)
		window.addEventListener('pointermove', move, true)
		window.addEventListener('pointerup', up, true)
		window.addEventListener('pointercancel', cancel, true)
		document.addEventListener('visibilitychange', hide)
		return () => {
			window.removeEventListener('pointerdown', down, true)
			window.removeEventListener('pointermove', move, true)
			window.removeEventListener('pointerup', up, true)
			window.removeEventListener('pointercancel', cancel, true)
			document.removeEventListener('visibilitychange', hide)
		}
	}, [])

	const onWheelRef = useRef<(e: WheelEvent) => void>(() => {})
	onWheelRef.current = (e: WheelEvent) => {
		handleConsoleWheel(e, {
			connected: state === 'connected',
			onZoom: (dy, p) => zoomAt(view.current.z * Math.exp(-dy / 200), p),
			onScroll: (buttons, p) => {
				const fb = toFb(p)
				if (fb) for (const b of buttons) wheel(fb, b)
			},
		})
	}
	useEffect(() => {
		const el = touchRef.current
		if (!el || deskUi) return
		return bindConsoleWheel(el, (e) => onWheelRef.current(e))
	}, [deskUi])

	// Ask for the whole screen, not just what changed. A VNC server sends only the parts of the screen
	// that change; when the remote screen's size changes (a monitor added or rescaled, a resolution
	// change) the new area stays black until something is drawn there, and on a still desktop that can
	// be never (half the picture black). The same after the phone was away and comes back. A full
	// update request is part of the protocol and cheap: one picture.
	useEffect(() => {
		if (state !== 'connected' || directGpu) return
		let last = ''
		const full = (force = false) => {
			const r = rfbRef.current as any
			const w = r?._fbWidth
			const h = r?._fbHeight
			if (!r?._sock || !w || !h) return
			const key = `${w}x${h}`
			if (!force && key === last) return
			const resized = last !== '' && key !== last
			last = key
			// The remote screen changed size: fit the new picture to this screen again (a phone kept
			// the old fit, which showed part of the picture and black beside it).
			if (resized || force) {
				r._updateScale?.()
				if (!deskUi) requestAnimationFrame(() => applyView(view.current))
			}
			try {
				;(RFB as any).messages.fbUpdateRequest(r._sock, false, 0, 0, w, h)
			} catch {
				/* the connection is closing */
			}
		}
		const first = window.setTimeout(() => full(true), 400)
		const watch = window.setInterval(() => full(false), 1000)
		const onVisible = () => document.visibilityState === 'visible' && full(true)
		document.addEventListener('visibilitychange', onVisible)
		return () => {
			window.clearTimeout(first)
			window.clearInterval(watch)
			document.removeEventListener('visibilitychange', onVisible)
		}
	}, [state, directGpu])

	// Touches on the screen keep the on-screen keyboard: the browser's own focus change on a tap is
	// cancelled, and if the keyboard still went away during a touch, the end of that touch (a user
	// gesture, so phones allow it) brings it back. Buttons and fields keep their normal behaviour.
	useEffect(() => {
		const root = rootRef.current
		if (!root) return
		const isControl = (t: EventTarget | null) => t instanceof Element && !!t.closest('button, a, input, textarea, select, [role="button"], [contenteditable="true"]')
		const start = (e: TouchEvent) => {
			touching.current = true
			touchLostKeyboard.current = false
			gestureApi.current.reconcile([...e.touches].map((t) => t.identifier))
			// preventDefault on the second finger's touchstart cancels the pinch on iOS.
			if (e.touches.length > 1) return
			if (keyboardStays.current && document.activeElement === input.current && !isControl(e.target)) e.preventDefault()
		}
		const end = (e: TouchEvent) => {
			if (e.touches.length) return
			touching.current = false
			if (keyboardStays.current && touchLostKeyboard.current && !isControl(e.target)) input.current?.focus({preventScroll: true})
			touchLostKeyboard.current = false
		}
		root.addEventListener('touchstart', start, {passive: false})
		root.addEventListener('touchend', end)
		root.addEventListener('touchcancel', end)
		return () => {
			root.removeEventListener('touchstart', start)
			root.removeEventListener('touchend', end)
			root.removeEventListener('touchcancel', end)
		}
	}, [directGpu, state])

	// The phone's Hide key closes the keyboard without blurring the field, so the highlight
	// follows the visual viewport. Option buttons ask to keep it closed.
	useEffect(() => {
		if (deskUi) return
		const vv = window.visualViewport
		const blurTyping = () => {
			const el = input.current
			if (el && document.activeElement === el) el.blur()
		}
		const hide = () => {
			keyboardSuppress.current = true
			keyboardWasOpen.current = false
			keyboardStays.current = false
			setKeyboardOpen(false)
			blurTyping()
			requestAnimationFrame(blurTyping)
		}
		let lastInset = 0
		const sync = () => {
			if (!vv) return
			const inset = phoneKeyboardInset(window.innerHeight, vv.height, vv.offsetTop)
			const open = phoneKeyboardVisible(inset)
			const fell = phoneKeyboardVisible(lastInset) && !open
			lastInset = inset
			if (fell) {
				hide()
				return
			}
			if (!open) {
				keyboardSuppress.current = false
				return
			}
			if (keyboardSuppress.current) return
			keyboardWasOpen.current = true
			setKeyboardOpen(true)
		}
		window.addEventListener('omarchy:hide-typing', hide)
		vv?.addEventListener('resize', sync)
		vv?.addEventListener('scroll', sync)
		return () => {
			window.removeEventListener('omarchy:hide-typing', hide)
			vv?.removeEventListener('resize', sync)
			vv?.removeEventListener('scroll', sync)
		}
	}, [deskUi])

	// ---- keyboard ----------------------------------------------------------------
	const tapKey = (keysym: number) => {
		const rfb = rfbRef.current
		if (!rfb) return
		const held = (Object.keys(mods) as (keyof typeof mods)[]).filter((m) => mods[m])
		for (const m of held) rfb.sendKey(KEY[m], null, true)
		rfb.sendKey(keysym, null, true)
		rfb.sendKey(keysym, null, false)
		for (const m of held.reverse()) rfb.sendKey(KEY[m], null, false)
		if (held.length) setMods({Ctrl: false, Alt: false, Shift: false, Super: false})
	}
	// Typed characters: modifiers the user toggled apply; otherwise Shift is added where needed.
	const typeChar = (ch: string) => {
		const rfb = rfbRef.current
		if (!rfb) return
		if (mods.Ctrl || mods.Alt || mods.Super) return tapKey(ch === '\n' ? KEY.Enter : keysymOfChar(ch.toLowerCase()))
		if (mods.Shift) {
			rfb.sendKey(KEY.Shift, null, true)
			sendChar(rfb, ch, true)
			rfb.sendKey(KEY.Shift, null, false)
			return setMods({Ctrl: false, Alt: false, Shift: false, Super: false})
		}
		sendChar(rfb, ch)
	}
	const sendTyped = (el: HTMLTextAreaElement) => {
		const value = el.value
		el.value = ''
		if (value.length > 1) typeText(value)
		else if (value) typeChar(value)
	}
	const onInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
		const native = e.nativeEvent
		const isComposing = native instanceof InputEvent && native.isComposing
		if (!shouldSendConsoleInput({type: 'input', isComposing})) return
		sendTyped(e.currentTarget)
	}
	const onCompositionEnd = (e: React.CompositionEvent<HTMLTextAreaElement>) => {
		if (!shouldSendConsoleInput({type: 'compositionend', isComposing: true})) return
		sendTyped(e.currentTarget)
	}
	// Paste: on HTTPS a tap reads the clipboard; anywhere, press and hold the key for iOS's own Paste.
	const pasteText = (text: string) => {
		const clean = text.replace(/\r\n?/g, '\n')
		if (!clean) return
		typeText(clean)
		toast(clean.length > 1 ? `Pasted ${clean.length} characters` : 'Pasted')
	}
	const tapPaste = async () => {
		haptic(6)
		try {
			if (navigator.clipboard?.readText && window.isSecureContext) return pasteText(await navigator.clipboard.readText())
		} catch {
			/* denied: fall through to the hint */
		}
		toast('Press and hold paste, then tap Paste')
	}
	const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		const special: Record<string, number> = {Backspace: KEY.Backspace, Enter: KEY.Enter, Tab: KEY.Tab, Escape: KEY.Escape, ArrowUp: KEY.Up, ArrowDown: KEY.Down, ArrowLeft: KEY.Left, ArrowRight: KEY.Right}
		if (special[e.key]) {
			e.preventDefault()
			tapKey(special[e.key])
		}
	}
	const toggleKeyboard = () => {
		haptic(8)
		const el = input.current
		if (!el) return
		const vv = window.visualViewport
		const shown = (vv ? phoneKeyboardVisible(phoneKeyboardInset(window.innerHeight, vv.height, vv.offsetTop)) : false) || keyboardOpen
		if (shown) {
			keyboardSuppress.current = true
			keyboardWasOpen.current = false
			keyboardStays.current = false
			setKeyboardOpen(false)
			el.blur()
			return
		}
		keyboardSuppress.current = false
		keyboardStays.current = true
		setKeyboardOpen(true)
		if (document.activeElement === el) el.blur()
		el.focus({preventScroll: true})
	}

	const keys: {label: string; sym?: number; mod?: keyof typeof mods}[] = [
		{label: 'esc', sym: KEY.Escape},
		{label: 'tab', sym: KEY.Tab},
		{label: 'ctrl', mod: 'Ctrl'},
		{label: 'alt', mod: 'Alt'},
		{label: 'shift', mod: 'Shift'},
		{label: 'super', mod: 'Super'},
		{label: '←', sym: KEY.Left},
		{label: '↑', sym: KEY.Up},
		{label: '↓', sym: KEY.Down},
		{label: '→', sym: KEY.Right},
		{label: '⏎', sym: KEY.Enter},
		{label: '⌫', sym: KEY.Backspace},
	]
	const live = state === 'connected'
	const limitNotice = desktopOperationNotice({capture: liveCapture, handoff: handoff === 'vnc'})

	if (directGpu) {
		return createPortal(
			<div
				ref={rootRef}
				className={`console${embedded ? ' embedded' : ''}${deskUi ? ' desk-ui' : ''}${fullscreen ? ' fs' : ''}${overSheet ? ' over-sheet' : ''}`}
				role="dialog"
				aria-modal={!embedded}
				aria-label={`${machine.name} direct GPU desktop`}
			>
				<HyprlandView
					key={attempt}
					mode={hyprTarget.mode}
					address={hyprTarget.address}
					fps={60}
					bitrate={10000}
					title={hyprTarget.title}
					windows={hyprWindows}
					onSelectTarget={(next) => setHyprTarget(next)}
					onFallbackVnc={() => switchRenderMode('vnc')}
					onStreamFailed={onStreamFailed}
					holdRetry={signedOut || state === 'superseded'}
					onClose={embedded ? undefined : back}
					barTitle={machine.name}
				/>
			</div>,
			portalRoot,
		)
	}

	return createPortal(
		<div
			ref={rootRef}
			className={`console${embedded ? ' embedded' : ''}${deskUi ? ' desk-ui' : ''}${fullscreen ? ' fs' : ''}${barShown ? ' bar-shown' : ''}${overSheet ? ' over-sheet' : ''}`}
			role="dialog"
			aria-modal={!embedded}
			aria-label={`${machine.name} desktop`}
>
			{fullscreen && !barShown && <div className="ct-hotzone" onMouseEnter={() => setBarShown(true)} aria-hidden="true" />}
			{deskUi ? (
				<header className="console-toolbar" onMouseLeave={() => fullscreen && !keysOpen && typing === null && setBarShown(false)}>
					<span className="ct-status">
						<i className={`dot ${live ? 'live' : state === 'connecting' ? '' : 'down'}`} />
						<b>{fullscreen ? machine.name : live ? 'Connected' : state === 'connecting' ? 'Connecting…' : state === 'lost' ? 'Reconnecting…' : state === 'superseded' ? 'Opened elsewhere' : 'Unavailable'}</b>
						{res && <span className="ct-res">{res.w} × {res.h}</span>}
					</span>
					<div className="ct-scale" role="radiogroup" aria-label="Display" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR, 'horizontal')}>
						<button role="radio" aria-checked={shownScale === 'fit'} tabIndex={rovingTabIndex(shownScale === 'fit', 0, true)} className={shownScale === 'fit' ? 'on' : ''} onClick={() => setScale('fit')} title="Scale the picture to fit the window">
							<Icon name="win-max" size={14} />
							Fit
						</button>
						<button role="radio" aria-checked={shownScale === 'actual'} tabIndex={rovingTabIndex(shownScale === 'actual', 1, true)} className={shownScale === 'actual' ? 'on' : ''} onClick={() => setScale('actual')} title="Show every pixel at 100%, with scrollbars">
							100%
						</button>
						<button
							role="radio"
							aria-checked={shownScale === 'remote'}
							tabIndex={rovingTabIndex(shownScale === 'remote', 2, true)}
							className={shownScale === 'remote' ? 'on' : ''}
							onClick={() => setScale('remote')}
							disabled={live && !canResize}
							title={canResize !== false || !live ? 'Change the machine’s resolution to match this window' : 'This machine doesn’t support changing its resolution remotely'}
						>
							Resize VM
						</button>
					</div>
					<span className="ct-spacer" />
					{canDirectGpu && (
						<button className="ct-btn" onClick={() => switchRenderMode('direct')} title="Render Hyprland directly with GPU WebCodecs instead of VNC">
							<Icon name="gpu" size={16} />
							Direct GPU
						</button>
					)}
					<div className="ct-menu-wrap">
						<button className={`ct-btn${keysOpen ? ' on' : ''}`} disabled={!live} onClick={() => setKeysOpen((o) => !o)} aria-haspopup="menu" aria-expanded={keysOpen}>
							<Icon name="keyboard" size={17} />
							Keys
							<Icon name="chevron-down" size={13} />
						</button>
						{keysOpen && (
							<>
								<button className="ct-scrim" aria-label="Close" onClick={() => setKeysOpen(false)} />
								<div ref={keysMenuRef} className="ct-menu" role="menu" aria-label="Keys" tabIndex={-1}>
									{machine.id === 'desktop' &&
										OMARCHY_COMBOS.map((k) => (
											<button
												key={k.label}
												role="menuitem"
												onClick={() => {
													setKeysOpen(false)
													combo(k.keys)
												}}
											>
												{k.label}
											</button>
										))}
									{machine.id === 'desktop' && <hr />}
									{KEY_COMBOS.map((k) => (
										<button
											key={k.label}
											role="menuitem"
											onClick={() => {
												setKeysOpen(false)
												if (k.keys === 'cad') rfbRef.current?.sendCtrlAltDel()
												else combo(k.keys)
												toast(`Sent ${k.label}`)
											}}
										>
											{k.label}
										</button>
									))}
									<hr />
									<span className="ct-menu-label">Super key on this computer</span>
									{(Object.keys(SUPER_LABEL) as SuperKey[]).map((k) => (
										<button key={k} role="menuitemradio" aria-checked={superKey === k} className={superKey === k ? 'on' : ''} onClick={() => (setKeysOpen(false), setSuperKey(k))}>
											{k === 'meta' ? SUPER_LABEL.meta : `${SUPER_LABEL[k]} works as Super`}
										</button>
									))}
								</div>
							</>
						)}
					</div>
					<button
						className={`ct-btn${superHeld ? ' on' : ''}`}
						disabled={!live}
						aria-pressed={superHeld}
						onClick={toggleSuperHeld}
						title={`Hold Super down on the machine until you click again (for when this computer keeps its Super key to itself). Or use ${superKey === 'meta' ? 'Right Alt as Super: Keys menu' : SUPER_LABEL[superKey]}.`}
					>
						Super
					</button>
					<button className="ct-btn" disabled={!live} onClick={() => setTyping('')} title="Type text into the machine (for when copy and paste between your computer and the machine isn’t available)">
						<Icon name="file-text" size={16} />
						Type text
					</button>
					<button className="ct-btn icon" disabled={!live} onClick={screenshot} title="Save a screenshot" aria-label="Save a screenshot">
						<Icon name="image" size={17} />
					</button>
					<button className="ct-btn icon" disabled={!live} onClick={clipShot} title="Save a screenshot to the clip book" aria-label="Save a screenshot to the clip book">
						<Icon name="clipboard" size={17} />
					</button>
					<button className="ct-btn icon" onClick={toggleFullscreen} title={fullscreen ? 'Exit full screen' : 'Full screen'} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}>
						<Icon name={fullscreen ? 'fullscreen-exit' : 'fullscreen'} size={17} />
					</button>
					{fullscreen && (
						<button className="ct-btn icon" onClick={() => document.exitFullscreen().catch(() => {})} title="Exit full screen" aria-label="Exit full screen (Esc)">
							<Icon name="close" size={16} />
						</button>
					)}
					{typing !== null && (
						<div className="ct-type" role="dialog" aria-label="Type text into the machine">
							<textarea
								autoFocus
								value={typing}
								onChange={(e) => setTyping(e.target.value)}
								placeholder="Paste or type text, then send it to the machine as keystrokes"
								spellCheck={false}
								onKeyDown={(e) => {
									if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && typing) {
										typeText(typing)
										setTyping(null)
									}
									if (e.key === 'Escape') setTyping(null)
								}}
							/>
							<div className="ct-type-actions">
								<span>Ctrl + Enter to send</span>
								<button className="btn" onClick={() => setTyping(null)}>
									Cancel
								</button>
								<button
									className="btn primary"
									disabled={!typing}
									onClick={() => {
										typeText(typing)
										setTyping(null)
										toast('Typed into the machine')
									}}
								>
									Send keystrokes
								</button>
							</div>
						</div>
					)}
				</header>
			) : (
			<header className="console-bar">
				<button className="round-btn" aria-label="Close desktop" tabIndex={-1} onPointerDown={(e) => e.preventDefault()} onClick={back}>
					<Icon name="back" size={20} />
					<i className={`dot ${live ? 'live' : state === 'connecting' ? '' : 'down'}`} />
				</button>
				<div className="console-title">
					<b>{machine.name}</b>
					<span>
						<i className={`dot ${live ? 'live' : state === 'connecting' ? '' : 'down'}`} />
						{live ? 'Connected' : state === 'connecting' ? 'Connecting…' : state === 'lost' ? 'Reconnecting…' : state === 'superseded' ? 'Opened elsewhere' : 'Unavailable'}
					</span>
				</div>
				<div className="console-bar-end">
					{canDirectGpu && (
						<button type="button" className="quiet-menu-btn" aria-label="Direct GPU" title="Direct GPU" tabIndex={-1} onPointerDown={(e) => e.preventDefault()} onClick={() => switchRenderMode('direct')}>
							<Icon name="gpu" size={20} />
						</button>
					)}
					<div className="mode-switch" role="radiogroup" aria-label="Input mode" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR, 'horizontal')} onPointerDownCapture={(e) => e.preventDefault()}>
						<span className={`mode-thumb${mode === 'mouse' ? ' mouse' : ''}`} />
						<button type="button" role="radio" aria-checked={mode === 'touch'} tabIndex={-1} aria-label="Touch mode: tap where you want to click" onClick={() => setMode('touch')}>
							<Icon name="finger" size={19} />
						</button>
						<button type="button" role="radio" aria-checked={mode === 'mouse'} tabIndex={-1} aria-label="Mouse mode: use the screen as a trackpad" onClick={() => setMode('mouse')}>
							<Icon name="mouse" size={19} />
						</button>
					</div>
				</div>
			</header>
			)}

			{live && <DesktopLimitBanner machineId={machine.id} notice={limitNotice} />}
			<div className="console-main">
			{phoneMonitors > 1 && (
				<div className="console-monitors" role="tablist" aria-label="Monitors">
					{Array.from({length: phoneMonitors}, (_, index) => {
						const n = index + 1
						return (
							<button type="button" key={n} role="tab" aria-selected={shownMonitor === n} className={shownMonitor === n ? 'on' : ''} onClick={() => setMonitor(n)}>
								{n}
							</button>
						)
					})}
				</div>
			)}
			<div ref={screenRef} className="console-screen">
				{holdFrame && (state === 'connecting' || state === 'lost') && <img className="console-hold" alt="" src={holdFrame} />}
				<div ref={stageRef} className="console-stage">
					<div ref={canvasHost} className="console-canvas" />
				</div>
				{/* Every touch lands here, above noVNC's canvas, so our gestures decide what the VM gets. */}
				{!deskUi && <div
					ref={touchRef}
					className="console-touch"
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={(e) => endPointer(e, false)}
					onPointerCancel={(e) => {
						if (e.pointerType === 'mouse') endPointer(e, true)
						else abandonTouchGesture()
					}}
					onContextMenu={(e) => e.preventDefault()}
				/>}
				<div ref={cursorRef} className={`console-cursor${mode === 'mouse' && !deskUi ? '' : ' hidden'}`} aria-hidden="true">
					<svg width="22" height="22" viewBox="0 0 24 24">
						<path d="M4 2.5v17.2l4.7-4.4 3 6.7 3.1-1.4-3-6.6 6.4-.4z" fill="#fff" stroke="#111" strokeWidth="1.4" strokeLinejoin="round" />
					</svg>
				</div>

				{live && !deskUi && (
					<div
						className="console-float right"
						onPointerDown={(e) => {
							e.stopPropagation()
							e.preventDefault()
						}}
					>
						<button type="button" tabIndex={-1} aria-label="Zoom out" onClick={() => zoomBy(1 / 1.5)} disabled={zoomLabel <= 100}>
							<Icon name="zoom-out" size={18} />
						</button>
						<button type="button" className="pct" tabIndex={-1} aria-label="Fit to screen" onClick={fit}>
							{zoomLabel}%
						</button>
						<button type="button" tabIndex={-1} aria-label="Zoom in" onClick={() => zoomBy(1.5)} disabled={zoomLabel >= MAX_ZOOM * 100}>
							<Icon name="zoom-in" size={18} />
						</button>
						<button type="button" tabIndex={-1} aria-label="Fill the screen" title="Fill the screen" onClick={fill}>
							<Icon name="fullscreen" size={18} />
						</button>
					</div>
				)}
				{!live && (
					<div className={`console-overlay${holdFrame && (state === 'connecting' || state === 'lost') ? ' hold' : ''}`}>
						{state === 'connecting' || state === 'lost' ? (
							holdFrame ? (
								<span className="console-switch-chip">{handoff ? 'Opening the picture another way' : 'Reconnecting…'}</span>
							) : (
								<span className="spinner" style={{width: 28, height: 28}} />
							)
						) : (
							signedOut ? (
								<DesktopSignIn onDone={retryDesktop} />
							) : (
							<>
								<Icon name={state === 'superseded' ? 'machine' : 'alert'} size={34} />
								<b>{state === 'superseded' ? 'This desktop was opened somewhere else' : 'Desktop unavailable'}</b>
								{state === 'error' && <span>{message}</span>}
								<button
									className="btn primary small"
									onClick={retryDesktop}
								>
									{state === 'superseded' ? 'Use it here' : 'Try again'}
								</button>
							</>
							)
						)}
					</div>
				)}
			</div>

			{!deskUi && <div className="console-dock">
				<button type="button" className={`kbd-btn${keyboardOpen ? ' on' : ''}`} aria-label={keyboardOpen ? 'Hide keyboard' : 'Show keyboard'} aria-pressed={keyboardOpen} disabled={!live} tabIndex={-1} onPointerDown={(e) => e.preventDefault()} onClick={toggleKeyboard}>
					<Icon name={keyboardOpen ? 'keyboard-hide' : 'keyboard'} size={22} />
				</button>
				<div className="console-keys">
					<label className={`paste-key${live ? '' : ' off'}`} title="Paste: press and hold, then tap Paste">
						paste
						{/* A real (invisible) text field over the key, so press-and-hold shows iOS's Paste bubble. */}
						<textarea
							className="paste-catch"
							aria-label="Paste into the machine: press and hold, then choose Paste"
							inputMode="none"
							rows={1}
							disabled={!live}
							onPaste={(e) => {
								e.preventDefault()
								pasteText(e.clipboardData.getData('text'))
								e.currentTarget.blur()
							}}
							onInput={(e) => {
								const el = e.currentTarget
								pasteText(el.value)
								el.value = ''
								el.blur()
							}}
							onClick={() => void tapPaste()}
						/>
					</label>
					{keys.map((k) => (
						<button
							key={k.label}
							className={k.mod && mods[k.mod] ? 'on' : ''}
							aria-pressed={k.mod ? mods[k.mod] : undefined}
							disabled={!live}
							tabIndex={-1}
							onPointerDown={(e) => e.preventDefault()}
							onClick={() => {
								haptic(5)
								if (k.mod === 'Super') {
									// Tap: Super with the next key (Super + Enter…). Quick double tap: Super on its own.
									const now = Date.now()
									if (now - lastSuperTap.current < 400) {
										lastSuperTap.current = 0
										setMods((m) => ({...m, Super: false}))
										combo([KEY.Super])
										return
									}
									lastSuperTap.current = now
								}
								if (k.mod) setMods((m) => ({...m, [k.mod!]: !m[k.mod!]}))
								else tapKey(k.sym!)
							}}
						>
							{k.label}
						</button>
					))}
					<button
						className="wide"
						disabled={!live}
						tabIndex={-1}
						onPointerDown={(e) => e.preventDefault()}
						onClick={() => {
							haptic(12)
							rfbRef.current?.sendCtrlAltDel()
						}}
					>
						ctrl alt del
					</button>
				</div>
			</div>}
			</div>
			{!deskUi && <textarea
				ref={input}
				className="console-input"
				aria-label="Type into the machine"
				autoCapitalize="off"
				autoCorrect="off"
				autoComplete="off"
				spellCheck={false}
				onInput={onInput}
				onCompositionEnd={onCompositionEnd}
				onKeyDown={onKeyDown}
				onFocus={() => {
					if (keyboardSuppress.current) return
					setKeyboardOpen(true)
				}}
				onBlur={() => {
					if (touching.current && keyboardStays.current) touchLostKeyboard.current = true
					setKeyboardOpen(false)
				}}
			/>}
		</div>,
		portalRoot,
	)
}

// The Omarchy desktop is at its sign-in screen (or locked out after wrong passwords): sign the
// owner in from here, once, after confirming their My Own Data Center password.
function DesktopSignIn({onDone}: {onDone: () => void}) {
	const [password, setPassword] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const submit = async (e: React.FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			await mutate('system.desktopSignIn', {password})
			setPassword('')
			onDone()
		} catch (err) {
			setError((err as Error).message)
		} finally {
			setBusy(false)
		}
	}
	return (
		<form className="desk-signin" onSubmit={submit}>
			<Icon name="key" size={34} />
			<b>The desktop is signed out</b>
			<span>
				The Omarchy desktop is at its sign-in screen, so there’s nothing to show yet. Sign it in from here: this also clears a lockout after too many wrong passwords.
			</span>
			<input type="password" autoComplete="current-password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Your password" />
			{error && <span className="desk-signin-error" role="alert">{error}</span>}
			<button className="btn primary small" disabled={busy || !password}>
				{busy ? <><span className="spinner" /><span className="sr-only">Sign in to the desktop</span></> : 'Sign in to the desktop'}
			</button>
		</form>
	)
}
