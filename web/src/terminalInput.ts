import {showTerminalBytes, type TerminalTraceNote} from './terminalTrace.ts'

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
const LEFT = '\x1b[D'
// Long enough for a suggestion's arrows and its insert to arrive together, short enough
// that a real cursor move is not held.
const WALK_WAIT_MS = 50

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
// same text, which is where it sits while someone is typing. The phone walks the caret back with
// the left arrow over the letters it is about to replace; those steps delete with backspace, or
// the old letters stay and the next key lands in the middle of them. `walked` is how many of
// those arrows have not been sent yet. A normal key (nothing selected, no walk, or a plain
// backspace) is left for the terminal.
export function terminalAutocorrectPlan(deletion: TerminalDeletion | null, ev: TerminalFieldEvent, walked = 0): TerminalAutocorrectPlan {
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
	// The caret moved left over the ending that this letter replaces. Delete that ending.
	if (start === end && walked > 0 && text) {
		const n = Math.min(Math.floor(walked), ev.value.length)
		if (n > 0) return {deletion: null, erase: BACKSPACE.repeat(n), insert: text, hold: ev.value}
	}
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

// Take a spelling correction before xterm sends the typing field a second time.
// `container` is an ancestor of the field, so its input listener runs first and can stop that send.
export function attachTerminalAutocorrect(
	textarea: HTMLTextAreaElement,
	container: HTMLElement,
	opts: {coarse: () => boolean; send: (data: string) => void; trace?: (note: TerminalTraceNote) => void},
): () => void {
	let deletion: TerminalDeletion | null = null
	let pending: TerminalAutocorrectPlan | null = null
	let alive = true
	// Left arrows the phone used to walk the caret back. Held until the suggestion arrives,
	// then deleted with backspace. A cursor move with no suggestion is sent as the arrow.
	let walked = 0
	let walkTimer: ReturnType<typeof setTimeout> | null = null
	const clearWalk = () => {
		walked = 0
		if (walkTimer == null) return
		clearTimeout(walkTimer)
		walkTimer = null
	}
	const flushWalk = () => {
		walkTimer = null
		const n = walked
		walked = 0
		if (!alive || n <= 0) return
		opts.send(LEFT.repeat(n))
	}
	const fieldNote = () => ({value: textarea.value, start: textarea.selectionStart ?? 0, end: textarea.selectionEnd ?? textarea.selectionStart ?? 0})
	const onKeyDown = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as KeyboardEvent
		const plain = !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey
		const left = plain && (e.key === 'ArrowLeft' || e.key === 'UIKeyInputLeftArrow' || e.keyCode === 37)
		// The old letters are already out of the field. This composition key would make xterm type them again.
		const again = deletion != null && e.keyCode === 229
		opts.trace?.({kind: 'keydown', key: e.key, keyCode: e.keyCode, walked, stopped: left || again, ...fieldNote()})
		if (again) {
			ev.stopPropagation()
			return
		}
		if (!left) return
		ev.stopPropagation()
		walked += 1
		if (walkTimer != null) clearTimeout(walkTimer)
		walkTimer = setTimeout(flushWalk, WALK_WAIT_MS)
	}
	const onBeforeInput = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as InputEvent
		if (typeof e.inputType !== 'string') return
		const plan = terminalAutocorrectPlan(deletion, {
			inputType: e.inputType,
			data: e.data ?? null,
			value: textarea.value,
			start: textarea.selectionStart ?? 0,
			end: textarea.selectionEnd ?? textarea.selectionStart ?? 0,
		}, walked)
		deletion = plan.deletion
		opts.trace?.({
			kind: 'beforeinput',
			inputType: e.inputType,
			data: e.data ?? null,
			range: targetRange(e),
			walked,
			bytes: plan.insert == null ? '' : showTerminalBytes(plan.erase + plan.insert),
			...fieldNote(),
		})
		// The arrows were the walk back to this correction. Do not also move the cursor.
		if (plan.insert != null || plan.deletion) clearWalk()
		if (plan.insert == null) return
		pending = plan
	}
	const onInput = (ev: Event) => {
		const plan = pending
		if (alive && opts.coarse()) {
			const e = ev as InputEvent
			opts.trace?.({kind: 'input', inputType: e.inputType, data: e.data ?? null, stopped: plan != null, ...fieldNote()})
		}
		if (!plan) return
		pending = null
		ev.stopPropagation()
		// One string, so a latched Ctrl or Alt is not applied to the backspaces or the new word.
		// The phone's field is what should end up on screen. Match that, rather than the selection
		// the key reported, which can be shorter than the word it replaced.
		const corrected = textarea.value
		const data = plan.hold == null ? plan.erase + plan.insert : terminalCorrectionBytes(plan.hold, corrected)
		if (data) opts.send(data)
		if (plan.hold == null) return
		const caret = corrected.length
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
	const onKeyUp = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as KeyboardEvent
		opts.trace?.({kind: 'keyup', key: e.key, keyCode: e.keyCode, ...fieldNote()})
	}
	const onComposition = (ev: Event) => {
		if (!alive || !opts.coarse()) return
		const e = ev as CompositionEvent
		opts.trace?.({kind: 'composition', inputType: ev.type, data: e.data ?? null, ...fieldNote()})
	}
	textarea.addEventListener('beforeinput', onBeforeInput, true)
	textarea.addEventListener('compositionstart', onComposition, true)
	textarea.addEventListener('compositionupdate', onComposition, true)
	textarea.addEventListener('compositionend', onComposition, true)
	container.addEventListener('input', onInput, true)
	container.addEventListener('keydown', onKeyDown, true)
	container.addEventListener('keyup', onKeyUp, true)
	return () => {
		alive = false
		clearWalk()
		textarea.removeEventListener('beforeinput', onBeforeInput, true)
		textarea.removeEventListener('compositionstart', onComposition, true)
		textarea.removeEventListener('compositionupdate', onComposition, true)
		textarea.removeEventListener('compositionend', onComposition, true)
		container.removeEventListener('input', onInput, true)
		container.removeEventListener('keydown', onKeyDown, true)
		container.removeEventListener('keyup', onKeyUp, true)
	}
}

function targetRange(ev: InputEvent): string {
	if (typeof ev.getTargetRanges !== 'function') return ''
	const range = ev.getTargetRanges()[0]
	if (!range) return ''
	return `${range.startOffset}-${range.endOffset}`
}
