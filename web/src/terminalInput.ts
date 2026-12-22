import {SEQ} from './terminalKeys.ts'

const FOCUS_IN = '\x1b[I'
const FOCUS_OUT = '\x1b[O'

export function forwardTerminalInput(data: string, fromFocusEvent: boolean): boolean {
	if (data === FOCUS_IN || data === FOCUS_OUT) return fromFocusEvent
	return true
}

export function ignoreOpeningFocus(coarse: boolean, elapsedMs: number, settleMs = 500): boolean {
	return coarse && elapsedMs < settleMs
}

export function terminalAutocorrectAttribute(coarse: boolean): 'on' | 'off' {
	return coarse ? 'on' : 'off'
}

const BACKSPACE = '\x7f'
const LEFT = SEQ.left
const RIGHT = SEQ.right

export function terminalLineChange(seq: string): 'moved' | 'done' | null {
	if (seq === '\r' || seq === '\n' || seq === SEQ.ctrlC || seq === '\x1b\x03') return 'done'
	if (seq === SEQ.tab) return 'moved'
	if (
		seq === SEQ.left || seq === SEQ.right || seq === SEQ.up || seq === SEQ.down || seq === SEQ.home || seq === SEQ.end ||
		seq === '\x1bOA' || seq === '\x1bOB' || seq === '\x1bOC' || seq === '\x1bOD' || seq === '\x1bOH' || seq === '\x1bOF'
	) return 'moved'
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

export type TerminalDeletion = {value: string; start: number; end: number}

export type TerminalAutocorrectPlan = {
	deletion: TerminalDeletion | null
	erase: string
	insert: string | null
	hold: string | null
}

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

function codePointCount(text: string): number {
	return Array.from(text).length
}

function codePointOffset(text: string, utf16: number): number {
	return Array.from(text.slice(0, clamp(utf16, text.length))).length
}

function collapsedCaret(value: string, start: number | null, end: number | null): number {
	if (start == null || end == null || start !== end) return value.length
	return clamp(start, value.length)
}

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
	moved: (seq?: string) => boolean
	done: () => void
	typed: (text: string) => void
}

function movesTheLine(e: KeyboardEvent): boolean {
	if (e.altKey || e.metaKey) return false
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

function caretAfter(value: string, caretUtf16: number, seq: string): number {
	const count = codePointCount(value)
	let at = codePointOffset(value, caretUtf16)
	if (seq === SEQ.left || seq === '\x1bOD') at = Math.max(0, at - 1)
	else if (seq === SEQ.right || seq === '\x1bOC') at = Math.min(count, at + 1)
	else if (seq === SEQ.home || seq === '\x1bOH') at = 0
	else if (seq === SEQ.end || seq === '\x1bOF') at = count
	return utf16At(value, at)
}

export function attachTerminalAutocorrect(
	textarea: HTMLTextAreaElement,
	container: HTMLElement,
	opts: {coarse: () => boolean; send: (data: string) => void; sendKey?: (data: string) => string | void; appCursor?: () => boolean},
): TerminalAutocorrectHandle {
	let deletion: TerminalDeletion | null = null
	let pending: TerminalAutocorrectPlan | null = null
	let alive = true
	let settled = true
	let shellCursor: number | null = null
	let flushTimer: ReturnType<typeof setTimeout> | null = null
	let shrunk: {value: string; caret: number} | null = null
	let park: {value: string; caret: number} | null = null
	let beforeEdit: string | null = null
	let keyDelete = false
	let caretStepped = false
	let heldLine: {shown: string; value: string; caret: number} | null = null
	let holdGen = 0
	let heldEdit: {inputType: string; data: string | null; start: number; end: number} | null = null
	let pendingCaret = 0
	let keyDelivered = false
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
	const sendTracked = (before: string, after: string, caretUtf16: number) => {
		const lead = shellCursor == null ? '' : cursorRight().repeat(Math.max(0, codePointCount(before) - shellCursor))
		const body = terminalCorrectionBytes(before, after)
		const at = codePointOffset(after, caretUtf16)
		const tail = Math.max(0, codePointCount(after) - at)
		shellCursor = tail === 0 ? null : at
		const data = lead + body + cursorLeft().repeat(tail)
		if (data) opts.send(data)
	}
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
		holdClosed = heldLine != null
		heldEdit = null
		settled = true
		shellCursor = null
	}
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
			if (!plan && alive && opts.coarse() && deletion && textarea.value !== deletion.value) {
				shrunk = {
					value: textarea.value,
					caret: collapsedCaret(textarea.value, textarea.selectionStart, textarea.selectionEnd),
				}
				textarea.value = deletion.value
				textarea.selectionStart = textarea.selectionEnd = shrunk.caret
				return
			}
			if (!plan && alive && opts.coarse() && settled && shellCursor != null && beforeEdit != null && textarea.value !== beforeEdit) {
				const prev = beforeEdit
				const next = textarea.value
				const caret = collapsedCaret(next, textarea.selectionStart, textarea.selectionEnd)
				beforeEdit = null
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
