import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {attachTerminalAutocorrect, forwardTerminalInput, ignoreOpeningFocus, terminalAutocorrectAttribute, terminalAutocorrectPlan, terminalCorrectionBytes, terminalLineChange} from '../web/src/terminalInput.ts'
import {applyTerminalModifiers} from '../web/src/terminalKeys.ts'

// What xterm does with a phone keyboard's edit of its typing field: keep only a suffix when the
// old text is still inside the new text, otherwise send the field's whole value again.
function xtermFieldDiff(oldValue, newValue) {
	if (newValue === oldValue) return ''
	const diff = newValue.replace(oldValue, '')
	if (newValue.length > oldValue.length) return diff
	if (newValue.length < oldValue.length) return '\x7f'
	return newValue
}

function applyCorrection(line, plan) {
	return line.slice(0, line.length - plan.erase.length) + (plan.insert ?? '')
}

// Backspace deletes one character. Arrows move one character. An emoji is one of those,
// even though it is two UTF-16 units. cur is the UTF-16 caret the phone field uses.
function applyKeysAt(line, keys) {
	const left = '\x1b[D'
	const right = '\x1b[C'
	let chars = Array.from(line)
	let cur = chars.length
	let i = 0
	while (i < keys.length) {
		if (keys.startsWith(left, i) || keys.startsWith('\x1bOD', i)) {
			cur = Math.max(0, cur - 1)
			i += left.length
			continue
		}
		if (keys.startsWith(right, i) || keys.startsWith('\x1bOC', i)) {
			cur = Math.min(chars.length, cur + 1)
			i += right.length
			continue
		}
		if (keys[i] === '\x7f') {
			if (cur > 0) {
				chars.splice(cur - 1, 1)
				cur -= 1
			}
			i += 1
			continue
		}
		const cp = String.fromCodePoint(keys.codePointAt(i))
		chars.splice(cur, 0, cp)
		cur += 1
		i += cp.length
	}
	return {line: chars.join(''), cur: chars.slice(0, cur).join('').length}
}

function applyKeys(line, keys) {
	return applyKeysAt(line, keys).line
}

test('replayed focus reports are not typed into the shell', () => {
	assert.equal(forwardTerminalInput('\x1b[I', false), false)
	assert.equal(forwardTerminalInput('\x1b[O', false), false)
	assert.equal(forwardTerminalInput('\x1b[I', true), true)
	assert.equal(forwardTerminalInput('\x1b[O', true), true)
	assert.equal(forwardTerminalInput('a', false), true)
	assert.equal(forwardTerminalInput('\x1b[A', false), true)
})

test('the tap that opens the terminal is ignored on a phone', () => {
	assert.equal(ignoreOpeningFocus(true, 0), true)
	assert.equal(ignoreOpeningFocus(true, 499), true)
	assert.equal(ignoreOpeningFocus(true, 500), false)
	assert.equal(ignoreOpeningFocus(false, 0), false)
})

test('selecting a spelling suggestion replaces that word and does not send the field again', () => {
	const field = 'hello wrld'
	const plan = terminalAutocorrectPlan(null, {inputType: 'insertText', data: 'world', value: field, start: 6, end: 10})
	assert.equal(applyCorrection(field, plan), 'hello world')
	assert.equal(plan.hold, field)
	assert.equal(xtermFieldDiff(field, 'hello world'), 'hello world')
	assert.equal(xtermFieldDiff(field, plan.hold), '')
})

test('a suggestion that rewrites the whole field is typed once', () => {
	const field = 'git stauts'
	const plan = terminalAutocorrectPlan(null, {inputType: 'insertReplacementText', data: 'git status', value: field, start: 0, end: field.length})
	assert.equal(applyCorrection(field, plan), 'git status')
	assert.notEqual(plan.insert, field + 'git status')
})

test('a correction earlier in the line keeps the words after it', () => {
	const field = 'helo world'
	const plan = terminalAutocorrectPlan(null, {inputType: 'insertText', data: 'hello', value: field, start: 0, end: 4})
	assert.equal(applyCorrection(field, plan), 'hello world')
})

test('a phone that deletes then inserts the correction still replaces only that word', () => {
	const field = 'hello lets'
	const deleted = terminalAutocorrectPlan(null, {inputType: 'deleteContentBackward', data: null, value: field, start: 9, end: 10})
	assert.equal(deleted.insert, null)
	const plan = terminalAutocorrectPlan(deleted.deletion, {inputType: 'insertText', data: "'s ", value: 'hello let', start: 9, end: 9})
	assert.equal(applyCorrection(field, plan), "hello let's ")
	assert.equal(plan.hold, field)
	assert.equal(xtermFieldDiff(field, plan.hold), '')
})

test('a collapsed insert is ordinary typing', () => {
	const plan = terminalAutocorrectPlan(null, {inputType: 'insertText', data: 's', value: 'it worked', start: 7, end: 7})
	assert.equal(plan.insert, null)
	assert.equal(plan.erase, '')
})

test('ordinary typing and a normal backspace stay with the terminal', () => {
	const typed = terminalAutocorrectPlan(null, {inputType: 'insertText', data: 'a', value: 'hell', start: 4, end: 4})
	assert.equal(typed.insert, null)
	assert.equal(typed.erase, '')
	const backspace = terminalAutocorrectPlan(null, {inputType: 'deleteContentBackward', data: null, value: 'hello', start: 5, end: 5})
	assert.equal(backspace.insert, null)
	assert.equal(backspace.deletion, null)
})

test('the phone keyboard may correct spelling; a computer keyboard does not', () => {
	assert.equal(terminalAutocorrectAttribute(true), 'on')
	assert.equal(terminalAutocorrectAttribute(false), 'off')
})

test('a correction in the middle leaves the caret after the new word', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	const keys = sent.join('')
	assert.equal(applyKeys('helo world', keys), 'hello world')
	assert.equal(keys.endsWith('\x1b[D'.repeat(6)), true)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(ta.selectionStart, 5)
})

test('accepting a suggestion sends the correction and then lets the field show it', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const detach = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'hello wrld'
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	assert.deepEqual(sent, [])
	ta.value = 'hello world'
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.deepEqual(sent, ['\x7f\x7f\x7forld'])
	assert.equal(ta.value, 'hello wrld')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(ta.selectionStart, 'hello world'.length)
	detach()
	ta.value = 'hello wrld'
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	box.fire('input', {})
	assert.deepEqual(sent, ['\x7f\x7f\x7forld'])
})

test('the key that follows a deleted word is not given to the terminal', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'recieve'
	const typing = box.fire('keydown', {key: 'Unidentified', keyCode: 229})
	assert.equal(typing.stopped, false)
	ta.selectionStart = 0
	ta.selectionEnd = ta.value.length
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = ''
	ta.selectionStart = 0
	ta.selectionEnd = 0
	const again = box.fire('keydown', {key: 'Unidentified', keyCode: 229})
	assert.equal(again.stopped, true)
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = ta.value.length
	ta.selectionEnd = ta.value.length
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'receive'))
	assert.equal(applyKeys('recieve', sent.join('') + '.'), 'receive.')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'receive'))
})

test('a selection delete with no replacement still reaches the shell', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'recieve'
	ta.selectionStart = 3
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'rec'
	ta.selectionStart = 3
	ta.selectionEnd = 3
	box.fire('input', {})
	// The field is put back so xterm's later diff sends nothing.
	assert.equal(ta.value, 'recieve')
	assert.equal(xtermFieldDiff('recieve', ta.value), '')
	assert.deepEqual(sent, [])
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'rec'))
	assert.equal(applyKeys('recieve', sent.join('')), 'rec')
	assert.equal(ta.value, 'rec')
})

test('a second correction follows the cursor parked in the middle', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	const first = sent.join('')
	// The caret started at the end, so this send is the diff plus the park, and no right arrows.
	assert.equal(first, terminalCorrectionBytes('helo world', 'hello world') + '\x1b[D'.repeat(6))
	ta.value = 'hello world'
	ta.selectionStart = 6
	ta.selectionEnd = 11
	ta.fire('beforeinput', {inputType: 'insertText', data: 'word'})
	ta.value = 'hello word'
	ta.selectionStart = 'hello word'.length
	ta.selectionEnd = 'hello word'.length
	box.fire('input', {})
	const keys = sent.join('')
	const applied = applyKeysAt('helo world', keys)
	assert.equal(applied.line, 'hello word')
	assert.equal(applied.cur, 'hello word'.length)
	assert.equal(keys.slice(first.length).startsWith('\x1b[C'.repeat(6)), true)
	await new Promise((resolve) => setTimeout(resolve, 0))
})

test('a selection delete that is not a suffix parks the caret', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const old = 'hello world'
	const short = 'helworld'
	ta.value = old
	ta.selectionStart = 3
	ta.selectionEnd = 6
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = short
	ta.selectionStart = 3
	ta.selectionEnd = 3
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	const keys = sent.join('')
	assert.equal(keys, terminalCorrectionBytes(old, short) + '\x1b[D'.repeat(short.length - 3))
	const applied = applyKeysAt(old, keys)
	assert.equal(applied.line, short)
	assert.equal(applied.cur, 3)
})

test('a delayed flush sends the whole delete, and xterm sends no extra backspace', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const old = 'hello world'
	const short = 'hello'
	ta.value = old
	ta.selectionStart = 5
	ta.selectionEnd = 11
	// xterm snapshots the field on the composition key, before the delete lands.
	const snap = ta.value
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = short
	ta.selectionStart = short.length
	ta.selectionEnd = short.length
	box.fire('input', {})
	const xtermSent = xtermFieldDiff(snap, ta.value)
	assert.equal(xtermSent, '')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.notEqual(short, old.slice(0, -1))
	assert.equal(sent.join(''), terminalCorrectionBytes(old, short))
	assert.equal(applyKeys(old, xtermSent + sent.join('')), short)
})

test('a flush that only loses the last character sends that backspace itself', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'recieve'
	ta.selectionStart = 6
	ta.selectionEnd = 7
	const snap = ta.value
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'reciev'
	ta.selectionStart = 6
	ta.selectionEnd = 6
	box.fire('input', {})
	assert.equal(xtermFieldDiff(snap, ta.value), '')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(sent.join(''), '\x7f')
	assert.equal(applyKeys('recieve', sent.join('')), 'reciev')
})

test('an emoji suffix parks the caret by code points', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const before = 'hello wrld😀'
	const after = 'hello world😀'
	const caret = 'hello world'.length
	ta.value = before
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	ta.value = after
	ta.selectionStart = caret
	ta.selectionEnd = caret
	box.fire('input', {})
	const arrows = Array.from(after).length - Array.from(after.slice(0, caret)).length
	assert.equal(arrows, 1)
	assert.equal(after.length - caret, 2)
	assert.equal(sent.join(''), terminalCorrectionBytes(before, after) + '\x1b[D'.repeat(arrows))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, after)
	assert.equal(ta.selectionStart, caret)

	const endSent = []
	const endTa = fakeField()
	const endBox = fakeField()
	attachTerminalAutocorrect(endTa, endBox, {coarse: () => true, send: (data) => endSent.push(data)})
	const endBefore = 'hi wrld😀'
	const endAfter = 'hi world😀'
	endTa.value = endBefore
	endTa.selectionStart = 3
	endTa.selectionEnd = 7
	endTa.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	endTa.value = endAfter
	endTa.selectionStart = endAfter.length
	endTa.selectionEnd = endAfter.length
	endBox.fire('input', {})
	assert.equal(endSent.join(''), terminalCorrectionBytes(endBefore, endAfter))
	assert.equal(endSent.join('').includes('\x1b['), false)
})

test('enter after a selection delete sends the whole delete first', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'recieve'
	ta.selectionStart = 3
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'rec'
	ta.selectionStart = 3
	ta.selectionEnd = 3
	box.fire('input', {})
	const enter = box.fire('keydown', {key: 'Enter', keyCode: 13})
	assert.equal(enter.stopped, false)
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'rec'))
	assert.equal(ta.value, 'recieve')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'rec')
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'rec'))
})

test('an arrow after a waiting selection delete moves the caret once', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const old = 'hello world'
	const short = 'helworld'
	ta.value = old
	ta.selectionStart = 3
	ta.selectionEnd = 6
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = short
	ta.selectionStart = 3
	ta.selectionEnd = 3
	box.fire('input', {})
	const left = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(left.stopped, true)
	const keys = sent.join('')
	const parked = terminalCorrectionBytes(old, short) + '\x1b[D'.repeat(short.length - 3)
	assert.equal(keys, parked + '\x1b[D')
	const applied = applyKeysAt(old, keys)
	assert.equal(applied.line, short)
	assert.equal(applied.cur, 2)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, short)
	assert.equal(ta.selectionStart, 2)
})

test('a left arrow stays on the line, and a later move pauses spelling', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const left = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(left.stopped, false)
	handle.moved('\x1b[D')
	await new Promise((resolve) => setTimeout(resolve, 80))
	assert.deepEqual(sent, [])
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(applyKeys('recieve', sent.join('')), 'receive')
	sent.length = 0
	box.fire('keydown', {key: 'Enter', keyCode: 13})
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const again = box.fire('input', {})
	assert.equal(again.stopped, true)
	assert.equal(applyKeys('recieve', sent.join('')), 'receive')
	handle.moved()
	ta.value = 'receive'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'recieve'})
	const afterMove = box.fire('input', {})
	assert.equal(afterMove.stopped, false)
	handle()
})

test('on-screen cursor keys are the same as a keyboard arrow', () => {
	assert.equal(terminalLineChange('\x1b[A'), 'moved')
	assert.equal(terminalLineChange('\x1b[D'), 'moved')
	assert.equal(terminalLineChange('\x1b[H'), 'moved')
	assert.equal(terminalLineChange('\t'), 'moved')
	assert.equal(terminalLineChange('\x03'), 'done')
	assert.equal(terminalLineChange('a'), null)
})

test('a normal key on a phone still reaches the terminal', () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'hell'
	ta.selectionStart = 4
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'o'})
	const input = box.fire('input', {})
	assert.deepEqual(sent, [])
	assert.equal(input.stopped, false)
	assert.equal(ta.value, 'hell')
})

test('a computer keyboard is left alone, even with text selected in the field', () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => false, send: (data) => sent.push(data)})
	ta.value = 'hello wrld'
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	const input = box.fire('input', {})
	assert.deepEqual(sent, [])
	assert.equal(input.stopped, false)
	assert.equal(ta.value, 'hello wrld')
})

function fakeField() {
	const listeners = new Map()
	return {
		value: '',
		selectionStart: 0,
		selectionEnd: 0,
		addEventListener(type, fn) {
			listeners.set(type, [...(listeners.get(type) ?? []), fn])
		},
		removeEventListener(type, fn) {
			listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn))
		},
		fire(type, ev) {
			const event = {...ev, stopped: false, stopPropagation() { this.stopped = true }, stopImmediatePropagation() { this.stopped = true }}
			for (const fn of listeners.get(type) ?? []) fn(event)
			return event
		},
	}
}

test('a correction deletes characters, not UTF-16 units', () => {
	assert.equal(terminalCorrectionBytes('hi😀', 'hi😃'), '\x7f😃')
	assert.equal(terminalCorrectionBytes('a😀b', 'ab'), '\x7f\x7fb')
	assert.equal(applyKeys('a😀b', terminalCorrectionBytes('a😀b', 'ab')), 'ab')
})

test('typing after a parked correction inserts one letter', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(ta.selectionStart, 5)
	const snap = ta.value
	ta.fire('beforeinput', {inputType: 'insertText', data: '!'})
	ta.value = 'hello! world'
	ta.selectionStart = 6
	ta.selectionEnd = 6
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(xtermFieldDiff(snap, ta.value), '')
	const keys = sent.join('')
	const applied = applyKeysAt('helo world', keys)
	assert.equal(applied.line, 'hello! world')
	assert.equal(applied.cur, 6)
	assert.equal(keys.includes('hello! world'), false)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello! world')
	assert.equal(ta.selectionStart, 6)
})

test('a Backspace xterm already sent is not rewritten while the caret is parked', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	const before = sent.join('')
	box.fire('keydown', {key: 'Backspace', keyCode: 8})
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'hell world'
	ta.selectionStart = 4
	ta.selectionEnd = 4
	box.fire('input', {})
	assert.equal(sent.join(''), before)
	assert.equal(ta.value, 'hell world')
	assert.equal(ta.selectionStart, 4)
})

test('Ctrl-I pauses spelling until the next line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	box.fire('keydown', {key: 'i', keyCode: 73, ctrlKey: true})
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, false)
	assert.deepEqual(sent, [])
})

test('a waiting delete sends the following arrow through the key path', async () => {
	const keys = []
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data), sendKey: (data) => keys.push(data)})
	ta.value = 'hello'
	ta.selectionStart = 1
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'ho'
	ta.selectionStart = 1
	ta.selectionEnd = 1
	box.fire('input', {})
	const arrow = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(arrow.stopped, true)
	assert.deepEqual(keys, ['\x1b[D'])
	// The delete itself may walk the caret back. The arrow key is not sent again as a correction.
	assert.equal(sent.join('').endsWith('\x1b[D\x1b[D'), false)
	assert.equal(sent.join('').includes('\x1b[D'), true)
	await new Promise((resolve) => setTimeout(resolve, 0))
})

test('a modified arrow after a waiting delete does not step the caret as a plain arrow', async () => {
	const keys = []
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {
		coarse: () => true,
		send: (data) => sent.push(data),
		sendKey: (data) => {
			const modified = data === '\x1b[D' ? '\x1b[1;5D' : data
			keys.push(modified)
			return modified
		},
	})
	ta.value = 'hello'
	ta.selectionStart = 1
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'ho'
	ta.selectionStart = 1
	ta.selectionEnd = 1
	box.fire('input', {})
	const arrow = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(arrow.stopped, true)
	assert.deepEqual(keys, ['\x1b[1;5D'])
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'ho')
	assert.equal(ta.selectionStart, 1)
})

test('Ctrl-Shift-I does not pause spelling', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	box.fire('keydown', {key: 'I', keyCode: 73, ctrlKey: true, shiftKey: true})
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'receive'))
})

test('a modified cursor key pauses spelling until the next line', () => {
	assert.equal(terminalLineChange('\x1b[1;5D'), 'moved')
	assert.equal(terminalLineChange('\x1b[1;3C'), 'moved')
})

test('a phone Tab pauses spelling until the next line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const tab = box.fire('keydown', {key: 'Tab', keyCode: 9})
	assert.equal(tab.stopped, false)
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, false)
	assert.deepEqual(sent, [])
})

test('an on-screen arrow after a parked correction moves the hidden caret', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(ta.selectionStart, 5)
	handle.moved('\x1b[D')
	assert.equal(ta.selectionStart, 4)
	assert.equal(ta.selectionEnd, 4)
	const snap = ta.value
	ta.fire('beforeinput', {inputType: 'insertText', data: '!'})
	ta.value = 'hell!o world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(xtermFieldDiff(snap, ta.value), '')
	const applied = applyKeysAt('helo world', sent.join(''))
	assert.equal(applied.line, 'hell!o world')
	assert.equal(applied.cur, 5)
	assert.equal(sent.join('').includes('hell!o world'), false)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hell!o world')
	assert.equal(ta.selectionStart, 5)
	handle()
})

test('a parked correction uses application cursor arrows when that mode is on', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data), appCursor: () => true})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	const keys = sent.join('')
	assert.equal(keys.includes('\x1b[D'), false)
	assert.equal(keys.includes('\x1b[C'), false)
	assert.equal(keys.endsWith('\x1bOD'.repeat(6)), true)
	const applied = applyKeysAt('helo world', keys)
	assert.equal(applied.line, 'hello world')
	assert.equal(applied.cur, 5)
	await new Promise((resolve) => setTimeout(resolve, 0))
})

test('a plain arrow does not resume spelling after history or Tab', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	handle.moved('\x1b[A')
	handle.moved('\x1b[D')
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, false)
	assert.deepEqual(sent, [])
	handle()
})

test('a ranged delete leaves the caret where the replacement belongs', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'hello wrld'
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'hello '
	ta.selectionStart = 6
	ta.selectionEnd = 6
	box.fire('input', {})
	assert.equal(ta.value, 'hello wrld')
	assert.equal(ta.selectionStart, 6)
	assert.equal(ta.selectionEnd, 6)
	const at = ta.selectionStart
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	ta.value = ta.value.slice(0, at) + 'world' + ta.value.slice(ta.selectionEnd)
	ta.selectionStart = ta.selectionEnd = at + 'world'.length
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(applyKeys('hello wrld', sent.join('')), 'hello world')
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
})

test('a key that lands while a correction is held stays on the corrected line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	const at = ta.selectionStart
	ta.fire('beforeinput', {inputType: 'insertText', data: '!'})
	ta.value = ta.value.slice(0, at) + '!' + ta.value.slice(ta.selectionEnd)
	ta.selectionStart = ta.selectionEnd = at + 1
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello! world')
	assert.equal(ta.selectionStart, 6)
	const applied = applyKeysAt('helo world', sent.join(''))
	assert.equal(applied.line, 'hello! world')
	assert.equal(applied.cur, 6)
})

test('Ctrl-B after a waiting delete stays a control key', async () => {
	const keys = []
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data), sendKey: (data) => { keys.push(data); return data }})
	ta.value = 'hello'
	ta.selectionStart = 1
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'ho'
	ta.selectionStart = 1
	ta.selectionEnd = 1
	box.fire('input', {})
	const ev = box.fire('keydown', {key: 'b', keyCode: 66, ctrlKey: true})
	assert.equal(ev.stopped, false)
	assert.deepEqual(keys, [])
	assert.equal(sent.join('').includes('\x1b[D'), true)
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	const input = box.fire('input', {})
	assert.equal(input.stopped, false)
})

test('an on-screen slash after a parked correction stays in the hidden line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	handle.typed('/')
	assert.equal(ta.value, 'hello/ world')
	assert.equal(ta.selectionStart, 6)
	ta.fire('beforeinput', {inputType: 'insertText', data: 'x'})
	ta.value = 'hello/x world'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello/x world')
	assert.equal(ta.selectionStart, 7)
	handle()
})

test('a modified on-screen key pauses spelling until the next line', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	const sendSeq = src.slice(src.indexOf('const sendSeq'), src.indexOf('const toggleKeyboard'))
	assert.match(sendSeq, /terminalLineChange\(res\.data\)/)
	assert.doesNotMatch(sendSeq, /terminalLineChange\(seq\)/)
	assert.match(sendSeq, /phoneLine\.current\.moved\(\)/)
	const cases = [
		['|', {ctrl: false, alt: true}, '\x1b|'],
		['~', {ctrl: false, alt: true}, '\x1b~'],
		['/', {ctrl: false, alt: true}, '\x1b/'],
		['-', {ctrl: false, alt: true}, '\x1b-'],
		['/', {ctrl: true, alt: false}, '\x1f'],
	]
	for (const [seq, mods, bytes] of cases) {
		const sent = []
		const ta = fakeField()
		const box = fakeField()
		const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
		ta.value = 'recieve'
		ta.selectionStart = 7
		ta.selectionEnd = 7
		const res = applyTerminalModifiers(seq, mods, {applyAppCursor: true})
		assert.equal(res.data, bytes)
		const change = terminalLineChange(res.data)
		if (change === 'moved') handle.moved(res.data)
		else if (change === 'done') handle.done()
		else if (res.data.length === 1 && res.data >= ' ' && res.data !== '\x7f') handle.typed(res.data)
		else handle.moved()
		ta.selectionStart = 0
		ta.selectionEnd = 7
		ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
		ta.value = 'receive'
		ta.selectionStart = 7
		ta.selectionEnd = 7
		const input = box.fire('input', {})
		assert.equal(input.stopped, false)
		assert.deepEqual(sent, [])
		handle()
	}
})

test('a latched Ctrl-Alt letter pauses spelling on the stale field', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	const typeInto = src.slice(src.indexOf('const typeIntoShell'), src.indexOf('term.onData((data) => typeIntoShell(data))'))
	// typeIntoShell ends the line only when the raw key is Enter or Ctrl-C.
	// A typed letter that became ESC ETX still sits in the hidden field.
	const sentEscEndsLine = typeInto.includes("res.data === '\\x1b\\x03'")
	for (const letter of ['c', 'C']) {
		const sent = []
		const ta = fakeField()
		const box = fakeField()
		const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
		ta.value = 'recieve' + letter
		ta.selectionStart = ta.value.length
		ta.selectionEnd = ta.value.length
		const res = applyTerminalModifiers(letter, {ctrl: true, alt: true})
		assert.equal(res.data, '\x1b\x03')
		const change = terminalLineChange(res.data)
		if (change === 'moved') handle.moved(res.data)
		else if (change === 'done') {
			if (letter === '\r' || letter === '\n' || letter === '\x03' || letter === '\x1b\x03' || sentEscEndsLine) handle.done()
			else handle.moved()
		}
		ta.selectionStart = 0
		ta.selectionEnd = ta.value.length
		ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
		ta.value = 'receive'
		ta.selectionStart = 7
		ta.selectionEnd = 7
		const input = box.fire('input', {})
		assert.equal(input.stopped, false)
		assert.deepEqual(sent, [])
		handle()
	}
})

test('Alt with on-screen Ctrl-C ends the line so the next command can correct', async () => {
	const res = applyTerminalModifiers('\x03', {ctrl: false, alt: true}, {applyAppCursor: true})
	assert.equal(res.data, '\x1b\x03')
	assert.equal(terminalLineChange(res.data), 'done')
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'sleep'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	const change = terminalLineChange(res.data)
	if (change === 'moved') handle.moved(res.data)
	else if (change === 'done') handle.done()
	else if (res.data.length === 1 && res.data >= ' ' && res.data !== '\x7f') handle.typed(res.data)
	else handle.moved()
	ta.value = 'recieve'
	ta.selectionStart = 0
	ta.selectionEnd = 7
	ta.fire('beforeinput', {inputType: 'insertText', data: 'receive'})
	ta.value = 'receive'
	ta.selectionStart = 7
	ta.selectionEnd = 7
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'receive'))
	handle()
})

test('a suggestion during a held correction replaces the corrected line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo wrld'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello wrld'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.selectionStart = 5
	ta.selectionEnd = 9
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'helo '
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	ta.value = 'helo world'
	ta.selectionStart = 10
	ta.selectionEnd = 10
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(applyKeys('helo wrld', sent.join('')), 'hello world')
})

test('a held suggestion that replaces a selection uses that range', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo wrld'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello wrld'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.selectionStart = 5
	ta.selectionEnd = 9
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	ta.value = 'helo world'
	ta.selectionStart = 10
	ta.selectionEnd = 10
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello world')
	assert.equal(applyKeys('helo wrld', sent.join('')), 'hello world')
})

test('a held range delete keeps the selected duplicate', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'the the wrld'
	ta.selectionStart = 8
	ta.selectionEnd = 12
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	ta.value = 'the the world'
	ta.selectionStart = 13
	ta.selectionEnd = 13
	box.fire('input', {})
	ta.selectionStart = 0
	ta.selectionEnd = 3
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = ' the wrld'
	ta.selectionStart = 0
	ta.selectionEnd = 0
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, ' the world')
	assert.equal(applyKeys('the the wrld', sent.join('')), ' the world')
})

test('a held selection after an inserted letter keeps that letter', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.selectionStart = 3
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'hel world'
	ta.selectionStart = 3
	ta.selectionEnd = 3
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hell world')
	assert.equal(applyKeys('helo world', sent.join('')), 'hell world')
})

test('a held selection that ends at an inserted letter keeps that letter', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.selectionStart = 0
	ta.selectionEnd = 3
	ta.fire('beforeinput', {inputType: 'deleteContentBackward', data: null})
	ta.value = 'o world'
	ta.selectionStart = 0
	ta.selectionEnd = 0
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'lo world')
	assert.equal(applyKeys('helo world', sent.join('')), 'lo world')
})

test('a skipped hold restore does not rewrite the next line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	ta.value = 'changed'
	await new Promise((resolve) => setTimeout(resolve, 0))
	handle.done()
	const before = sent.join('')
	ta.value = ''
	ta.selectionStart = 0
	ta.selectionEnd = 0
	ta.fire('beforeinput', {inputType: 'insertText', data: 'a'})
	ta.value = 'a'
	ta.selectionStart = 1
	ta.selectionEnd = 1
	const input = box.fire('input', {})
	assert.equal(input.stopped, false)
	assert.equal(sent.join(''), before)
	assert.equal(ta.value, 'a')
	handle()
})

test('a closed hold that fails to restore still corrects the next line', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const handle = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	handle.done()
	ta.value = 'changed'
	await new Promise((resolve) => setTimeout(resolve, 0))
	handle.done()
	ta.value = 'helo'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	box.fire('keydown', {key: 'Unidentified', keyCode: 229})
	ta.fire('beforeinput', {inputType: 'insertText', data: '!'})
	ta.value = 'helo!'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hello!')
	assert.equal(sent.join('').endsWith('!'), true)
	handle()
})

test('a hardware key during a hold is not sent again', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'helo world'
	ta.selectionStart = 0
	ta.selectionEnd = 4
	ta.fire('beforeinput', {inputType: 'insertText', data: 'hello'})
	ta.value = 'hello world'
	ta.selectionStart = 5
	ta.selectionEnd = 5
	box.fire('input', {})
	const before = sent.join('')
	box.fire('keydown', {key: 'x', keyCode: 88})
	const at = ta.selectionStart
	ta.fire('beforeinput', {inputType: 'insertText', data: 'x'})
	ta.value = ta.value.slice(0, at) + 'x' + ta.value.slice(ta.selectionEnd)
	ta.selectionStart = ta.selectionEnd = at + 1
	box.fire('input', {})
	assert.equal(sent.join(''), before)
	await new Promise((resolve) => setTimeout(resolve, 0))
	assert.equal(ta.value, 'hellox world')
	assert.equal(ta.selectionStart, 6)
})

test('the terminal screen wires both guards in', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /forwardTerminalInput\(data, focusReportFromUser\)/)
	assert.match(src, /ignoreOpeningFocus\(coarsePointer\(\), performance\.now\(\) - openedAt\.current\)/)
	assert.match(src, /addEventListener\('focus', markFocusReport, true\)/)
	assert.match(src, /addEventListener\('blur', markFocusReport, true\)/)
	assert.doesNotMatch(src, /term\.focus\(\) \/\/ types straight away/)
	assert.match(src, /terminalAutocorrectAttribute\(coarsePointer\(\)\)/)
	assert.match(src, /term\.onData\(\(data\) => typeIntoShell\(data\)\)/)
	assert.match(src, /const sendCorrection = \(data: string\) => typeIntoShell\(data, false\)/)
	assert.match(src, /attachTerminalAutocorrect\(ta, el, \{coarse: coarsePointer, send: sendCorrection, sendKey, appCursor: \(\) => term\.modes\.applicationCursorKeysMode\}\)/)
	assert.match(src, /if \(change === 'moved'\) phoneLine\.current\.moved\(res\.data\)/)
	assert.match(src, /phoneLine\.current\.typed\(res\.data\)/)
	assert.match(src, /if \(!keys\) \{\n\t\t\t\tsend\(data\)\n\t\t\t\treturn data\n\t\t\t\}/)
	assert.match(src, /terminalLineChange\(res\.data\)/)
	assert.match(src, /if \(data === '\\r' \|\| data === '\\n' \|\| data === SEQ\.ctrlC \|\| data === '\\x1b\\x03'\) phoneLine\.current\.done\(\)/)
	assert.doesNotMatch(src, /res\.data === '\\x1b\\x03'/)
	assert.match(src, /else phoneLine\.current\.moved\(\)/)
	assert.doesNotMatch(src, /terminalLineChange\(seq\)/)
	assert.equal(terminalLineChange('\t'), 'moved')
	assert.doesNotMatch(src, /terminalTrace/)
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.doesNotMatch(app, /terminal\/trace/)
	assert.doesNotMatch(app, /terminalTrace/)
})

test('the terminal keyboard button follows the visible keyboard when Hide leaves the field focused', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /const fell = phoneKeyboardVisible\(lastInset\) && !open/)
	assert.match(src, /phoneKeyboardVisible\(phoneKeyboardInset\(window\.innerHeight, vv\.height, vv\.offsetTop\)\)/)
	assert.match(src, /if \(kbdSuppress\.current\) return/)
	assert.match(src, /if \(ta && document\.activeElement === ta\) ta\.blur\(\)/)
})
