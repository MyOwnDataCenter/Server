import {apcaContrast, type Rgb} from './contrast.ts'

export const WALL_INK_READABLE = 45
export const WALL_INK_LEAD = 10
export const WALL_INK_EASE_MS = 240
export const WALL_INK_BLUR_PX = 20
export const WALL_INK_BIAS = 0.6
export const WALL_INK_BIAS_RETURN = 0.45

const EASE_X1 = 0.2
const EASE_Y1 = 0.8
const EASE_X2 = 0.2
const EASE_Y2 = 1

function bezier(p1: number, p2: number, t: number): number {
	const u = 1 - t
	return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t
}

function bezierSlope(p1: number, p2: number, t: number): number {
	const u = 1 - t
	return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2)
}

export function easeProgress(elapsedMs: number, durationMs = WALL_INK_EASE_MS): number {
	if (durationMs <= 0 || elapsedMs >= durationMs) return 1
	if (elapsedMs <= 0) return 0
	const x = elapsedMs / durationMs
	let t = x
	for (let i = 0; i < 8; i++) {
		const slope = bezierSlope(EASE_X1, EASE_X2, t)
		if (Math.abs(slope) < 1e-6) break
		t -= (bezier(EASE_X1, EASE_X2, t) - x) / slope
	}
	t = Math.max(0, Math.min(1, t))
	return bezier(EASE_Y1, EASE_Y2, t)
}

export function lerpRgb(a: Rgb, b: Rgb, t: number): Rgb {
	const k = Math.max(0, Math.min(1, t))
	return [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * k)) as Rgb
}

export const WALL_INK_SELECTOR = [
	'.on-wall',
	'.hero .eyebrow',
	'.hero h1',
	'.hero p',
	'h1.title',
	'.subtitle',
	'.section-head h2',
	'.link-btn',
	'.footer-note',
	'.auth h1',
	'.auth p.lead',
	'.app-tile .name',
].join(', ')

export const WALL_INK_SKIP = '.glass, .sheet, .dock, .win, .toast, [role="dialog"], .menu, .popover, .btn, .desk'

export type Rect = {left: number; top: number; width: number; height: number}
export type Box = {x: number; y: number; width: number; height: number}

export type WallBitmap = {
	data: Uint8ClampedArray
	sw: number
	sh: number
	imgW: number
	imgH: number
}

export function linearShade(yNorm: number): number {
	const y = Math.max(0, Math.min(1, yNorm))
	if (y <= 0.38) return 0.12 + (0.38 - 0.12) * (y / 0.38)
	return 0.38 + (0.72 - 0.38) * ((y - 0.38) / 0.62)
}

export function radialShade(xNorm: number, yNorm: number): number {
	const nx = (xNorm - 0.5) / 1.2
	const ny = yNorm / 0.6
	return 0.25 * Math.min(1, Math.hypot(nx, ny))
}

export function shadeMultiplier(xNorm: number, yNorm: number): number {
	return (1 - radialShade(xNorm, yNorm)) * (1 - linearShade(yNorm))
}

export function applyShade(rgb: Rgb, xNorm: number, yNorm: number): Rgb {
	const m = shadeMultiplier(xNorm, yNorm)
	return [Math.round(rgb[0] * m), Math.round(rgb[1] * m), Math.round(rgb[2] * m)]
}

export function coverPixel(wallW: number, wallH: number, imgW: number, imgH: number, localX: number, localY: number): {x: number; y: number} | null {
	if (wallW <= 0 || wallH <= 0 || imgW <= 0 || imgH <= 0) return null
	const scale = Math.max(wallW / imgW, wallH / imgH)
	const offsetX = (wallW - imgW * scale) / 2
	const offsetY = (wallH - imgH * scale) / 2
	return {x: (localX - offsetX) / scale, y: (localY - offsetY) / scale}
}

export function pixelFrom(bitmap: WallBitmap, imgX: number, imgY: number): Rgb | null {
	if (bitmap.sw <= 0 || bitmap.sh <= 0 || bitmap.imgW <= 0 || bitmap.imgH <= 0) return null
	const sx = Math.min(bitmap.sw - 1, Math.max(0, Math.floor((imgX / bitmap.imgW) * bitmap.sw)))
	const sy = Math.min(bitmap.sh - 1, Math.max(0, Math.floor((imgY / bitmap.imgH) * bitmap.sh)))
	const i = (sy * bitmap.sw + sx) * 4
	return [bitmap.data[i], bitmap.data[i + 1], bitmap.data[i + 2]]
}

export function gridPoints(box: Box, cols = 4, rows = 3): Array<{x: number; y: number}> {
	if (box.width < 1 || box.height < 1) return []
	const pts: Array<{x: number; y: number}> = []
	for (let y = 0; y < rows; y++) {
		for (let x = 0; x < cols; x++) {
			pts.push({x: box.x + ((x + 0.5) / cols) * box.width, y: box.y + ((y + 0.5) / rows) * box.height})
		}
	}
	return pts
}

export function intersectBox(a: Box, b: Box): Box | null {
	const x = Math.max(a.x, b.x)
	const y = Math.max(a.y, b.y)
	const right = Math.min(a.x + a.width, b.x + b.width)
	const bottom = Math.min(a.y + a.height, b.y + b.height)
	if (right - x < 1 || bottom - y < 1) return null
	return {x, y, width: right - x, height: bottom - y}
}

export function rgbHex([r, g, b]: Rgb): string {
	return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('')}`
}

export function wallInkChoice(theme: Rgb, panel: Rgb, behind: Rgb, held: 'theme' | 'panel' = 'theme'): 'theme' | 'panel' {
	const themeC = Math.abs(apcaContrast(theme, behind))
	const panelC = Math.abs(apcaContrast(panel, behind))
	if (themeC >= WALL_INK_READABLE) return 'theme'
	if (held === 'panel' && themeC < panelC) return 'panel'
	return panelC >= themeC + WALL_INK_LEAD ? 'panel' : 'theme'
}

export function wallInkShare(theme: Rgb, panel: Rgb, pixels: Rgb[]): number {
	if (!pixels.length) return 0
	let panelN = 0
	for (const px of pixels) {
		if (wallInkChoice(theme, panel, px) === 'panel') panelN++
	}
	return panelN / pixels.length
}

export function wallInkVote(theme: Rgb, panel: Rgb, pixels: Rgb[], held: 'theme' | 'panel' = 'theme'): 'theme' | 'panel' {
	const share = wallInkShare(theme, panel, pixels)
	if (held === 'panel') return share >= WALL_INK_BIAS_RETURN ? 'panel' : 'theme'
	return share >= WALL_INK_BIAS ? 'panel' : 'theme'
}

export function pixelsBehind(opts: {
	bitmap: WallBitmap | null
	solid: Rgb | null
	points: Array<{x: number; y: number}>
	wall: Rect | null
	backdrop: Rect
	shade: boolean
}): Rgb[] {
	const {bitmap, solid, points, wall, backdrop, shade} = opts
	const pixels: Rgb[] = []
	for (const p of points) {
		let rgb: Rgb | null = null
		if (bitmap && wall) {
			const hit = coverPixel(wall.width, wall.height, bitmap.imgW, bitmap.imgH, p.x - wall.left, p.y - wall.top)
			rgb = hit ? pixelFrom(bitmap, hit.x, hit.y) : null
			if (rgb && shade && backdrop.width > 0 && backdrop.height > 0) rgb = applyShade(rgb, (p.x - backdrop.left) / backdrop.width, (p.y - backdrop.top) / backdrop.height)
		} else rgb = solid
		if (rgb) pixels.push(rgb)
	}
	return pixels
}

export function wallBlurAmount(theme: Rgb, panel: Rgb, pixels: Rgb[], held = false): number {
	if (pixels.length < 2) return 0
	let themeN = 0
	let panelN = 0
	for (const px of pixels) {
		if (wallInkChoice(theme, panel, px) === 'panel') panelN++
		else themeN++
	}
	const minority = Math.min(themeN, panelN)
	if (minority < (held ? 1 : 2)) return 0
	return Math.max(0, Math.min(1, minority / pixels.length / 0.25))
}
