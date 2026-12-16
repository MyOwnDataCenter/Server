// The rain radar behind the weather widget, and °C or °F: the frames and pictures come through this
// server (RainViewer and CARTO stand in here), and the map tiles land where they should.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'
import {mapTileUrl, radarTileUrl, readRadar, tileAt} from '../omarchyd/homeWidgets.mjs'
import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'
import {tilesAround, worldPixel} from '../web/src/home/radarTiles.ts'
import {startFakeserverd} from './fake-omarchyd.mjs'

const MAPS = {
	version: '2.0',
	generated: 1797350000,
	host: 'https://tilecache.rainviewer.com',
	radar: {
		past: [
			{time: 1797349200, path: '/v2/radar/a1b2c3d4e5f6'},
			{time: 1797349800, path: '/v2/radar/b2c3d4e5f6a1'},
			{time: 1797350400, path: '/v2/radar/../../evil'},
		],
	},
}

test('radar frames are read strictly: only RainViewer’s hosts and radar paths', () => {
	assert.deepEqual(readRadar(MAPS), {
		host: 'https://tilecache.rainviewer.com',
		frames: [
			{time: 1797349200, path: '/v2/radar/a1b2c3d4e5f6'},
			{time: 1797349800, path: '/v2/radar/b2c3d4e5f6a1'},
		],
	})
	assert.equal(readRadar({...MAPS, host: 'https://evil.example'}), null)
	assert.equal(readRadar({...MAPS, host: 'http://tilecache.rainviewer.com'}), null)
	assert.equal(readRadar({host: MAPS.host, radar: {past: []}}), null)
	assert.equal(readRadar(null), null)
	assert.deepEqual(tileAt('7', '33', '52', [3, 7]), {z: 7, x: 33, y: 52})
	assert.equal(tileAt('8', '1', '1', [3, 7]), null, 'RainViewer’s free radar stops at zoom 7')
	assert.equal(tileAt('3', '8', '0', [3, 7]), null)
	assert.equal(tileAt('3', '-1', '0', [3, 7]), null)
	assert.equal(tileAt('3', '1.5', '0', [3, 7]), null)
	assert.equal(radarTileUrl('https://tilecache.rainviewer.com', '/v2/radar/abc', {z: 6, x: 16, y: 26}), 'https://tilecache.rainviewer.com/v2/radar/abc/256/6/16/26/2/1_1.png')
	assert.match(mapTileUrl('dark', {z: 6, x: 16, y: 26}), /^https:\/\/[abcd]\.basemaps\.cartocdn\.com\/dark_all\/6\/16\/26\.png$/)
	assert.match(mapTileUrl('light', {z: 6, x: 16, y: 26}), /light_all/)
})

test('the map is centred on the place: the tiles that cover the box, wrapped round the world', () => {
	const p = worldPixel(0, 0, 1)
	assert.deepEqual(p, {x: 256, y: 256})
	const fwb = worldPixel(30.42, -86.62, 6)
	assert.equal(Math.floor(fwb.x / 256), 16)
	assert.equal(Math.floor(fwb.y / 256), 26)
	const tiles = tilesAround(30.42, -86.62, 6, 400, 300)
	assert.ok(tiles.some((t) => t.x === 16 && t.y === 26))
	for (const t of tiles) {
		assert.ok(t.left > -256 && t.left < 400 && t.top > -256 && t.top < 300, 'every tile shows in the box')
	}
	// The place's own tile is placed so the place lands in the middle of the box.
	const own = tiles.find((t) => t.x === 16 && t.y === 26)
	assert.ok(Math.abs(own.left + (fwb.x - 16 * 256) - 200) <= 1)
	assert.ok(Math.abs(own.top + (fwb.y - 26 * 256) - 150) <= 1)
	// Near the date line, tiles wrap to the other side of the world.
	const wrapped = tilesAround(10, 179.9, 3, 600, 300)
	assert.ok(wrapped.some((t) => t.x === 0), 'the far side shows past 180°')
	assert.ok(wrapped.every((t) => t.x >= 0 && t.x < 8))
})

describe('the radar comes through the server', () => {
	let fake
	let dir
	let server
	let base
	let cookie = ''
	const asked = []
	let radarDown = false
	const req = async (method, path, body) => {
		const res = await fetch(base + path, {
			method,
			headers: {...(body !== undefined ? {'content-type': 'application/json'} : {}), ...(method !== 'GET' ? {'x-omarchy-server': '1'} : {}), ...(cookie ? {cookie} : {})},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		})
		const set = res.headers.getSetCookie().find((c) => c.startsWith('omarchy_server_sid='))
		if (set) cookie = set.split(';')[0]
		const type = res.headers.get('content-type') ?? ''
		return {status: res.status, type, cache: res.headers.get('cache-control'), body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer())}
	}
	before(async () => {
		fake = await startFakeserverd({accessTtlMs: 60 * 60 * 1000})
		dir = await mkdtemp(join(tmpdir(), 'touch-radar-'))
		const store = await createStore(dir)
		await store.setConfig({backendUrl: fake.url})
		const fetchImpl = async (url, init) => {
			const u = String(url)
			if (u.startsWith('https://api.rainviewer.com/') || u.startsWith('https://tilecache.rainviewer.com/') || u.includes('.basemaps.cartocdn.com/')) {
				asked.push(u)
				if (radarDown) return new Response('no', {status: 503})
				if (u.endsWith('weather-maps.json')) return Response.json(MAPS)
				return new Response(Buffer.from(`png:${u}`), {headers: {'content-type': 'image/png'}})
			}
			return fetch(url, init)
		}
		const app = createApp({store, fetchImpl, relayPortBase: 0, relayHost: '127.0.0.1'})
		server = await new Promise((r) => {
			const s = app.listen(0, '127.0.0.1', () => r(s))
		})
		base = `http://127.0.0.1:${server.address().port}`
	})
	after(async () => {
		server.closeAllConnections?.()
		await new Promise((r) => server.close(r))
		await fake.close()
		await rm(dir, {recursive: true, force: true})
	})

	test('signed out, there is no radar', async () => {
		assert.equal((await req('GET', '/api/weather/radar')).status, 401)
		assert.equal((await req('GET', '/api/weather/radar/1797349200/6/16/26.png')).status, 401)
		assert.equal((await req('GET', '/api/weather/map/dark/6/16/26.png')).status, 401)
		assert.equal(asked.length, 0)
	})

	test('frames, radar pictures and map pictures, kept for a while', async () => {
		assert.equal((await req('POST', '/api/auth/login', {username: 'Chris', password: 'correct horse'})).status, 200)
		let r = await req('GET', '/api/weather/radar')
		assert.equal(r.status, 200)
		assert.deepEqual(r.body.frames, [1797349200, 1797349800])
		assert.deepEqual(r.body.zooms, [3, 7])
		assert.equal(r.body.credit.radar, 'RainViewer')
		r = await req('GET', '/api/weather/radar/1797349800/6/16/26.png')
		assert.equal(r.status, 200)
		assert.equal(r.type, 'image/png')
		assert.match(r.cache, /^private, max-age=\d+$/)
		assert.equal(r.body.toString(), 'png:https://tilecache.rainviewer.com/v2/radar/b2c3d4e5f6a1/256/6/16/26/2/1_1.png')
		const before = asked.length
		await req('GET', '/api/weather/radar/1797349800/6/16/26.png')
		assert.equal(asked.length, before, 'the same picture comes from the server’s copy')
		r = await req('GET', '/api/weather/map/dark/6/16/26.png')
		assert.equal(r.status, 200)
		assert.match(r.body.toString(), /^png:https:\/\/[abcd]\.basemaps\.cartocdn\.com\/dark_all\/6\/16\/26\.png$/)
		// Only frames RainViewer listed, only tiles that exist, only the two map styles.
		assert.equal((await req('GET', '/api/weather/radar/1797350400/6/16/26.png')).status, 404)
		assert.equal((await req('GET', '/api/weather/radar/1797349800/9/16/26.png')).status, 400)
		assert.equal((await req('GET', '/api/weather/radar/1797349800/6/64/26.png')).status, 400)
		assert.equal((await req('GET', '/api/weather/map/satellite/6/16/26.png')).status, 400)
		assert.equal((await req('GET', '/api/weather/map/dark/6/16/x.png')).status, 400)
		assert.ok(asked.every((u) => /^https:\/\/(api\.rainviewer\.com|tilecache\.rainviewer\.com|[abcd]\.basemaps\.cartocdn\.com)\//.test(u)), 'nothing else is asked')
	})

	test('the radar service being down says so', async () => {
		radarDown = true
		const r = await req('GET', '/api/weather/map/light/5/8/13.png')
		assert.equal(r.status, 502)
	})
})

test('°C or °F: in Settings, in the weather widget’s settings, and the weather card opens the radar', () => {
	const settings = readFileSync(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /label="Temperature unit"[\s\S]*onChange=\{\(u\) => setPrefs\(\{\.\.\.prefs, tempUnit: u === 'f' \? 'f' : null\}\)\}/)
	const widgets = readFileSync(new URL('../web/src/home/HomeWidgets.tsx', import.meta.url), 'utf8')
	assert.match(widgets, /export function TemperatureUnit\(\)[\s\S]*onChange=\{setTempUnit\}/)
	assert.match(widgets, /<TemperatureUnit \/>/)
	assert.match(widgets, /<Card w=\{w\} onOpen=\{\(\) => setRadar\(true\)\} label=\{`Weather in \$\{w\.place\.name\}\. Open the rain radar`\}>/)
	const radar = readFileSync(new URL('../web/src/home/RadarSheet.tsx', import.meta.url), 'utf8')
	assert.match(radar, /href="https:\/\/www\.rainviewer\.com\/"/, 'RainViewer is credited, as its terms ask')
	assert.match(radar, /openstreetmap\.org\/copyright/)
	assert.doesNotMatch(radar, /src=\{`https?:/, 'pictures come from this server only')
})
