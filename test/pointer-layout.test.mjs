import assert from 'node:assert/strict'
import {test} from 'node:test'

import {parseDrmPointerSpans, parseXrandrPointerSpans, pointerSpans} from '../omarchyd/pointerLayout.mjs'
import {guestPointer} from '../web/src/consoleHelpers.ts'

const row = `
connector[41]: Virtual-1
	crtc=crtc-0
connector[49]: Virtual-2
	crtc=crtc-1
plane[35]: plane-0
	crtc=crtc-0
	src-pos=1280.000000x800.000000+0.000000+0.000000
plane[43]: plane-2
	crtc=crtc-1
	src-pos=1280.000000x800.000000+1280.000000+0.000000
`

const stack = `
connector[49]: Virtual-2
	crtc=crtc-1
connector[41]: Virtual-1
	crtc=crtc-0
plane[43]: plane-2
	crtc=crtc-1
	src-pos=1280.000000x800.000000+0.000000+800.000000
plane[35]: plane-0
	crtc=crtc-0
	src-pos=1280.000000x800.000000+0.000000+0.000000
`

test('drm scanouts keep each screen’s place, including one above the other', () => {
	assert.deepEqual(parseDrmPointerSpans(row), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 1280, y: 0, w: 1280, h: 800},
	])
	assert.deepEqual(parseDrmPointerSpans(stack), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
	assert.deepEqual(parseDrmPointerSpans(row + '\n' + row).length, 2)
})

test('xrandr positions are used when the kernel does not place the screens', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'Monitors: 2',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+0+800  Virtual-2',
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
	assert.deepEqual(parseXrandrPointerSpans(text)[1], {x: 0, y: 800, w: 1280, h: 800})
})

test('three screens in a row keep each screen’s place', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'connector[57]: Virtual-3',
		'\tcrtc=crtc-2',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+1280.000000+0.000000',
		'plane[51]: plane-4',
		'\tcrtc=crtc-2',
		'\tsrc-pos=1280.000000x800.000000+2560.000000+0.000000',
		'---XRANDR---',
		'Monitors: 3',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+1280+0  Virtual-2',
		' 2: +Virtual-3 1280/325x800/203+2560+0  Virtual-3',
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 1280, y: 0, w: 1280, h: 800},
		{x: 2560, y: 0, w: 1280, h: 800},
	])
})

test('mirrored screens keep the shared rectangle so the pointer is not divided', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'connector[57]: Virtual-3',
		'\tcrtc=crtc-2',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[51]: plane-4',
		'\tcrtc=crtc-2',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'Monitors: 3',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+0+0  Virtual-2',
		' 2: +Virtual-3 1280/325x800/203+0+0  Virtual-3',
	].join('\n')
	const spans = pointerSpans(text)
	assert.deepEqual(spans, [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 0, w: 1280, h: 800},
	])
	const fb = {w: 1280, h: 800}
	assert.deepEqual(guestPointer({x: 640, y: 400}, 1, 3, fb, spans), {x: 640, y: 400})
	assert.deepEqual(guestPointer({x: 640, y: 400}, 2, 3, fb, spans), {x: 640, y: 400})
	assert.deepEqual(guestPointer({x: 100, y: 20}, 3, 3, fb, spans), {x: 100, y: 20})
})
