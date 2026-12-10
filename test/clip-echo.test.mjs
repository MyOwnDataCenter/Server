// A Desktop open on the machine it shows hears its own clipboard write come back as a new copy.
// Passing that on again looped and filled the clip book.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {createClipEchoFilter} from '../web/src/consoleHelpers.ts'

function screen() {
	const echo = createClipEchoFilter()
	let current = ''
	return (text, now) => {
		const seen = echo(text, current, now)
		current = text
		return !seen
	}
}

test('a copy is taken once, however often it comes back', () => {
	const take = screen()
	assert.equal(take('one', 0), true)
	for (let i = 1; i <= 50; i++) assert.equal(take('one', i * 20), false)
	assert.equal(take('one', 60_000), false)
})

test('two quick copies do not echo back and forth', () => {
	const take = screen()
	assert.equal(take('one', 0), true)
	assert.equal(take('two', 10), true)
	for (let i = 1; i <= 50; i++) assert.equal(take(i % 2 ? 'one' : 'two', 10 + i * 20), false)
})

test('copying an earlier text again later is a new copy', () => {
	const take = screen()
	take('one', 0)
	take('two', 100)
	assert.equal(take('one', 10_000), true)
})

test('the Desktop screen asks the filter before writing or saving a copy', () => {
	const source = readFileSync(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	const listener = source.slice(source.indexOf("r.addEventListener('clipboard'"))
	const skip = listener.indexOf('if (echo) return')
	assert.ok(skip > 0)
	assert.ok(skip < listener.indexOf('writeText(text)'))
	assert.ok(skip < listener.indexOf("clipText(text, 'desktop')"))
})
