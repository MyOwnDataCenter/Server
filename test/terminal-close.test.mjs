// A terminal that never connected must not say the shell is still running.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {relayCloseCode} from '../server/app.mjs'
import {sessionEndedActions, tabStripWheel, terminalCloseOutcome, terminalStatusLabel} from '../web/src/terminalClose.ts'

test('a connection that never opened is an error, not a running shell', () => {
	const out = terminalCloseOutcome({opened: false, shellEnded: false, onComputer: false})
	assert.equal(out.state, 'error')
	assert.doesNotMatch(out.message, /still running/)
})

test('a dropped connection says the shell is still running, on the right machine', () => {
	assert.match(terminalCloseOutcome({opened: true, shellEnded: false, onComputer: false}).message, /on the server/)
	assert.match(terminalCloseOutcome({opened: true, shellEnded: false, onComputer: true}).message, /on that computer/)
	assert.equal(terminalCloseOutcome({opened: true, shellEnded: false, onComputer: false}).state, 'lost')
})

test('a shell that ended is closed', () => {
	assert.deepEqual(terminalCloseOutcome({opened: true, shellEnded: true, onComputer: false}), {state: 'closed', message: 'The shell has ended.'})
})

test('an ended session can close its tab when another tab would remain', () => {
	assert.deepEqual(sessionEndedActions(false), [{kind: 'new', label: 'New session'}])
	assert.deepEqual(sessionEndedActions(true), [
		{kind: 'new', label: 'New session'},
		{kind: 'close', label: 'Close tab'},
	])
})

test('a wheel over the tab row scrolls it sideways', () => {
	assert.equal(tabStripWheel(0, 40), 40)
	assert.equal(tabStripWheel(-12, 3), -12)
	assert.equal(tabStripWheel(0, 0), 0)
	assert.equal(tabStripWheel(Number.NaN, 8), 0)
})

test('the web proxy keeps a 1011 close so the page can show why the console failed', () => {
	assert.equal(relayCloseCode(1011), 1011)
	assert.equal(relayCloseCode(1000), 1000)
	assert.equal(relayCloseCode(1008), 1000)
	assert.equal(relayCloseCode(4000), 4000)
})

test('a refused console says why, including when the connector is too old', () => {
	const stale = terminalCloseOutcome({opened: true, shellEnded: false, onComputer: true, code: 1011, reason: 'Update the connector on jules, then open the console again.'})
	assert.equal(stale.state, 'error')
	assert.match(stale.message, /Update the connector on jules/)
	const offline = terminalCloseOutcome({opened: false, shellEnded: false, onComputer: true, code: 1011, reason: 'That computer is offline'})
	assert.equal(offline.state, 'error')
	assert.match(offline.message, /offline/)
	assert.match(terminalCloseOutcome({opened: true, shellEnded: false, onComputer: true, code: 1000, reason: 'The computer went offline'}).message, /still running/)
})

test('status labels cover connecting through failed', () => {
	assert.equal(terminalStatusLabel('connecting'), 'Connecting…')
	assert.equal(terminalStatusLabel('connecting', {attempt: 2}), 'Reconnecting…')
	assert.equal(terminalStatusLabel('connected'), 'Connected')
	assert.equal(terminalStatusLabel('closed'), 'Session ended')
	assert.equal(terminalStatusLabel('lost'), 'Disconnected')
	assert.equal(terminalStatusLabel('error'), 'Failed')
})

test('Terminal.tsx uses it', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /terminalCloseOutcome\(/)
	assert.match(src, /terminalStatusLabel\(/)
	assert.match(src, /bindScreenWake/)
	assert.doesNotMatch(src, /Your shell is still running on the server/)
})
