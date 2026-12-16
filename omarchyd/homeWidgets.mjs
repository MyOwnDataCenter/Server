// Home widgets for one account: weather, notes, clocks and links. The page and the web server both
// check a saved list with cleanHomeWidgets, so what one keeps the other accepts.
//
// A list is at most MAX_WIDGETS entries. Each has an id, a type, a size, and only the settings of
// its type. Anything else is dropped; a value of the wrong shape makes the whole list unusable.

export const WIDGET_TYPES = ['weather', 'notes', 'clock', 'links']
export const MAX_WIDGETS = 12
export const NOTE_MAX = 2000
export const LINKS_MAX = 8
export const ZONES_MAX = 3

const ID = /^[a-z0-9]{1,16}$/
const ZONE = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/

/** Text with no control characters, trimmed to `max`; newlines kept only when `lines`. */
function text(value, max, lines = false) {
	if (value == null) return ''
	if (typeof value !== 'string') return null
	if (value.length > max) return null
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		if (code === 127 || (code < 32 && !(lines && (code === 10 || code === 9)))) return null
	}
	return value
}

function cleanUrl(value) {
	if (typeof value !== 'string' || value.length > 500) return null
	try {
		const url = new URL(value)
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
	} catch {
		return null
	}
}

const finite = (n, lo, hi) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi

function cleanOne(row) {
	if (!row || typeof row !== 'object' || Array.isArray(row)) return null
	const {id, type} = row
	if (typeof id !== 'string' || !ID.test(id) || !WIDGET_TYPES.includes(type)) return null
	const out = {id, type}
	if (row.wide === true) out.wide = true
	if (type === 'weather') {
		if (row.place != null) {
			const p = row.place
			const name = text(p?.name, 120)
			if (!name || !finite(p.lat, -90, 90) || !finite(p.lon, -180, 180)) return null
			out.place = {name, lat: Math.round(p.lat * 10000) / 10000, lon: Math.round(p.lon * 10000) / 10000}
		}
	} else if (type === 'notes') {
		const title = text(row.title, 60)
		const body = text(row.text, NOTE_MAX, true)
		if (title == null || body == null) return null
		if (title) out.title = title
		if (body) out.text = body
	} else if (type === 'clock') {
		if (row.zones != null) {
			if (!Array.isArray(row.zones) || row.zones.length > ZONES_MAX) return null
			const zones = []
			for (const z of row.zones) {
				const label = text(z?.label, 30)
				if (typeof z?.zone !== 'string' || !ZONE.test(z.zone) || label == null) return null
				zones.push(label ? {zone: z.zone, label} : {zone: z.zone})
			}
			if (zones.length) out.zones = zones
		}
	} else if (type === 'links') {
		const title = text(row.title, 60)
		if (title == null) return null
		if (title) out.title = title
		if (row.links != null) {
			if (!Array.isArray(row.links) || row.links.length > LINKS_MAX) return null
			const links = []
			for (const l of row.links) {
				const label = text(l?.label, 40)
				const url = cleanUrl(l?.url)
				if (label == null || !url) return null
				links.push(label ? {label, url} : {url})
			}
			if (links.length) out.links = links
		}
	}
	return out
}

/** `{ok: true, value}` with the cleaned list (null for none), or `{ok: false}` for a bad one. */
export function cleanHomeWidgets(value) {
	if (value == null) return {ok: true, value: null}
	if (!Array.isArray(value) || value.length > MAX_WIDGETS) return {ok: false}
	const out = []
	const seen = new Set()
	for (const row of value) {
		const one = cleanOne(row)
		if (!one || seen.has(one.id)) return {ok: false}
		seen.add(one.id)
		out.push(one)
	}
	return {ok: true, value: out.length ? out : null}
}

// ---- Weather, from Open-Meteo (no account or key). Asked by the web server, never the browser. ----

/** What a weather code means, in words and as one of the app's icons. */
export function weatherWords(code, day = true) {
	const c = Number(code)
	if (c === 0) return {text: day ? 'Clear' : 'Clear night', icon: day ? 'sun' : 'moon'}
	if (c === 1) return {text: 'Mostly clear', icon: day ? 'sun' : 'moon'}
	if (c === 2) return {text: 'Partly cloudy', icon: 'cloud'}
	if (c === 3) return {text: 'Cloudy', icon: 'cloud'}
	if (c === 45 || c === 48) return {text: 'Fog', icon: 'cloud-fog'}
	if (c >= 51 && c <= 57) return {text: 'Drizzle', icon: 'cloud-rain'}
	if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return {text: c >= 80 ? 'Showers' : 'Rain', icon: 'cloud-rain'}
	if ((c >= 71 && c <= 77) || c === 85 || c === 86) return {text: 'Snow', icon: 'cloud-snow'}
	if (c >= 95) return {text: 'Thunderstorms', icon: 'cloud-storm'}
	return {text: 'Weather', icon: 'cloud'}
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The parts of an Open-Meteo forecast the widget shows, in °C and km/h. Null when it isn't one. */
export function readForecast(json) {
	const cur = json?.current
	const daily = json?.daily
	if (!cur || num(cur.temperature_2m) == null) return null
	const days = []
	const dates = Array.isArray(daily?.time) ? daily.time : []
	for (let i = 0; i < Math.min(dates.length, 7); i++) {
		days.push({
			date: String(dates[i]).slice(0, 10),
			code: num(daily.weather_code?.[i]),
			high: num(daily.temperature_2m_max?.[i]),
			low: num(daily.temperature_2m_min?.[i]),
			rain: num(daily.precipitation_probability_max?.[i]),
		})
	}
	return {
		temp: num(cur.temperature_2m),
		feels: num(cur.apparent_temperature),
		code: num(cur.weather_code),
		day: cur.is_day !== 0,
		wind: num(cur.wind_speed_10m),
		humidity: num(cur.relative_humidity_2m),
		timezone: typeof json.timezone === 'string' ? json.timezone.slice(0, 64) : null,
		days,
	}
}

/** Places matching a typed name, from Open-Meteo's place search. */
export function readPlaces(json) {
	const rows = Array.isArray(json?.results) ? json.results : []
	return rows
		.filter((r) => typeof r?.name === 'string' && finite(r.latitude, -90, 90) && finite(r.longitude, -180, 180))
		.slice(0, 8)
		.map((r) => ({
			name: [r.name, r.admin1, r.country].filter((s) => typeof s === 'string' && s).join(', ').slice(0, 120),
			lat: Math.round(r.latitude * 10000) / 10000,
			lon: Math.round(r.longitude * 10000) / 10000,
		}))
}

export const forecastUrl = (lat, lon) =>
	`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,relative_humidity_2m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=5`

export const placesUrl = (q) => `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=8&language=en&format=json`

// ---- Rain radar for the weather widget. The web server asks and passes the pictures on, so the
// browser still talks only to this server. ----
// Radar: RainViewer's free Weather Maps API (past two hours, every ten minutes, zoom up to 7,
// personal use, credit shown). Map: CARTO's basemaps of OpenStreetMap data (credit shown).

export const RADAR_URL = 'https://api.rainviewer.com/public/weather-maps.json'
export const RADAR_ZOOMS = [3, 7] // the lowest and highest zoom the radar has
const RADAR_HOST = /^https:\/\/[a-z0-9.-]+\.rainviewer\.com$/
const RADAR_PATH = /^\/v2\/radar\/[A-Za-z0-9_-]{1,64}$/

/** The radar frames now available: [{time, path}] oldest first, with the host they come from. */
export function readRadar(json) {
	const host = typeof json?.host === 'string' && RADAR_HOST.test(json.host) ? json.host : null
	const past = Array.isArray(json?.radar?.past) ? json.radar.past : []
	const frames = past
		.filter((f) => Number.isInteger(f?.time) && f.time > 0 && typeof f.path === 'string' && RADAR_PATH.test(f.path))
		.slice(-16)
		.map((f) => ({time: f.time, path: f.path}))
	return host && frames.length ? {host, frames} : null
}

/** A tile position that exists at that zoom, or null. */
export function tileAt(z, x, y, [lo, hi]) {
	const zi = Number(z)
	const xi = Number(x)
	const yi = Number(y)
	if (![zi, xi, yi].every(Number.isInteger) || zi < lo || zi > hi) return null
	const n = 2 ** zi
	if (xi < 0 || yi < 0 || xi >= n || yi >= n) return null
	return {z: zi, x: xi, y: yi}
}

// Color scheme 2 (the one RainViewer keeps free), smoothed, with snow shown.
export const radarTileUrl = (host, path, {z, x, y}) => `${host}${path}/256/${z}/${x}/${y}/2/1_1.png`
export const MAP_ZOOMS = [3, 7]
export const mapTileUrl = (style, {z, x, y}) => `https://${'abcd'[(x + y) % 4]}.basemaps.cartocdn.com/${style === 'light' ? 'light_all' : 'dark_all'}/${z}/${x}/${y}.png`
