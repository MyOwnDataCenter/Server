// A Desktop open on the machine it shows hears its own clipboard write come back as a new copy.
// Passing that on again looped and filled the clip book.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {createClipEchoFilter} from '../web/src/consoleHelpers.ts'

test('copies that come back inside a second are echoes, and the instant that second ends is not', () => {
	const echo = createClipEchoFilter()
	echo.wrote('one', 0)
	for (let i = 0; i < 50; i++) assert.equal(echo.isEcho('one', i * 20), true)
	assert.equal(echo.isEcho('one', 999), true)
	assert.equal(echo.isEcho('one', 1_000), false)
})

test('an echo does not move the deadline', () => {
	const echo = createClipEchoFilter()
	echo.wrote('one', 0)
	assert.equal(echo.isEcho('one', 900), true)
	assert.equal(echo.isEcho('one', 999), true)
	assert.equal(echo.isEcho('one', 1_000), false)
})

test('the same text after the window is a new copy', () => {
	const echo = createClipEchoFilter()
	echo.wrote('one', 0)
	assert.equal(echo.isEcho('one', 1_000), false)
	assert.equal(echo.isEcho('one', 60_000), false)
})

test('only the latest text this screen wrote is an echo', () => {
	const echo = createClipEchoFilter()
	echo.wrote('one', 0)
	echo.wrote('two', 10)
	assert.equal(echo.isEcho('one', 20), false)
	assert.equal(echo.isEcho('two', 20), true)
	assert.equal(echo.isEcho('one', 500), false)
})

test('text this screen did not write is never an echo', () => {
	const echo = createClipEchoFilter()
	assert.equal(echo.isEcho('one', 0), false)
	assert.equal(echo.isEcho('one', 20), false)
	assert.equal(echo.isEcho('one', 60_000), false)
})

test('a carriage return and a line break are the same text', () => {
	const echo = createClipEchoFilter()
	echo.wrote('a\r\nb\rc', 0)
	assert.equal(echo.isEcho('a\nb\nc', 10), true)
	echo.wrote('a\nb', 20)
	assert.equal(echo.isEcho('a\r\nb', 30), true)
})

test('the Desktop screen asks before writing or saving a copy, and saves the cleaned text', () => {
	const source = readFileSync(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	const listener = source.slice(source.indexOf("r.addEventListener('clipboard'"), source.indexOf('const pushClipboard'))
	const skip = listener.indexOf('if (echo) return')
	const wrote = listener.indexOf('.wrote(')
	const write = listener.indexOf('writeText(')
	const save = listener.indexOf('clipText(')
	assert.ok(skip > 0)
	assert.ok(listener.indexOf('remoteClip.current = clean') < skip)
	assert.ok(skip < write)
	assert.ok(skip < save)
	assert.ok(wrote > skip)
	assert.ok(wrote < write)
	assert.ok(wrote < save)
	assert.equal(listener.includes('=== remoteClip'), false)
	assert.ok(listener.includes('writeText(clean)'))
	assert.ok(listener.includes("clipText(clean, 'desktop')"))
	const push = source.slice(source.indexOf('const pushClipboard'), source.indexOf('const clipTarget'))
	const paste = source.slice(source.indexOf('const onClipPaste'), source.indexOf("addEventListener('omarchy-clip-paste'"))
	for (const block of [push, paste]) {
		const at = block.indexOf('.wrote(')
		assert.ok(at > 0)
		assert.ok(at < block.indexOf('clipboardPasteFrom('))
	}
})
