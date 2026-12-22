import {useEffect, useRef, useState} from 'react'

import {Sheet, SheetHeader, haptic} from '../ui'
import {MAP_MAX_ZOOM, MAP_MIN_ZOOM, centerOf, fitZoom, pinPosition, project, unproject, visibleTiles, wrapLon, type GeoPoint} from './geoMap'

export type MapMachine = {name: string; lat: number | null; lon: number | null; machineIds: string[]}

type View = {zoom: number; lat: number; lon: number}

const located = (pins: readonly MapMachine[]): (MapMachine & GeoPoint)[] =>
	pins.flatMap((pin) => (typeof pin.lat === 'number' && typeof pin.lon === 'number' ? [{...pin, lat: pin.lat, lon: pin.lon}] : []))

export function PlaceMap({pins, onClose, onOpen}: {pins: readonly MapMachine[]; onClose: () => void; onOpen: (ids: readonly string[]) => void}) {
	const points = located(pins)
	const pointKey = points.map((pin) => `${pin.lat},${pin.lon}`).join('|')
	const frame = useRef<HTMLDivElement>(null)
	const drag = useRef<{x: number; y: number; lat: number; lon: number; zoom: number} | null>(null)
	const touched = useRef(false)
	const [box, setBox] = useState({w: 0, h: 0})
	const [view, setView] = useState<View | null>(null)

	useEffect(() => {
		const el = frame.current
		if (!el) return
		const measure = () => setBox({w: el.clientWidth, h: el.clientHeight})
		measure()
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [points.length])

	useEffect(() => {
		if (touched.current || box.w < 1 || box.h < 1) return
		const zoom = fitZoom(points, box.w, box.h)
		const center = centerOf(points, zoom)
		const geo = unproject(center.x, center.y, zoom)
		setView({zoom, lat: geo.lat, lon: wrapLon(geo.lon)})
	}, [box.w, box.h, pointKey])

	const step = (delta: number) => {
		touched.current = true
		haptic(6)
		setView((current) => (current ? {...current, zoom: Math.min(MAP_MAX_ZOOM, Math.max(MAP_MIN_ZOOM, current.zoom + delta))} : current))
	}
	const center = view ? project(view.lat, view.lon, view.zoom) : null
	const tiles = view && center && box.w > 0 ? visibleTiles(center.x, center.y, view.zoom, box.w, box.h) : []

	return (
		<Sheet open onClose={onClose} label="Map" tall>
			<SheetHeader title="Map" onClose={onClose} />
			<div
				className="place-map"
				ref={frame}
				onPointerDown={(event) => {
					if (!view || (event.target as HTMLElement).closest('button, a')) return
					touched.current = true
					event.currentTarget.setPointerCapture(event.pointerId)
					drag.current = {x: event.clientX, y: event.clientY, lat: view.lat, lon: view.lon, zoom: view.zoom}
				}}
				onPointerMove={(event) => {
					const start = drag.current
					if (!start) return
					const from = project(start.lat, start.lon, start.zoom)
					const next = unproject(from.x - (event.clientX - start.x), from.y - (event.clientY - start.y), start.zoom)
					setView({zoom: start.zoom, lat: next.lat, lon: wrapLon(next.lon)})
				}}
				onPointerUp={() => {
					drag.current = null
				}}
				onPointerCancel={() => {
					drag.current = null
				}}
			>
				{points.length === 0 ? (
					<p className="place-map-empty">No machine has a latitude and longitude yet.</p>
				) : (
					tiles.map((tile) => <img key={`${tile.z}/${tile.x}/${tile.y}/${tile.left}`} className="place-tile" alt="" referrerPolicy="strict-origin-when-cross-origin" src={`https://tile.openstreetmap.org/${tile.z}/${tile.x}/${tile.y}.png`} style={{left: tile.left, top: tile.top}} />)
				)}
				{view &&
					center &&
					points.map((pin) => {
						const at = pinPosition(pin, view.zoom, center.x, center.y, box.w, box.h)
						const count = pin.machineIds.length
						return (
							<button key={pin.machineIds.join(',')} type="button" className="place-pin" style={{left: at.left, top: at.top}} aria-label={count > 1 ? `${pin.name || 'Place'}, ${count} machines` : pin.name || 'Place'} onClick={() => (haptic(6), onOpen(pin.machineIds))}>
								<span>{pin.name || 'Place'}{count > 1 ? ` · ${count}` : ''}</span>
							</button>
						)
					})}
				<div className="place-zoom">
					<button type="button" aria-label="Zoom in" disabled={!view || view.zoom >= MAP_MAX_ZOOM} onClick={() => step(1)}>
						+
					</button>
					<button type="button" aria-label="Zoom out" disabled={!view || view.zoom <= MAP_MIN_ZOOM} onClick={() => step(-1)}>
						−
					</button>
				</div>
				<a className="place-map-credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
					OpenStreetMap
				</a>
			</div>
		</Sheet>
	)
}
