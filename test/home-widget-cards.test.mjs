import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {cleanHomeWidgets, MAX_WIDGETS, readForecast, readPlaces, weatherWords} from '../omarchyd/homeWidgets.mjs'
import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'
import {SYNCED_PREF_KEYS} from '../web/src/prefsSync.ts'
import {degrees, toUnit, widgetSummary} from '../web/src/home/widgetText.ts'
import {startFakeserverd} from './fake-omarchyd.mjs'

test('a widget list keeps each type’s own settings and drops the rest', () => {
	const r = cleanHomeWidgets([
		{id: 'a1', type: 'weather', wide: true, place: {name: 'Fort Walton Beach, Florida, United States', lat: 30.420591, lon: -86.6171}, text: 'dropped'},
		{id: 'b2', type: 'notes', title: 'Groceries', text: 'eggs\nmilk', wide: false},
		{id: 'c3', type: 'clock', zones: [{zone: 'Europe/Berlin', label: 'Munich'}, {zone: 'Asia/Tokyo'}]},
		{id: 'd4', type: 'links', links: [{label: 'Plex', url: 'http://plex.lan'}, {url: 'https://example.com/a?b=c'}]},
	])
	assert.equal(r.ok, true)
	assert.deepEqual(r.value, [
		{id: 'a1', type: 'weather', wide: true, place: {name: 'Fort Walton Beach, Florida, United States', lat: 30.4206, lon: -86.6171}},
		{id: 'b2', type: 'notes', title: 'Groceries', text: 'eggs\nmilk'},
		{id: 'c3', type: 'clock', zones: [{zone: 'Europe/Berlin', label: 'Munich'}, {zone: 'Asia/Tokyo'}]},
		{id: 'd4', type: 'links', links: [{label: 'Plex', url: 'http://plex.lan/'}, {url: 'https://example.com/a?b=c'}]},
	])
	assert.deepEqual(cleanHomeWidgets(null), {ok: true, value: null})
	assert.deepEqual(cleanHomeWidgets([]), {ok: true, value: null})
	assert.deepEqual(cleanHomeWidgets([{id: 'w', type: 'weather'}]), {ok: true, value: [{id: 'w', type: 'weather'}]}, 'weather with no place yet')
})

test('a bad widget makes the list unusable', () => {
	const bad = [
		'nope',
		[{id: 'x', type: 'calendar'}],
		[{id: 'X!', type: 'notes'}],
		[{id: 'a', type: 'notes'}, {id: 'a', type: 'clock'}],
		[{id: 'a', type: 'links', links: [{url: 'javascript:alert(1)'}]}],
		[{id: 'a', type: 'links', links: [{url: 'file:///etc/passwd'}]}],
		[{id: 'a', type: 'links', links: Array.from({length: 9}, () => ({url: 'https://a.b'}))}],
		[{id: 'a', type: 'clock', zones: [{zone: '../../etc'}]}],
		[{id: 'a', type: 'clock', zones: Array.from({length: 4}, () => ({zone: 'UTC'}))}],
		[{id: 'a', type: 'weather', place: {name: 'Nowhere', lat: 91, lon: 0}}],
		[{id: 'a', type: 'notes', text: 'x'.repeat(2001)}],
		[{id: 'a', type: 'notes', title: 'bell\u0007'}],
		Array.from({length: MAX_WIDGETS + 1}, (_, i) => ({id: `w${i}`, type: 'notes'})),
	]
	for (const value of bad) assert.deepEqual(cleanHomeWidgets(value), {ok: false}, JSON.stringify(value).slice(0, 80))
})

test('the forecast and place search are read into small, plain shapes', () => {
	const f = readForecast({
		timezone: 'America/Chicago',
		current: {temperature_2m: 21.4, apparent_temperature: 22, weather_code: 3, is_day: 1, wind_speed_10m: 12.9, relative_humidity_2m: 70},
		daily: {time: ['2026-12-12', '2026-12-13'], weather_code: [3, 61], temperature_2m_max: [24, 19], temperature_2m_min: [15, 12], precipitation_probability_max: [5, 80]},
	})
	assert.deepEqual(f, {
		temp: 21.4,
		feels: 22,
		code: 3,
		day: true,
		wind: 12.9,
		humidity: 70,
		timezone: 'America/Chicago',
		days: [
			{date: '2026-12-12', code: 3, high: 24, low: 15, rain: 5},
			{date: '2026-12-13', code: 61, high: 19, low: 12, rain: 80},
		],
	})
	assert.equal(readForecast({error: true}), null)
	assert.deepEqual(readPlaces({results: [{name: 'Destin', admin1: 'Florida', country: 'United States', latitude: 30.39353, longitude: -86.49578}, {name: 'bad', latitude: 'x'}]}), [{name: 'Destin, Florida, United States', lat: 30.3935, lon: -86.4958}])
	assert.deepEqual(readPlaces(null), [])
	assert.deepEqual(weatherWords(0, false), {text: 'Clear night', icon: 'moon'})
	assert.deepEqual(weatherWords(95), {text: 'Thunderstorms', icon: 'cloud-storm'})
	assert.deepEqual(weatherWords(73), {text: 'Snow', icon: 'cloud-snow'})
})

test('temperatures follow the account’s unit, and each widget has a summary', () => {
	assert.equal(toUnit(21.4, 'c'), 21)
	assert.equal(toUnit(21.4, 'f'), 71)
	assert.equal(degrees(null, 'f'), '–')
	assert.equal(degrees(-3, 'f'), '27°')
	assert.equal(widgetSummary({id: 'a', type: 'weather'}), 'No place chosen')
	assert.equal(widgetSummary({id: 'a', type: 'notes', text: 'first line\nsecond'}), 'first line')
	assert.equal(widgetSummary({id: 'a', type: 'clock', zones: [{zone: 'America/New_York'}]}), 'Here, New York')
	assert.equal(widgetSummary({id: 'a', type: 'links', links: [{url: 'https://a.b/'}]}), '1 link')
	assert.ok(SYNCED_PREF_KEYS.includes('homeWidgets'))
})

describe('the server keeps the widgets per account and asks for the weather', () => {
	let fake
	let dir
	let server
	let base
	let cookie = ''
	const asked = []
	let weatherDown = false
	const req = async (method, path, body) => {
		const res = await fetch(base + path, {
			method,
			headers: {...(body !== undefined ? {'content-type': 'application/json'} : {}), ...(method !== 'GET' ? {'x-omarchy-server': '1'} : {}), ...(cookie ? {cookie} : {})},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		})
		const set = res.headers.getSetCookie().find((c) => c.startsWith('omarchy_server_sid='))
		if (set) cookie = set.split(';')[0]
		return {status: res.status, body: await res.json().catch(() => null)}
	}
	before(async () => {
		fake = await startFakeserverd({accessTtlMs: 60 * 60 * 1000})
		dir = await mkdtemp(join(tmpdir(), 'touch-widgets-'))
		const store = await createStore(dir)
		await store.setConfig({backendUrl: fake.url})
		const fetchImpl = async (url, init) => {
			const u = String(url)
			if (u.startsWith('https://api.open-meteo.com/') || u.startsWith('https://geocoding-api.open-meteo.com/')) {
				asked.push(u)
				if (weatherDown) return new Response('no', {status: 503})
				if (u.includes('geocoding')) return Response.json({results: [{name: 'Destin', admin1: 'Florida', country: 'United States', latitude: 30.39, longitude: -86.5}]})
				return Response.json({current: {temperature_2m: 20, weather_code: 0, is_day: 1}, daily: {time: ['2026-12-12'], weather_code: [0], temperature_2m_max: [23], temperature_2m_min: [14]}})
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

	test('signed out, there is no weather', async () => {
		assert.equal((await req('GET', '/api/weather?lat=30&lon=-86')).status, 401)
		assert.equal((await req('GET', '/api/weather/places?q=Destin')).status, 401)
		assert.equal(asked.length, 0)
	})

	test('widgets are saved, cleaned, refused when bad, and cleared with null', async () => {
		assert.equal((await req('POST', '/api/auth/login', {username: 'Chris', password: 'correct horse'})).status, 200)
		let r = await req('POST', '/api/prefs', {homeWidgets: [{id: 'n1', type: 'notes', text: 'hi', extra: 1}]})
		assert.equal(r.status, 200)
		assert.deepEqual(r.body.prefs.homeWidgets, [{id: 'n1', type: 'notes', text: 'hi'}])
		r = await req('POST', '/api/prefs', {homeWidgets: [{id: 'l1', type: 'links', links: [{url: 'javascript:alert(1)'}]}]})
		assert.equal(r.status, 400)
		r = await req('GET', '/api/prefs')
		assert.deepEqual(r.body.prefs.homeWidgets, [{id: 'n1', type: 'notes', text: 'hi'}], 'a refused list leaves the saved one')
		r = await req('POST', '/api/prefs', {homeWidgets: null})
		assert.equal(r.body.prefs.homeWidgets, null)
	})

	test('the weather comes through the server, once per place every ten minutes', async () => {
		let r = await req('GET', '/api/weather?lat=30.4206&lon=-86.6171')
		assert.equal(r.status, 200)
		assert.equal(r.body.forecast.temp, 20)
		assert.equal(r.body.forecast.days[0].high, 23)
		assert.equal(asked.length, 1)
		assert.match(asked[0], /latitude=30\.42&longitude=-86\.62/, 'the place is rounded before it leaves the server')
		r = await req('GET', '/api/weather?lat=30.4211&lon=-86.6168')
		assert.equal(r.status, 200)
		assert.equal(asked.length, 1, 'a nearby ask uses the same answer')
		assert.equal((await req('GET', '/api/weather?lat=91&lon=0')).status, 400)
		assert.equal((await req('GET', '/api/weather?lat=abc&lon=0')).status, 400)
		r = await req('GET', '/api/weather/places?q=Destin')
		assert.deepEqual(r.body.places, [{name: 'Destin, Florida, United States', lat: 30.39, lon: -86.5}])
		r = await req('GET', '/api/weather/places?q=D')
		assert.deepEqual(r.body.places, [], 'too short to search')
		weatherDown = true
		r = await req('GET', '/api/weather?lat=10&lon=10')
		assert.equal(r.status, 502)
		assert.match(r.body.error.message, /weather service/)
	})
})
