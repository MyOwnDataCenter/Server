// A sleeping tab that wakes should reconnect a down screen, and only then.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {SCREEN_RETRY_MS, bindScreenWake, screenIntervalRetry, screenShouldRetry, screenWakeDue} from '../web/src/screenWake.ts'

test('retry waits until the tab is visible and the screen is down', () => {
	assert.equal(SCREEN_RETRY_MS, 2000)
	assert.equal(screenShouldRetry({visible: true, connected: false, connecting: false, hold: false}), true)
	assert.equal(screenShouldRetry({visible: false, connected: false, connecting: false, hold: false}), false)
	assert.equal(screenShouldRetry({visible: true, connected: true, connecting: false, hold: false}), false)
	assert.equal(screenShouldRetry({visible: true, connected: false, connecting: true, hold: false}), false)
	assert.equal(screenShouldRetry({visible: true, connected: false, connecting: false, hold: true}), false)
})

function fakeTarget() {
	const listeners = new Map()
	return {
		visibilityState: 'hidden',
		addEventListener(type, fn) {
			const list = listeners.get(type) ?? []
			list.push(fn)
			listeners.set(type, list)
		},
		removeEventListener(type, fn) {
			listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== fn))
		},
		emit(type, event = {}) {
			for (const fn of listeners.get(type) ?? []) fn(event)
		},
	}
}

test('a visible wake and a restored page start a reconnect, and a hidden tab does not', async () => {
	const doc = fakeTarget()
	const win = fakeTarget()
	let wakes = 0
	const stop = bindScreenWake({onWake: () => { wakes += 1 }, doc, win})
	doc.emit('visibilitychange')
	assert.equal(wakes, 0)
	doc.visibilityState = 'visible'
	doc.emit('visibilitychange')
	assert.equal(wakes, 1)
	await Promise.resolve()
	win.emit('pageshow', {persisted: false})
	assert.equal(wakes, 1)
	win.emit('pageshow', {persisted: true})
	assert.equal(wakes, 2)
	stop()
	doc.emit('visibilitychange')
	win.emit('pageshow', {persisted: true})
	assert.equal(wakes, 2)
})

test('the terminal reconnects on wake unless the shell has ended', async () => {
	const src = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	assert.match(src, /bindScreenWake/)
	assert.match(src, /screenShouldRetry/)
	assert.match(src, /SCREEN_RETRY_MS/)
	assert.match(src, /state === 'closed'/)
	assert.match(src, /setAttempt\(\(a\) => a \+ 1\)/)
})

test('a held desktop does not retry', () => {
	assert.equal(screenShouldRetry({visible: true, connected: false, connecting: false, hold: true}), false)
})

test('the desktop reconnects on wake unless it was opened elsewhere or signed out', async () => {
	const src = await readFile(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	const view = await readFile(new URL('../web/src/HyprlandView.tsx', import.meta.url), 'utf8')
	assert.match(src, /bindScreenWake/)
	assert.match(src, /screenShouldRetry/)
	assert.match(src, /SCREEN_RETRY_MS/)
	assert.match(src, /state === 'superseded'/)
	assert.match(src, /signedOut/)
	assert.match(view, /bindScreenWake/)
	assert.match(view, /screenShouldRetry/)
	assert.match(view, /SCREEN_RETRY_MS/)
	assert.match(view, /status === 'error'/)
})

test('a wake still reconnects when the socket dropped before React heard about it', () => {
	assert.equal(screenWakeDue({visible: true, connected: true, connecting: false, hold: false, socketDown: true}), true)
	assert.equal(screenWakeDue({visible: true, connected: true, connecting: false, hold: false, socketDown: false}), false)
	assert.equal(screenWakeDue({visible: true, connected: false, connecting: true, hold: false, socketDown: true}), false)
	assert.equal(screenWakeDue({visible: false, connected: true, connecting: false, hold: false, socketDown: true}), false)
})

test('a refused desktop start stays on Try again, and an unreachable check keeps trying', () => {
	assert.equal(screenIntervalRetry({visible: true, connected: false, connecting: false, hold: false, refused: true}), false)
	assert.equal(screenIntervalRetry({visible: true, connected: false, connecting: false, hold: false, refused: false}), true)
})

test('a restore that also becomes visible starts one reconnect', async () => {
	const doc = fakeTarget()
	const win = fakeTarget()
	let wakes = 0
	const stop = bindScreenWake({onWake: () => { wakes += 1 }, doc, win})
	doc.visibilityState = 'visible'
	doc.emit('visibilitychange')
	win.emit('pageshow', {persisted: true})
	await Promise.resolve()
	assert.equal(wakes, 1)
	stop()
})

test('the desktop keeps the VNC reconnect in flight and inspects the socket on wake', async () => {
	const src = await readFile(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	const term = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	const view = await readFile(new URL('../web/src/HyprlandView.tsx', import.meta.url), 'utf8')
	assert.match(src, /screenWakeDue/)
	assert.match(src, /screenIntervalRetry/)
	assert.match(src, /checkFailed/)
	assert.match(src, /checkFailed\.current = !check \|\| check\.status >= 500/, 'a refused desktop is not reopened every 2 seconds')
	assert.doesNotMatch(src, /vncRetryPending\.current = false\n\t+connect\(\)/)
	assert.match(term, /screenWakeDue/)
	assert.match(term, /readyState/)
	assert.match(view, /screenWakeDue/)
	assert.match(view, /readyState/)
})
