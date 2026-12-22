import {parseRgbColor, resolveCssColor, type Rgb} from './contrast.ts'
import {easeProgress, gridPoints, intersectBox, lerpRgb, pixelsBehind, rgbHex, wallBlurAmount, wallInkVote, WALL_INK_BLUR_PX, WALL_INK_EASE_MS, WALL_INK_SELECTOR, WALL_INK_SKIP, type WallBitmap} from './wallInk.ts'

const MAX_EDGE = 80

function wallUrl(wall: Element | null): string | null {
	if (!(wall instanceof HTMLElement) || !wall.classList.contains('ready')) return null
	const match = wall.style.backgroundImage.match(/url\(\s*["']?([^"')]+)["']?\s*\)/)
	return match?.[1] ?? null
}

function drawDown(img: HTMLImageElement): WallBitmap | null {
	const imgW = img.naturalWidth
	const imgH = img.naturalHeight
	if (!imgW || !imgH) return null
	const scale = Math.min(1, MAX_EDGE / Math.max(imgW, imgH))
	const sw = Math.max(1, Math.round(imgW * scale))
	const sh = Math.max(1, Math.round(imgH * scale))
	const canvas = document.createElement('canvas')
	canvas.width = sw
	canvas.height = sh
	const ctx = canvas.getContext('2d', {willReadFrequently: true})
	if (!ctx) return null
	ctx.drawImage(img, 0, 0, sw, sh)
	const data = ctx.getImageData(0, 0, sw, sh).data
	return {data, sw, sh, imgW, imgH}
}

export function startWallInk(): () => void {
	let bitmapUrl: string | null = null
	let bitmap: WallBitmap | null = null
	let themeOf = new WeakMap<HTMLElement, Rgb>()
	let runs = new WeakMap<HTMLElement, {from: Rgb; to: Rgb; started: number}>()
	let blurRuns = new WeakMap<HTMLElement, {from: number; to: number; started: number}>()
	let signature = ''
	let panel: Rgb | null = null
	let frame = 0
	let deskCleared = false
	let backdropObserved: Element | null = null
	const backdropObserver = new MutationObserver(schedule)
	const pageObserver = new MutationObserver(schedule)

	const onScroll = () => schedule()
	document.addEventListener('scroll', onScroll, true)
	window.addEventListener('resize', onScroll)
	window.visualViewport?.addEventListener('resize', onScroll)
	window.visualViewport?.addEventListener('scroll', onScroll)
	const forcedColors = matchMedia('(forced-colors: active)')
	const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
	forcedColors.addEventListener('change', onScroll)
	reducedMotion.addEventListener('change', onScroll)
	pageObserver.observe(document.body, {childList: true, subtree: true})
	const rootObserver = new MutationObserver(() => {
		signature = ''
		schedule()
	})
	rootObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-shape']})

	function schedule() {
		if (frame) return
		frame = requestAnimationFrame(() => {
			frame = 0
			paint()
		})
	}

	function ensureBitmap(url: string | null) {
		if (url === bitmapUrl) return
		bitmapUrl = url
		bitmap = null
		if (!url) return
		const wanted = url
		const img = new Image()
		img.onload = () => {
			if (bitmapUrl !== wanted) return
			try {
				bitmap = drawDown(img)
			} catch {
				bitmap = null
			}
			schedule()
		}
		img.onerror = () => {
			if (bitmapUrl === wanted) bitmap = null
		}
		img.src = url
	}

	function clearPaint(node: HTMLElement) {
		node.style.color = ''
		node.style.width = ''
		node.style.maxWidth = ''
		node.style.marginInline = ''
		node.style.removeProperty('--wall-blur')
		node.style.removeProperty('--wall-blur-o')
		node.style.removeProperty('--wall-wash')
		delete node.dataset.wallInk
		delete node.dataset.wallBlur
		delete node.dataset.wallTight
	}

	function clearInks() {
		runs = new WeakMap()
		blurRuns = new WeakMap()
		for (const node of document.querySelectorAll<HTMLElement>('[data-wall-ink], [data-wall-blur]')) clearPaint(node)
	}

	function syncTheme(root: HTMLElement) {
		const next = `${root.dataset.theme ?? ''}|${root.dataset.shape ?? ''}|${root.className}|${root.style.cssText}`
		if (next === signature) return
		signature = next
		themeOf = new WeakMap()
		runs = new WeakMap()
		blurRuns = new WeakMap()
		panel = parseRgbColor(resolveCssColor(root, 'var(--card)'))
	}

	function sameRgb(a: Rgb, b: Rgb) {
		return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
	}

	function inkAt(run: {from: Rgb; to: Rgb; started: number}, now: number): Rgb {
		const t = reducedMotion.matches ? 1 : easeProgress(now - run.started, WALL_INK_EASE_MS)
		return t >= 1 ? run.to : lerpRgb(run.from, run.to, t)
	}

	function blurAt(run: {from: number; to: number; started: number}, now: number): number {
		const t = reducedMotion.matches ? 1 : easeProgress(now - run.started, WALL_INK_EASE_MS)
		return t >= 1 ? run.to : run.from + (run.to - run.from) * t
	}

	function shownBlur(el: HTMLElement): number {
		const n = parseFloat(el.style.getPropertyValue('--wall-blur'))
		return Number.isFinite(n) ? n : 0
	}

	function textBox(el: HTMLElement): {x: number; y: number; width: number; height: number} | null {
		const range = document.createRange()
		range.selectNodeContents(el)
		const rects = range.getClientRects()
		let left = Infinity
		let top = Infinity
		let right = -Infinity
		let bottom = -Infinity
		for (const r of rects) {
			if (r.width < 1 || r.height < 1) continue
			left = Math.min(left, r.left)
			top = Math.min(top, r.top)
			right = Math.max(right, r.right)
			bottom = Math.max(bottom, r.bottom)
		}
		if (right - left < 1 || bottom - top < 1) return null
		return {x: left, y: top, width: right - left, height: bottom - top}
	}

	function hugText(el: HTMLElement) {
		if (el.dataset.wallTight) return
		const style = getComputedStyle(el)
		const box = el.getBoundingClientRect().width
		const ink = textBox(el)?.width ?? box
		if (style.overflowX === 'hidden' || style.textOverflow === 'ellipsis' || box <= ink + 16) {
			el.dataset.wallTight = '0'
			return
		}
		el.style.width = 'fit-content'
		el.style.maxWidth = '100%'
		if (style.textAlign === 'center') el.style.marginInline = 'auto'
		el.dataset.wallTight = '1'
	}

	function applyBlur(el: HTMLElement, px: number, ink: Rgb) {
		if (px < 0.3) {
			if (el.dataset.wallBlur || el.dataset.wallTight) {
				el.style.width = ''
				el.style.maxWidth = ''
				el.style.marginInline = ''
				el.style.removeProperty('--wall-blur')
				el.style.removeProperty('--wall-blur-o')
				el.style.removeProperty('--wall-wash')
				delete el.dataset.wallBlur
				delete el.dataset.wallTight
			}
			return
		}
		const light = ink[0] * 0.2126 + ink[1] * 0.7152 + ink[2] * 0.0722 > 140
		el.dataset.wallBlur = '1'
		el.style.setProperty('--wall-blur', `${px.toFixed(1)}px`)
		el.style.setProperty('--wall-blur-o', Math.min(1, px / WALL_INK_BLUR_PX).toFixed(3))
		el.style.setProperty('--wall-wash', light ? '0 0 0' : '255 255 255')
		hugText(el)
	}

	function readThemes(els: HTMLElement[]) {
		const misses = els.filter((el) => !themeOf.has(el))
		if (!misses.length) return
		const prev = misses.map((el) => el.style.color)
		for (const el of misses) {
			if (el.style.color) el.style.color = ''
		}
		const read = misses.map((el) => parseRgbColor(getComputedStyle(el).color))
		misses.forEach((el, i) => {
			if (prev[i]) el.style.color = prev[i]
			const rgb = read[i]
			if (rgb) themeOf.set(el, rgb)
		})
	}

	function paint() {
		const root = document.documentElement
		if (root.classList.contains('desk-mode') || matchMedia('(forced-colors: active)').matches) {
			if (!deskCleared) {
				clearInks()
				deskCleared = true
			}
			return
		}
		deskCleared = false
		const backdrop = document.querySelector('.backdrop')
		if (!(backdrop instanceof HTMLElement)) return
		if (backdrop !== backdropObserved) {
			backdropObserver.disconnect()
			backdropObserver.observe(backdrop, {attributes: true, childList: true, subtree: true, attributeFilter: ['class', 'style']})
			backdropObserved = backdrop
		}
		syncTheme(root)
		if (!panel) return
		const wall = backdrop.querySelector('.wall')
		ensureBitmap(wallUrl(wall))
		const shade = !!backdrop.querySelector('.shade')
		const wallRect = wall instanceof HTMLElement ? wall.getBoundingClientRect() : null
		const backRect = backdrop.getBoundingClientRect()
		const solid = bitmap ? null : parseRgbColor(getComputedStyle(backdrop).backgroundColor)
		const view = {x: -240, y: -240, width: window.innerWidth + 480, height: window.innerHeight + 480}
		const nodes = [...document.querySelectorAll<HTMLElement>(WALL_INK_SELECTOR)].filter((el) => !el.closest(WALL_INK_SKIP))
		readThemes(nodes)
		const now = performance.now()
		let moving = false
		for (const el of nodes) {
			const theme = themeOf.get(el)
			if (!theme) continue
			const glyphs = textBox(el)
			if (!glyphs) continue
			const box = intersectBox(glyphs, view)
			if (!box) continue
			const sample = {
				bitmap: bitmap && wallRect ? bitmap : null,
				solid,
				points: gridPoints(box, 6, 2),
				wall: wallRect ? {left: wallRect.left, top: wallRect.top, width: wallRect.width, height: wallRect.height} : null,
				backdrop: {left: backRect.left, top: backRect.top, width: backRect.width, height: backRect.height},
				shade: !!(bitmap && shade),
			}
			const pixels = pixelsBehind(sample)
			if (!pixels.length) continue
			const held = el.dataset.wallInk === 'panel' || runs.has(el) ? 'panel' : 'theme'
			const choice = wallInkVote(theme, panel, pixels, held)
			const target = choice === 'panel' ? panel : theme
			let run = runs.get(el)
			if (!run || !sameRgb(run.to, target)) {
				const shown = parseRgbColor(el.style.color) ?? theme
				const from = run ? inkAt(run, now) : shown
				run = sameRgb(from, target) ? undefined : {from, to: target, started: now}
				if (run) runs.set(el, run)
				else runs.delete(el)
			}
			const color = run ? inkAt(run, now) : target
			if (run && !sameRgb(color, target)) moving = true
			else runs.delete(el)
			if (sameRgb(color, theme)) {
				if (el.dataset.wallInk) {
					el.style.color = ''
					delete el.dataset.wallInk
				}
			} else {
				el.dataset.wallInk = 'panel'
				el.style.color = rgbHex(color)
			}
			const blurHeld = el.dataset.wallBlur === '1' || blurRuns.has(el)
			const blurTarget = wallBlurAmount(theme, panel, pixels, blurHeld) * WALL_INK_BLUR_PX
			let blur = blurRuns.get(el)
			if (!blur || Math.abs(blur.to - blurTarget) > 0.4) {
				const from = blur ? blurAt(blur, now) : shownBlur(el)
				blur = Math.abs(from - blurTarget) < 0.4 ? undefined : {from, to: blurTarget, started: now}
				if (blur) blurRuns.set(el, blur)
				else blurRuns.delete(el)
			}
			const blurPx = blur ? blurAt(blur, now) : blurTarget
			if (blur && Math.abs(blurPx - blurTarget) > 0.4) moving = true
			else blurRuns.delete(el)
			applyBlur(el, blurPx, target)
		}
		if (moving) schedule()
	}

	schedule()
	return () => {
		cancelAnimationFrame(frame)
		document.removeEventListener('scroll', onScroll, true)
		window.removeEventListener('resize', onScroll)
		window.visualViewport?.removeEventListener('resize', onScroll)
		window.visualViewport?.removeEventListener('scroll', onScroll)
		forcedColors.removeEventListener('change', onScroll)
		reducedMotion.removeEventListener('change', onScroll)
		backdropObserver.disconnect()
		pageObserver.disconnect()
		rootObserver.disconnect()
		clearInks()
	}
}
