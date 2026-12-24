import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createPlaces} from '../omarchyd/places.mjs'
import {SYSTEM_DOCK} from '../web/src/desktop/config.ts'
import {placeableKeys} from '../web/src/desktop/places.ts'
import {namedPlaces, savePlace, stackPlaces, unplacedCount} from '../web/src/home/places.ts'

test('clip book can be pinned or placed on the desktop, and it is not on the default dock', () => {
	assert.equal(SYSTEM_DOCK.includes('clips'), false)
	const keys = placeableKeys([{id: 'b', name: 'Beta'}, {id: 'a', name: 'Alpha'}], [{id: 'm1'}], true, true)
	assert.ok(keys.includes('clips'))
	assert.ok(keys.indexOf('assistant') < keys.indexOf('clips'))
	assert.ok(keys.includes('folder:/Home'))
	assert.deepEqual(
		keys.filter((key) => key.startsWith('app:')),
		['app:a', 'app:b'],
	)
	const member = placeableKeys([], [], false, false)
	assert.equal(member.includes('terminal'), false)
	assert.equal(member.includes('machine:desktop'), false)
	assert.ok(member.includes('clips'))
})

test('two GPS fixes for one machine leave one place and the newer coordinates win', () => {
	const first = savePlace(null, {machineId: 'm1', gps: {lat: 10, lon: 20, at: 1}})
	const second = savePlace(first, {machineId: 'm1', gps: {lat: 11, lon: 21, at: 2}})
	assert.deepEqual(second, {machineId: 'm1', name: '', lat: 11, lon: 21, source: 'gps'})
	assert.deepEqual(Object.keys(second).sort(), ['lat', 'lon', 'machineId', 'name', 'source'])
	const older = savePlace(second, {machineId: 'm1', gps: {lat: 1, lon: 1, at: 0}})
	assert.deepEqual(older, {machineId: 'm1', name: '', lat: 11, lon: 21, source: 'gps'})
})

test('an admin name stays when a GPS fix arrives and the fix supplies the coordinates', () => {
	const named = savePlace(null, {machineId: 'm1', admin: {name: 'home', lat: 10, lon: 20}})
	assert.deepEqual(named, {machineId: 'm1', name: 'home', lat: 10, lon: 20, source: 'admin'})
	const fixed = savePlace(named, {machineId: 'm1', gps: {lat: 30, lon: 40, at: 5}})
	assert.deepEqual(fixed, {machineId: 'm1', name: 'home', lat: 30, lon: 40, source: 'gps'})
	const renamed = savePlace(fixed, {machineId: 'm1', admin: {name: 'office', lat: 1, lon: 2}})
	assert.deepEqual(renamed, {machineId: 'm1', name: 'office', lat: 30, lon: 40, source: 'gps'})
})

test('two machines named home at the same position become one pin', () => {
	const pins = stackPlaces([
		{machineId: 'a', name: 'home', lat: 37.774, lon: -122.419, source: 'admin'},
		{machineId: 'b', name: 'home', lat: 37.771, lon: -122.416, source: 'gps'},
	])
	assert.deepEqual(pins, [{name: 'home', lat: 37.77, lon: -122.42, machineIds: ['a', 'b']}])
})

test('a different name or a different rounded position stays its own pin', () => {
	const pins = stackPlaces([
		{machineId: 'a', name: 'home', lat: 37.774, lon: -122.419, source: 'admin'},
		{machineId: 'b', name: 'office', lat: 37.774, lon: -122.419, source: 'admin'},
		{machineId: 'c', name: 'home', lat: 37.786, lon: -122.419, source: 'gps'},
		{machineId: 'd', name: 'Home', lat: 37.774, lon: -122.419, source: 'admin'},
	])
	assert.equal(pins.length, 4)
	assert.deepEqual(pins.map((pin) => pin.machineIds), [['a'], ['b'], ['c'], ['d']])
})

test('a machine in neither list adds one to unplacedCount', () => {
	const places = [{machineId: 'a', name: 'home', lat: 1, lon: 2, source: 'admin'}]
	assert.equal(unplacedCount(['a', 'b'], places), 1)
	assert.equal(unplacedCount(['a'], places), 0)
	assert.equal(unplacedCount(['b', 'c'], []), 2)
	assert.equal(unplacedCount(['m1'], [{machineId: 'm1', name: 'home', lat: null, lon: null}]), 0)
	assert.equal(unplacedCount(['m1'], [{machineId: 'm1', name: '', lat: null, lon: null}]), 1)
})

test('an admin name without coordinates is a place, not a pin, until a GPS fix arrives', () => {
	const named = savePlace(null, {machineId: 'm1', admin: {name: 'home'}})
	assert.deepEqual(named, {machineId: 'm1', name: 'home', lat: null, lon: null, source: 'admin'})
	assert.deepEqual(stackPlaces([named]), [])
	assert.deepEqual(namedPlaces([named, {machineId: 'm3', name: 'home', lat: null, lon: null, source: 'admin'}]), [{name: 'home', lat: null, lon: null, machineIds: ['m1', 'm3']}])
	assert.equal(unplacedCount(['m1', 'm2'], [named]), 1)
	const pinned = savePlace(named, {machineId: 'm1', gps: {lat: 30, lon: 40, at: 5}})
	assert.deepEqual(pinned, {machineId: 'm1', name: 'home', lat: 30, lon: 40, source: 'gps'})
	assert.deepEqual(stackPlaces([pinned]), [{name: 'home', lat: 30, lon: 40, machineIds: ['m1']}])
	assert.equal(unplacedCount(['m1'], [pinned]), 0)
})

test('the place file stores one position and does not write past fixes', async () => {
	const dataDir = await mkdtemp(join(tmpdir(), 'places-'))
	try {
		const store = createPlaces({dataDir})
		assert.deepEqual(await store.remember({machineId: 'm1', admin: {name: 'home'}}), {
			machineId: 'm1',
			name: 'home',
			lat: null,
			lon: null,
			source: 'admin',
		})
		assert.equal(unplacedCount(['m1'], await store.list()), 0)
		assert.deepEqual(stackPlaces(await store.list()), [])
		assert.deepEqual(await store.remember({machineId: 'm1', gps: {lat: 10, lon: 20, at: 1}}), {
			machineId: 'm1',
			name: 'home',
			lat: 10,
			lon: 20,
			source: 'gps',
		})
		await store.remember({machineId: 'm1', gps: {lat: 12, lon: 22, at: 3}})
		await store.remember({machineId: 'm1', gps: {lat: 99, lon: 99, at: 2}})
		await store.remember({machineId: 'm2', admin: {name: 'office', lat: 1, lon: 2}})
		const raw = await readFile(join(dataDir, 'places.json'), 'utf8')
		assert.equal(raw.includes('fixes'), false)
		const parsed = JSON.parse(raw)
		assert.equal(Array.isArray(parsed), false)
		assert.equal(Array.isArray(parsed.places), false)
		const row = parsed.places.m1
		assert.equal(Array.isArray(row), false)
		assert.equal(typeof row.lat, 'number')
		assert.equal(typeof row.lon, 'number')
		assert.deepEqual(
			{machineId: row.machineId, name: row.name, lat: row.lat, lon: row.lon, source: row.source},
			{machineId: 'm1', name: 'home', lat: 12, lon: 22, source: 'gps'},
		)
		assert.equal(row.at, 3)
		assert.equal(Array.isArray(parsed.places.m2), false)
		assert.deepEqual(await store.list(), [
			{machineId: 'm1', name: 'home', lat: 12, lon: 22, source: 'gps'},
			{machineId: 'm2', name: 'office', lat: 1, lon: 2, source: 'admin'},
		])
	} finally {
		await rm(dataDir, {recursive: true, force: true})
	}
})

function procedure(source, name) {
	const marker = `'${name}':`
	const start = source.indexOf(marker)
	assert.ok(start !== -1, name)
	const next = source.indexOf("\n\t\t'", start + marker.length)
	assert.ok(next !== -1, name)
	return source.slice(start, next)
}

test('home.setPlace remembers the admin fields, and only the owner may', () => {
	const daemon = readFileSync(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	const allowed = readFileSync(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.match(daemon, /placesStore\.remember\(/)
	const block = procedure(daemon, 'home.setPlace')
	const ownerAt = block.indexOf("ownerOnly(auth, 'set a location')")
	const rememberAt = block.indexOf('placesStore.remember(')
	assert.ok(ownerAt !== -1 && rememberAt !== -1 && ownerAt < rememberAt)
	assert.match(block, /remember\(\{\s*machineId,\s*admin\s*\}\)/)
	assert.equal(block.includes('gps:'), false)
	assert.equal(block.includes('placesStore.list'), false)
	const placesLine = "\t'home.places': 'query',\n"
	const placesAt = allowed.indexOf(placesLine)
	assert.ok(placesAt !== -1)
	assert.equal(allowed.slice(placesAt + placesLine.length, placesAt + placesLine.length + "\t'home.setPlace': 'mutation',\n".length), "\t'home.setPlace': 'mutation',\n")
})

test('a name with no coordinates can be saved, and one coordinate or a coordinate out of range cannot', async () => {
	const {placeSave} = await import('../web/src/home/adminSave.ts')
	assert.deepEqual(placeSave('home', '', ''), {name: 'home'})
	assert.deepEqual(placeSave('home', '  ', ' '), {name: 'home'})
	assert.equal(placeSave('home', '10', ''), null)
	assert.equal(placeSave('home', '', '20'), null)
	assert.equal(placeSave('home', '91', '0'), null)
	assert.equal(placeSave('home', '0', '181'), null)
	assert.equal(placeSave('home', '-91', '0'), null)
	assert.equal(placeSave('home', '0', '-181'), null)
	assert.equal(placeSave('home', 'no', '1'), null)
	assert.deepEqual(placeSave('home', ' -90 ', '180'), {name: 'home', lat: -90, lon: 180})
	assert.deepEqual(placeSave('office', '37.77', '-122.42'), {name: 'office', lat: 37.77, lon: -122.42})
})

test('the machine screens pass a place into Options, and the group is omitted when that prop is absent', () => {
	const options = readFileSync(new URL('../web/src/machines/page/OptionsSection.tsx', import.meta.url), 'utf8')
	const vm = readFileSync(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const containers = readFileSync(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8')
	const swarm = readFileSync(new URL('../web/src/swarm/Swarm.tsx', import.meta.url), 'utf8')
	const server = readFileSync(new URL('../web/src/screens/ServerSettings.tsx', import.meta.url), 'utf8')
	assert.match(options, /place\?:/)
	assert.match(options, /\{place && \(/)
	assert.match(options, /title="Location"/)
	const placeGroup = options.slice(options.indexOf('title="Location"'), options.indexOf('{autostart &&'))
	for (const [id, label] of [['options-place-name', 'Name'], ['options-place-lat', 'Latitude'], ['options-place-lon', 'Longitude']]) {
		assert.ok(placeGroup.includes(`<label htmlFor={\`\${uid}${id}\`}>${label}</label>`), label)
		assert.ok(placeGroup.includes(`<input id={\`\${uid}${id}\`} `), label)
	}
	assert.match(placeGroup, />\s*Save\s*</)
	assert.match(vm, /useMachineAdmin\(d\.id\)/)
	assert.match(vm, /place=\{admin\.place\}/)
	assert.match(containers, /useMachineAdmin\(containerFleetId\(c\)\)/)
	assert.match(containers, /place=\{admin\.place\}/)
	assert.match(swarm, /useMachineAdmin\(a\.id\)/)
	assert.match(swarm, /place=\{admin\.place\}/)
	assert.match(server, /useMachineAdmin\(SERVER_FLEET_ID\)/)
	assert.match(server, /place=\{admin\.place\}/)
})
