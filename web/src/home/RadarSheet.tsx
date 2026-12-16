// The rain radar behind the weather widget: the last two hours, every ten minutes, around its place.
// Pictures come through this server (/api/weather/radar, /api/weather/map), so the browser talks
// to nobody else. Radar from RainViewer, map from CARTO and OpenStreetMap, both credited below.
import {useEffect, useMemo, useRef, useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import type {WeatherPlace} from '../../../omarchyd/homeWidgets.mjs'
import {Icon} from '../icons'
import {tilesAround} from './radarTiles'
import {isLightTheme} from '../theme/themeMode'
import {Sheet, SheetHeader, haptic} from '../ui'

type RadarInfo = {frames: number[]; zooms: [number, number]; credit: {radar: string; map: string}}
const timeOf = (t: number) => new Date(t * 1000).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})

export function RadarSheet({place, open, onClose}: {place: WeatherPlace; open: boolean; onClose: () => void}) {
	const info = useQuery({
		queryKey: ['weather-radar'],
		enabled: open,
		staleTime: 3 * 60_000,
		refetchInterval: open ? 5 * 60_000 : false,
		retry: 1,
		queryFn: async ({signal}) => {
			const r = await fetch('/api/weather/radar', {credentials: 'same-origin', signal})
			const body = (await r.json().catch(() => null)) as (RadarInfo & {error?: {message?: string}}) | null
			if (!r.ok || !body?.frames?.length) throw new Error(body?.error?.message ?? 'Couldn’t get the radar.')
			return body
		},
	})
	const frames = info.data?.frames ?? []
	const [lo, hi] = info.data?.zooms ?? [3, 7]
	const [zoom, setZoom] = useState(6)
	const z = Math.max(lo, Math.min(hi, zoom))
	const [shown, setShown] = useState<number | null>(null)
	const [playing, setPlaying] = useState(true)
	const box = useRef<HTMLDivElement>(null)
	const [size, setSize] = useState({w: 360, h: 320})
	const style = isLightTheme(document.documentElement.dataset.theme ?? '') ? 'light' : 'dark'

	useEffect(() => {
		if (!open) return
		const el = box.current
		if (!el) return
		const measure = () => setSize({w: Math.max(200, el.clientWidth), h: Math.max(200, el.clientHeight)})
		measure()
		const ro = new ResizeObserver(measure)
		ro.observe(el)
		return () => ro.disconnect()
	}, [open, info.isSuccess])

	// Play through the frames, resting on the newest one before starting over.
	useEffect(() => {
		if (!open || !playing || frames.length < 2) return
		let rest = 0
		const t = setInterval(() => {
			setShown((i) => {
				const at = i ?? frames.length - 1
				if (at === frames.length - 1) {
					if (rest++ < 3) return at
					rest = 0
					return 0
				}
				return at + 1
			})
		}, 500)
		return () => clearInterval(t)
	}, [open, playing, frames.length])

	const at = Math.min(shown ?? frames.length - 1, Math.max(0, frames.length - 1))
	const tiles = useMemo(() => tilesAround(place.lat, place.lon, z, size.w, size.h), [place.lat, place.lon, z, size.w, size.h])
	const newest = frames[frames.length - 1]
	const ago = frames[at] && newest ? Math.round((newest - frames[at]) / 60) : 0

	return (
		<Sheet open={open} onClose={onClose} label={`Rain radar for ${place.name}`} tall>
			<SheetHeader icon={<Icon name="cloud-rain" size={20} />} title="Rain radar" subtitle={place.name} onClose={onClose} />
			{info.isError ? (
				<p className="muted">{(info.error as Error).message}</p>
			) : (
				<>
					<div className="radar-map" ref={box} aria-label={`Rain radar around ${place.name}`} role="img">
						{tiles.map((t) => (
							<img key={`m${z}:${t.key}`} className="radar-tile" alt="" draggable={false} src={`/api/weather/map/${style}/${z}/${t.x}/${t.y}.png`} style={{left: t.left, top: t.top}} />
						))}
						{frames.map((f, i) => (
							<div key={f} className="radar-layer" style={{opacity: i === at ? 0.75 : 0}}>
								{tiles.map((t) => (
									<img key={`r${z}:${t.key}`} className="radar-tile" alt="" draggable={false} src={`/api/weather/radar/${f}/${z}/${t.x}/${t.y}.png`} style={{left: t.left, top: t.top}} />
								))}
							</div>
						))}
						<span className="radar-here" aria-hidden="true" />
						{!info.data ? <span className="radar-loading">Loading…</span> : null}
					</div>
					<div className="radar-controls">
						<button type="button" className="icon-btn" aria-label={playing ? 'Pause' : 'Play'} onClick={() => (haptic(6), setPlaying((p) => !p))}>
							<Icon name={playing ? 'stop' : 'play'} size={18} />
						</button>
						<input
							type="range"
							className="radar-scrub"
							min={0}
							max={Math.max(0, frames.length - 1)}
							value={at}
							aria-label="Radar time"
							onChange={(e) => (setPlaying(false), setShown(Number(e.target.value)))}
						/>
						<span className="radar-time">{frames[at] ? (ago ? `${timeOf(frames[at])} · ${ago} min ago` : `${timeOf(frames[at])} · latest`) : ''}</span>
						<button type="button" className="icon-btn" aria-label="Zoom out" disabled={z <= lo} onClick={() => setZoom(z - 1)}>
							<Icon name="zoom-out" size={18} />
						</button>
						<button type="button" className="icon-btn" aria-label="Zoom in" disabled={z >= hi} onClick={() => setZoom(z + 1)}>
							<Icon name="zoom-in" size={18} />
						</button>
					</div>
					<p className="radar-credit muted">
						Radar by{' '}
						<a href="https://www.rainviewer.com/" target="_blank" rel="noreferrer noopener">
							RainViewer
						</a>{' '}
						· Map ©{' '}
						<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer noopener">
							OpenStreetMap
						</a>{' '}
						contributors, ©{' '}
						<a href="https://carto.com/attributions" target="_blank" rel="noreferrer noopener">
							CARTO
						</a>
						. This server fetches the pictures, so your browser doesn’t contact them.
					</p>
				</>
			)}
		</Sheet>
	)
}
