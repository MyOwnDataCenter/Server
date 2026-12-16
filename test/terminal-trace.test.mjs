import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {appendTerminalTrace} from '../server/terminalTrace.mjs'
import {createTerminalTracer, readTerminalEcho, showTerminalBytes} from '../web/src/terminalTrace.ts'

test('sent bytes name a delete and a left arrow differently', () => {
	assert.equal(showTerminalBytes('\x7f\x7fs'), '<del><del>s')
	assert.equal(showTerminalBytes('\x1b[D\x1b[D'), '<left><left>')
	assert.equal(showTerminalBytes('\b \b'), '<bs> <bs>')
})

test('a shell delete clears the old letters and a left arrow leaves them', () => {
	let line = readTerminalEcho({line: '', cursor: 0}, 'hello worked')
	const moved = readTerminalEcho(line, '\x1b[D\x1b[Ds')
	assert.equal(moved.line, 'hello worksd')
	assert.equal(moved.cursor, 'hello works'.length)
	const erased = readTerminalEcho(line, '\b \b\b \bs\x1b[K')
	assert.equal(erased.line, 'hello works')
	assert.equal(erased.cursor, 'hello works'.length)
})

test('echo is kept only just after a key', () => {
	const posted = []
	const trace = createTerminalTracer((events) => posted.push(...events))
	assert.equal(trace.hot(), false)
	trace.echo('hello')
	trace.note({kind: 'keydown', key: 'a'})
	assert.equal(trace.hot(), true)
	trace.echo('a')
	trace.flush()
	assert.equal(posted.find((event) => event.kind === 'echo').line, 'a')
	assert.equal(posted.some((event) => event.kind === 'echo' && event.bytes === 'hello'), false)
})

test('the touch server keeps the trace', async () => {
	const src = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.match(src, /api\.post\('\/terminal\/trace'/)
	assert.match(src, /appendTerminalTrace\(join\(store\.dataDir, 'terminal-trace\.log'\)/)
})

test('a trace is appended as one line per event and clipped', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'term-trace-'))
	const file = join(dir, 'terminal-trace.log')
	try {
		const n = await appendTerminalTrace(file, [
			{kind: 'sent', bytes: '<del><del>s', value: 'x'.repeat(500)},
			{kind: 'nope'},
			'not an event',
		])
		assert.equal(n, 2)
		const text = await readFile(file, 'utf8')
		const rows = text.trim().split('\n').map((line) => JSON.parse(line))
		assert.equal(rows[0].kind, 'sent')
		assert.equal(rows[0].bytes, '<del><del>s')
		assert.equal(rows[0].value.length, 200)
		assert.equal(rows[1].kind, 'note')
		assert.equal(await appendTerminalTrace(file, []), 0)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
