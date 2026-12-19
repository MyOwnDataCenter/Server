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
	if (seq === '\r' || seq === '\n' || seq === SEQ.ctrlC) return 'done'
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
		textarea.value = old
		textarea.selectionStart = textarea.selectionEnd = old.length
		sendTracked(old, short, caret)
		park = {value: short, caret}
		setTimeout(() => {
			if (!alive || !park || textarea.value !== old) return
			textarea.value = park.value
			textarea.selectionStart = textarea.selectionEnd = park.caret
			park = null
		}, 0)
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
		if (park) park.caret = caretAfter(park.value, park.caret, seq)
		else {
			const start = textarea.selectionStart ?? textarea.value.length
			const next = caretAfter(textarea.value, start, seq)
			textarea.selectionStart = textarea.selectionEnd = next
		}
		const value = park?.value ?? textarea.value
		const caret = park?.caret ?? textarea.selectionStart ?? value.length
		const at = codePointOffset(value, caret ?? value.length)
		shellCursor = at >= codePointCount(value) ? null : at
		settled = true
	}
	const moved = (seq?: string) => {
		if (!alive) return false
		const flushed = finishDelete()
		// Left, right, home, and end stay on this line. Keep the hidden caret with
		// the shell so the next character is not inserted where the caret used to be.
		if (seq && plainStep(seq)) {
			syncCaret(seq)
			return flushed
		}
		settled = false
		shellCursor = null
		return flushed
	}
	const done = () => {
		if (!alive) return
		finishDelete()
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
			// Pause here. The caret follows the bytes that are actually sent, which
			// a latched Ctrl or Alt can change after this keydown.
			const flushed = moved()
			// The delete already parked the shell. This arrow is sent once, here,
			// so xterm does not move the cursor a second time.
			if (flushed && seq) {
				ev.stopPropagation()
				// This arrow is a real key. A latched Ctrl or Alt belongs to it.
				const sent = (opts.sendKey ?? opts.send)(seq)
				const bytes = typeof sent === 'string' ? sent : seq
				// Move the hidden caret only for the plain arrow. A modified cursor
				// key does not step one character, and spelling is already paused.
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
		// The old letters are already out of the field. This composition key would make xterm type them again.
		if (settled && deletion != null && e.keyCode === 229) ev.stopPropagation()
	}
	const onBeforeInput = (ev: Event) => {
		if (!alive || !opts.coarse() || !settled) return
		const e = ev as InputEvent
		if (typeof e.inputType !== 'string') return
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
		if (!plan || !alive || !opts.coarse()) {
			// A ranged delete shrank the field. Put the snapshot back before xterm
			// compares it, so xterm does not also send a backspace.
			if (!plan && alive && opts.coarse() && deletion && textarea.value !== deletion.value) {
				shrunk = {
					value: textarea.value,
					caret: collapsedCaret(textarea.value, textarea.selectionStart, textarea.selectionEnd),
				}
				textarea.value = deletion.value
				textarea.selectionStart = textarea.selectionEnd = deletion.value.length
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
				textarea.value = prev
				textarea.selectionStart = textarea.selectionEnd = prev.length
				park = {value: next, caret}
				setTimeout(() => {
					if (!alive || !park || textarea.value !== prev) return
					textarea.value = park.value
					textarea.selectionStart = textarea.selectionEnd = park.caret
					park = null
				}, 0)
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
		const corrected = textarea.value
		const caret = collapsedCaret(corrected, textarea.selectionStart, textarea.selectionEnd)
		if (plan.hold == null) {
			const at = codePointOffset(corrected, caret)
			const tail = Math.max(0, codePointCount(corrected) - at)
			shellCursor = tail === 0 ? null : at
			const data = plan.erase + (plan.insert ?? '') + cursorLeft().repeat(tail)
			if (data) opts.send(data)
			return
		}
		sendTracked(plan.hold, corrected, caret)
		const held = plan.hold
		textarea.value = held
		textarea.selectionStart = textarea.selectionEnd = held.length
		// xterm compares the field in a timeout queued on the key that started this correction.
		// This timeout is queued later, so the comparison sees the held text and sends nothing.
		setTimeout(() => {
			if (!alive || textarea.value !== held) return
			textarea.value = corrected
			textarea.selectionStart = textarea.selectionEnd = caret
		}, 0)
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
	return Object.assign(stop, {moved, done})
}
