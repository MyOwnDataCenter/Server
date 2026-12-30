import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {describe, test} from 'node:test'

import {restoreCommand, savedLayout} from '../scripts/remote-pointer-layout.mjs'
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
		assert.match(src, /xrandr --query/)
		assert.match(src, /restoreCommand/)
	})

	test('restore turns a monitor back off when it started off', () => {
		const saved = savedLayout(`Screen 0: minimum 320 x 200, current 1280 x 800, maximum 16384 x 16384
Virtual-1 connected primary 1280x800+0+0 (normal left inverted right x axis y axis) 338mm x 211mm
Virtual-2 connected (normal left inverted right x axis y axis) 0mm x 0mm
`)
		const command = restoreCommand(saved)
		assert.match(command, /--output Virtual-1 --mode 1280x800 --pos 0x0 --primary/)
		assert.match(command, /--output Virtual-2 --off/)
	})

	test('restore keeps a monitor whose position is negative', () => {
		const saved = savedLayout(`Screen 0: minimum 320 x 200, current 2560 x 800, maximum 16384 x 16384
Virtual-1 connected primary 1280x800+0+0 (normal left inverted right x axis y axis) 338mm x 211mm
Virtual-2 connected 1280x800-1280+0 (normal left inverted right x axis y axis) 338mm x 211mm
`)
		const command = restoreCommand(saved)
		assert.match(command, /--output Virtual-2 --mode 1280x800 --pos -1280x0/)
		assert.doesNotMatch(command, /--output Virtual-2 --off/)
	})

	test('restore keeps the primary monitor when it is not listed first', () => {
		const saved = savedLayout(`Screen 0: minimum 320 x 200, current 2560 x 800, maximum 16384 x 16384
Virtual-1 connected 1280x800+1280+0 (normal left inverted right x axis y axis) 338mm x 211mm
Virtual-2 connected primary 1280x800+0+0 (normal left inverted right x axis y axis) 338mm x 211mm
`)
		const command = restoreCommand(saved)
		assert.match(command, /--output Virtual-2 --mode 1280x800 --pos 0x0 --primary/)
		assert.match(command, /--output Virtual-1 --mode 1280x800 --pos 1280x0(?: |$)/)
		assert.doesNotMatch(command, /--output Virtual-1 --mode 1280x800 --pos 1280x0 --primary/)
	})
})
