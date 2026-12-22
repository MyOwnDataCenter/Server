import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {apcaContrast, contrastRatio} from '../web/src/theme/contrast.ts'
import {applyShade, coverPixel, easeProgress, lerpRgb, linearShade, pixelsBehind, shadeMultiplier, wallBlurAmount, wallInkChoice, wallInkVote, WALL_INK_BIAS, WALL_INK_BLUR_PX, WALL_INK_EASE_MS, WALL_INK_LEAD, WALL_INK_READABLE, WALL_INK_SELECTOR} from '../web/src/theme/wallInk.ts'

const CSS = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
const APP = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
const GUIDE = readFileSync(new URL('../docs/style-guide.md', import.meta.url), 'utf8')

const white = [255, 255, 255]
const ink = [12, 12, 16]
const photo = (fill) => ({
	data: new Uint8ClampedArray([fill, fill, fill, 255]),
	sw: 1,
	sh: 1,
	imgW: 1,
	imgH: 1,
})

test('the shade matches the backdrop gradient and is heavier toward the bottom', () => {
	assert.match(CSS, /linear-gradient\(180deg, rgba\(0, 0, 0, 0\.12\) 0%, rgba\(0, 0, 0, 0\.38\) 38%, rgba\(0, 0, 0, 0\.72\) 100%\)/)
	assert.match(CSS, /radial-gradient\(120% 60% at 50% 0%, transparent 0%, rgba\(0, 0, 0, 0\.25\) 100%\)/)
	assert.equal(linearShade(0), 0.12)
	assert.equal(linearShade(0.38), 0.38)
	assert.equal(linearShade(1), 0.72)
	assert.ok(shadeMultiplier(0.5, 0) > shadeMultiplier(0.5, 1))
	assert.deepEqual(applyShade(white, 0.5, 0), [224, 224, 224])
})

test('cover maps the centre of the wall onto the centre of the photo', () => {
	const hit = coverPixel(200, 400, 100, 100, 100, 200)
	assert.deepEqual(hit, {x: 50, y: 50})
	const edge = coverPixel(200, 400, 100, 100, 0, 0)
	assert.ok(edge.x >= 0 && edge.y >= 0 && edge.x <= 100 && edge.y <= 100)
})

test('white text on a bright photo takes the card colour, and the bottom shade keeps it white', () => {
	const wall = {left: -40, top: -40, width: 400, height: 800}
	const backdrop = {left: 0, top: 0, width: 320, height: 720}
	const top = pixelsBehind({bitmap: photo(255), solid: null, points: [{x: 160, y: 20}], wall, backdrop, shade: true})
	const bottom = pixelsBehind({bitmap: photo(255), solid: null, points: [{x: 160, y: 700}], wall, backdrop, shade: true})
	assert.equal(wallInkVote(white, ink, top), 'panel')
	assert.equal(wallInkVote(white, ink, bottom), 'theme')
	assert.ok(Math.abs(apcaContrast(white, bottom[0])) >= WALL_INK_READABLE)
	assert.ok(Math.abs(apcaContrast(white, top[0])) < WALL_INK_READABLE)
})

test('dark text on a dark photo takes the light card colour', () => {
	const theme = [76, 79, 105]
	const panel = [255, 255, 255]
	const behind = [18, 18, 22]
	assert.equal(wallInkChoice(theme, panel, behind), 'panel')
	assert.equal(wallInkChoice(theme, panel, [242, 242, 239]), 'theme')
})

test('linen on a medium blue stays, even when a luminance ratio prefers the darker card', () => {
	const linen = [0xeb, 0xdb, 0xb2]
	const card = [0x32, 0x30, 0x2f]
	const blue = [0x5c, 0x7c, 0xfa]
	assert.ok(contrastRatio(card, blue) > contrastRatio(linen, blue))
	assert.ok(Math.abs(apcaContrast(linen, blue)) > Math.abs(apcaContrast(card, blue)))
	assert.equal(wallInkChoice(linen, card, blue), 'theme')
	assert.equal(wallInkChoice(linen, card, blue, 'panel'), 'theme')
})

test('a line that took the card colour returns once the theme colour is as clear', () => {
	const mid = [118, 118, 118]
	assert.ok(Math.abs(apcaContrast(white, mid)) >= WALL_INK_READABLE)
	assert.equal(wallInkChoice(white, ink, mid, 'theme'), 'theme')
	assert.equal(wallInkChoice(white, ink, mid, 'panel'), 'theme')
	assert.equal(wallInkChoice(white, ink, [0, 0, 0], 'panel'), 'theme')
	assert.equal(WALL_INK_LEAD, 10)
})

test('a solid backdrop uses that one colour', () => {
	const behind = pixelsBehind({
		bitmap: null,
		solid: [250, 250, 250],
		points: [{x: 10, y: 10}, {x: 20, y: 12}],
		wall: null,
		backdrop: {left: 0, top: 0, width: 100, height: 100},
		shade: false,
	})
	assert.deepEqual(behind, [[250, 250, 250], [250, 250, 250]])
	assert.equal(wallInkVote(white, ink, behind), 'panel')
})

test('the phone shell watches the lines that sit on the picture', () => {
	assert.match(APP, /<WallInk \/>/)
	assert.match(WALL_INK_SELECTOR, /h1\.title/)
	assert.match(WALL_INK_SELECTOR, /\.on-wall/)
	assert.match(GUIDE, /follows the picture as the page scrolls/)
	assert.match(GUIDE, /eases to the card colour/)
	assert.match(GUIDE, /soft blur eases in behind that line/)
	assert.match(GUIDE, /linen colour on a medium blue/)
	assert.match(CSS, /--ease:\s*cubic-bezier\(0\.2,\s*0\.8,\s*0\.2,\s*1\)/)
	assert.match(CSS, /\[data-wall-blur\]::before/)
	assert.match(CSS, /mask-image:/)
	assert.equal(WALL_INK_BIAS, 0.6)
	assert.equal(WALL_INK_BLUR_PX, 20)
})

test('an even split keeps the theme colour, and the card colour waits for about a 60/40 split', () => {
	const half = [...Array.from({length: 5}, () => white), ...Array.from({length: 5}, () => [0, 0, 0])]
	const sixty = [...Array.from({length: 6}, () => white), ...Array.from({length: 4}, () => [0, 0, 0])]
	const mostly = [...Array.from({length: 8}, () => white), ...Array.from({length: 2}, () => [0, 0, 0])]
	const bright = Array.from({length: 8}, () => white)
	assert.equal(wallInkVote(white, ink, half), 'theme')
	assert.equal(wallInkVote(white, ink, sixty), 'panel')
	assert.equal(wallInkVote(white, ink, mostly), 'panel')
	assert.equal(wallInkVote(white, ink, bright), 'panel')
	assert.equal(wallInkVote(white, ink, half, 'panel'), 'panel')
	assert.equal(wallInkVote(white, ink, [...Array.from({length: 4}, () => white), ...Array.from({length: 6}, () => [0, 0, 0])], 'panel'), 'theme')
})

test('a line on both a light and a dark patch asks for a blur, and a solid patch does not', () => {
	const bright = Array.from({length: 12}, () => white)
	const dark = Array.from({length: 12}, () => [0, 0, 0])
	const split = [...Array.from({length: 6}, () => white), ...Array.from({length: 6}, () => [0, 0, 0])]
	const edge = [...Array.from({length: 10}, () => white), ...Array.from({length: 2}, () => [0, 0, 0])]
	const speck = [...Array.from({length: 11}, () => white), [0, 0, 0]]
	assert.equal(wallBlurAmount(white, ink, bright), 0)
	assert.equal(wallBlurAmount(white, ink, dark), 0)
	assert.equal(wallBlurAmount(white, ink, split), 1)
	assert.ok(wallBlurAmount(white, ink, edge) > 0.5 && wallBlurAmount(white, ink, edge) < 1)
	assert.equal(wallBlurAmount(white, ink, speck), 0)
	assert.ok(wallBlurAmount(white, ink, speck, true) > 0)
})

test('a colour change eases on the app curve instead of popping', () => {
	assert.equal(WALL_INK_EASE_MS, 240)
	assert.equal(easeProgress(0), 0)
	assert.equal(easeProgress(-20), 0)
	assert.equal(easeProgress(WALL_INK_EASE_MS), 1)
	assert.equal(easeProgress(WALL_INK_EASE_MS + 80), 1)
	const early = easeProgress(WALL_INK_EASE_MS * 0.25)
	assert.ok(early > 0.25 && early < 1, `early ease ${early} should lead a straight line`)
	let prev = 0
	for (let ms = 0; ms <= WALL_INK_EASE_MS; ms += 16) {
		const next = easeProgress(ms)
		assert.ok(next + 1e-9 >= prev, `ease went backwards at ${ms}ms (${prev} -> ${next})`)
		prev = next
	}
	assert.deepEqual(lerpRgb([255, 255, 255], [12, 12, 16], 0), [255, 255, 255])
	assert.deepEqual(lerpRgb([255, 255, 255], [12, 12, 16], 1), [12, 12, 16])
	assert.deepEqual(lerpRgb([0, 0, 0], [100, 50, 0], 0.5), [50, 25, 0])
	const mid = lerpRgb([255, 255, 255], [12, 12, 16], early)
	assert.ok(mid[0] < 255 && mid[0] > 12)
})
