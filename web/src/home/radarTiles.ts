// Where map tiles go for the rain radar (RadarSheet.tsx). Web Mercator, 256-pixel tiles.
const TILE = 256

/** A place's position in pixels on the whole world map at zoom z (Web Mercator). */
export function worldPixel(lat: number, lon: number, z: number) {
	const n = TILE * 2 ** z
	const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180)
	return {x: ((lon + 180) / 360) * n, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n}
}

/** The tiles that cover a box w×h centred on a place, with where each one goes in the box. */
export function tilesAround(lat: number, lon: number, z: number, w: number, h: number) {
	const c = worldPixel(lat, lon, z)
	const left = c.x - w / 2
	const top = c.y - h / 2
	const n = 2 ** z
	const out: {key: string; x: number; y: number; left: number; top: number}[] = []
	for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + h) / TILE); ty++) {
		if (ty < 0 || ty >= n) continue
		for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + w) / TILE); tx++) {
			const x = ((tx % n) + n) % n
			out.push({key: `${tx},${ty}`, x, y: ty, left: Math.round(tx * TILE - left), top: Math.round(ty * TILE - top)})
		}
	}
	return out
}
