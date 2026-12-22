
export type LinkSpeeds = {[id: string]: number}

export type PlaceSave = {name: string; lat?: number; lon?: number}

export function placeSave(name: string, latText: string, lonText: string): PlaceSave | null {
	const latTrim = latText.trim()
	const lonTrim = lonText.trim()
	if (!latTrim && !lonTrim) return {name}
	if (!latTrim || !lonTrim) return null
	const lat = Number(latTrim)
	const lon = Number(lonTrim)
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
	if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
	return {name, lat, lon}
}

export function linkSpeedSave(text: string): number | null | undefined {
	const trimmed = text.trim()
	if (!trimmed) return null
	if (!/^\d+$/.test(trimmed)) return undefined
	const value = Number(trimmed)
	if (!Number.isSafeInteger(value) || value < 1) return undefined
	return value
}
