import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {osc52Action, osc52Reply, pasteInto, terminalPasteDecision, terminalPasteText} from '../web/src/terminalPaste.ts'

test('a clipboard paste is taken once so the browser cannot repeat the last character', async () => {
	assert.deepEqual(terminalPasteDecision('hello'), {prevent: true, text: 'hello'})
	assert.deepEqual(terminalPasteDecision('line\n'), {prevent: true, text: 'line\n'})
	assert.deepEqual(terminalPasteDecision(''), {prevent: true, text: ''})
	assert.deepEqual(terminalPasteDecision(null), {prevent: true, text: ''})

	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /terminalPasteDecision\(e\.clipboardData/)
	assert.match(src, /e\.preventDefault\(\)/)
	assert.match(src, /e\.stopPropagation\(\)/)
	assert.match(src, /term\.paste\(decision\.text\)/)
	assert.match(src, /addEventListener\('paste', onPaste, true\)/)
})

test('⌘V is this computer and Ctrl+Shift+V is MODC', async () => {
	const {terminalClipTarget, terminalLocalCopyUsesBrowser} = await import('../web/src/terminalPaste.ts')
	assert.equal(terminalPasteText('from the mac', {text: 'from tmux'}), 'from the mac')
	assert.equal(terminalPasteText('from the mac', {text: 'from tmux'}, 'local'), 'from the mac')
	assert.equal(terminalPasteText('', {text: 'from tmux'}, 'local'), '')
	assert.equal(terminalPasteText('from the mac', {text: 'from tmux'}, 'modc'), 'from tmux')
	assert.equal(terminalPasteText('from the mac', null, 'modc'), '')
	assert.equal(terminalPasteText(null, null), '')

	assert.equal(terminalClipTarget({key: 'v', metaKey: true}), 'local')
	assert.equal(terminalClipTarget({key: 'c', metaKey: true}), 'local')
	assert.equal(terminalClipTarget({key: 'v', metaKey: true, shiftKey: true}), null)
	assert.equal(terminalClipTarget({key: 'C', metaKey: true, shiftKey: true}), null)
	assert.equal(terminalClipTarget({key: 'c', ctrlKey: true, shiftKey: true}), 'modc')
	assert.equal(terminalClipTarget({key: 'v', ctrlKey: true, shiftKey: true}), 'modc')
	assert.equal(terminalClipTarget({key: 'v', ctrlKey: true}), 'local')
	assert.equal(terminalClipTarget({key: 'v', metaKey: true, altKey: true}), null)
	assert.equal(terminalClipTarget({key: 'x', metaKey: true}), null)
	assert.equal(terminalLocalCopyUsesBrowser({metaKey: true}), true)
	assert.equal(terminalLocalCopyUsesBrowser({metaKey: true, shiftKey: true}), false)
	assert.equal(terminalLocalCopyUsesBrowser({ctrlKey: true}), false)

	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /terminalLocalCopyUsesBrowser\(e\)/)
	assert.match(src, /terminalClipTarget\(e\)/)
	assert.match(src, /clipboard-get/)
	assert.match(src, /clipboard-set/)
	assert.match(src, /Copied to MODC/)
	assert.doesNotMatch(src, /keepSharedClip/);
	assert.match(src, /rememberClip\(action\.text\)/);

	assert.deepEqual(osc52Action('c;aGVsbG8='), {type: 'set', text: 'hello'})
	assert.deepEqual(osc52Action('cp;aGVsbG8='), {type: 'set', text: 'hello'})
	assert.deepEqual(osc52Action('c;?'), {type: 'query'})
	assert.deepEqual(osc52Action('c;'), {type: 'set', text: ''})
	assert.equal(osc52Action('nope'), null)
	assert.equal(osc52Action('c;not base64!!'), null)
	assert.equal(osc52Reply('hello'), '\x1b]52;c;aGVsbG8=\x07')
})

test('the paste box inserts at the caret and keeps the text after it', async () => {
	assert.equal(pasteInto('hello', 5, 5, '!'), 'hello!')
	assert.equal(pasteInto('hello', 2, 2, 'X'), 'heXllo')
	assert.equal(pasteInto('hello', 0, 0, 'Z'), 'Zhello')
	assert.equal(pasteInto('hello', 1, 4, 'YY'), 'hYYo')
	assert.equal(pasteInto('abcdef', 4, 2, '-'), 'ab-ef')
	assert.equal(pasteInto('abcd', 1, 3, ''), 'ad')
	assert.equal(pasteInto('', 0, 0, 'hi'), 'hi')

	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /pasteInto\(/)
	assert.doesNotMatch(src, /setPasteText\(\(v\) => v \+ t\)/)
})

test('a terminal’s own answers to a replayed screen are recognised; typing never is', async () => {
	const {isTerminalReply} = await import('../web/src/terminalPaste.ts')
	for (const r of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[0n', '\x1b[?2004;1$y', '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1b]11;rgb:0b0b/0b0b/0e0e\x07', '\x1b]10;rgb:e6e6/e6e6/eaea\x1b\\']) assert.equal(isTerminalReply(r), true, JSON.stringify(r))
	for (const t of ['ls\r', 'c', '\x1b[A', '\x1b[1;5C', '\x03', '1;2c', '\x1b[200~text\x1b[201~']) assert.equal(isTerminalReply(t), false, JSON.stringify(t))
})

test('the answers seen in a reopened terminal (tmux asking what terminal it is) are recognised, together too', async () => {
	const {isTerminalReply} = await import('../web/src/terminalPaste.ts')
	assert.equal(isTerminalReply('\x1b[?1;2c\x1b[>0;276;0c\x1b[?2026;0$y'), true)
	assert.equal(isTerminalReply('\x1b[?2026;0$y'), true)
	assert.equal(isTerminalReply('\x1b[?1;2cls\r'), false, 'typing mixed in is never dropped')
})

test('select text on a phone: wrapped lines joined back, empty rows at the end dropped, the pressed line kept', async () => {
	const {selectableLines} = await import('../web/src/terminalPaste.ts')
	const rows = [
		{text: 'root@vm:~# echo a-very-long-', wrapped: false},
		{text: 'line-that-wrapped', wrapped: true},
		{text: 'a-very-long-line-that-wrapped   ', wrapped: false},
		{text: 'root@vm:~# ', wrapped: false},
		{text: '', wrapped: false},
		{text: '   ', wrapped: false},
	]
	assert.deepEqual(selectableLines(rows, 2), {lines: ['root@vm:~# echo a-very-long-line-that-wrapped', 'a-very-long-line-that-wrapped', 'root@vm:~#'], at: 1})
	assert.equal(selectableLines(rows, 1).at, 0, 'a wrapped row belongs to the line it continues')
	assert.equal(selectableLines(rows, 5).at, 2, 'a press below the last output lands on the last line')
	assert.deepEqual(selectableLines([]), {lines: [], at: 0})

	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /Select text/)
	assert.match(src, /className="term-select-text"/)
	const css = await readFile(new URL('../web/src/styles.css', import.meta.url), 'utf8')
	const rule = css.slice(css.indexOf('.term-select-text {'), css.indexOf('}', css.indexOf('.term-select-text {')))
	assert.match(rule, /-webkit-user-select: text/, 'selectable on iPhone too')
	assert.match(rule, /-webkit-touch-callout: default/, 'with the phone’s own Copy bubble')
	assert.match(css, /--ctrl-section:\s*44px/)
	assert.match(css.slice(css.indexOf('.term-select-bar .btn {'), css.indexOf('}', css.indexOf('.term-select-bar .btn {'))), /min-height:\s*var\(--ctrl-section\)/)
	assert.match(css.slice(css.indexOf('.term-press-paste {'), css.indexOf('}', css.indexOf('.term-press-paste {'))), /min-height:\s*44px/)
})
