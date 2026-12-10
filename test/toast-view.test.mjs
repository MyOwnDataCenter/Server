import assert from 'node:assert/strict'
import {test} from 'node:test'

import {TOAST_LINGER_MS, TOAST_NOTE_MS, applyToastHolds, liveToasts, retryOwnedProblem, sameWaitingProblem, skipWaitingProblem, toastAfterHold, toastBar, toastExpireAt, toastSurface} from '../web/src/toasts/view.ts'

const toast = (over) => ({
	id: 'a',
	text: 'Sent',
	at: 1,
	href: '#/clips',
	expireAt: null,
	level: 'note',
	...over,
})

test('a toast whose time has passed is hidden, and one that waits for a person stays', () => {
	const now = 1_000
	const rows = [
		toast({id: 'old', expireAt: 1_000, at: 1}),
		toast({id: 'soon', expireAt: 1_001, at: 2}),
		toast({id: 'stay', expireAt: null, at: 3}),
	]
	assert.deepEqual(liveToasts(rows, now).map((row) => row.id), ['stay', 'soon'])
})

test('problems sort ahead of notes, and each group is newest first', () => {
	const rows = [
		toast({id: 'note-old', at: 1, level: 'note'}),
		toast({id: 'problem-old', at: 2, level: 'problem'}),
		toast({id: 'note-new', at: 4, level: 'note'}),
		toast({id: 'problem-new', at: 3, level: 'problem'}),
	]
	assert.deepEqual(liveToasts(rows, 10).map((row) => row.id), ['problem-new', 'problem-old', 'note-new', 'note-old'])
})

test('the character speaks when it is on screen, and the box is used when it is covered or hidden', () => {
	assert.equal(toastSurface({floating: true, covered: false}), 'bubble')
	assert.equal(toastSurface({floating: true, covered: true}), 'box')
	assert.equal(toastSurface({floating: false, covered: false}), 'box')
})

test('a note lasts a quarter longer than it used to, and an error waits until it is dismissed', () => {
	assert.equal(TOAST_NOTE_MS, 3_250)
	assert.equal(toastExpireAt(1_000, false), 4_250)
	assert.equal(toastExpireAt(1_000, true), null)
})

test('a hold replaces the server time, and letting go can make it shorter', () => {
	const row = toast({id: 'a', at: 0, expireAt: 10_000})
	const held = applyToastHolds([row], {a: 70_000})
	assert.equal(held[0].expireAt, 70_000)
	const released = applyToastHolds([{...row, expireAt: 70_000}], {a: 8_000})
	assert.equal(released[0].expireAt, 8_000)
	assert.equal(applyToastHolds([row], {})[0], row)
})

test('a waiting problem already on screen is the same toast, and a different sentence is not', () => {
	const full = toast({text: 'The clip book is full. Remove a clip first.', href: null, expireAt: null, level: 'problem'})
	const next = {text: full.text, href: null, expireAt: null, level: 'problem'}
	assert.equal(sameWaitingProblem([full], next), true)
	assert.equal(sameWaitingProblem([full], {...next, text: 'Another problem'}), false)
	assert.equal(sameWaitingProblem([full], {text: full.text, href: null, expireAt: 5_000, level: 'note'}), false)
})

test('a second report of a problem on its way is sent once if that save fails', () => {
	const flight = {id: 'a', again: false}
	const skipped = skipWaitingProblem(flight)
	assert.equal(skipped.id, 'a')
	assert.equal(retryOwnedProblem(flight, 'a', true), false)
	assert.equal(retryOwnedProblem(skipped, 'a', true), true)
	assert.equal(retryOwnedProblem(skipped, 'older', true), false)
	assert.equal(retryOwnedProblem(skipped, 'a', false), false)
	assert.equal(retryOwnedProblem(undefined, 'a', true), false)
})

test('the countdown line starts at the time left, and a long press adds 15 seconds', () => {
	assert.deepEqual(toastBar({at: 0, expireAt: 10_000}, 2_500), {from: 0.75, ms: 7_500})
	assert.equal(toastBar({at: 0, expireAt: null}, 0), null)
	assert.equal(toastAfterHold(7_500, 0, 3_000), 10_500)
	assert.equal(toastAfterHold(7_500, TOAST_LINGER_MS, 3_000), 25_500)
})
