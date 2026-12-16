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

// On-screen keys that move the shell away from the end of the line being typed,
// and keys that finish that line. A spelling correction is only safe at the end.
export function terminalLineChange(seq: string): 'moved' | 'done' | null {
	if (seq === '\r' || seq === '\n' || seq === SEQ.ctrlC) return 'done'
	if (
		seq === SEQ.left || seq === SEQ.right || seq === SEQ.up || seq === SEQ.down || seq === SEQ.home || seq === SEQ.end ||
		seq === '\x1bOA' || seq === '\x1bOB' || seq === '\x1bOC' || seq === '\x1bOD' || seq === '\x1bOH' || seq === '\x1bOF'
	) return 'moved'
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
export function terminalCorrectionBytes(before: string, after: string): string {
	let i = 0
	const n = Math.min(before.length, after.length)
	while (i < n && before[i] === after[i]) i++
	return BACKSPACE.repeat(before.length - i) + after.slice(i)
}

function clamp(n: number, len: number): number {
	if (!Number.isFinite(n)) return len
	return Math.max(0, Math.min(len, n))
}

// What to send when the phone keyboard replaces a word. The shell's cursor is at the end of the
// same text, which is where it sits while someone is typing. A normal key (nothing selected, or
// a plain backspace) is left for the terminal.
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
			erase: BACKSPACE.repeat(deletion.value.length - start),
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
		erase: BACKSPACE.repeat(ev.value.length - from),
		insert: text + ev.value.slice(to),
		hold: ev.value,
	}
}

export type TerminalAutocorrectHandle = {
	(): void
	moved: () => void
	done: () => void
}

function movesTheLine(e: KeyboardEvent): boolean {
	if (e.altKey || e.metaKey) return false
	if (e.ctrlKey) return e.key === 'p' || e.key === 'n' || e.key === 'a' || e.key === 'e' || e.key === 'b' || e.key === 'f'
	if (e.shiftKey) return false
	return e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown' ||
		e.key === 'Home' || e.key === 'End' ||
		e.key === 'UIKeyInputLeftArrow' || e.key === 'UIKeyInputRightArrow' ||
		e.key === 'UIKeyInputUpArrow' || e.key === 'UIKeyInputDownArrow' ||
		e.keyCode === 37 || e.keyCode === 38 || e.keyCode === 39 || e.keyCode === 40 ||
		e.keyCode === 36 || e.keyCode === 35
}

function endsTheLine(e: KeyboardEvent): boolean {
	if (e.altKey || e.metaKey || e.shiftKey) return false
	if (e.ctrlKey) return e.key === 'c' || e.key === 'C'
	return e.key === 'Enter' || e.keyCode === 13
}

// Take a spelling correction before xterm sends the typing field a second time.
// `container` is an ancestor of the field, so its input listener runs first and can stop that send.
// Corrections wait while the shell cursor is away from the end of this line (arrows, history).
export function attachTerminalAutocorrect(
	textarea: HTMLTextAreaElement,
	container: HTMLElement,
	opts: {coarse: () => boolean; send: (data: string) => void},
): TerminalAutocorrectHandle {
	let deletion: TerminalDeletion | null = null
	let pending: TerminalAutocorrectPlan | null = null
	let alive = true
	// True while the shell cursor is at the end of the hidden field. A cursor or history key clears it.
	let settled = true
	let flushTimer: ReturnType<typeof setTimeout> | null = null
	const cancelFlush = () => {
		if (flushTimer == null) return
		clearTimeout(flushTimer)
		flushTimer = null
	}
	// Send a selection delete the suggestion never replaced.
	// xterm's own follow-up sends one backspace when the field shrinks, and that timeout is already
	// queued ahead of ours. A key that arrives first (Enter, an arrow) still has that timeout pending,
	// so the field is put back for a moment and the whole delete is sent instead.
	const finishDelete = (xtermAteOne: boolean) => {
		const snapshot = deletion
		if (!snapshot) return
		cancelFlush()
		deletion = null
		pending = null
		const short = textarea.value
		const old = snapshot.value
		if (short === old) return
		if (xtermAteOne && short.length < old.length) {
			const data = terminalCorrectionBytes(old.slice(0, -1), short)
			if (data) opts.send(data)
			return
		}
		textarea.value = old
		textarea.selectionStart = textarea.selectionEnd = old.length
		const data = terminalCorrectionBytes(old, short)
		if (data) opts.send(data)
		setTimeout(() => {
			if (!alive || textarea.value !== old) return
			textarea.value = short
			textarea.selectionStart = textarea.selectionEnd = short.length
		}, 0)
	}
	const scheduleFlush = () => {
		cancelFlush()
		flushTimer = setTimeout(() => {
			flushTimer = null
			if (!alive) return
			finishDelete(true)
		}, 0)
	}
	const moved = () => {
		if (!alive) return
		finishDelete(false)
		settled = false
	}
	const done = () => {
		if (!alive) return
		finishDelete(false)
		settled = true
	}
	const onKeyDown = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as KeyboardEvent
		if (movesTheLine(e)) {
			moved()
			return
		}
		if (endsTheLine(e)) {
			done()
			return
		}
		// The old letters are already out of the field. This composition key would make xterm type them again.
		if (settled && deletion != null && e.keyCode === 229) ev.stopPropagation()
	}
	const onBeforeInput = (ev: Event) => {
		if (!alive || !opts.coarse() || !settled) return
		const e = ev as InputEvent
		if (typeof e.inputType !== 'string') return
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
		if (!plan || !alive || !opts.coarse()) return
		pending = null
		ev.stopPropagation()
		// One string, so a latched Ctrl or Alt is not applied to the backspaces or the new word.
		// The phone's field is what should end up on screen. Match that, rather than the selection
		// the key reported, which can be shorter than the word it replaced.
		const corrected = textarea.value
		const caret = textarea.selectionStart === textarea.selectionEnd ? textarea.selectionStart ?? corrected.length : corrected.length
		const body = plan.hold == null ? plan.erase + (plan.insert ?? '') : terminalCorrectionBytes(plan.hold, corrected)
		// The suffix was retyped, so the shell cursor sits at the end. Step back to the phone's caret.
		const data = body + LEFT.repeat(Math.max(0, corrected.length - caret))
		if (data) opts.send(data)
		if (plan.hold == null) return
		textarea.value = plan.hold
		textarea.selectionStart = textarea.selectionEnd = plan.hold.length
		// xterm compares the field in a timeout queued on the key that started this correction.
		// This timeout is queued later, so the comparison sees the held text and sends nothing.
		setTimeout(() => {
			if (!alive || textarea.value !== plan.hold) return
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
