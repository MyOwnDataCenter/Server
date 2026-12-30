import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {describe, test} from 'node:test'

import {guestPointer} from '../web/src/consoleHelpers.ts'

const fb = {w: 1280, h: 800}

function landed(point, monitor, count, spans) {
	const mapped = guestPointer(point, monitor, count, fb, spans)
	const desktopW = spans ? Math.max(...spans.map((span) => span.x + span.w)) : fb.w * count
	const desktopH = spans ? Math.max(...spans.map((span) => span.y + span.h)) : fb.h
	return {
		x: Math.round((mapped.x / fb.w) * desktopW),
		y: Math.round((mapped.y / fb.h) * desktopH),
	}
}

function assertLanded(actual, expected) {
	assert.ok(Math.abs(actual.x - expected.x) <= 1, `${actual.x} != ${expected.x}`)
	assert.ok(Math.abs(actual.y - expected.y) <= 1, `${actual.y} != ${expected.y}`)
}

describe('remote desktop pointer placement', () => {
	test('one monitor keeps the move and the click on that screen', () => {
		for (const point of [{x: 40, y: 30}, {x: 640, y: 400}, {x: 1239, y: 769}]) {
			assert.deepEqual(guestPointer(point, 1, 1, fb), point)
			assertLanded(landed(point, 1, 1, null), point)
		}
	})

	test('monitors side by side put each move and click on that screen', () => {
		const spans = [{x: 0, y: 0, w: 1280, h: 800}, {x: 1280, y: 0, w: 1280, h: 800}]
		assertLanded(landed({x: 40, y: 30}, 1, 2, spans), {x: 40, y: 30})
		assertLanded(landed({x: 640, y: 400}, 2, 2, spans), {x: 1920, y: 400})
		assertLanded(landed({x: 1239, y: 769}, 2, 2, spans), {x: 2519, y: 769})
	})

	test('monitors stacked vertically put each move and click on that screen', () => {
		const spans = [{x: 0, y: 0, w: 1280, h: 800}, {x: 0, y: 800, w: 1280, h: 800}]
		assertLanded(landed({x: 40, y: 30}, 1, 2, spans), {x: 40, y: 30})
		assertLanded(landed({x: 640, y: 400}, 2, 2, spans), {x: 640, y: 1200})
		assertLanded(landed({x: 1239, y: 769}, 2, 2, spans), {x: 1239, y: 1569})
	})

	test('the live script checks single, horizontal, and vertical remote desktops', async () => {
		const src = await readFile(new URL('../scripts/test-remote-pointer.mjs', import.meta.url), 'utf8')
		assert.match(src, /'single', 'horizontal', 'vertical'/)
		assert.match(src, /guestPointer\(/)
		assert.match(src, /sendPointer\(vnc\.socket, mapped\.x, mapped\.y, 1\)/)
		assert.match(src, /restoreLayout/)
	})
})
