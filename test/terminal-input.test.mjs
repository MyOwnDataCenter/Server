import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {attachTerminalAutocorrect, forwardTerminalInput, ignoreOpeningFocus, terminalAutocorrectAttribute, terminalAutocorrectPlan, terminalCorrectionBytes} from '../web/src/terminalInput.ts'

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

// Backspace deletes. A left arrow only moves the cursor, which is how "ed" was left behind.
function applyKeys(line, keys) {
	const left = '\x1b[D'
	let cur = line.length
	let i = 0
	while (i < keys.length) {
		if (keys.startsWith(left, i)) {
			cur = Math.max(0, cur - 1)
			i += left.length
			continue
		}
		if (keys[i] === '\x7f') {
			if (cur > 0) {
				line = line.slice(0, cur - 1) + line.slice(cur)
				cur -= 1
			}
			i += 1
			continue
		}
		line = line.slice(0, cur) + keys[i] + line.slice(cur)
		cur += 1
		i += 1
	}
	return line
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

test('walking back over the old spelling deletes it with backspace', () => {
	const field = 'it worked'
	const plan = terminalAutocorrectPlan(null, {inputType: 'insertText', data: 's', value: field, start: field.length - 2, end: field.length - 2}, 2)
	assert.equal(plan.erase, '\x7f\x7f')
	assert.equal(plan.insert, 's')
	assert.equal(applyCorrection(field, plan), 'it works')
	assert.equal(applyKeys(field, plan.erase + plan.insert + '.'), 'it works.')
	assert.equal((plan.erase + plan.insert).includes('\x1b[D'), false)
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

test('a correction records the field and the bytes it will send', () => {
	const notes = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: () => {}, trace: (note) => notes.push(note)})
	ta.value = 'hello wrld'
	ta.selectionStart = 6
	ta.selectionEnd = 10
	ta.fire('beforeinput', {inputType: 'insertText', data: 'world'})
	const before = notes.find((note) => note.kind === 'beforeinput')
	assert.equal(before.value, 'hello wrld')
	assert.equal(before.bytes, '<del><del><del><del>world')
	ta.value = 'hello world'
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(notes.find((note) => note.kind === 'input').stopped, true)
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

test('the key that follows a deleted word is not given to the terminal', () => {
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
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join(''), terminalCorrectionBytes('recieve', 'receive'))
	assert.equal(applyKeys('recieve', sent.join('') + '.'), 'receive.')
})

test('arrows that walk back over a short ending delete it before the new letter', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'it worked'
	const end = ta.value.length
	box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	ta.selectionStart = end - 2
	ta.selectionEnd = end - 2
	ta.fire('beforeinput', {inputType: 'insertText', data: 's'})
	ta.value = 'it works'
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join(''), '\x7f\x7fs')
	assert.equal(applyKeys('it worked', sent.join('') + '.'), 'it works.')
})

test('left arrows that walk back to a suggestion are not sent', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	const detach = attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	ta.value = 'it worked'
	const end = ta.value.length
	const left = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(left.stopped, true)
	ta.selectionStart = end - 'worked'.length
	ta.selectionEnd = end
	ta.fire('beforeinput', {inputType: 'insertText', data: 'works'})
	ta.value = 'it works'
	const input = box.fire('input', {})
	assert.equal(input.stopped, true)
	assert.equal(sent.join('').includes('\x1b[D'), false)
	assert.equal(applyKeys('it worked', sent.join('') + '.'), 'it works.')
	await new Promise((resolve) => setTimeout(resolve, 80))
	assert.equal(sent.join('').includes('\x1b[D'), false)
	detach()
})

test('a left arrow on its own still moves the cursor', async () => {
	const sent = []
	const ta = fakeField()
	const box = fakeField()
	attachTerminalAutocorrect(ta, box, {coarse: () => true, send: (data) => sent.push(data)})
	const left = box.fire('keydown', {key: 'ArrowLeft', keyCode: 37})
	assert.equal(left.stopped, true)
	assert.deepEqual(sent, [])
	await new Promise((resolve) => setTimeout(resolve, 80))
	assert.deepEqual(sent, ['\x1b[D'])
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

test('the terminal screen wires both guards in', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /forwardTerminalInput\(data, focusReportFromUser\)/)
	assert.match(src, /ignoreOpeningFocus\(coarsePointer\(\), performance\.now\(\) - openedAt\.current\)/)
	assert.match(src, /addEventListener\('focus', markFocusReport, true\)/)
	assert.match(src, /addEventListener\('blur', markFocusReport, true\)/)
	assert.doesNotMatch(src, /term\.focus\(\) \/\/ types straight away/)
	assert.match(src, /terminalAutocorrectAttribute\(coarsePointer\(\)\)/)
	assert.match(src, /term\.onData\(typeIntoShell\)/)
	assert.match(src, /attachTerminalAutocorrect\(ta, el, \{coarse: coarsePointer, send: typeIntoShell, trace: trace\.note\}\)/)
	assert.match(src, /if \(coarsePointer\(\)\) trace\.sent\(res\.data\)/)
	assert.match(src, /if \(coarsePointer\(\) && trace\.hot\(\)\) trace\.echo\(traceText\.decode\(bytes\)\)/)
	assert.match(src, /trace\.stop\(\)/)
})

test('the terminal keyboard button follows the visible keyboard when Hide leaves the field focused', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /const fell = phoneKeyboardVisible\(lastInset\) && !open/)
	assert.match(src, /phoneKeyboardVisible\(phoneKeyboardInset\(window\.innerHeight, vv\.height, vv\.offsetTop\)\)/)
	assert.match(src, /if \(kbdSuppress\.current\) return/)
	assert.match(src, /if \(ta && document\.activeElement === ta\) ta\.blur\(\)/)
})
