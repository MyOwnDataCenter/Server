// Names on the home network for apps and machines, and the small name server that answers them.
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {answer, createDnsServer, ownLabel, readQuestion, upstreamServers} from '../omarchyd/dns.mjs'
import {createNames, machineAddress, onNetworks} from '../omarchyd/names.mjs'

function query(name, type = 1, id = 0x1234) {
	const parts = name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)]))
	const head = Buffer.from([id >> 8, id & 255, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0])
	return Buffer.concat([head, ...parts, Buffer.from([0, 0, type, 0, 1])])
}
const aOf = (reply) => (reply.readUInt16BE(6) ? [...reply.subarray(reply.length - 4)].join('.') : null)

const NETS = [{address: '192.168.25.63', bits: 24}]

test('a machine’s name points at its own address when the home network reaches it, else at its computer', () => {
	assert.equal(onNetworks('192.168.25.80', NETS), true)
	assert.equal(onNetworks('10.0.2.15', NETS), false)
	const hostAddress = (h) => ({server: '192.168.25.63', dell: '192.168.25.70'})[h] ?? ''
	assert.equal(machineAddress({addresses: ['192.168.25.81'], hostId: 'server'}, {networks: NETS, hostAddress}), '192.168.25.81')
	// A virtual machine on its computer's private network: the computer's address.
	assert.equal(machineAddress({addresses: ['10.0.2.15'], hostId: 'dell'}, {networks: NETS, hostAddress}), '192.168.25.70')
	assert.equal(machineAddress({addresses: [], hostId: 'server'}, {networks: NETS, hostAddress}), '192.168.25.63')
})

test('every machine gets its own name, one each, and keeps it when it moves', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'names-'))
	let rows = [
		{kind: 'computer', id: 'a1', name: 'Dell Box', hostId: 'server', addresses: ['192.168.25.70']},
		{kind: 'vm', id: 'v1', name: 'Media', hostId: 'server', addresses: ['192.168.25.81']},
		{kind: 'vm', id: 'v2', name: 'media', hostId: 'server', addresses: []},
		{kind: 'container', id: 'server/web', name: 'web', hostId: 'server', addresses: ['10.10.0.5']},
	]
	const names = createNames({dataDir: dir, machines: async () => rows, serverName: () => 'Omarchy', networks: () => NETS})
	try {
		const list = await names.list()
		const by = Object.fromEntries(list.map((r) => [`${r.kind}:${r.id}`, r]))
		assert.equal(by['server:server'].label, 'omarchy')
		assert.equal(by['computer:a1'].label, 'dell-box')
		assert.equal(by['vm:v1'].label, 'media')
		assert.equal(by['vm:v2'].label, 'media-2')
		assert.equal(by['container:server/web'].address, '192.168.25.63')
		assert.equal(names.resolve('media'), '192.168.25.81')
		assert.equal(names.resolve('dell-box'), '192.168.25.70')
		assert.equal(names.resolve('omarchy', {local: '100.101.1.2'}), '100.101.1.2')
		assert.equal(names.resolve('nothing'), null)

		// Moved to the Dell, on its private network: the name now points at the Dell.
		rows = rows.map((r) => (r.id === 'v1' ? {...r, hostId: 'a1', addresses: ['10.0.2.15']} : r))
		await names.refresh(true)
		assert.equal(names.resolve('media'), '192.168.25.70')

		// Chosen names win over a machine's own, and an app can't take one that's chosen.
		assert.equal(await names.set('vm', 'v2', 'plex'), 'plex')
		await names.set('app', 'jellyfin', 'media')
		assert.equal(names.labelOf('app', 'jellyfin'), 'media')
		assert.equal(names.labelOf('vm', 'v1'), 'media-2')
		await assert.rejects(names.set('app', 'other', 'plex'), /already uses plex/)
		await assert.rejects(names.set('app', 'other', 'omarchy'), /this server’s name/)
		assert.equal(names.resolve('media'), '192.168.25.63', 'an app’s name points at this server')
		assert.deepEqual(names.internal().apps, {media: 'jellyfin'})

		// No name at all, not even its own.
		assert.equal(await names.set('computer', 'a1', ''), '')
		assert.equal(names.labelOf('computer', 'a1'), '')
		await names.forget('app', 'jellyfin')
		assert.deepEqual(names.internal().apps, {})
		const saved = JSON.parse(await readFile(join(dir, 'names.json'), 'utf8'))
		assert.deepEqual(saved.labels, {'vm:v2': 'plex'})
		assert.deepEqual(saved.off, ['computer:a1'])
	} finally {
		names.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('turning names on allows the ports once, opens them to this network only, and tells the web server', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'names-on-'))
	const calls = []
	const firewall = {lowPorts: async (n) => calls.push(['low', n]), open: async (p, scope) => calls.push(['open', p, scope]), close: async (p) => calls.push(['close', p])}
	const dns = {started: 0, start: async () => dns.started++, stop: async () => dns.started--, status: () => ({on: true, listening: [], errors: {}, upstream: []})}
	const names = createNames({dataDir: dir, tlsDir: join(dir, 'tls'), firewall, dns, networks: () => NETS, serverName: () => 'box'})
	try {
		const s = await names.setOn(true)
		assert.equal(s.on, true)
		assert.deepEqual(calls, [['low', 53], ['open', 53, 'local'], ['open', 80, 'local'], ['open', 443, 'local']])
		assert.equal(dns.started, 1)
		assert.equal(JSON.parse(await readFile(join(dir, 'tls', 'policy.json'), 'utf8')).names, true)
		calls.length = 0
		await names.setOn(false)
		assert.deepEqual(calls, [['close', 53], ['close', 80], ['close', 443]])
		assert.equal(dns.started, 0)
	} finally {
		names.close()
		await rm(dir, {recursive: true, force: true})
	}
})

test('the name server reads the question and answers ours with one address', () => {
	const q = readQuestion(query('HA.lan'))
	assert.deepEqual({name: q.name, type: q.type}, {name: 'ha.lan', type: 1})
	assert.equal(ownLabel('ha.lan'), 'ha')
	assert.equal(ownLabel('ha.local'), 'ha')
	assert.equal(ownLabel('a.b.lan'), '')
	assert.equal(ownLabel('google.com'), '')
	const msg = query('ha.lan')
	const reply = answer(msg, readQuestion(msg), '192.168.25.63')
	assert.equal(reply.readUInt16BE(0), 0x1234)
	assert.equal(reply[2] & 0x80, 0x80)
	assert.equal(reply[3] & 0x0f, 0)
	assert.equal(aOf(reply), '192.168.25.63')
	const aaaa = query('ha.lan', 28)
	assert.equal(answer(aaaa, readQuestion(aaaa), '').readUInt16BE(6), 0)
})

test('the network’s own DNS server is used for everything else, never this server itself', async () => {
	const files = {'/run/systemd/resolve/resolv.conf': 'nameserver 192.168.25.63\nnameserver 192.168.25.1\n', '/etc/resolv.conf': 'nameserver 127.0.0.53\n'}
	assert.deepEqual(await upstreamServers({own: ['192.168.25.63'], read: async (f) => files[f] ?? ''}), ['192.168.25.1'])
	assert.deepEqual(await upstreamServers({own: [], read: async (f) => (f === '/etc/resolv.conf' ? 'nameserver 127.0.0.53\n' : ''), gateway: async () => ''}), [])
	assert.deepEqual(await upstreamServers({own: [], read: async () => 'nameserver 127.0.0.53\n', gateway: async () => '192.168.25.1'}), ['192.168.25.1'])
})

test('over UDP and TCP: ours answered here, the rest passed on unchanged, strangers refused', async () => {
	// A stand-in for the router's DNS server.
	const upstream = dgram.createSocket('udp4')
	const seen = []
	upstream.on('message', (m, r) => {
		seen.push(readQuestion(m).name)
		const reply = answer(m, readQuestion(m), '93.184.216.34')
		upstream.send(reply, r.port, r.address)
	})
	await new Promise((r) => upstream.bind(0, '127.0.0.1', r))
	const upTcp = net.createServer((s) => s.on('data', (d) => {
		const m = d.subarray(2)
		const reply = answer(m, readQuestion(m), '93.184.216.35')
		const len = Buffer.alloc(2)
		len.writeUInt16BE(reply.length)
		s.end(Buffer.concat([len, reply]))
	}))
	await new Promise((r) => upTcp.listen(upstream.address().port, '127.0.0.1', r))
	const port = 20000 + (process.pid % 20000)
	const server = createDnsServer({resolve: (label) => (label === 'ha' ? '192.168.25.63' : null), addresses: () => ['127.0.0.1'], upstreams: async () => ['127.0.0.1'], port, upstreamPort: upstream.address().port, recheckMs: 60_000})
	await server.start()
	await new Promise((r) => setTimeout(r, 100))
	const ask = (msg) =>
		new Promise((resolve) => {
			const c = dgram.createSocket('udp4')
			c.on('message', (m) => (c.close(), resolve(m)))
			c.send(msg, port, '127.0.0.1')
		})
	const askTcp = (msg) =>
		new Promise((resolve) => {
			const c = net.connect(port, '127.0.0.1')
			const len = Buffer.alloc(2)
			len.writeUInt16BE(msg.length)
			c.on('connect', () => c.write(Buffer.concat([len, msg])))
			c.on('data', (d) => (c.end(), resolve(d.subarray(2))))
		})
	try {
		assert.equal(aOf(await ask(query('ha.lan', 1, 7))), '192.168.25.63')
		const passed = await ask(query('example.com', 1, 9))
		assert.equal(passed.readUInt16BE(0), 9)
		assert.equal(aOf(passed), '93.184.216.34')
		// Another .lan name, not ours: the router may know it.
		assert.equal(aOf(await ask(query('printer.lan', 1, 10))), '93.184.216.34')
		assert.deepEqual(seen, ['example.com', 'printer.lan'])
		assert.equal(aOf(await askTcp(query('ha.lan', 1, 11))), '192.168.25.63')
		assert.equal(aOf(await askTcp(query('example.org', 1, 12))), '93.184.216.35')
		assert.deepEqual(server.status().listening, ['127.0.0.1'])
		// A device on the internet (not a private address) gets REFUSED.
		const refused = await server.handle(query('example.com'), '127.0.0.1', '8.8.8.8', false)
		assert.equal(refused[3] & 0x0f, 5)
	} finally {
		await server.stop()
		upstream.close()
		upTcp.close()
	}
})
