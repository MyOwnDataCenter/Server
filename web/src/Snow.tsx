// Gentle snow behind everything while the holiday special theme shows (holiday.ts). It's drawn on one
// canvas above the background and below the content, never takes a tap, rests while the page is out
// of sight, and isn't drawn at all for people who ask their device for less motion.
import {useEffect, useRef} from 'react'

import {flakeCount, makeFlake, stepFlake, type Flake} from './snowflakes'

export function Snow({className = 'holiday-snow'}: {className?: string}) {
	const ref = useRef<HTMLCanvasElement>(null)
	useEffect(() => {
		const canvas = ref.current
		if (!canvas) return
		if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
		const ctx = canvas.getContext('2d')
		if (!ctx) return
		let w = 0
		let h = 0
		let flakes: Flake[] = []
		const size = () => {
			const dpr = Math.min(window.devicePixelRatio || 1, 2)
			w = window.innerWidth
			h = window.innerHeight
			canvas.width = Math.round(w * dpr)
			canvas.height = Math.round(h * dpr)
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
			const want = flakeCount(w, h)
			flakes = flakes.length ? flakes.slice(0, want) : []
			while (flakes.length < want) flakes.push(makeFlake(w, h))
		}
		size()
		let raf = 0
		let last = performance.now()
		let shown = 0
		const frame = (now: number) => {
			raf = requestAnimationFrame(frame)
			// About 30 frames a second is plenty for snow, and half the work on a phone.
			if (now - shown < 32) return
			shown = now
			const dt = Math.min(0.1, (now - last) / 1000)
			last = now
			const t = now / 1000
			ctx.clearRect(0, 0, w, h)
			ctx.fillStyle = '#fff'
			for (let i = 0; i < flakes.length; i++) {
				const f = (flakes[i] = stepFlake(flakes[i], dt, t, w, h))
				ctx.globalAlpha = f.alpha
				ctx.beginPath()
				ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2)
				ctx.fill()
			}
			ctx.globalAlpha = 1
		}
		const start = () => {
			cancelAnimationFrame(raf)
			last = performance.now()
			raf = requestAnimationFrame(frame)
		}
		const onVisible = () => (document.visibilityState === 'visible' ? start() : cancelAnimationFrame(raf))
		window.addEventListener('resize', size)
		document.addEventListener('visibilitychange', onVisible)
		start()
		return () => {
			cancelAnimationFrame(raf)
			window.removeEventListener('resize', size)
			document.removeEventListener('visibilitychange', onVisible)
		}
	}, [])
	return <canvas ref={ref} className={className} aria-hidden="true" />
}
