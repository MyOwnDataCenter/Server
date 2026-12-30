import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {describe, test} from 'node:test'

import {isSoftKeyboardDockKey, keepSoftKeyboard, restoreSoftKeyboard} from '../web/src/consoleHelpers.ts'

describe('phone remote desktop dock keys', () => {
	test('tapping a dock key keeps the typing field focused so the keyboard stays up', () => {
		let prevented = 0
		keepSoftKeyboard({preventDefault: () => prevented++})
		assert.equal(prevented, 1)

		const field = {
			focused: 0,
			focus(opts) {
				this.focused++
				this.opts = opts
			},
		}
		restoreSoftKeyboard(field, field)
		assert.equal(field.focused, 0)
		restoreSoftKeyboard(field, null)
		assert.equal(field.focused, 1)
		assert.deepEqual(field.opts, {preventScroll: true})
		restoreSoftKeyboard(null, null)

		const button = {closest: (sel) => (sel === '.console-dock .console-keys button' ? button : null)}
		const paste = {closest: () => null}
		assert.equal(isSoftKeyboardDockKey(button), true)
		assert.equal(isSoftKeyboardDockKey(paste), false)
		assert.equal(isSoftKeyboardDockKey(null), false)
	})

	test('VNC, direct GPU, and terminal dock keys keep the phone keyboard open', async () => {
		const vnc = await readFile(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
		const gpu = await readFile(new URL('../web/src/HyprlandView.tsx', import.meta.url), 'utf8')
		const term = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')

		assert.match(vnc, /keepSoftKeyboard/)
		assert.match(vnc, /restoreSoftKeyboard\(input\.current, document\.activeElement\)/)
		assert.match(vnc, /onMouseDown=\{keepSoftKeyboard\}/)
		assert.match(vnc, /isSoftKeyboardDockKey\(e\.target\)/)
		assert.match(vnc, /if \(keyboardStays\.current\) restoreSoftKeyboard\(input\.current, document\.activeElement\)\n\t\telse r\.focus\(\)/)

		assert.match(gpu, /keepSoftKeyboard/)
		assert.match(gpu, /restoreSoftKeyboard\(phoneInputRef\.current, document\.activeElement\)/)
		assert.match(gpu, /onMouseDown=\{keepSoftKeyboard\}/)
		assert.match(gpu, /isSoftKeyboardDockKey/)

		assert.match(term, /keepSoftKeyboard/)
		assert.match(term, /restoreSoftKeyboard\(termRef\.current\?\.textarea, document\.activeElement\)/)
		assert.match(term, /onMouseDown=\{keepSoftKeyboard\}/)
	})
})
