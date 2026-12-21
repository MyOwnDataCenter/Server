// Full-screen terminal: a shell on the server, or inside one app's container.
// omarchyd streams a PTY over a WebSocket (bridged by the Touch server). The terminal fills its
// window: when the window (or the phone's keyboard) changes its size, the shell is resized to
// match, so programs reflow and full-screen ones redraw, the way a native terminal does.
import {useContext, useEffect, useRef, useState, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {Terminal as XTerm} from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'

import {clipText} from './clips'
import {isClipTarget, markClipTarget, unmarkClipTarget} from './clipPasteTarget'
import {phoneKeyboardInset, phoneKeyboardVisible} from './consoleHelpers'
import {BootstrapContext} from './data'
import {Icon} from './icons'
import {overlayBackUsesHistory, popstateClosesOverlay, pushOverlayHistory} from './overlayHistory'
import {SCREEN_RETRY_MS, bindScreenWake, screenIntervalRetry, screenShouldRetry, screenSocketDown, screenWakeDue} from './screenWake'
import {sessionEndedActions, terminalCloseOutcome, terminalStatusLabel} from './terminalClose'
import {attachTerminalAutocorrect, forwardTerminalInput, ignoreOpeningFocus, terminalAutocorrectAttribute, terminalLineChange} from './terminalInput'
import {isTerminalReply, osc52Action, osc52Reply, pasteInto, selectableLines, terminalClipTarget, terminalLocalCopyUsesBrowser, terminalPasteDecision, terminalPasteText} from './terminalPaste'
import type {SessionClip} from './terminalPaste'
import {cellOf, noteMouseEncoding, noteTerminalReset, stepsFromCarry, swipeKind, wheelReports, type WheelEncoding} from './termScroll'
import {SEQ, applyTerminalModifiers} from './terminalKeys'
import {AppIcon, haptic, useConfirm, usePortalRoot, useScreenLock, useToast} from './ui'

// closed: the shell ended. lost: the connection dropped (the shell is still running on the server).
type State = 'connecting' | 'connected' | 'closed' | 'lost' | 'error'
const BASE_FONT = 13

// Keep a fixed-position screen inside the area the phone keyboard leaves visible.
export function useVisualViewport(ref: React.RefObject<HTMLElement>, enabled = true) {
	useEffect(() => {
		const vv = window.visualViewport
		const el = ref.current
		if (!vv || !el || !enabled) return
		const apply = () => {
			el.style.top = `${vv.offsetTop}px`
			el.style.height = `${vv.height}px`
			el.style.bottom = 'auto'
			// The on-screen keyboard is up: drop the home-indicator padding under the key row.
			el.classList.toggle('kbd-open', phoneKeyboardVisible(phoneKeyboardInset(window.innerHeight, vv.height, vv.offsetTop)))
			el.dispatchEvent(new Event('viewportchange'))
		}
		apply()
		vv.addEventListener('resize', apply)
		vv.addEventListener('scroll', apply)
		return () => {
			vv.removeEventListener('resize', apply)
			vv.removeEventListener('scroll', apply)
		}
	}, [ref, enabled])
}

function cssVar(name: string, fallback: string) {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

export function TerminalScreen({
	app,
	agent,
	container,
	overSheet = false,
	onClose,
	embedded,
	inline,
	input,
	machine,
	session,
	tabs,
	onCloseTab,
}: {
	app?: {id: string; name?: string; icon?: string}
	// A computer in the local swarm (through its connector), instead of this server.
	agent?: {id: string; name: string}
	// A container console. agentId is the joined computer that hosts it; without one, it is this server.
	container?: {name: string; mode?: 'console' | 'shell'; agentId?: string}
	// Opened from a sheet (a container's page): sit above the sheet instead of behind it.
	overSheet?: boolean
	onClose: () => void
	embedded?: boolean
	/** Draw inside the open row. No full-screen portal, history entry, or screen lock. */
	inline?: boolean
	input?: string
	/** The computer this shell is on. Defaults to this server, or the swarm computer when `agent` is set. */
	machine?: string
	/** Which of your shells (a terminal tab); the first tab leaves it out. Changing it switches shells. */
	session?: string
	/** The tab bar, drawn under the header. */
	tabs?: ReactNode
	/** Close this tab after the shell has ended. Omitted when it is the only tab. */
	onCloseTab?: () => void
}) {
	const boot = useContext(BootstrapContext)
	const serverName = boot?.server?.device || 'This server'
	const machineName = machine ?? agent?.name ?? container?.name ?? serverName
	const portalRoot = usePortalRoot()
	const root = useRef<HTMLDivElement>(null)
	const host = useRef<HTMLDivElement>(null)
	const termRef = useRef<XTerm>()
	const wsRef = useRef<WebSocket>()
	// This window's own size in characters (what it asks the shell for); ready once measured.
	const size = useRef({cols: 80, rows: 24, ready: false})
	const [state, setState] = useState<State>('connecting')
	const [message, setMessage] = useState('')
	const [attempt, setAttempt] = useState(0)
	const [ctrl, setCtrl] = useState(false)
	const [alt, setAlt] = useState(false)
	const [kbd, setKbd] = useState(false)
	// The phone's Hide key closes the keyboard without blurring xterm's field.
	const kbdSuppress = useRef(false)
	const [pasteBox, setPasteBox] = useState(false)
	// Long-press on a phone: Paste and Select text, where the finger was.
	const [pressPaste, setPressPaste] = useState<{x: number; y: number} | null>(null)
	// Select text (phones): the terminal's text as ordinary page text, so the phone's own selection
	// handles, Copy and Select All work as on any web page. `at` is the line that was pressed.
	const [selecting, setSelecting] = useState<{lines: string[]; at: number} | null>(null)
	const selectAt = useRef<HTMLDivElement>(null)
	const pasteRef = useRef<() => void>(() => {})
	// MODC's clipboard: tmux's paste buffer. This computer's clipboard is the browser's, and the two stay separate.
	const sessionClip = useRef<SessionClip>(null)
	const [pasteText, setPasteText] = useState('')
	const pasteField = useRef<HTMLTextAreaElement>(null)
	const pasteCaret = useRef<number | null>(null)
	useEffect(() => {
		const el = pasteField.current
		const caret = pasteCaret.current
		if (!el || caret == null) return
		pasteCaret.current = null
		el.selectionStart = el.selectionEnd = caret
	}, [pasteText])
	const mods = useRef({ctrl: false, alt: false})
	// Your shell keeps running when you close this; reopening resumes it. `fresh` asks for a new one.
	const [resumed, setResumed] = useState(false)
	const fresh = useRef(false)
	const confirm = useConfirm()
	// A command to have ready at the prompt (typed, never run: you press Enter). Only once.
	const pending = useRef(input)
	// When this screen appeared. The tap that opened it is still in progress then.
	const openedAt = useRef(performance.now())
	// On-screen arrows move the shell without rewriting the hidden field. Spelling waits for the next line.
	const phoneLine = useRef<{moved: (seq?: string) => boolean; done: () => void; typed: (text: string) => void}>({moved: () => false, done: () => {}, typed: () => {}})
	mods.current = {ctrl, alt}
	const toast = useToast()
	useVisualViewport(root, !embedded && !inline)
	useEffect(() => {
		const vv = window.visualViewport
		const blurTyping = () => {
			const ta = termRef.current?.textarea
			if (ta && document.activeElement === ta) ta.blur()
		}
		const hide = () => {
			kbdSuppress.current = true
			setKbd(false)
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
				kbdSuppress.current = false
				return
			}
			if (kbdSuppress.current) return
			setKbd(true)
		}
		vv?.addEventListener('resize', sync)
		vv?.addEventListener('scroll', sync)
		sync()
		return () => {
			vv?.removeEventListener('resize', sync)
			vv?.removeEventListener('scroll', sync)
		}
	}, [])
	useScreenLock(root, true, !embedded && !inline)
	// Phone layout only. An embedded desktop window, or a row on the Terminals page, must not push its own history entry.
	const onCloseRef = useRef(onClose)
	onCloseRef.current = onClose
	const overlayClosed = useRef(false)
	useEffect(() => {
		if (embedded || inline) return
		overlayClosed.current = false
		const id = 'terminal'
		pushOverlayHistory(id)
		const onPop = (e: PopStateEvent) => {
			if (!popstateClosesOverlay(e.state, id)) return
			overlayClosed.current = true
			onCloseRef.current()
		}
		window.addEventListener('popstate', onPop)
		return () => window.removeEventListener('popstate', onPop)
	}, [embedded, inline])
	const back = () => {
		if (embedded || inline) {
			onClose()
			return
		}
		haptic(6)
		if (overlayBackUsesHistory(overlayClosed.current, history.state, 'terminal')) history.back()
		else onClose()
	}

	useEffect(() => {
		const el = host.current
		if (!el) return
		let disposed = false
		const term = new XTerm({
			fontFamily: "'JetBrains Mono', ui-monospace, Menlo, monospace",
			fontSize: BASE_FONT,
			lineHeight: 1.15,
			cursorBlink: true,
			scrollback: 5000,
			allowProposedApi: false,
			macOptionIsMeta: false,
			theme: {
				background: '#0b0b0e',
				foreground: '#e6e6ea',
				cursor: cssVar('--accent-text', '#fb923c'),
				cursorAccent: '#0b0b0e',
				selectionBackground: 'rgba(255,255,255,.25)',
				black: '#1c1c22', red: '#f87171', green: '#4ade80', yellow: '#facc15', blue: '#60a5fa', magenta: '#c084fc', cyan: '#2dd4bf', white: '#d4d4d8',
				brightBlack: '#52525b', brightRed: '#fca5a5', brightGreen: '#86efac', brightYellow: '#fde047', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#5eead4', brightWhite: '#ffffff',
			},
		})
		termRef.current = term
		term.open(el)

		// Right-click, as in most terminals: with text selected it copies it to this computer;
		// otherwise it pastes from this computer. Reading the clipboard needs https://; on http://
		// the browser's own menu opens instead, and its Paste works (the terminal puts its input
		// under the pointer for that). MODC's clipboard is separate: Ctrl+Shift+C / Ctrl+Shift+V.
		// A copy that arrived from tmux. It stays off this computer's pasteboard.
		// Reading the buffer (another tab, or this one opening) only remembers it. The server keeps the Clip book.
		const rememberClip = (text: string) => {
			sessionClip.current = text ? {text} : null
		}
		// Put the selection on MODC's clipboard (the tmux buffer every terminal tab shares).
		const copyModc = (text: string) => {
			sessionClip.current = {text}
			const ws = wsRef.current
			if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(JSON.stringify({type: 'clipboard-set', text})))
			toast('Copied to MODC')
		}
		// Ask tmux for the buffer now, so a copy made in another tab is the one that lands.
		let awaitingModcPaste = false
		// Ctrl+Shift+V is also a browser paste. Drop that paste from this computer for a moment.
		let suppressLocalPaste = false
		let suppressTimer = 0
		const pasteModc = () => {
			suppressLocalPaste = true
			window.clearTimeout(suppressTimer)
			suppressTimer = window.setTimeout(() => {
				suppressLocalPaste = false
			}, 150)
			const ws = wsRef.current
			if (!ws || ws.readyState !== WebSocket.OPEN) {
				const text = terminalPasteText(null, sessionClip.current, 'modc')
				if (text) term.paste(text)
				else toast('MODC clipboard is empty', true)
				return
			}
			awaitingModcPaste = true
			ws.send(new TextEncoder().encode(JSON.stringify({type: 'clipboard-get'})))
		}
		// Set before the clipboard handler: a resumed screen replays old copies, which are not the buffer now.
		let replaying = 0
		// A program in the shell copies with OSC 52. tmux stores that in its paste buffer, so a copy
		// from inside the shell (Grok's copy command, for example) always addresses MODC's clipboard.
		// That key never reaches the browser, so ⌘C and Ctrl+Shift+C cannot steer it.
		// The program’s mouse request. SGR cells (`1006`) are the reports a swipe can write.
		// Pixel mode (`1016`) uses another scale, so a swipe leaves it alone.
		// A full reset (`ESC c`) clears those modes without `1006l`. A soft reset leaves them.
		let wheelEncoding: WheelEncoding = 'none'
		const onDecset = (flag: 'h' | 'l') => (params: (number | number[])[]) => {
			wheelEncoding = noteMouseEncoding(wheelEncoding, flag, params)
			return false
		}
		const clearWheel = () => {
			wheelEncoding = noteTerminalReset()
			return false
		}
		const mouseOn = term.parser.registerCsiHandler({prefix: '?', final: 'h'}, onDecset('h'))
		const mouseOff = term.parser.registerCsiHandler({prefix: '?', final: 'l'}, onDecset('l'))
		const onReset = term.parser.registerEscHandler({final: 'c'}, clearWheel)
		const oscDispose = term.parser.registerOscHandler(52, (data) => {
			const action = osc52Action(data)
			if (!action) return false
			if (action.type === 'query') {
				if (replaying > 0) return true
				const ws = wsRef.current
				if (ws?.readyState === WebSocket.OPEN) ws.send(osc52Reply(sessionClip.current?.text ?? ''))
				return true
			}
			if (replaying > 0) return true
			rememberClip(action.text)
			return true
		})
		const onContextMenu = (e: MouseEvent) => {
			// A long-press on a phone keeps its own behaviour.
			if ((e as PointerEvent).pointerType === 'touch' || !matchMedia('(any-pointer: fine)').matches) return
			const selected = term.getSelection()
			if (selected) {
				e.preventDefault()
				// Fires `copy`. The terminal writes the selection to this computer's clipboard, on http:// too.
				document.execCommand('copy')
				term.focus()
				return
			}
			// Paste from this computer, where the browser allows reading the clipboard (https://).
			// On http:// that read is refused, so the browser's own menu opens with Paste.
			if (!window.isSecureContext || !navigator.clipboard?.readText) return
			e.preventDefault()
			navigator.clipboard.readText().then(
				(text) => {
					const chosen = terminalPasteText(text, null, 'local')
					if (chosen) term.paste(chosen)
					term.focus()
				},
				() => pasteRef.current(),
			)
		}
		el.addEventListener('contextmenu', onContextMenu)
		// Take a clipboard paste once. Otherwise the browser also drops it into xterm's hidden
		// field and keeps sending the last character. This event is this computer's clipboard
		// (⌘V / Ctrl+V). MODC's buffer is requested on its own, with Ctrl+Shift held.
		const onPaste = (e: ClipboardEvent) => {
			if (suppressLocalPaste) {
				suppressLocalPaste = false
				e.preventDefault()
				e.stopPropagation()
				return
			}
			const decision = terminalPasteDecision(e.clipboardData ? e.clipboardData.getData('text/plain') : null)
			if (!decision.prevent) return
			e.preventDefault()
			e.stopPropagation()
			if (decision.text) term.paste(decision.text)
		}
		el.addEventListener('paste', onPaste, true)
		// ⌘C / ⌘V and Ctrl+V use this computer's clipboard. Ctrl+Shift+C / Ctrl+Shift+V use MODC's,
		// the tmux buffer shared by every terminal tab. Cmd+Shift+C stays with the browser: Chrome
		// opens the developer console on that chord. Ctrl+C still interrupts when nothing is selected.
		// Returning false lets the browser fire paste for this computer's clipboard.
		term.attachCustomKeyEventHandler((e) => {
			if (e.type !== 'keydown' || !matchMedia('(any-pointer: fine)').matches) return true
			const target = terminalClipTarget(e)
			// Cmd+Shift+C/V is the browser's. Returning true would let the terminal eat the key.
			if (!target) return e.metaKey && e.shiftKey ? false : true
			const k = e.key.toLowerCase()
			if (k === 'v') {
				if (target === 'modc') {
					e.preventDefault()
					pasteModc()
				}
				return false
			}
			// Plain Ctrl+C with no selection stops the program. ⌘C and a selection copy locally.
			if (target === 'local' && e.ctrlKey && !e.metaKey && !term.hasSelection()) return true
			const selected = term.getSelection()
			// Ctrl+Shift+C is MODC's even when nothing is selected, so the browser does not take the chord.
			if (!selected) {
				if (target === 'modc') e.preventDefault()
				return false
			}
			// ⌘C: do not cancel the key. The browser fires `copy` afterwards, and the terminal puts
			// the selection on this computer's clipboard. Cancelling it left that clipboard unchanged.
			if (target === 'local' && terminalLocalCopyUsesBrowser(e)) return false
			e.preventDefault()
			if (target === 'modc') {
				copyModc(selected)
				term.clearSelection()
			} else document.execCommand('copy')
			return false
		})
		const onClip = (e: ClipboardEvent) => {
			const selected = term.getSelection()
			const target = e.target
			if (!selected || !(target instanceof Node) || !el.contains(target)) return
			if (e.type === 'copy') {
				toast('Copied')
				term.clearSelection()
			}
			clipText(selected, 'terminal', e.type === 'cut').catch((err: Error) => toast(err.message, true))
		}
		document.addEventListener('copy', onClip)
		document.addEventListener('cut', onClip)

		// -- Size: fill the window at the normal text size --------------------------------------
		// A character cell at the normal text size (measured at whatever size is showing now).
		const cell = () => {
			const dims = (term as any)._core?._renderService?.dimensions?.css?.cell
			const font = term.options.fontSize ?? BASE_FONT
			const k = BASE_FONT / font
			return {w: (dims?.width || font * 0.6) * k, h: (dims?.height || font * 1.15 * 1.2) * k}
		}
		// The room the text has: the window, less padding and (on a computer) the scrollbar.
		const room = () => {
			const cs = getComputedStyle(el)
			const vp = el.querySelector<HTMLElement>('.xterm-viewport')
			const bar = vp ? vp.offsetWidth - vp.clientWidth : 0
			return {
				w: el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - bar,
				h: el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
			}
		}
		// How many columns and rows fit this window.
		const fitSize = () => {
			const {w, h} = room()
			const c = cell()
			return {cols: Math.max(20, Math.min(500, Math.floor(w / c.w))), rows: Math.max(4, Math.min(300, Math.floor(h / c.h)))}
		}
		// Draw the terminal at the shell's size. At this window's own size that's the normal text
		// size; if another device viewing the same shell set its size, scale the text to fit here.
		const show = (cols: number, rows: number) => {
			const buf = term.buffer.active
			const atBottom = buf.viewportY >= buf.baseY
			if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows)
			const mine = size.current
			let font = BASE_FONT
			if (cols !== mine.cols || rows !== mine.rows) {
				const {w, h} = room()
				const c = cell()
				font = Math.max(7, Math.min(BASE_FONT * 1.5, BASE_FONT * Math.min(w / (cols * c.w), h / (rows * c.h))))
			}
			// Round down to a half point, so the scaled text always fits inside the window.
			if (Math.abs(font - (term.options.fontSize ?? BASE_FONT)) > 0.2) term.options.fontSize = Math.floor(font * 2) / 2
			// Reading back through history stays put; at the bottom it stays at the bottom.
			if (atBottom) term.scrollToBottom()
		}
		// Tell the shell this window's size (a binary frame; what's typed is text). A window being
		// dragged changes size many times: send the last one.
		let sizeTimer = 0
		const sendSize = (now = false) => {
			window.clearTimeout(sizeTimer)
			const go = () => {
				const ws = wsRef.current
				if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(JSON.stringify({type: 'resize', cols: size.current.cols, rows: size.current.rows})))
			}
			if (now) go()
			else sizeTimer = window.setTimeout(go, 90)
		}
		// The window changed size (or the phone's keyboard came or went): fit it, and resize the shell.
		const refit = () => {
			if (!size.current.ready || !el.clientWidth || !el.clientHeight) return // hidden (another workspace)
			const next = fitSize()
			const changed = next.cols !== size.current.cols || next.rows !== size.current.rows
			size.current = {...size.current, ...next}
			if (changed || next.cols !== term.cols || next.rows !== term.rows) {
				show(next.cols, next.rows)
				if (changed || wsRef.current?.readyState === WebSocket.OPEN) sendSize()
			}
		}

		let replayNext = false
		const send = (data: string) => {
			const ws = wsRef.current
			if (ws?.readyState === WebSocket.OPEN) ws.send(data)
		}
		// Keys and a phone's spelling correction both come through here, so a correction is held to
		// the same rules as typing: not during the opening tap, and only after this window's size.
		const typeIntoShell = (data: string, keys = true) => {
			if (!forwardTerminalInput(data, focusReportFromUser)) return ''
			// The terminal's own answers to questions found in a replayed screen (what kind of terminal,
			// its colours, where the cursor is) would reach the shell as stray text: the extra
			// characters that appeared when a terminal was opened again.
			if (replaying > 0 && isTerminalReply(data)) return ''
			if (data === '\x1b[I' || data === '\x1b[O') focusReportFromUser = false
			// Drop the composition the opening tap just dumped. The on-screen keys send on their own.
			if (ignoreOpeningFocus(coarsePointer(), performance.now() - openedAt.current)) return ''
			// Typing here after another device resized this shell: take it back to this window's size.
			// (Sent now, ahead of what's typed: the server holds the typing until the shell has resized.)
			if (term.cols !== size.current.cols || term.rows !== size.current.rows) {
				show(size.current.cols, size.current.rows)
				sendSize(true)
			}
			// A spelling correction is text already chosen on the phone. A latched Ctrl or Alt
			// belongs to the next key, not to a one-character delete or a one-letter insert.
			if (!keys) {
				send(data)
				return data
			}
			const m = mods.current
			const res = applyTerminalModifiers(data, m, {appCursor: term.modes.applicationCursorKeysMode, applyAppCursor: false})
			mods.current = {ctrl: res.ctrl, alt: res.alt}
			if (res.ctrl !== m.ctrl) setCtrl(res.ctrl)
			if (res.alt !== m.alt) setAlt(res.alt)
			// A latched Ctrl turns the next letter into a control key. Ctrl-I is Tab,
			// and Tab can change the shell line, so spelling waits for the next line.
			// Ctrl-M and Ctrl-C end the shell line, but xterm still holds the letter,
			// so spelling waits instead of starting again on that stale field.
			// Alt with that letter still leaves the letter in the field.
			const change = terminalLineChange(res.data)
			if (change === 'moved') phoneLine.current.moved(res.data)
			else if (change === 'done') {
				if (data === '\r' || data === '\n' || data === SEQ.ctrlC || data === '\x1b\x03') phoneLine.current.done()
				else phoneLine.current.moved()
			}
			send(res.data)
			return res.data
		}
		term.onData((data) => typeIntoShell(data))
		const ta = term.textarea
		ta?.setAttribute('autocomplete', 'off')
		ta?.setAttribute('autocapitalize', 'off')
		ta?.setAttribute('spellcheck', 'false')
		const coarsePointer = () => matchMedia('(pointer: coarse)').matches
		// Phones offer spelling suggestions. Computers keep the field from rewriting a command.
		ta?.setAttribute('autocorrect', terminalAutocorrectAttribute(coarsePointer()))
		const sendCorrection = (data: string) => typeIntoShell(data, false)
		const sendKey = (data: string) => typeIntoShell(data)
		const autocorrect = ta ? attachTerminalAutocorrect(ta, el, {coarse: coarsePointer, send: sendCorrection, sendKey, appCursor: () => term.modes.applicationCursorKeysMode}) : null
		phoneLine.current = {moved: (seq) => autocorrect?.moved(seq) ?? false, done: () => autocorrect?.done(), typed: (text) => autocorrect?.typed(text)}
		// Set in the capture phase, before xterm turns the focus or blur into a report.
		// A report that arrives without this flag was produced by replaying the session.
		let focusReportFromUser = false
		const markFocusReport = () => {
			if (ignoreOpeningFocus(coarsePointer(), performance.now() - openedAt.current)) return
			focusReportFromUser = true
			// xterm emits the report synchronously, before this microtask. If focus reporting
			// is off, nothing is emitted and the flag must not stay set for the replay.
			queueMicrotask(() => {
				focusReportFromUser = false
			})
		}
		ta?.addEventListener('focus', markFocusReport, true)
		ta?.addEventListener('blur', markFocusReport, true)
		// (Typing scrolls to the prompt by itself; tapping in to type doesn't throw away your place.)
		// The tap that opened this screen focuses the phone's stretched field and dumps a composition.
		const onFocus = () => {
			if (ignoreOpeningFocus(coarsePointer(), performance.now() - openedAt.current)) {
				if (ta) ta.value = ''
				term.blur()
				return
			}
			if (kbdSuppress.current) return
			setKbd(true)
		}
		const onBlur = () => setKbd(false)
		ta?.addEventListener('focus', onFocus)
		ta?.addEventListener('blur', onBlur)

		const connect = async () => {
			setState('connecting')
			const check = await fetch('/api/console/check?target=terminal', {credentials: 'same-origin', headers: {'x-omarchy-server': '1'}}).catch(() => null)
			if (disposed) return
			if (!check?.ok) {
				const body = await check?.json().catch(() => null)
				setMessage(body?.error?.message ?? 'Can’t reach your server right now.')
				setState('error')
				return
			}
			term.options.fontSize = BASE_FONT
			await new Promise((r) => requestAnimationFrame(() => r(null)))
			if (disposed) return
			const s = {...fitSize(), ready: true}
			size.current = s
			term.resize(s.cols, s.rows)
			term.reset()
			const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
			const qs = new URLSearchParams({...(app ? {appId: app.id} : {}), ...(agent ? {agentId: agent.id} : {}), ...(container ? {containerId: container.name, containerMode: container.mode ?? 'shell', ...(!agent && container.agentId ? {agentId: container.agentId} : {})} : {}), cols: String(s.cols), rows: String(s.rows), ...(session ? {session} : {}), ...(fresh.current ? {fresh: '1'} : {})})
			fresh.current = false
			const ws = new WebSocket(`${scheme}//${location.host}/api/terminal?${qs}`)
			ws.binaryType = 'arraybuffer'
			wsRef.current = ws
			let opened = false
			ws.onopen = () => {
				opened = true
				setState('connected')
				haptic(8)
				if (pending.current) {
					const text = pending.current
					pending.current = undefined
					setTimeout(() => ws.readyState === WebSocket.OPEN && ws.send(text), 400)
				}
				// A hardware keyboard can type immediately. A phone waits: focusing now would
				// catch the tap that opened this screen and insert whatever the keyboard was composing.
				if (!coarsePointer()) {
					if (ta) ta.value = ''
					term.focus()
				}
			}
			ws.onmessage = (e) => {
				if (typeof e.data !== 'string') {
					const bytes = new Uint8Array(e.data)
					if (!replayNext) return term.write(bytes)
					replayNext = false
					replaying++
					return term.write(bytes, () => {
						// Answers are emitted while parsing; give a late one a moment too.
						setTimeout(() => (replaying = Math.max(0, replaying - 1)), 250)
					})
				}
				// Text frames are about the session: resumed (what was on screen follows, drawn at the
				// size it was), and the size it's now at. Resize in order with the output around it.
				let m: {type?: string; resumed?: boolean; cols?: number; rows?: number; text?: string; reply?: boolean; ok?: boolean}
				try {
					m = JSON.parse(e.data)
				} catch {
					return
				}
				if (m.type === 'session') {
					setResumed(!!m.resumed)
					replayNext = !!m.resumed
				}
				if (m.type === 'clipboard') {
					if (m.ok === false) toast('Couldn’t copy to MODC', true)
					else if (typeof m.text === 'string') {
						rememberClip(m.text)
						if (m.reply && awaitingModcPaste) {
							awaitingModcPaste = false
							if (m.text) term.paste(m.text)
							else toast('MODC clipboard is empty', true)
							term.focus()
						}
					}
				}
				if ((m.type === 'session' || m.type === 'size') && m.cols && m.rows) {
					// In order with the output around it: a resumed screen replays at the size it was
					// drawn, then the shell takes this window's size.
					const {cols, rows} = m
					term.write('', () => show(cols, rows))
				}
			}
			ws.onclose = (e) => {
				if (disposed || wsRef.current !== ws) return
				const out = terminalCloseOutcome({opened, shellEnded: e.code === 1000 && e.reason === 'Shell ended', onComputer: !!(agent || container?.agentId), reason: e.reason, code: e.code})
				setState(out.state)
				setMessage(out.message)
			}
		}
		connect()

		// Fill the window, now and whenever it changes size. (Phones: the keyboard shrinks the
		// window, so the shell gets fewer rows and the prompt stays in view above it.)
		let raf = 0
		const onResize = () => {
			cancelAnimationFrame(raf)
			raf = requestAnimationFrame(() => {
				refit()
				el.style.setProperty('--term-frame', `${el.clientHeight}px`)
			})
		}
		const ro = new ResizeObserver(onResize)
		ro.observe(el)
		const rootEl = root.current
		rootEl?.addEventListener('viewportchange', onResize)

		// -- Touch: scroll like a phone app ---------------------------------------------------
		// A drag moves the text with your finger and keeps going when you let go. When the
		// program has asked for SGR mouse cells, the drag writes a wheel report at the cell
		// under the finger. A full-screen program that left the mouse off gets arrow keys.
		// The shell scrolls the terminal’s own page. A tap still opens the keyboard, and a
		// long press still offers Paste.
		const viewport = () => el.querySelector<HTMLElement>('.xterm-viewport')
		const renderedCell = () => {
			const dims = (term as any)._core?._renderService?.dimensions?.css?.cell
			const font = term.options.fontSize ?? BASE_FONT
			return {w: dims?.width || font * 0.6, h: dims?.height || font * 1.15 * 1.2}
		}
		let touch: {startY: number; y: number; t: number; v: number; moved: boolean; carry: number} | null = null
		let aimX = 0
		let aimY = 0
		let wheelCarry = 0
		let fling = 0
		const stopFling = () => cancelAnimationFrame(fling)
		// dy > 0: the text moves up (towards newer lines).
		const scrollBy = (dy: number) => {
			const alternate = term.buffer.active.type === 'alternate'
			const kind = swipeKind(term.modes.mouseTrackingMode, wheelEncoding, alternate)
			if (kind === 'wheel') {
				const {w, h} = renderedCell()
				const stepped = stepsFromCarry(wheelCarry, dy, h)
				wheelCarry = stepped.carry
				const screen = el.querySelector('.xterm-screen') ?? el
				const rect = screen.getBoundingClientRect()
				const at = cellOf(aimX, aimY, rect.left, rect.top, w, h, term.cols, term.rows)
				const out = wheelReports(stepped.steps, at.col, at.row)
				if (out) send(out)
				return true
			}
			if (kind === 'arrows') {
				if (!touch) return false
				touch.carry += dy
				const rowH = cell().h * ((term.options.fontSize ?? BASE_FONT) / BASE_FONT)
				let out = ''
				while (Math.abs(touch.carry) >= rowH) {
					out += applyTerminalModifiers(touch.carry > 0 ? SEQ.down : SEQ.up, {ctrl: false, alt: false}, {appCursor: term.modes.applicationCursorKeysMode, applyAppCursor: true}).data
					touch.carry -= Math.sign(touch.carry) * rowH
				}
				if (out) send(out)
				return true
			}
			const vp = viewport()
			if (!vp) return false
			const before = vp.scrollTop
			vp.scrollTop = before + dy
			return vp.scrollTop !== before
		}
		// Press and hold (without moving) offers Paste; a reading of the clipboard needs a tap of its own.
		let holdTimer = 0
		const cancelHold = () => window.clearTimeout(holdTimer)
		const onTouchStart = (e: TouchEvent) => {
			stopFling()
			cancelHold()
			if (e.touches.length !== 1) return void (touch = null)
			const y = e.touches[0].clientY
			const x = e.touches[0].clientX
			aimX = x
			aimY = y
			wheelCarry = 0
			touch = {startY: y, y, t: performance.now(), v: 0, moved: false, carry: 0}
			holdTimer = window.setTimeout(() => {
				if (touch && !touch.moved) (haptic(10), setPressPaste({x, y}))
			}, 500)
		}
		const onTouchMove = (e: TouchEvent) => {
			if (!touch || e.touches.length !== 1) return
			const y = e.touches[0].clientY
			if (!touch.moved && Math.abs(y - touch.startY) < 6) return // not a drag yet: maybe a tap or a long press
			touch.moved = true
			cancelHold()
			e.preventDefault() // ours, not the page's (or xterm's own, slower) scrolling
			e.stopPropagation()
			const now = performance.now()
			const dy = touch.y - y
			const dt = Math.max(1, now - touch.t)
			touch.v = 0.75 * (dy / dt) + 0.25 * touch.v
			touch.y = y
			aimX = e.touches[0].clientX
			aimY = y
			touch.t = now
			scrollBy(dy)
		}
		const onTouchEnd = (e: TouchEvent) => {
			cancelHold()
			const t = touch
			touch = null
			if (!t?.moved) return
			e.stopPropagation()
			// Let go mid-swipe: keep going and slow down. Arrow-key programs stop with the finger.
			let v = performance.now() - t.t > 80 ? 0 : t.v
			const kind = swipeKind(term.modes.mouseTrackingMode, wheelEncoding, term.buffer.active.type === 'alternate')
			if (kind === 'arrows' || Math.abs(v) < 0.05) return
			let last = performance.now()
			const step = (now: number) => {
				const dt = now - last
				last = now
				v *= Math.pow(0.9965, dt)
				if (Math.abs(v) < 0.02 || !scrollBy(v * dt)) return
				fling = requestAnimationFrame(step)
			}
			fling = requestAnimationFrame(step)
		}
		// Until this settles, the phone's stretched typing field ignores the tap that opened the screen.
		const readyTimer = window.setTimeout(() => root.current?.classList.add('term-ready'), 500)
		el.addEventListener('touchstart', onTouchStart, {capture: true, passive: true})
		el.addEventListener('touchmove', onTouchMove, {capture: true, passive: false})
		el.addEventListener('touchend', onTouchEnd, {capture: true})
		el.addEventListener('touchcancel', onTouchEnd, {capture: true})

		return () => {
			disposed = true
			ro.disconnect()
			cancelAnimationFrame(raf)
			stopFling()
			window.clearTimeout(readyTimer)
			window.clearTimeout(sizeTimer)
			rootEl?.removeEventListener('viewportchange', onResize)
			cancelHold()
			el.removeEventListener('touchstart', onTouchStart, {capture: true})
			el.removeEventListener('touchmove', onTouchMove, {capture: true})
			el.removeEventListener('touchend', onTouchEnd, {capture: true})
			el.removeEventListener('touchcancel', onTouchEnd, {capture: true})
			phoneLine.current = {moved() { return false }, done() {}, typed() {}}
			autocorrect?.()
			ta?.removeEventListener('focus', markFocusReport, true)
			ta?.removeEventListener('blur', markFocusReport, true)
			ta?.removeEventListener('focus', onFocus)
			ta?.removeEventListener('blur', onBlur)
			wsRef.current?.close()
			oscDispose.dispose()
			mouseOn.dispose()
			mouseOff.dispose()
			onReset.dispose()
			window.clearTimeout(suppressTimer)
			el.removeEventListener('contextmenu', onContextMenu)
			el.removeEventListener('paste', onPaste, true)
			document.removeEventListener('copy', onClip)
			document.removeEventListener('cut', onClip)
			term.dispose()
		}
	}, [app, agent?.id, container?.name, container?.mode, attempt, session])

	// After the tab wakes, or while it stays visible and the shell is down, try the same reconnect as the button.
	const woke = useRef(false)
	useEffect(() => {
		const flags = () => ({
			visible: document.visibilityState === 'visible',
			connected: state === 'connected',
			connecting: state === 'connecting',
			hold: state === 'closed',
		})
		const retry = () => setAttempt((a) => a + 1)
		const onWake = () => {
			woke.current = true
			if (screenWakeDue({...flags(), socketDown: state === 'connected' && screenSocketDown(wsRef.current)})) {
				woke.current = false
				retry()
			}
		}
		if (woke.current && screenShouldRetry(flags())) {
			woke.current = false
			retry()
		}
		const stop = bindScreenWake({onWake})
		const timer = screenIntervalRetry(flags()) ? window.setInterval(() => {
			if (screenIntervalRetry(flags())) retry()
		}, SCREEN_RETRY_MS) : undefined
		return () => {
			stop()
			if (timer !== undefined) window.clearInterval(timer)
		}
	}, [state])

	// A clip pasted as text goes into the terminal used last, not into every open one.
	const clipTarget = useRef({})
	useEffect(() => {
		const me = clipTarget.current
		markClipTarget(me)
		// Listening on the document, because the screen's own element can be swapped out.
		const mark = (e: Event) => {
			if (e.target instanceof Node && root.current?.contains(e.target)) markClipTarget(me)
		}
		document.addEventListener('focusin', mark)
		document.addEventListener('pointerdown', mark, true)
		const onClipPaste = (e: Event) => {
			const text = (e as CustomEvent<{text?: string}>).detail?.text
			if (text && isClipTarget(me)) termRef.current?.paste(text)
		}
		window.addEventListener('omarchy-clip-paste', onClipPaste)
		return () => {
			window.removeEventListener('omarchy-clip-paste', onClipPaste)
			document.removeEventListener('focusin', mark)
			document.removeEventListener('pointerdown', mark, true)
			unmarkClipTarget(me)
		}
	}, [])

	const sendSeq = (seq: string) => {
		haptic(5)
		const ws = wsRef.current
		const m = mods.current
		const res = applyTerminalModifiers(seq, m, {appCursor: termRef.current?.modes.applicationCursorKeysMode, applyAppCursor: true})
		mods.current = {ctrl: res.ctrl, alt: res.alt}
		if (res.ctrl !== m.ctrl) setCtrl(res.ctrl)
		if (res.alt !== m.alt) setAlt(res.alt)
		// Follow the bytes that leave. A latched Alt turns | ~ / - into a meta
		// sequence, and Ctrl turns / into a control byte. Those are not letters
		// in the hidden line, so spelling waits for the next line.
		const change = terminalLineChange(res.data)
		if (ws?.readyState !== WebSocket.OPEN) {
			if (change === 'moved') phoneLine.current.moved()
			else if (change === 'done') phoneLine.current.done()
			else if (!(res.data.length === 1 && res.data >= ' ' && res.data !== '\x7f')) phoneLine.current.moved()
			return
		}
		if (change === 'moved') phoneLine.current.moved(res.data)
		else if (change === 'done') phoneLine.current.done()
		else if (res.data.length === 1 && res.data >= ' ' && res.data !== '\x7f') phoneLine.current.typed(res.data)
		else phoneLine.current.moved()
		ws.send(res.data)
	}
	const toggleKeyboard = () => {
		haptic(8)
		const term = termRef.current
		if (!term) return
		const vv = window.visualViewport
		const shown = (vv ? phoneKeyboardVisible(phoneKeyboardInset(window.innerHeight, vv.height, vv.offsetTop)) : false) || kbd
		if (shown) {
			kbdSuppress.current = true
			setKbd(false)
			term.blur()
			return
		}
		kbdSuppress.current = false
		setKbd(true)
		const ta = term.textarea
		if (ta && document.activeElement === ta) ta.blur()
		term.focus()
	}
	// Reading the clipboard directly only works on HTTPS (and iPhone asks first). Otherwise,
	// open a small box the phone's own long-press → Paste works in, then send that.
	const paste = async () => {
		haptic(6)
		if (window.isSecureContext && navigator.clipboard?.readText) {
			try {
				const text = await navigator.clipboard.readText()
				if (text) {
					termRef.current?.paste(text)
					termRef.current?.focus()
				}
				return
			} catch {
				/* denied or unsupported: fall back to the paste box */
			}
		}
		setPasteText('')
		setPasteBox(true)
	}
	pasteRef.current = () => void paste()
	const openSelect = (y: number) => {
		const term = termRef.current
		if (!term) return
		const buf = term.buffer.active
		const rows = []
		for (let i = 0; i < buf.length; i++) {
			const line = buf.getLine(i)
			rows.push({text: line?.translateToString(true) ?? '', wrapped: !!line?.isWrapped})
		}
		// The row under the finger: the screen's top row is buf.viewportY.
		const screen = host.current?.querySelector('.xterm-screen')?.getBoundingClientRect()
		const rowH = screen && term.rows ? screen.height / term.rows : 0
		const onScreen = screen && rowH ? Math.max(0, Math.min(term.rows - 1, Math.floor((y - screen.top) / rowH))) : term.rows - 1
		haptic(6)
		setSelecting(selectableLines(rows, buf.viewportY + onScreen))
	}
	useEffect(() => {
		if (!selecting) return
		selectAt.current?.scrollIntoView({block: 'center'})
		// Copied from here: into the clip book too, as a copy from the terminal is.
		const onCopy = () => {
			const text = window.getSelection()?.toString() ?? ''
			if (text) clipText(text, 'terminal').catch(() => {})
		}
		document.addEventListener('copy', onCopy)
		return () => document.removeEventListener('copy', onCopy)
	}, [selecting])
	const copyAll = () => {
		if (!selecting) return
		const text = selecting.lines.join('\n')
		const done = () => (toast('Copied'), clipText(text, 'terminal').catch(() => {}))
		if (window.isSecureContext && navigator.clipboard?.writeText) return void navigator.clipboard.writeText(text).then(done, () => toast('Couldn’t copy', true))
		const t = document.createElement('textarea')
		t.value = text
		t.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
		document.body.appendChild(t)
		t.select()
		const ok = document.execCommand('copy')
		t.remove()
		if (ok) done()
		else toast('Couldn’t copy', true)
	}
	const closeSelect = () => {
		window.getSelection()?.removeAllRanges()
		setSelecting(null)
	}
	useEffect(() => {
		if (!pressPaste) return
		const t = window.setTimeout(() => setPressPaste(null), 4000)
		return () => window.clearTimeout(t)
	}, [pressPaste])
	const sendPaste = () => {
		if (pasteText) {
			haptic(8)
			termRef.current?.paste(pasteText.replace(/\r?\n$/, ''))
			toast('Pasted')
		}
		setPasteBox(false)
		window.setTimeout(() => termRef.current?.focus(), 50)
	}
	const live = state === 'connected'
	const status = terminalStatusLabel(state, {attempt})
	const where =
		app ? ' · App shell' : agent ? ' · Shell through its connector' : container ? (container.mode === 'console' ? ' · Container login' : ' · Root shell') : ''
	// End the shell that's running (and whatever is running in it) and start a new one.
	const newSession = async () => {
		haptic(6)
		const ok = await confirm({
			title: 'Start a new session?',
			body: agent
				? 'The shell that’s running now ends, along with anything still running in it. This computer’s connector does not keep the shell after it closes.'
				: 'The shell that’s running now ends, along with anything still running in it. (Closing the terminal doesn’t do this: your shell keeps running until you exit it.)',
			confirm: 'New session',
			icon: 'reset',
		})
		if (!ok) return
		fresh.current = true
		setResumed(false)
		setAttempt((a) => a + 1)
	}
	const title = app ? (app.name ?? app.id) : machineName

	const keys: {label: string; onClick: () => void; on?: boolean}[] = [
		{label: 'esc', onClick: () => sendSeq(SEQ.esc)},
		{label: 'tab', onClick: () => sendSeq(SEQ.tab)},
		{label: 'ctrl', on: ctrl, onClick: () => (haptic(5), setCtrl((v) => !v))},
		{label: 'alt', on: alt, onClick: () => (haptic(5), setAlt((v) => !v))},
		{label: '^C', onClick: () => sendSeq(SEQ.ctrlC)},
		{label: '←', onClick: () => sendSeq(SEQ.left)},
		{label: '↑', onClick: () => sendSeq(SEQ.up)},
		{label: '↓', onClick: () => sendSeq(SEQ.down)},
		{label: '→', onClick: () => sendSeq(SEQ.right)},
		{label: '|', onClick: () => sendSeq('|')},
		{label: '~', onClick: () => sendSeq('~')},
		{label: '/', onClick: () => sendSeq('/')},
		{label: '-', onClick: () => sendSeq('-')},
		{label: 'home', onClick: () => sendSeq(SEQ.home)},
		{label: 'end', onClick: () => sendSeq(SEQ.end)},
	]

	const screen = (
		<div ref={root} className={`console terminal${inline ? ' inline' : embedded ? ' embedded' : ''}${overSheet ? ' over-sheet' : ''}`} role={inline ? 'region' : 'dialog'} aria-modal={inline ? undefined : !embedded} aria-label={`${title} terminal, on ${machineName}`}>
			<header className="console-bar">
				<button className="round-btn" aria-label="Close terminal" onClick={back}>
					<Icon name="back" size={20} />
				</button>
				{app ? (
					<AppIcon src={app.icon} name={title} size={34} />
				) : (
					<span className="term-badge">
						<Icon name="logs" size={19} />
					</span>
				)}
				<div className="console-title">
					<b>{title}</b>
					<span>
						<i className={`dot ${live ? 'live' : state === 'connecting' ? '' : 'down'}`} />
						{live ? `${status}${where}${resumed ? ' · resumed' : ''} · ${machineName}` : `${status} · ${machineName}`}
					</span>
				</div>
				<button className="round-btn" aria-label="New session" title="New session" onClick={newSession} disabled={!live}>
					<Icon name="reset" size={19} />
				</button>
				<button className="round-btn" aria-label="Paste" title="Paste from this computer. Ctrl+Shift+V pastes MODC’s clipboard." onClick={paste} disabled={!live}>
					<Icon name="clipboard" size={19} />
				</button>
			</header>
			{tabs}
			<div
				className="term-screen"
				onClick={() => {
					if (!live || kbd) return
					if (ignoreOpeningFocus(matchMedia('(pointer: coarse)').matches, performance.now() - openedAt.current)) return
					const term = termRef.current
					if (!term) return
					if (term.textarea) term.textarea.value = ''
					term.focus()
				}}
			>
				<div ref={host} className="term-host" />
				{state !== 'connected' && (
					<div className="console-overlay">
						{state === 'connecting' ? (
							<>
								<span className="spinner" />
								<b>{status}</b>
								<span>Opening a shell on {machineName}…</span>
							</>
						) : (
							<>
								<Icon name={state === 'closed' ? 'logs' : state === 'lost' ? 'wifi' : 'alert'} size={34} />
								<b>{status}</b>
								<span>{message}</span>
								{state === 'closed' ? (
									<div className="console-overlay-actions">
										{sessionEndedActions(!!onCloseTab).map((action) => (
											<button
												key={action.kind}
												type="button"
												className={action.kind === 'new' ? 'btn primary small' : 'btn small'}
												onClick={() => {
													if (action.kind === 'close') haptic(6)
													if (action.kind === 'new') setAttempt((a) => a + 1)
													else onCloseTab?.()
												}}
											>
												{action.label}
											</button>
										))}
									</div>
								) : (
									<button className="btn primary small" onClick={() => setAttempt((a) => a + 1)}>
										{state === 'lost' ? 'Reconnect' : 'Try again'}
									</button>
								)}
							</>
						)}
					</div>
				)}
			</div>
			{/* Over the whole page, not just this terminal's box (it can sit inside a card or a window). */}
			{pressPaste &&
				createPortal(
					<>
						<div className="term-press-scrim" onPointerDown={() => setPressPaste(null)} />
						<div className="term-press-menu" role="menu" style={{left: Math.min(Math.max(12, pressPaste.x - 90), window.innerWidth - 192), top: Math.max(12, pressPaste.y - 60)}}>
							<button role="menuitem" className="term-press-paste" onClick={() => (setPressPaste(null), void paste())}>
								Paste
							</button>
							<button role="menuitem" className="term-press-paste" onClick={() => (setPressPaste(null), openSelect(pressPaste.y))}>
								Select text
							</button>
						</div>
					</>,
					document.body,
				)}
			{selecting &&
				createPortal(
					<div className="term-select" role="dialog" aria-label="Select text from the terminal">
						<div className="term-select-bar">
							<span>Press and hold to select, then Copy</span>
							<button className="btn ghost small" onClick={copyAll}>
								Copy all
							</button>
							<button className="btn primary small" onClick={closeSelect}>
								Done
							</button>
						</div>
						<div className="term-select-text">
							{selecting.lines.map((l, i) => (
								<div key={i} ref={i === selecting.at ? selectAt : undefined}>
									{l || '\u00a0'}
								</div>
							))}
						</div>
					</div>,
					document.body,
				)}
			{pasteBox && (
				<div className="term-paste" role="dialog" aria-label="Paste into terminal">
					<div className="term-paste-card">
						<div className="term-paste-head">
							<b>Paste</b>
							<span>{matchMedia('(any-pointer: fine)').matches ? 'Press Ctrl+V (or right-click → Paste) in the box, then Send.' : 'Long-press in the box, tap Paste, then Send.'}</span>
						</div>
						<textarea
							ref={pasteField}
							autoFocus
							value={pasteText}
							onChange={(e) => setPasteText(e.target.value)}
							onPaste={(e) => {
								const t = e.clipboardData.getData('text')
								if (!t) return
								e.preventDefault()
								const el = e.currentTarget
								const start = el.selectionStart ?? el.value.length
								const end = el.selectionEnd ?? el.value.length
								pasteCaret.current = Math.min(start, end) + t.length
								setPasteText(pasteInto(el.value, start, end, t))
							}}
							placeholder="Paste here"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
							rows={4}
						/>
						<div className="term-paste-actions">
							<button className="btn ghost" onClick={() => (setPasteBox(false), termRef.current?.focus())}>
								Cancel
							</button>
							<button className="btn primary" disabled={!pasteText} onClick={sendPaste}>
								Send to terminal
							</button>
						</div>
					</div>
				</div>
			)}
			<div className="console-dock">
				<button className={`kbd-btn${kbd ? ' on' : ''}`} aria-label={kbd ? 'Hide keyboard' : 'Show keyboard'} aria-pressed={kbd} disabled={!live} onClick={toggleKeyboard}>
					<Icon name={kbd ? 'keyboard-hide' : 'keyboard'} size={22} />
				</button>
				<div className="console-keys">
					{keys.map((k) => (
						<button key={k.label} className={k.on ? 'on' : ''} aria-pressed={k.on} disabled={!live} onPointerDown={(e) => e.preventDefault()} onClick={k.onClick}>
							{k.label}
						</button>
					))}
				</div>
			</div>
		</div>
	)
	return inline ? screen : createPortal(screen, portalRoot)
}
