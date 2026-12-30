import assert from 'node:assert/strict'
import {test} from 'node:test'

import {buildNetworkMap, createNetworkMap, parseDefaultRoute} from '../omarchyd/network-map.mjs'

test('the default route gives the router’s address and interface', () => {
	assert.deepEqual(parseDefaultRoute('default via 192.168.25.1 dev enp5s0 proto dhcp src 192.168.25.80 metric 100\n'), {address: '192.168.25.1', iface: 'enp5s0'})
	assert.deepEqual(parseDefaultRoute('default via 10.0.0.1 dev wlan0\ndefault via 10.0.0.2 dev eth1\n'), {address: '10.0.0.1', iface: 'wlan0'})
	assert.equal(parseDefaultRoute(''), null)
	assert.equal(parseDefaultRoute('default dev wg0 scope link\n'), null)
	assert.equal(parseDefaultRoute('default via 999.1.1.1 dev eth0\n'), null)
	assert.deepEqual(parseDefaultRoute('default via 10.0.0.1 dev $(reboot)\n'), {address: '10.0.0.1', iface: ''})
})

const agents = [
	{id: 'aaaaaaaaaaaa', name: 'jarvis', online: true, info: {hostname: 'jarvis', os: 'Windows 11', osId: 'windows', addresses: ['192.168.25.202', 'not-an-ip']}},
	{id: 'bbbbbbbbbbbb', name: 'R320', online: false, info: {hostname: 'r320', os: 'Ubuntu 24.04', osId: 'ubuntu', addresses: ['192.168.25.40']}},
	{id: 'cccccccccccc', name: 'win11 guest', online: true, guestOf: 'abcd1234', info: {addresses: ['192.168.122.50']}},
]
const machines = [
	{id: 'abcd1234', name: 'win11', state: 'running', networkMode: 'nat', portForwards: [{protocol: 'tcp', hostPort: 3389, guestPort: 3389}]},
	{id: 'beef0001', name: 'ubuntu', hostId: 'bbbbbbbbbbbb', state: 'stopped', networkMode: 'bridged', portForwards: []},
	{id: 'dead0002', name: 'orphan', hostId: 'ffffffffffff', state: 'running'},
]
const containers = [
	{name: 'media', status: 'running', networkMode: 'nat', addresses: [{family: 'IPv4', address: '10.86.0.5'}, {family: 'IPv6', address: 'fd00::5'}], ports: [{protocol: 'tcp', hostPort: 8096, containerPort: 8096}]},
	{name: 'dev-box', hostId: 'aaaaaaaaaaaa', status: 'stopped', networkMode: 'bridged', lanIdentity: true, addresses: [], ports: []},
]
const apps = [
	{id: 'home-assistant', name: 'Home Assistant', state: 'running', port: 8123, openPorts: [8123, 1883], expose: 'local'},
	{id: 'ollama', name: 'Ollama', computerId: 'aaaaaaaaaaaa', state: 'running', port: 11434, lanIdentity: true, lanName: 'ai.lan', lanAddress: '192.168.25.150'},
]

test('the map puts each guest under the computer it runs on', () => {
	const map = buildNetworkMap({serverName: 'Nobilis', serverAddresses: ['192.168.25.80'], gateway: {address: '192.168.25.1', iface: 'enp5s0'}, agents, machines, containers, apps, now: 1})
	assert.equal(map.server.name, 'Nobilis')
	assert.deepEqual(map.server.addresses, ['192.168.25.80'])
	assert.deepEqual(map.gateway, {address: '192.168.25.1', iface: 'enp5s0'})
	// A connector inside a VM is that VM, not another computer.
	assert.deepEqual(map.computers.map((c) => c.name), ['jarvis', 'R320'])
	assert.deepEqual(map.computers[0].addresses, ['192.168.25.202'])
	const where = Object.fromEntries(map.guests.map((g) => [`${g.kind}:${g.name}`, g.host]))
	assert.deepEqual(where, {'vm:win11': 'server', 'container:media': 'server', 'app:Home Assistant': 'server', 'vm:ubuntu': 'bbbbbbbbbbbb', 'container:dev-box': 'aaaaaaaaaaaa', 'app:Ollama': 'aaaaaaaaaaaa'})
	// A guest on a computer MODC doesn't know isn't drawn anywhere.
	assert.equal(map.guests.some((g) => g.name === 'orphan'), false)
	const win11 = map.guests.find((g) => g.name === 'win11')
	assert.deepEqual(win11.ports, [{port: 3389, protocol: 'tcp'}])
	assert.deepEqual(win11.connector, {id: 'cccccccccccc', online: true})
	assert.deepEqual(win11.addresses, ['192.168.122.50'])
	assert.equal(map.guests.find((g) => g.name === 'ubuntu').ownAddress, true)
	const media = map.guests.find((g) => g.name === 'media')
	assert.deepEqual(media.addresses, ['10.86.0.5'])
	assert.deepEqual(media.ports, [{port: 8096, protocol: 'tcp'}])
	const ha = map.guests.find((g) => g.name === 'Home Assistant')
	assert.deepEqual(ha.ports, [{port: 8123, protocol: 'tcp'}, {port: 1883, protocol: 'tcp'}])
	assert.equal(ha.expose, 'local')
	const ollama = map.guests.find((g) => g.name === 'Ollama')
	assert.equal(ollama.ownAddress, true)
	assert.equal(ollama.lanName, 'ai.lan')
	assert.deepEqual(ollama.addresses, ['192.168.25.150'])
})

test('a list that fails leaves the rest of the map and no router is fine', async () => {
	const nm = createNetworkMap({
		run: async () => {
			throw new Error('no ip here')
		},
		serverName: () => 'Nobilis',
		serverAddresses: () => ['192.168.25.80'],
		lists: {
			agents: async () => agents,
			machines: async () => {
				throw new Error('libvirt is down')
			},
			containers: async () => containers,
			apps: async () => null,
		},
	})
	const map = await nm.procedures['network.map'].run()
	assert.equal(map.gateway, null)
	assert.deepEqual(map.computers.map((c) => c.name), ['jarvis', 'R320'])
	assert.deepEqual(map.guests.map((g) => g.name).sort(), ['dev-box', 'media'])
})

test('the map asks the system only for the default route, with fixed arguments', async () => {
	const calls = []
	const nm = createNetworkMap({
		run: async (cmd, args) => {
			calls.push([cmd, ...args])
			return 'default via 192.168.25.1 dev enp5s0\n'
		},
		lists: {},
	})
	const map = await nm.procedures['network.map'].run()
	assert.deepEqual(calls, [['ip', '-o', '-4', 'route', 'show', 'default']])
	assert.deepEqual(map.gateway, {address: '192.168.25.1', iface: 'enp5s0'})
	assert.deepEqual(map.guests, [])
})
