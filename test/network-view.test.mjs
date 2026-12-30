import assert from 'node:assert/strict'
import {test} from 'node:test'

import {ALL_SHOWN, columnsOf, counts, findSelected, fleetOpenOf, guestLine, guestStatus, portText} from '../web/src/network/view.ts'

const map = {
	asOf: 1,
	gateway: {address: '192.168.25.1', iface: 'enp5s0'},
	server: {id: 'server', name: 'Nobilis', addresses: ['192.168.25.80']},
	computers: [
		{id: 'aaaaaaaaaaaa', name: 'jarvis', hostname: 'jarvis', os: 'Windows 11', osId: 'windows', addresses: ['192.168.25.202'], online: true},
		{id: 'bbbbbbbbbbbb', name: 'R320', hostname: 'r320', os: '', osId: '', addresses: [], online: false},
	],
	guests: [
		{kind: 'vm', id: 'abcd1234', name: 'win11', host: 'server', state: 'running', ownAddress: false, ports: [{port: 3389, protocol: 'tcp'}], connector: null, addresses: ['192.168.122.50']},
		{kind: 'container', id: 'media', name: 'media', host: 'server', state: 'stopped', ownAddress: false, ports: [], connector: null, addresses: []},
		{kind: 'container', id: 'dev-box', name: 'dev-box', host: 'aaaaaaaaaaaa', state: 'running', ownAddress: true, ports: [], connector: null, addresses: []},
		{kind: 'app', id: 'ha', name: 'Home Assistant', host: 'server', state: 'running', ownAddress: true, lanName: 'ha.lan', ports: [{port: 8123, protocol: 'tcp'}, {port: 5353, protocol: 'udp'}], connector: null, addresses: []},
		{kind: 'app', id: 'ollama', name: 'Ollama', host: 'aaaaaaaaaaaa', state: 'running', ownAddress: false, ports: [], connector: null, addresses: []},
	],
}

test('the server comes first, then joined computers, each with what runs on it', () => {
	const cols = columnsOf(map, ALL_SHOWN)
	assert.deepEqual(cols.map((c) => c.name), ['Nobilis', 'jarvis', 'R320'])
	assert.deepEqual(cols[0].guests.map((g) => g.name), ['win11', 'media', 'Home Assistant'])
	assert.deepEqual(cols[1].guests.map((g) => g.name), ['dev-box', 'Ollama'])
	assert.equal(cols[2].detail, 'Joined computer · Offline')
	assert.equal(columnsOf(undefined, ALL_SHOWN).length, 0)
})

test('filters hide kinds and joined computers, but never this server', () => {
	const noApps = columnsOf(map, {...ALL_SHOWN, app: false})
	assert.deepEqual(noApps[0].guests.map((g) => g.kind), ['vm', 'container'])
	const onlyServer = columnsOf(map, {...ALL_SHOWN, computers: false})
	assert.deepEqual(onlyServer.map((c) => c.name), ['Nobilis'])
})

test('search keeps matching guests and computers, and always the server', () => {
	const byName = columnsOf(map, ALL_SHOWN, 'olla')
	assert.deepEqual(byName.map((c) => c.name), ['Nobilis', 'jarvis'])
	assert.deepEqual(byName[0].guests, [])
	assert.deepEqual(byName[1].guests.map((g) => g.name), ['Ollama'])
	assert.deepEqual(columnsOf(map, ALL_SHOWN, '3389')[0].guests.map((g) => g.name), ['win11'])
	assert.deepEqual(columnsOf(map, ALL_SHOWN, 'r320').map((c) => c.name), ['Nobilis', 'R320'])
})

test('counts, lines and the selected item read plainly', () => {
	assert.deepEqual(counts(map), {computers: 3, vm: 1, container: 2, app: 2})
	const named = (name) => map.guests.find((g) => g.name === name)
	assert.equal(guestLine(named('win11')), 'Virtual machine · 192.168.122.50')
	assert.equal(guestLine(named('Home Assistant')), 'App · ha.lan')
	assert.equal(guestLine(named('media')), 'Container')
	assert.equal(portText(named('Home Assistant').ports), '8123, 5353/udp')
	assert.equal(findSelected(map, {kind: 'app', id: 'aaaaaaaaaaaa:ollama'}).hostName, 'jarvis')
	assert.equal(findSelected(map, {kind: 'server', id: 'server'}).guests.length, 3)
	assert.equal(findSelected(map, {kind: 'computer', id: 'nope'}), null)
	assert.deepEqual(findSelected(map, {kind: 'router', id: 'router'}).router, map.gateway)
	assert.equal(findSelected({...map, gateway: null}, {kind: 'router', id: 'router'}), null)
})

test('a machine on the map reads Online or Offline, and an app reads Running or Stopped', () => {
	const named = (name) => map.guests.find((g) => g.name === name)
	assert.deepEqual(guestStatus(named('win11')), {kind: 'running', label: 'Online'})
	assert.deepEqual(guestStatus(named('media')), {kind: 'stopped', label: 'Offline'})
	assert.deepEqual(guestStatus({...named('win11'), state: 'paused'}), {kind: 'stopped', label: 'Paused'})
	assert.deepEqual(guestStatus(named('Home Assistant')), {kind: 'running', label: 'Running'})
	assert.deepEqual(guestStatus({...named('Home Assistant'), state: 'stopped'}), {kind: 'stopped', label: 'Stopped'})
})

test('picking a machine on the map opens that machine, and an app or the router does not', () => {
	assert.deepEqual(fleetOpenOf(map, {kind: 'server', id: 'server'}), {kind: 'server', id: 'server'})
	assert.deepEqual(fleetOpenOf(map, {kind: 'computer', id: 'aaaaaaaaaaaa'}), {kind: 'computer', id: 'aaaaaaaaaaaa'})
	assert.deepEqual(fleetOpenOf(map, {kind: 'vm', id: 'abcd1234'}), {kind: 'guest', id: 'abcd1234'})
	assert.deepEqual(fleetOpenOf(map, {kind: 'container', id: 'media'}), {kind: 'container', id: 'media'})
	assert.deepEqual(fleetOpenOf(map, {kind: 'container', id: 'aaaaaaaaaaaa:dev-box'}), {kind: 'container', id: 'aaaaaaaaaaaa:dev-box'})
	assert.equal(fleetOpenOf(map, {kind: 'app', id: 'ha'}), null)
	assert.equal(fleetOpenOf(map, {kind: 'router', id: 'router'}), null)
	assert.equal(fleetOpenOf(map, {kind: 'computer', id: 'nope'}), null)
})

test('two containers with the same name on different computers stay distinct', () => {
	const twins = {
		...map,
		guests: [
			...map.guests,
			{kind: 'container', id: 'web', name: 'web', host: 'server', state: 'running', ownAddress: false, ports: [], connector: null, addresses: []},
			{kind: 'container', id: 'web', name: 'web', host: 'aaaaaaaaaaaa', state: 'stopped', ownAddress: false, ports: [], connector: null, addresses: []},
		],
	}
	assert.equal(findSelected(twins, {kind: 'container', id: 'web'}).guest.host, 'server')
	assert.equal(findSelected(twins, {kind: 'container', id: 'aaaaaaaaaaaa:web'}).guest.host, 'aaaaaaaaaaaa')
	assert.deepEqual(fleetOpenOf(twins, {kind: 'container', id: 'web'}), {kind: 'container', id: 'web'})
	assert.deepEqual(fleetOpenOf(twins, {kind: 'container', id: 'aaaaaaaaaaaa:web'}), {kind: 'container', id: 'aaaaaaaaaaaa:web'})
})
