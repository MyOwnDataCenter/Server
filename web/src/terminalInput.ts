import {SEQ} from './terminalKeys.ts'

// xterm emits these when a program asked to hear about focus. Replaying a session
// turns that on while the screen is being drawn, with no focus or blur from the
// user, and the sequence is otherwise typed into the shell.
const FOCUS_IN = '\x1b[I'
const FOCUS_OUT = '\x1b[O'

// Keep a focus report only when a real focus or blur caused it. Reports emitted
// while xterm replays the session are not typing.
export function forwardTerminalInput(data: string, fromFocusEvent: boolean): boolean {
	if (data === FOCUS_IN || data === FOCUS_OUT) return fromFocusEvent
	return true
}

// The tap that opened the terminal lands on the phone's stretched typing field.
// Focusing that field dumps the keyboard's composition into the shell and then
// swallows the following keys, so ignore that gesture.
export function ignoreOpeningFocus(coarse: boolean, elapsedMs: number, settleMs = 500): boolean {
	return coarse && elapsedMs < settleMs
}

// A phone keyboard corrects spelling. A computer keyboard should not rewrite a command.
export function terminalAutocorrectAttribute(coarse: boolean): 'on' | 'off' {
	return coarse ? 'on' : 'off'
}

const BACKSPACE = '\x7f'
const LEFT = SEQ.left
const RIGHT = SEQ.right

// On-screen keys that move the shell away from the end of the line being typed,
// and keys that finish that line. A spelling correction is only safe at the end.
export function terminalLineChange(seq: string): 'moved' | 'done' | null {
	// Alt prefixes Ctrl-C as ESC ETX. The shell still treats that as an interrupt.
	if (seq === '\r' || seq === '\n' || seq === SEQ.ctrlC || seq === '\x1b\x03') return 'done'
	// Tab can complete a command in the shell without changing the hidden field.
	if (seq === SEQ.tab) return 'moved'
	if (
		seq === SEQ.left || seq === SEQ.right || seq === SEQ.up || seq === SEQ.down || seq === SEQ.home || seq === SEQ.end ||
		seq === '\x1bOA' || seq === '\x1bOB' || seq === '\x1bOC' || seq === '\x1bOD' || seq === '\x1bOH' || seq === '\x1bOF'
	) return 'moved'
	// A latched Ctrl or Alt turns a cursor key into CSI 1;<mod><letter>.
	if (/^\x1b\[1;\d+[ABCDHF]$/.test(seq)) return 'moved'
	return null
}

export type TerminalFieldEvent = {
	inputType: string
	data: string | null
	value: string
	start: number
	end: number
}

// The first half of an Android correction: the keyboard selects the old letters, then inserts the new word.
export type TerminalDeletion = {value: string; start: number; end: number}

export type TerminalAutocorrectPlan = {
	deletion: TerminalDeletion | null
	// Backspaces to send now. The replaced letters were already typed into the shell.
	erase: string
	// The correction, plus whatever sat after the replaced word. Null means this key is ordinary typing.
	insert: string | null
	// The field's text before the correction. xterm diffs that field a moment later and, when a word
	// in the middle changed, sends the whole field again. Holding the old text makes that diff empty.
	hold: string | null
}

// Backspaces and new letters that turn the text already in the shell into the phone's field.
// A shell backspace removes one character, and an emoji is one character even though it is two
// UTF-16 units, so the walk counts code points.
export function terminalCorrectionBytes(before: string, after: string): string {
	const from = Array.from(before)
	const to = Array.from(after)
	let i = 0
	const n = Math.min(from.length, to.length)
	while (i < n && from[i] === to[i]) i++
	return BACKSPACE.repeat(from.length - i) + to.slice(i).join('')
}

function clamp(n: number, len: number): number {
	if (!Number.isFinite(n)) return len
	return Math.max(0, Math.min(len, n))
}

// A caret arrow moves one Unicode code point. selectionStart counts UTF-16 units, and an emoji
// is two of those, so a walk measured with .length steps past it.
function codePointCount(text: string): number {
	return Array.from(text).length
}

function codePointOffset(text: string, utf16: number): number {
	return Array.from(text.slice(0, clamp(utf16, text.length))).length
}

// Park uses a collapsed caret. A range still ends at the end of the field.
function collapsedCaret(value: string, start: number | null, end: number | null): number {
	if (start == null || end == null || start !== end) return value.length
	return clamp(start, value.length)
}

// What to send when the phone keyboard replaces a word. erase and insert assume the shell cursor
// is at the end of this text. The attacher moves a parked cursor there before the diff, then back
// to the phone caret. A normal key (nothing selected, or a plain backspace) is left for the terminal.
export function terminalAutocorrectPlan(deletion: TerminalDeletion | null, ev: TerminalFieldEvent): TerminalAutocorrectPlan {
	const ignore = (next: TerminalDeletion | null = null): TerminalAutocorrectPlan => ({deletion: next, erase: '', insert: null, hold: null})
	if (ev.inputType === 'deleteContentBackward') {
		const start = clamp(ev.start, ev.value.length)
		const end = clamp(ev.end, ev.value.length)
		if (start < end) return ignore({value: ev.value, start, end})
		return ignore(null)
	}
	if (ev.inputType !== 'insertText' && ev.inputType !== 'insertReplacementText') return ignore(null)
	const text = ev.data ?? ''
	if (deletion && ev.start === ev.end) {
		if (!text) return ignore(null)
		const end = clamp(deletion.end, deletion.value.length)
		const start = Math.min(clamp(deletion.start, deletion.value.length), end)
		return {
			deletion: null,
			erase: BACKSPACE.repeat(codePointCount(deletion.value) - codePointOffset(deletion.value, start)),
			insert: text + deletion.value.slice(end),
			hold: deletion.value,
		}
	}
	const start = clamp(ev.start, ev.value.length)
	const end = clamp(ev.end, ev.value.length)
	if (start === end || !text) return ignore(null)
	const from = Math.min(start, end)
	const to = Math.max(start, end)
	return {
		deletion: null,
		erase: BACKSPACE.repeat(codePointCount(ev.value) - codePointOffset(ev.value, from)),
		insert: text + ev.value.slice(to),
		hold: ev.value,
	}
}

export type TerminalAutocorrectHandle = {
	(): void
	// True when a waiting selection delete was sent first. The caller then keeps
	// that arrow for itself, sends it, and the caret lands where the arrow goes.
	moved: (seq?: string) => boolean
	done: () => void
	// An on-screen key already sent this text. Keep the hidden field with it.
	typed: (text: string) => void
}

function movesTheLine(e: KeyboardEvent): boolean {
	if (e.altKey || e.metaKey) return false
	// Ctrl-I is Tab. Ctrl-Shift-I is a different key. Completion can change the shell line
	// without changing the hidden field.
	if (e.ctrlKey) {
		if (e.shiftKey) return false
		return e.key === 'p' || e.key === 'n' || e.key === 'a' || e.key === 'e' || e.key === 'b' || e.key === 'f' || e.key === 'i' || e.key === 'I'
	}
	if (e.shiftKey) return false
	return e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' ||
		e.key === 'Home' || e.key === 'End' || e.key === 'Tab' ||
		e.key === 'UIKeyInputLeftArrow' || e.key === 'UIKeyInputRightArrow' ||
		e.key === 'UIKeyInputUpArrow' || e.key === 'UIKeyInputDownArrow' ||
		e.keyCode === 37 || e.keyCode === 38 || e.keyCode === 39 || e.keyCode === 40 ||
		e.keyCode === 36 || e.keyCode === 35 || e.keyCode === 9
}

function endsTheLine(e: KeyboardEvent): boolean {
	if (e.altKey || e.metaKey || e.shiftKey) return false
	if (e.ctrlKey) return e.key === 'c' || e.key === 'C'
	return e.key === 'Enter' || e.keyCode === 13
}

// The sequence a cursor key sends, so a waiting delete can finish and then move once.
function lineSeq(e: KeyboardEvent): string | null {
	if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
		if (e.key === 'b' || e.key === 'B') return SEQ.left
		if (e.key === 'f' || e.key === 'F') return SEQ.right
		if (e.key === 'p' || e.key === 'P') return SEQ.up
		if (e.key === 'n' || e.key === 'N') return SEQ.down
		if (e.key === 'a' || e.key === 'A') return SEQ.home
		if (e.key === 'e' || e.key === 'E') return SEQ.end
		if (e.key === 'i' || e.key === 'I') return SEQ.tab
	}
	if (e.key === 'ArrowLeft' || e.key === 'UIKeyInputLeftArrow' || e.keyCode === 37) return SEQ.left
	if (e.key === 'ArrowRight' || e.key === 'UIKeyInputRightArrow' || e.keyCode === 39) return SEQ.right
	if (e.key === 'ArrowUp' || e.key === 'UIKeyInputUpArrow' || e.keyCode === 38) return SEQ.up
	if (e.key === 'ArrowDown' || e.key === 'UIKeyInputDownArrow' || e.keyCode === 40) return SEQ.down
	if (e.key === 'Home' || e.keyCode === 36) return SEQ.home
	if (e.key === 'End' || e.keyCode === 35) return SEQ.end
	return null
}

function utf16At(text: string, codePoints: number): number {
	return Array.from(text).slice(0, Math.max(0, codePoints)).join('').length
}

// Move a caret by one cursor key. Up and down leave the field where it is.
function caretAfter(value: string, caretUtf16: number, seq: string): number {
	const count = codePointCount(value)
	let at = codePointOffset(value, caretUtf16)
	if (seq === SEQ.left || seq === '\x1bOD') at = Math.max(0, at - 1)
	else if (seq === SEQ.right || seq === '\x1bOC') at = Math.min(count, at + 1)
	else if (seq === SEQ.home || seq === '\x1bOH') at = 0
	else if (seq === SEQ.end || seq === '\x1bOF') at = count
	return utf16At(value, at)
}

// Take a spelling correction before xterm sends the typing field a second time.
// `container` is an ancestor of the field, so its input listener runs first and can stop that send.
// Arrow and history keys leave the cursor somewhere this field does not track, so corrections wait
// until the next line. A correction that parks in the middle remembers that code-point offset.
export function attachTerminalAutocorrect(
	textarea: HTMLTextAreaElement,
	container: HTMLElement,
	opts: {coarse: () => boolean; send: (data: string) => void; sendKey?: (data: string) => string | void; appCursor?: () => boolean},
): TerminalAutocorrectHandle {
	let deletion: TerminalDeletion | null = null
	let pending: TerminalAutocorrectPlan | null = null
	let alive = true
	// False after a cursor or history key, until Enter or Ctrl-C. A parked caret stays true.
	let settled = true
	// Code points from the start of the line, or null while the cursor is at the end.
	let shellCursor: number | null = null
	let flushTimer: ReturnType<typeof setTimeout> | null = null
	// Shortened field after a ranged delete. The textarea is put back to the
	// snapshot so xterm's pending diff sees no shrink and sends nothing.
	let shrunk: {value: string; caret: number} | null = null
	// Caret to restore after that hold. An arrow that follows the delete updates it.
	let park: {value: string; caret: number} | null = null
	// Field text before the edit that is landing now. A parked caret types in the
	// middle, and xterm would otherwise send the whole field.
	let beforeEdit: string | null = null
	// A plain Backspace keydown is already sent by xterm. The field change that
	// follows must not be rewritten, or the shell deletes twice.
	let keyDelete = false
	// One cursor key can reach moved() twice: once from the key path, and again
	// when those bytes are sent. The caret steps only on the first of those.
	let caretStepped = false
	// Old field text kept until xterm's diff runs, and the line that should replace it.
	let heldLine: {shown: string; value: string; caret: number} | null = null
	let holdGen = 0
	let heldEdit: {inputType: string; data: string | null; start: number; end: number} | null = null
	let pendingCaret = 0
	// A hardware key already reached the shell on keydown. The input that follows
	// updates the held line and is not sent again.
	let keyDelivered = false
	// Enter or Ctrl-C ended the line. The hold stays until xterm diffs, and the
	// next line does not reuse that corrected text.
	let holdClosed = false
	const mapHeldIndex = (shown: string, logical: string, index: number, side: 'start' | 'end') => {
		const at = Math.max(0, Math.min(index, shown.length))
		let prefix = 0
		while (prefix < shown.length && prefix < logical.length && shown[prefix] === logical[prefix]) prefix++
		let suffix = 0
		while (
			suffix < shown.length - prefix &&
			suffix < logical.length - prefix &&
			shown[shown.length - 1 - suffix] === logical[logical.length - 1 - suffix]
		) suffix++
		const suffixStart = shown.length - suffix
		// A pure insertion puts the old boundary on both sides of the new letters.
		// A range start maps past those letters. A range end maps before them.
		if (at === prefix && at === suffixStart) return side === 'start' ? logical.length - suffix : prefix
		if (at >= suffixStart) return logical.length - (shown.length - at)
		if (at <= prefix) return at
		const shownMid = suffixStart - prefix
		const logicalMid = logical.length - suffix - prefix
		if (shownMid <= 0) return prefix
		return prefix + Math.round((at - prefix) * logicalMid / shownMid)
	}
	const mapHeldRange = (shown: string, logical: string, start: number, end: number) => {
		const from = Math.max(0, Math.min(start, end, shown.length))
		const to = Math.max(from, Math.min(Math.max(start, end), shown.length))
		const logicalStart = mapHeldIndex(shown, logical, from, 'start')
		const logicalEnd = mapHeldIndex(shown, logical, to, 'end')
		if (logicalStart > logicalEnd) return null
		return {start: logicalStart, end: logicalEnd}
	}
	const releaseHold = () => {
		if (!heldLine) return
		holdGen++
		textarea.value = heldLine.value
		textarea.selectionStart = textarea.selectionEnd = heldLine.caret
		heldLine = null
		heldEdit = null
		park = null
		holdClosed = false
	}
	const showHeld = (shown: string, value: string, caret: number) => {
		const gen = ++holdGen
		heldLine = {shown, value, caret}
		textarea.value = shown
		const at = Math.max(0, Math.min(caret, shown.length))
		textarea.selectionStart = textarea.selectionEnd = at
		setTimeout(() => {
			if (!alive || gen !== holdGen || !heldLine) return
			if (textarea.value !== heldLine.shown) {
				heldLine = null
				heldEdit = null
				park = null
				holdClosed = false
				pause()
				return
			}
			textarea.value = heldLine.value
			textarea.selectionStart = textarea.selectionEnd = heldLine.caret
			heldLine = null
			park = null
			holdClosed = false
		}, 0)
	}
	const takeHeldEdit = () => {
		if (!heldLine || !heldEdit) return false
		const logical = heldLine.value
		let caret = Math.max(0, Math.min(heldLine.caret, logical.length))
		let next = logical
		if (heldEdit.inputType === 'insertText' || heldEdit.inputType === 'insertReplacementText') {
			const text = heldEdit.data ?? ''
			const mapped = heldEdit.start !== heldEdit.end
				? mapHeldRange(heldLine.shown, logical, heldEdit.start, heldEdit.end)
				: null
			if (mapped) {
				next = logical.slice(0, mapped.start) + text + logical.slice(mapped.end)
				caret = mapped.start + text.length
			} else {
				next = logical.slice(0, caret) + text + logical.slice(caret)
				caret += text.length
			}
		} else if (heldEdit.inputType === 'deleteContentBackward') {
			const mapped = heldEdit.start !== heldEdit.end
				? mapHeldRange(heldLine.shown, logical, heldEdit.start, heldEdit.end)
				: null
			if (mapped) {
				next = logical.slice(0, mapped.start) + logical.slice(mapped.end)
				caret = mapped.start
			} else if (caret > 0) {
				const before = Array.from(logical.slice(0, caret))
				before.pop()
				const kept = before.join('')
				next = kept + logical.slice(caret)
				caret = kept.length
			} else {
				heldEdit = null
				return false
			}
		} else {
			heldEdit = null
			return false
		}
		heldEdit = null
		const delivered = keyDelivered || keyDelete
		keyDelivered = false
		keyDelete = false
		if (delivered) {
			const at = codePointOffset(next, caret)
			shellCursor = at >= codePointCount(next) ? null : at
		} else sendTracked(logical, next, caret)
		showHeld(heldLine.shown, next, caret)
		return true
	}
	const cursorLeft = () => opts.appCursor?.() ? '\x1bOD' : LEFT
	const cursorRight = () => opts.appCursor?.() ? '\x1bOC' : RIGHT
	const plainStep = (seq: string) =>
		seq === SEQ.left || seq === SEQ.right || seq === SEQ.home || seq === SEQ.end ||
		seq === '\x1bOD' || seq === '\x1bOC' || seq === '\x1bOH' || seq === '\x1bOF'
	const cancelFlush = () => {
		if (flushTimer == null) return
		clearTimeout(flushTimer)
		flushTimer = null
	}
	// The diff deletes from the end of `before`. A parked cursor is walked there first, and left
	// arrows then put it on the phone caret. Already at the end, both walks are empty.
	const sendTracked = (before: string, after: string, caretUtf16: number) => {
		const lead = shellCursor == null ? '' : cursorRight().repeat(Math.max(0, codePointCount(before) - shellCursor))
		const body = terminalCorrectionBytes(before, after)
		const at = codePointOffset(after, caretUtf16)
		const tail = Math.max(0, codePointCount(after) - at)
		shellCursor = tail === 0 ? null : at
		const data = lead + body + cursorLeft().repeat(tail)
		if (data) opts.send(data)
	}
	// Send a selection delete the suggestion never replaced.
	// xterm sends one backspace whenever the field shrinks, including a delete of
	// several characters. The field is put back so that diff sends nothing, and
	// this sends the whole delete. A delete that was not a suffix parks at the caret.
	const finishDelete = () => {
		const snapshot = deletion
		if (!snapshot && !shrunk) return false
		cancelFlush()
		deletion = null
		pending = null
		const short = shrunk?.value ?? textarea.value
		const caret = shrunk?.caret ?? collapsedCaret(short, textarea.selectionStart, textarea.selectionEnd)
		shrunk = null
		const old = snapshot?.value ?? short
		if (short === old) return false
		sendTracked(old, short, caret)
		park = {value: short, caret}
		showHeld(old, short, caret)
		return true
	}
	const scheduleFlush = () => {
		cancelFlush()
		flushTimer = setTimeout(() => {
			flushTimer = null
			if (!alive) return
			finishDelete()
		}, 0)
	}
	const syncCaret = (seq: string) => {
		if (caretStepped) return
		caretStepped = true
		queueMicrotask(() => {
			caretStepped = false
		})
		if (heldLine) heldLine.caret = caretAfter(heldLine.value, heldLine.caret, seq)
		if (park) park.caret = caretAfter(park.value, park.caret, seq)
		else if (!heldLine) {
			const start = textarea.selectionStart ?? textarea.value.length
			const next = caretAfter(textarea.value, start, seq)
			textarea.selectionStart = textarea.selectionEnd = next
		}
		const value = heldLine?.value ?? park?.value ?? textarea.value
		const caret = heldLine?.caret ?? park?.caret ?? textarea.selectionStart ?? value.length
		const at = codePointOffset(value, caret ?? value.length)
		shellCursor = at >= codePointCount(value) ? null : at
		settled = true
	}
	const pause = () => {
		releaseHold()
		settled = false
		shellCursor = null
	}
	const moved = (seq?: string) => {
		if (!alive) return false
		const flushed = finishDelete()
		// Left, right, home, and end stay on this line. Keep the hidden caret with
		// the shell so the next character is not inserted where the caret used to be.
		// A line that history, Tab, or a modified cursor key already left stays paused.
		if (seq && plainStep(seq)) {
			if (settled) syncCaret(seq)
			return flushed
		}
		pause()
		return flushed
	}
	const typed = (text: string) => {
		if (!alive || !text || !opts.coarse()) return
		finishDelete()
		if (!settled) return
		if (heldLine) {
			const logical = heldLine.value
			const caret = Math.max(0, Math.min(heldLine.caret, logical.length))
			const next = logical.slice(0, caret) + text + logical.slice(caret)
			const nextCaret = caret + text.length
			const at = codePointOffset(next, nextCaret)
			shellCursor = at >= codePointCount(next) ? null : at
			showHeld(heldLine.shown, next, nextCaret)
			return
		}
		const value = park?.value ?? textarea.value
		const caret = park?.caret ?? textarea.selectionStart ?? value.length
		const next = value.slice(0, caret) + text + value.slice(caret)
		const nextCaret = caret + text.length
		if (park) park = {value: next, caret: nextCaret}
		else {
			textarea.value = next
			textarea.selectionStart = textarea.selectionEnd = nextCaret
		}
		const at = codePointOffset(next, nextCaret)
		shellCursor = at >= codePointCount(next) ? null : at
	}
	const done = () => {
		if (!alive) return
		finishDelete()
		// Keep the hold until xterm diffs. A later line must not reuse that text.
		holdClosed = heldLine != null
		heldEdit = null
		settled = true
		shellCursor = null
	}
	// Ordinary typing while the caret is parked moves the shell with the field.
	const rememberCaret = () => {
		if (!settled || shellCursor == null || deletion) return
		const start = textarea.selectionStart
		const end = textarea.selectionEnd
		if (start == null || end == null || start !== end) return
		const value = textarea.value
		const at = codePointOffset(value, start)
		shellCursor = at >= codePointCount(value) ? null : at
	}
	const onKeyDown = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as KeyboardEvent
		if (movesTheLine(e)) {
			const seq = lineSeq(e)
			const ctrlLetter = e.ctrlKey && !e.altKey && !e.metaKey
			// A plain arrow keeps the spelling state it already had. The bytes that
			// leave then move the hidden caret, or leave a paused line paused.
			if (!ctrlLetter && seq && plainStep(seq)) {
				const flushed = finishDelete()
				if (flushed) {
					ev.stopPropagation()
					const sent = (opts.sendKey ?? opts.send)(seq)
					const bytes = typeof sent === 'string' ? sent : seq
					if (plainStep(bytes)) moved(bytes)
					else pause()
				}
				return
			}
			// Pause here. Ctrl-B and the other control letters stay control keys,
			// so a waiting delete does not rewrite them as cursor sequences.
			const flushed = moved()
			if (flushed && seq && !ctrlLetter) {
				ev.stopPropagation()
				const sent = (opts.sendKey ?? opts.send)(seq)
				const bytes = typeof sent === 'string' ? sent : seq
				if (plainStep(bytes)) moved(bytes)
			}
			return
		}
		if (endsTheLine(e)) {
			done()
			return
		}
		if (settled && shellCursor != null && e.keyCode === 8 && !e.ctrlKey && !e.altKey && !e.metaKey) {
			keyDelete = true
			setTimeout(() => {
				keyDelete = false
			}, 0)
		}
		if (e.keyCode !== 229 && !e.ctrlKey && !e.altKey && !e.metaKey && (e.keyCode === 8 || (e.key && e.key.length === 1))) {
			keyDelivered = true
			setTimeout(() => {
				keyDelivered = false
			}, 0)
		}
		// The old letters are already out of the field. This composition key would make xterm type them again.
		if (settled && deletion != null && e.keyCode === 229) ev.stopPropagation()
	}
	const onBeforeInput = (ev: Event) => {
		if (!alive || !opts.coarse() || !settled) return
		const e = ev as InputEvent
		if (typeof e.inputType !== 'string') return
		if (heldLine && textarea.value === heldLine.value) releaseHold()
		if (heldLine && !holdClosed) {
			heldEdit = {
				inputType: e.inputType,
				data: e.data ?? null,
				start: textarea.selectionStart ?? 0,
				end: textarea.selectionEnd ?? textarea.selectionStart ?? 0,
			}
			// The field still shows the line from before the correction. Plan the
			// next edit from the corrected line when the input lands.
			return
		}
		beforeEdit = textarea.value
		const plan = terminalAutocorrectPlan(deletion, {
			inputType: e.inputType,
			data: e.data ?? null,
			value: textarea.value,
			start: textarea.selectionStart ?? 0,
			end: textarea.selectionEnd ?? textarea.selectionStart ?? 0,
		})
		if (plan.insert != null) {
			cancelFlush()
			const data = e.data ?? ''
			pendingCaret = deletion
				? Math.min(clamp(deletion.start, deletion.value.length), clamp(deletion.end, deletion.value.length)) + data.length
				: Math.min(textarea.selectionStart ?? 0, textarea.selectionEnd ?? textarea.selectionStart ?? 0) + data.length
			deletion = null
			pending = plan
			return
		}
		if (plan.deletion) {
			deletion = plan.deletion
			scheduleFlush()
		}
	}
	const onInput = (ev: Event) => {
		const plan = pending
		if (!plan && alive && opts.coarse() && settled && takeHeldEdit()) {
			ev.stopPropagation()
			return
		}
		if (!plan || !alive || !opts.coarse()) {
			// A ranged delete shrank the field. Put the snapshot back before xterm
			// compares it, so xterm does not also send a backspace.
			if (!plan && alive && opts.coarse() && deletion && textarea.value !== deletion.value) {
				shrunk = {
					value: textarea.value,
					caret: collapsedCaret(textarea.value, textarea.selectionStart, textarea.selectionEnd),
				}
				textarea.value = deletion.value
				textarea.selectionStart = textarea.selectionEnd = shrunk.caret
				return
			}
			// The caret is parked before the end. xterm's field diff sends the whole
			// line when the edit is not a suffix, so this edit is sent from the field
			// and the old text is held until that diff has run.
			if (!plan && alive && opts.coarse() && settled && shellCursor != null && beforeEdit != null && textarea.value !== beforeEdit) {
				const prev = beforeEdit
				const next = textarea.value
				const caret = collapsedCaret(next, textarea.selectionStart, textarea.selectionEnd)
				beforeEdit = null
				// xterm already sent this Backspace. Keep the shorter field and the caret.
				if (keyDelete) {
					keyDelete = false
					rememberCaret()
					return
				}
				ev.stopPropagation()
				sendTracked(prev, next, caret)
				park = {value: next, caret}
				showHeld(prev, next, caret)
				return
			}
			if (!plan && alive && opts.coarse()) rememberCaret()
			return
		}
		pending = null
		ev.stopPropagation()
		// One string, so a latched Ctrl or Alt is not applied to the backspaces or the new word.
		// The phone's field is what should end up on screen. Match that, rather than the selection
		// the key reported, which can be shorter than the word it replaced.
		// The field may still show the text from before a delete, with the missing
		// letters put back for xterm. The correction itself comes from the plan.
		const corrected = plan.hold != null && plan.insert != null
			? Array.from(plan.hold).slice(0, Math.max(0, Array.from(plan.hold).length - plan.erase.length)).join('') + plan.insert
			: textarea.value
		const caret = plan.hold != null && plan.insert != null && textarea.value !== corrected
			? Math.max(0, Math.min(pendingCaret, corrected.length))
			: collapsedCaret(corrected, textarea.selectionStart, textarea.selectionEnd)
		if (plan.hold == null) {
			const at = codePointOffset(corrected, caret)
			const tail = Math.max(0, codePointCount(corrected) - at)
			shellCursor = tail === 0 ? null : at
			const data = plan.erase + (plan.insert ?? '') + cursorLeft().repeat(tail)
			if (data) opts.send(data)
			return
		}
		sendTracked(plan.hold, corrected, caret)
		// xterm compares the field in a timeout queued on the key that started this correction.
		// The held text stays until that comparison, and the caret stays where the correction left it.
		showHeld(plan.hold, corrected, caret)
	}
	textarea.addEventListener('beforeinput', onBeforeInput, true)
	container.addEventListener('input', onInput, true)
	container.addEventListener('keydown', onKeyDown, true)
	const stop = () => {
		alive = false
		cancelFlush()
		textarea.removeEventListener('beforeinput', onBeforeInput, true)
		container.removeEventListener('input', onInput, true)
		container.removeEventListener('keydown', onKeyDown, true)
	}
	return Object.assign(stop, {moved, done, typed})
}
