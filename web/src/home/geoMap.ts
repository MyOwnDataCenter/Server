
export const TILE = 256
export const MAP_MIN_ZOOM = 1
export const MAP_MAX_ZOOM = 18
export const MAP_FIT_MAX_ZOOM = 12

export type GeoPoint = {lat: number; lon: number}
export type MapTile = {z: number; x: number; y: number; left: number; top: number}

const LAT_LIMIT = 85.05112878

export function worldSize(zoom: number): number {
	return TILE * 2 ** zoom
}

export function project(lat: number, lon: number, zoom: number): {x: number; y: number} {
	const size = worldSize(zoom)
	const x = ((lon + 180) / 360) * size
	const clamped = Math.max(-LAT_LIMIT, Math.min(LAT_LIMIT, lat))
	const sin = Math.sin((clamped * Math.PI) / 180)
	const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size
	return {x, y}
}

export function unproject(x: number, y: number, zoom: number): GeoPoint {
	const size = worldSize(zoom)
	const lon = (x / size) * 360 - 180
	const n = Math.PI - (2 * Math.PI * y) / size
	const lat = (180 / Math.PI) * Math.atan(Math.sinh(n))
	return {lat, lon}
}

export function wrapLon(lon: number): number {
	const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180
	return wrapped === -180 ? 180 : wrapped
}

function onShortArc(points: readonly GeoPoint[]): GeoPoint[] {
	if (points.length <= 1) return points as GeoPoint[]
	const lons = points.map((point) => point.lon).sort((a, b) => a - b)
	let split = 0
	let widest = lons[0] + 360 - lons[lons.length - 1]
	for (let i = 1; i < lons.length; i++) {
		const gap = lons[i] - lons[i - 1]
		if (gap > widest) {
			widest = gap
			split = i
		}
	}
	const cut = lons[split]
	return points.map((point) => (point.lon < cut ? {lat: point.lat, lon: point.lon + 360} : point))
}

export function fitZoom(points: readonly GeoPoint[], width: number, height: number, pad = 48): number {
	if (points.length <= 1) return MAP_FIT_MAX_ZOOM
	const roomW = width - pad * 2
	const roomH = height - pad * 2
	if (roomW <= 0 || roomH <= 0) return MAP_FIT_MAX_ZOOM
	const placed = onShortArc(points)
	for (let zoom = MAP_FIT_MAX_ZOOM; zoom >= MAP_MIN_ZOOM; zoom--) {
		const projected = placed.map((point) => project(point.lat, point.lon, zoom))
		const xs = projected.map((point) => point.x)
		const ys = projected.map((point) => point.y)
		if (Math.max(...xs) - Math.min(...xs) <= roomW && Math.max(...ys) - Math.min(...ys) <= roomH) return zoom
	}
	return MAP_MIN_ZOOM
}

export function centerOf(points: readonly GeoPoint[], zoom: number): {x: number; y: number} {
	if (!points.length) {
		const size = worldSize(zoom)
		return {x: size / 2, y: size / 2}
	}
	const projected = onShortArc(points).map((point) => project(point.lat, point.lon, zoom))
	const xs = projected.map((point) => point.x)
	const ys = projected.map((point) => point.y)
	return {x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2}
}

export function visibleTiles(centerX: number, centerY: number, zoom: number, width: number, height: number): MapTile[] {
	const n = 2 ** zoom
	const left = centerX - width / 2
	const top = centerY - height / 2
	const x0 = Math.floor(left / TILE)
	const x1 = Math.floor((left + width - 1) / TILE)
	const y0 = Math.floor(top / TILE)
	const y1 = Math.floor((top + height - 1) / TILE)
	const tiles: MapTile[] = []
	for (let x = x0; x <= x1; x++) {
		for (let y = y0; y <= y1; y++) {
			if (y < 0 || y >= n) continue
			const wrapped = ((x % n) + n) % n
			tiles.push({z: zoom, x: wrapped, y, left: x * TILE - left, top: y * TILE - top})
		}
	}
	return tiles
}

export function pinPosition(point: GeoPoint, zoom: number, centerX: number, centerY: number, width: number, height: number): {left: number; top: number} {
	const size = worldSize(zoom)
	const projected = project(point.lat, point.lon, zoom)
	const turns = Math.round((centerX - projected.x) / size)
	const x = projected.x + turns * size
	return {left: x - (centerX - width / 2), top: projected.y - (centerY - height / 2)}
}
