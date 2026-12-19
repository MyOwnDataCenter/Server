// Network boot (omarchyd/netboot.mjs): the proxy DHCP answers, the TFTP server, the menu script,
// and which computers are answered. Uses high ports and stand-in downloads: nothing here needs the
// internet, root, or a real network boot.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import {createHash} from 'node:crypto'
import {mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gzipSync} from 'node:zlib'

import {
	CATALOG,
	LOCAL_VARS,
	bootFileFor,
	bootScript,
	buildReply,
	cleanMac,
	createNetboot,
	createTftpServer,
	defaultRouteIface,
	describeClient,
	parseDhcp,
	parseTftpRequest,
	pickAddress,
	serverAddresses,
	tftpName,
	untar,
} from '../omarchyd/netboot.mjs'

const sha = (b) => createHash('sha256').update(b).digest('hex')
const MAC = 'aa:bb:cc:00:11:22'

/** A DHCP packet from a client, the way PXE firmware or iPXE sends one. */
function dhcpPacket({type = 1, mac = MAC, arch = 7, vendor = `PXEClient:Arch:0000${arch}:UNDI:003016`, ipxe = false, https = false, xid = 0x1234abcd, ciaddr = '0.0.0.0', guid = true, requested = ''} = {}) {
	const head = Buffer.alloc(240)
	head[0] = 1
	head[1] = 1
	head[2] = 6
	head.writeUInt32BE(xid, 4)
	head.writeUInt16BE(0x8000, 10)
	Buffer.from(ciaddr.split('.').map(Number)).copy(head, 12)
	Buffer.from(mac.split(':').map((h) => Number.parseInt(h, 16))).copy(head, 28)
	head.writeUInt32BE(0x63825363, 236)
	const opt = (code, value) => Buffer.concat([Buffer.from([code, value.length]), value])
	const parts = [opt(53, Buffer.from([type])), opt(60, Buffer.from(vendor)), opt(93, Buffer.from([0, arch]))]
	if (guid) parts.push(opt(97, Buffer.from([0, ...Array(16).fill(7)])))
	if (requested) parts.push(opt(50, Buffer.from(requested.split('.').map(Number))))
	if (ipxe) {
		parts.push(opt(77, Buffer.from('iPXE')))
		const eb = [0x10, 1, 1] // PXE extension feature
		if (https) eb.push(0x14, 1, 1)
		parts.push(opt(175, Buffer.from(eb)))
	}
	return Buffer.concat([head, ...parts, Buffer.from([255])])
}

const IFACES = {
	lo: [{family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true}],
	docker0: [{family: 'IPv4', address: '172.17.0.1', netmask: '255.255.0.0', internal: false}],
	eth0: [{family: 'IPv4', address: '192.168.25.80', netmask: '255.255.255.0', internal: false}],
	eth1: [{family: 'IPv4', address: '10.0.5.2', netmask: '255.255.255.0', internal: false}],
}
const ROUTE = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nwlan9\t0019A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\neth0\t00000000\t0119A8C0\t0003\t0\t0\t100\t00000000\n'

test('network card addresses are cleaned and the empty or broadcast one refused', () => {
	assert.equal(cleanMac('AA-BB-CC-00-11-22'), MAC)
	assert.equal(cleanMac('aabbcc001122'), MAC)
	assert.equal(cleanMac('aa:bb:cc:00:11'), null)
	assert.equal(cleanMac('00:00:00:00:00:00'), null)
	assert.equal(cleanMac('ff:ff:ff:ff:ff:ff'), null)
	assert.equal(cleanMac(undefined), null)
})

test('a PXE request is read: its card, its kind of computer, and whether it is already iPXE with https', () => {
	const fw = parseDhcp(dhcpPacket({arch: 7}))
	assert.equal(fw.mac, MAC)
	assert.equal(fw.type, 1)
	assert.deepEqual(describeClient(fw), {pxe: true, arch: 'uefi', archCode: 7, ipxe: false, https: false})
	assert.equal(describeClient(parseDhcp(dhcpPacket({arch: 0}))).arch, 'bios')
	assert.equal(describeClient(parseDhcp(dhcpPacket({arch: 11}))).arch, 'arm64')
	assert.equal(describeClient(parseDhcp(dhcpPacket({arch: 6}))).arch, 'other')
	const ipxe = describeClient(parseDhcp(dhcpPacket({ipxe: true, https: true})))
	assert.equal(ipxe.ipxe, true)
	assert.equal(ipxe.https, true)
	assert.equal(describeClient(parseDhcp(dhcpPacket({ipxe: true}))).https, false)
	assert.equal(describeClient(parseDhcp(dhcpPacket({vendor: 'MSFT 5.0'}))).pxe, false)
	// Not DHCP, cut short, or a reply: ignored.
	assert.equal(parseDhcp(Buffer.alloc(100)), null)
	const reply = dhcpPacket()
	reply[0] = 2
	assert.equal(parseDhcp(reply), null)
	const cut = dhcpPacket().subarray(0, 250)
	assert.equal(parseDhcp(cut), null)
})

test('each kind of computer gets the start program that suits it, then the menu once it is iPXE with https', () => {
	assert.equal(bootFileFor({arch: 'bios'}, 'menu.ipxe', '192.168.25.80'), 'netboot.xyz-undionly.kpxe')
	assert.equal(bootFileFor({arch: 'bios', ipxe: true, https: true}, 'menu.ipxe', '192.168.25.80'), 'netboot.xyz-undionly.kpxe')
	assert.equal(bootFileFor({arch: 'uefi'}, 'menu.ipxe', '192.168.25.80'), 'x86_64/ipxe-shim.efi')
	assert.equal(bootFileFor({arch: 'uefi', ipxe: true}, 'menu.ipxe', '192.168.25.80'), 'x86_64/ipxe.efi')
	assert.equal(bootFileFor({arch: 'uefi', ipxe: true, https: true}, 'menu.ipxe', '192.168.25.80'), 'tftp://192.168.25.80/menu.ipxe')
	assert.equal(bootFileFor({arch: 'arm64'}, 'menu.ipxe', '192.168.25.80'), 'arm64/ipxe-shim.efi')
	assert.equal(bootFileFor({arch: 'arm64', ipxe: true, https: true}, 'MAC-aabbcc001122.ipxe', '10.0.5.2'), 'tftp://10.0.5.2/MAC-aabbcc001122.ipxe')
	assert.equal(bootFileFor({arch: 'other'}, 'menu.ipxe', '192.168.25.80'), null)
	assert.equal(bootFileFor({arch: null}, 'menu.ipxe', '192.168.25.80'), null)
})

test('the answer gives no address, only this server and the boot file, and echoes what PXE needs', () => {
	const req = parseDhcp(dhcpPacket())
	const out = buildReply(req, {type: 2, serverIp: '192.168.25.80', file: 'x86_64/ipxe-shim.efi'})
	assert.ok(out.length >= 300)
	assert.equal(out[0], 2)
	assert.equal(out.readUInt32BE(4), req.xid)
	assert.equal(out.readUInt16BE(10), 0x8000)
	assert.equal([...out.subarray(16, 20)].join('.'), '0.0.0.0', 'yiaddr: the router gives the address')
	assert.equal([...out.subarray(20, 24)].join('.'), '192.168.25.80', 'siaddr: next server')
	assert.equal(out.subarray(28, 34).toString('hex'), 'aabbcc001122')
	assert.equal(out.subarray(108, 108 + 20).toString('latin1'), 'x86_64/ipxe-shim.efi')
	// Read it back with the same option reader.
	const back = Buffer.from(out)
	back[0] = 1
	const parsed = parseDhcp(back)
	assert.equal(parsed.type, 2)
	assert.equal(parsed.options.get(60).toString(), 'PXEClient')
	assert.deepEqual([...parsed.options.get(54)], [192, 168, 25, 80])
	assert.deepEqual([...parsed.options.get(43)], [6, 1, 8, 255])
	assert.deepEqual(parsed.options.get(97), req.options.get(97))
	assert.equal(parsed.options.get(67).toString(), 'x86_64/ipxe-shim.efi')
	assert.equal(parsed.options.has(1), false, 'no subnet mask: no address is offered')
	assert.equal(parsed.options.has(51), false, 'no lease time')
	const held = buildReply(parseDhcp(dhcpPacket({ipxe: true, https: true})), {type: 2, serverIp: '192.168.25.80', file: 'menu.ipxe', hold: true})
	assert.equal([...held.subarray(20, 24)].join('.'), '0.0.0.0', 'an iPXE offer withholds the boot file until the computer has an address')
	const heldBack = Buffer.from(held)
	heldBack[0] = 1
	const heldParsed = parseDhcp(heldBack)
	assert.equal(heldParsed.options.has(67), false)
	assert.deepEqual([...heldParsed.options.get(54)], [192, 168, 25, 80])
})

test('this server picks its own address on the client’s network, else the one on the default route', () => {
	const addresses = serverAddresses(IFACES)
	assert.deepEqual(
		addresses.map((a) => a.address),
		['192.168.25.80', '10.0.5.2'],
	)
	assert.equal(defaultRouteIface(ROUTE), 'eth0')
	assert.equal(pickAddress({addresses, routeIface: 'eth0'}), '192.168.25.80')
	assert.equal(pickAddress({addresses, routeIface: 'eth0', near: '10.0.5.77'}), '10.0.5.2')
	assert.equal(pickAddress({addresses, routeIface: 'eth0', near: '0.0.0.0'}), '192.168.25.80')
	assert.equal(pickAddress({addresses, routeIface: 'eth0', chosen: '10.0.5.2'}), '10.0.5.2')
	assert.equal(pickAddress({addresses, routeIface: 'eth0', chosen: '1.2.3.4'}), '192.168.25.80', 'an address it no longer has is ignored')
	assert.equal(pickAddress({addresses: []}), null)
})

test('the menu: plain ASCII, only the chosen images, and the disk when nobody picks', () => {
	const s = bootScript({chosen: ['live-omarchy', 'ubuntu', 'tools'], timeoutSeconds: 10, title: 'Jarvis’ server ${evil}'})
	assert.match(s, /^#!ipxe\n/)
	assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(s), 'ASCII only')
	assert.match(s, /^menu Jarvis server evil - network boot$/m, 'the title loses what iPXE would expand')
	assert.match(s, /iseq \$\{arch\} x86_64 && item live-omarchy \$\{space\} Omarchy \(try it live\) \|\|/)
	assert.match(s, /^item ubuntu \$\{space\} Ubuntu \(install\)$/m)
	assert.doesNotMatch(s, /item debian /)
	assert.match(s, /^set modc_default local$/m)
	assert.match(s, /^choose --timeout 10000 --default \$\{modc_default\} modc_pick \|\| goto modc_local$/m)
	assert.match(s, /^sanboot --no-describe --drive 0x80|iseq \$\{platform\} pcbios && sanboot --no-describe --drive 0x80 \|\|$/m)
	assert.match(s, /^exit 1$/m)
	assert.match(s, /^chain \$\{modc_nbx\}\/\$\{modc_pick\}\.ipxe \|\| goto modc_failed$/m)
	assert.match(s, /^set modc_nbx https:\/\/boot\.netboot\.xyz$/m, 'images come over https')
	// A default that only exists on PCs falls back to the disk elsewhere, so the timeout never starts the first image.
	const pcOnly = bootScript({chosen: ['live-omarchy'], defaultEntry: 'live-omarchy'})
	assert.match(pcOnly, /^iseq \$\{arch\} x86_64 && set modc_default live-omarchy \|\| set modc_default local$/m)
	assert.match(bootScript({chosen: ['ubuntu'], defaultEntry: 'ubuntu'}), /^set modc_default ubuntu$/m)
	assert.match(bootScript({timeoutSeconds: 0}), /^choose --default \$\{modc_default\} modc_pick \|\| goto modc_local$/m, 'wait for a choice')
	// One computer's start goes straight to its pick; "the disk" skips netboot.xyz entirely.
	const pick = bootScript({pick: 'live-ubuntu'})
	assert.match(pick, /^set modc_pick live-ubuntu\ngoto modc_go$/m)
	const local = bootScript({pick: 'local'})
	assert.ok(local.indexOf('goto modc_local') < local.indexOf('boot.cfg'))
	assert.match(LOCAL_VARS, /^set use_proxydhcp_settings true$/m)
	for (const c of CATALOG) assert.match(c.id, /^[a-z0-9-]+$/)
})

test('TFTP names are matched without a leading slash or backslashes', () => {
	assert.equal(tftpName('/x86_64/ipxe.efi'), 'x86_64/ipxe.efi')
	assert.equal(tftpName('\\x86_64\\ipxe.efi'), 'x86_64/ipxe.efi')
	assert.equal(tftpName('./menu.ipxe'), 'menu.ipxe')
	const req = parseTftpRequest(Buffer.concat([Buffer.from([0, 1]), Buffer.from('menu.ipxe\0octet\0BLKSIZE\x001468\0tsize\x000\0', 'latin1')]))
	assert.deepEqual(req, {op: 1, name: 'menu.ipxe', mode: 'octet', options: {blksize: '1468', tsize: '0'}})
})

test('a tar archive’s regular files are read by name', () => {
	const entry = (name, body, type = '0') => {
		const h = Buffer.alloc(512)
		h.write(name, 0, 'latin1')
		h.write(body.length.toString(8).padStart(11, '0'), 124, 'latin1')
		h.write(type, 156, 'latin1')
		const pad = Buffer.alloc(Math.ceil(body.length / 512) * 512)
		body.copy(pad)
		return Buffer.concat([h, pad])
	}
	const tar = Buffer.concat([entry('a/dir/', Buffer.alloc(0), '5'), entry('a/one.efi', Buffer.from('one')), entry('a/link.efi', Buffer.alloc(0), '2'), entry('a/two.efi', Buffer.alloc(700, 2)), Buffer.alloc(1024)])
	const files = untar(tar)
	assert.deepEqual([...files.keys()], ['a/one.efi', 'a/two.efi'])
	assert.equal(files.get('a/one.efi').toString(), 'one')
	assert.equal(files.get('a/two.efi').length, 700)
})

// ---- TFTP over a real socket ------------------------------------------------------------------

function tftpClient() {
	const sock = dgram.createSocket('udp4')
	const inbox = []
	const waiting = []
	sock.on('message', (msg, from) => {
		const w = waiting.shift()
		if (w) w({msg, from})
		else inbox.push({msg, from})
	})
	const next = () =>
		new Promise((resolve, reject) => {
			if (inbox.length) return resolve(inbox.shift())
			const t = setTimeout(() => reject(new Error('no answer')), 3000)
			waiting.push((m) => (clearTimeout(t), resolve(m)))
		})
	return {sock, next, ready: new Promise((r) => sock.bind(0, '127.0.0.1', r))}
}
const rrq = (name, opts = {}) => Buffer.concat([Buffer.from([0, 1]), Buffer.from(`${name}\0octet\0${Object.entries(opts).map(([k, v]) => `${k}\0${v}\0`).join('')}`, 'latin1')])
const ack = (n) => Buffer.from([0, 4, n >> 8, n & 0xff])

async function readAll(client, port, name, opts) {
	client.sock.send(rrq(name, opts), port, '127.0.0.1')
	let {msg, from} = await client.next()
	const parts = []
	let size = 512
	if (msg.readUInt16BE(0) === 6) {
		const fields = msg.subarray(2).toString('latin1').split('\0')
		const got = {}
		for (let i = 0; i + 1 < fields.length; i += 2) got[fields[i]] = fields[i + 1]
		size = Number(got.blksize ?? 512)
		client.sock.send(ack(0), from.port, from.address)
		;({msg, from} = await client.next())
		parts.oack = got
	}
	for (;;) {
		if (msg.readUInt16BE(0) !== 3) return {error: msg.readUInt16BE(2), text: msg.subarray(4).toString('latin1').replace(/\0.*/, '')}
		const body = msg.subarray(4)
		parts.push(body)
		client.sock.send(ack(msg.readUInt16BE(2)), from.port, from.address)
		if (body.length < size) break
		;({msg, from} = await client.next())
	}
	return {data: Buffer.concat(parts), oack: parts.oack}
}

test('TFTP sends a file in blocks with the size and block size asked for, and only reads', async () => {
	const big = Buffer.alloc(5000)
	for (let i = 0; i < big.length; i++) big[i] = i % 251
	const exact = Buffer.alloc(1024, 9)
	let done = 0
	const server = createTftpServer({
		lookup: (name) => (name === 'x86_64/ipxe.efi' ? {data: big, done: () => done++} : name === 'exact.bin' ? {data: exact} : null),
		resendMs: 200,
	})
	const port = await server.start(0, '127.0.0.1')
	const client = tftpClient()
	await client.ready
	try {
		const withOpts = await readAll(client, port, '/x86_64/ipxe.efi', {blksize: 9000, tsize: 0})
		assert.deepEqual(withOpts.oack, {blksize: '1468', tsize: '5000'}, 'block size is capped to one frame')
		assert.deepEqual(withOpts.data, big)
		const plain = await readAll(client, port, 'x86_64/ipxe.efi')
		assert.deepEqual(plain.data, big)
		const multiple = await readAll(client, port, 'exact.bin')
		assert.deepEqual(multiple.data, exact, 'a file that fills its last block ends with an empty one')
		await new Promise((r) => setTimeout(r, 50))
		assert.equal(done, 2)
		assert.deepEqual(await readAll(client, port, '../../etc/passwd'), {error: 1, text: 'File not found'})
		client.sock.send(Buffer.concat([Buffer.from([0, 2]), Buffer.from('menu.ipxe\0octet\0')]), port, '127.0.0.1')
		const refused = await client.next()
		assert.equal(refused.msg.readUInt16BE(0), 5)
		assert.equal(refused.msg.readUInt16BE(2), 2)
	} finally {
		client.sock.close()
		server.close()
	}
})

test('TFTP sends a block again when its acknowledgement is lost, and gives up in the end', async () => {
	const server = createTftpServer({lookup: () => ({data: Buffer.from('hello')}), resendMs: 100, tries: 2})
	const port = await server.start(0, '127.0.0.1')
	const client = tftpClient()
	await client.ready
	try {
		client.sock.send(rrq('menu.ipxe'), port, '127.0.0.1')
		const first = await client.next()
		const again = await client.next()
		assert.deepEqual(again.msg, first.msg)
		await new Promise((r) => setTimeout(r, 400))
		assert.equal(server.active(), 0)
	} finally {
		client.sock.close()
		server.close()
	}
})

// ---- the service ----------------------------------------------------------------------------------

async function withDir(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'modc-netboot-'))
	try {
		return await fn(dir)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

// Stand-in start programs with their own checksums, served by a stand-in download.
function fakeSources() {
	const kpxe = Buffer.from('bios start program')
	const shim = Buffer.from('shim')
	const efi = Buffer.from('ipxe efi')
	const tarEntry = (name, body) => {
		const h = Buffer.alloc(512)
		h.write(name, 0, 'latin1')
		h.write(body.length.toString(8).padStart(11, '0'), 124, 'latin1')
		h.write('0', 156, 'latin1')
		const pad = Buffer.alloc(Math.ceil(body.length / 512) * 512)
		body.copy(pad)
		return Buffer.concat([h, pad])
	}
	const tgz = gzipSync(Buffer.concat([tarEntry('ipxeboot/x86_64-sb/shimx64.efi', shim), tarEntry('ipxeboot/x86_64-sb/ipxe.efi', efi), Buffer.alloc(1024)]))
	const sources = {
		ipxe: {url: 'https://example.test/ipxeboot.tar.gz', sha256: sha(tgz), maxBytes: 1e6, files: {'x86_64/ipxe-shim.efi': {from: 'ipxeboot/x86_64-sb/shimx64.efi', sha256: sha(shim)}, 'x86_64/ipxe.efi': {from: 'ipxeboot/x86_64-sb/ipxe.efi', sha256: sha(efi)}}},
		nbxBios: {url: 'https://example.test/netboot.xyz-undionly.kpxe', sha256: sha(kpxe), maxBytes: 1e6, files: {'netboot.xyz-undionly.kpxe': {sha256: sha(kpxe)}}},
	}
	const fetched = []
	const bodies = {[sources.ipxe.url]: tgz, [sources.nbxBios.url]: kpxe}
	const fetchImpl = async (url) => {
		fetched.push(url)
		const body = bodies[url]
		return {ok: Boolean(body), status: body ? 200 : 404, headers: new Map([['content-length', String(body?.length ?? 0)]]), arrayBuffer: async () => body}
	}
	return {sources, fetchImpl, fetched, bodies, kpxe, shim, efi}
}

const freePort = () =>
	new Promise((resolve) => {
		const s = dgram.createSocket('udp4')
		s.bind(0, '127.0.0.1', () => {
			const p = s.address().port
			s.close(() => resolve(p))
		})
	})

test('only computers you allowed are answered, unless any computer may start from the network', async () => {
	await withDir(async (dataDir) => {
		const nb = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}})
		await nb.status()
		const req = parseDhcp(dhcpPacket({mac: 'de:ad:be:ef:00:01'}))
		assert.equal(nb.answer(req, '0.0.0.0'), null, 'unknown computers are only noted')
		let st = await nb.status()
		assert.deepEqual(
			st.seen.map((s) => [s.mac, s.arch]),
			[['de:ad:be:ef:00:01', 'uefi']],
		)
		await nb.setMachine({mac: 'DE-AD-BE-EF-00-01', name: 'Workbench'})
		st = await nb.status()
		assert.deepEqual(st.seen, [], 'an allowed computer leaves the noticed list')
		assert.equal(st.machines[0].name, 'Workbench')
		assert.deepEqual(nb.answer(req, '0.0.0.0'), {serverIp: '192.168.25.80', file: 'x86_64/ipxe-shim.efi'})
		await nb.setMachine({mac: 'de:ad:be:ef:00:01', allowed: false})
		assert.equal(nb.answer(req, '0.0.0.0'), null)
		await nb.settings({who: 'everyone'})
		assert.equal(nb.answer(req, '0.0.0.0'), null, 'a computer you turned off stays off')
		assert.deepEqual(nb.answer(parseDhcp(dhcpPacket({mac: '02:00:00:00:00:09', arch: 0})), '0.0.0.0'), {serverIp: '192.168.25.80', file: 'netboot.xyz-undionly.kpxe'})
		assert.equal(nb.answer(parseDhcp(dhcpPacket({mac: '02:00:00:00:00:09', vendor: 'MSFT 5.0'})), '0.0.0.0'), null, 'ordinary DHCP is the router’s')
		await assert.rejects(nb.setMachine({mac: 'nope'}), /network card address/)
		await assert.rejects(nb.setMachine({mac: MAC, name: '<script>'}), /letters, numbers/)
		await assert.rejects(nb.settings({chosen: ['ubuntu', 'rm -rf']}), /isn’t on the list/)
		await assert.rejects(nb.settings({timeoutSeconds: 7}), /waits/)
		await assert.rejects(nb.settings({address: '8.8.8.8'}), /this server’s addresses/)
		await assert.rejects(nb.setMachine({mac: MAC, next: {pick: 'evil; shell'}}), /images on the list/)
	})
})

test('an image script is sent only to the address that computer asked from', async () => {
	await withDir(async (dataDir) => {
		const seen = []
		const images = {
			menuImages: () => [],
			stopServing: async () => {},
			script: async (name, opts) => {
				seen.push({name, ...opts})
				return '#!ipxe\n'
			},
		}
		const nb = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}, images})
		await nb.setMachine({mac: 'aa:bb:cc:dd:ee:ff', name: 'Desk'})
		const file = 'modc/run/0123456789/aabbccddeeff.ipxe'
		assert.equal(await nb.lookup(file, {address: '192.168.1.50'}), null, 'no address has been learned for this card yet')
		assert.equal(seen.length, 0)
		nb.noteClient('aa:bb:cc:dd:ee:ff', '192.168.1.50')
		assert.equal(await nb.lookup(file, {address: '192.168.1.9'}), null, 'a different address does not get the script')
		assert.equal(seen.length, 0)
		const good = await nb.lookup(file, {address: '192.168.1.50'})
		assert.equal(good.data.toString(), '#!ipxe\n')
		assert.equal(seen[0].clientIp, '192.168.1.50')
		assert.equal(seen[0].knownIp, '192.168.1.50')
		nb.close()
	})
})

test('a request records the address, and a boot file does not', async () => {
	await withDir(async (dataDir) => {
		const images = {
			menuImages: () => [],
			stopServing: async () => {},
			script: async () => '#!ipxe\n',
		}
		let nowMs = 1_700_000_000_000
		const nb = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}, images, now: () => nowMs})
		await nb.setMachine({mac: 'aa:bb:cc:dd:ee:ff', name: 'Desk'})
		await nb.setMachine({mac: 'aa:bb:cc:dd:ee:00', name: 'Other'})
		const file = 'modc/run/0123456789/aabbccddeeff.ipxe'
		const other = 'modc/run/0123456789/aabbccddee00.ipxe'
		nb.noteDhcp(dhcpPacket({type: 1, mac: 'aa:bb:cc:dd:ee:ff'}), {address: '0.0.0.0'})
		assert.equal(await nb.lookup(file, {address: '192.168.1.50'}), null, 'a discover from nowhere is not an address')
		assert.ok(nb.answer(parseDhcp(dhcpPacket({mac: 'aa:bb:cc:dd:ee:ff'})), '0.0.0.0'))
		assert.ok(nb.answer(parseDhcp(dhcpPacket({mac: 'aa:bb:cc:dd:ee:00'})), '0.0.0.0'))
		await nb.lookup('menu.ipxe', {address: '192.168.1.50'})
		assert.equal(await nb.lookup(file, {address: '192.168.1.50'}), null, 'two computers booting at once are not crossed')
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:ff', requested: '192.168.1.50'}), {address: '0.0.0.0'})
		assert.equal(await nb.lookup(file, {address: '192.168.1.50'}), null, 'naming an address is not sending from it')
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:ff'}), {address: '192.168.1.50'})
		assert.equal((await nb.lookup(file, {address: '192.168.1.50'})).data.toString(), '#!ipxe\n', 'a packet from that address settles which card it is')
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:00', requested: '192.168.1.50'}), {address: '0.0.0.0'})
		assert.equal((await nb.lookup(file, {address: '192.168.1.50'})).data.toString(), '#!ipxe\n', 'asking for an address someone is using does not take it')
		assert.equal(await nb.lookup(other, {address: '192.168.1.50'}), null, 'the computer at that address does not receive the other script')
		nowMs += 2 * 60 * 60 * 1000 - 1000
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:00', requested: '192.168.1.50'}), {address: '0.0.0.0'})
		assert.equal((await nb.lookup(file, {address: '192.168.1.50'})).data.toString(), '#!ipxe\n', 'a quiet card keeps its address until a packet arrives from there')
		assert.equal(await nb.lookup(other, {address: '192.168.1.50'}), null)
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:ff', ciaddr: '192.168.1.50'}), {address: '0.0.0.0'})
		assert.equal((await nb.lookup(file, {address: '192.168.1.50'})).data.toString(), '#!ipxe\n', 'a request on port 67 carries the address')
		assert.equal(await nb.lookup(file, {address: '192.168.1.9'}), null)
		assert.equal(await nb.lookup(other, {address: '192.168.1.60'}), null, 'fetching the image script does not teach the address')
		await nb.lookup('menu.ipxe', {address: '192.168.1.60'})
		await nb.lookup('x86_64/ipxe.efi', {address: '192.168.1.60'})
		assert.equal(await nb.lookup(other, {address: '192.168.1.60'}), null, 'a boot file does not teach the address')
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:00'}), {address: '192.168.1.60'})
		assert.equal((await nb.lookup(other, {address: '192.168.1.60'})).data.toString(), '#!ipxe\n')
		nb.noteDhcp(dhcpPacket({type: 3, mac: 'aa:bb:cc:dd:ee:00'}), {address: '192.168.1.50'})
		assert.equal(await nb.lookup(file, {address: '192.168.1.50'}), null, 'a reused address leaves the previous card')
		assert.equal((await nb.lookup(other, {address: '192.168.1.50'})).data.toString(), '#!ipxe\n')
		nb.close()
	})
})

test('allowing a computer stores an account as a hash, never the password', async () => {
	await withDir(async (dataDir) => {
		const hashes = []
		const nb = createNetboot({
			dataDir,
			interfaces: () => IFACES,
			readRoute: async () => ROUTE,
			log: () => {},
			hashPassword: async (password) => {
				hashes.push(password)
				return '$6$rounds=1$salt$hashed'
			},
		})
		await assert.rejects(nb.setMachine({mac: MAC, username: 'root', password: 'secret'}), /username/)
		await assert.rejects(nb.setMachine({mac: MAC, username: 'Ada', password: 'secret'}), /username/)
		await assert.rejects(nb.setMachine({mac: MAC, username: 'ada', password: 'bad\npassword'}), /password/)
		const st = await nb.setMachine({mac: MAC, username: 'ada', password: 'secret'})
		assert.equal(st.machines[0].account, 'ada')
		assert.deepEqual(hashes, ['secret'])
		assert.equal(JSON.stringify(st).includes('$6$'), false)
		assert.equal(JSON.stringify(st).includes('secret'), false)
		nb.close()
		const again = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}})
		const kept = await again.status()
		assert.equal(kept.machines[0].account, 'ada')
		assert.equal(JSON.stringify(kept).includes('$6$'), false)
		again.close()
	})
})

test('a computer’s next start is its own script, used once, then it gets the menu again', async () => {
	await withDir(async (dataDir) => {
		const nb = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}, serverName: () => 'jarvis'})
		await nb.setMachine({mac: MAC, next: {pick: 'live-omarchy', once: true}})
		const ipxe = parseDhcp(dhcpPacket({ipxe: true, https: true}))
		assert.deepEqual(nb.answer(ipxe, '0.0.0.0'), {serverIp: '192.168.25.80', file: 'tftp://192.168.25.80/MAC-aabbcc001122.ipxe'})
		const own = (await nb.lookup('MAC-aabbcc001122.ipxe'))
		assert.match(own.data.toString(), /^set modc_pick live-omarchy$/m)
		assert.ok((await nb.lookup('mac-aa-bb-cc-00-11-22.ipxe')), 'netboot.xyz’s other spelling')
		assert.equal((await nb.lookup('MAC-112233445566.ipxe')), null)
		own.done()
		await new Promise((r) => setTimeout(r, 50))
		const st = await nb.status()
		assert.equal(st.machines[0].next, null)
		assert.equal(st.machines[0].lastBoot.pick, 'live-omarchy')
		assert.equal((await nb.lookup('MAC-aabbcc001122.ipxe')), null)
		assert.equal(nb.answer(ipxe, '0.0.0.0').file, 'tftp://192.168.25.80/menu.ipxe')
		assert.match((await nb.lookup('menu.ipxe')).data.toString(), /^menu jarvis - network boot$/m)
		assert.equal((await nb.lookup('local-vars.ipxe')).data.toString(), LOCAL_VARS)
		// A start that stays keeps being used.
		await nb.setMachine({mac: MAC, next: {pick: 'local', once: false}})
		;(await nb.lookup('MAC-aabbcc001122.ipxe')).done()
		assert.ok((await nb.lookup('MAC-aabbcc001122.ipxe')))
		// Saved, and read back by a new instance.
		const again = createNetboot({dataDir, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}})
		assert.deepEqual((await again.status()).machines[0].next, {pick: 'local', once: false})
	})
})

test('the start programs are downloaded once and must match their checksums', async () => {
	await withDir(async (dataDir) => {
		const f = fakeSources()
		const nb = createNetboot({dataDir, sources: f.sources, fetchImpl: f.fetchImpl, interfaces: () => IFACES, log: () => {}})
		await nb.ensureFiles()
		assert.equal(f.fetched.length, 2)
		assert.deepEqual((await nb.lookup('x86_64/ipxe-shim.efi')).data, f.shim)
		assert.deepEqual((await nb.lookup('X86_64/IPXE.EFI')).data, f.efi)
		assert.deepEqual((await nb.lookup('netboot.xyz-undionly.kpxe')).data, f.kpxe)
		assert.deepEqual(await readFile(join(dataDir, 'netboot', 'x86_64-ipxe.efi')), f.efi)
		await nb.ensureFiles()
		assert.equal(f.fetched.length, 2, 'kept files are not downloaded again')
		// A changed file on disk is replaced; a download that doesn't match is refused.
		await writeFile(join(dataDir, 'netboot', 'netboot.xyz-undionly.kpxe'), 'tampered')
		f.bodies[f.sources.nbxBios.url] = Buffer.from('something else')
		await assert.rejects(nb.ensureFiles(), /doesn’t match its known checksum/)
	})
})

test('turned on, it answers a PXE request on port 4011 and serves the start program over TFTP', async () => {
	await withDir(async (dataDir) => {
		const f = fakeSources()
		const ports = {dhcp: await freePort(), pxe: await freePort(), tftp: await freePort()}
		const opened = []
		const firewall = {open: async (p, scope) => opened.push([p, scope ?? 'any']), lowPorts: async () => {}}
		const nb = createNetboot({dataDir, sources: f.sources, fetchImpl: f.fetchImpl, ports, firewall, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}})
		try {
			await nb.setMachine({mac: MAC})
			const st = await nb.turnOn()
			assert.equal(st.running, true, JSON.stringify(st.problem))
			assert.deepEqual(opened, [
				[ports.dhcp, 'any'],
				[ports.tftp, 'local'],
				[ports.pxe, 'local'],
			])
			const client = tftpClient()
			await client.ready
			try {
				client.sock.send(dhcpPacket({type: 3, ciaddr: '127.0.0.1'}), ports.pxe, '127.0.0.1')
				const {msg} = await client.next()
				const reply = Buffer.from(msg)
				reply[0] = 1
				const parsed = parseDhcp(reply)
				assert.equal(parsed.type, 5)
				assert.equal(parsed.options.get(67).toString(), 'x86_64/ipxe-shim.efi')
				const got = await readAll(client, ports.tftp, 'x86_64/ipxe-shim.efi', {tsize: 0, blksize: 1024})
				assert.deepEqual(got.data, f.shim)
			} finally {
				client.sock.close()
			}
			const off = await nb.turnOff()
			assert.equal(off.running, false)
			assert.equal(off.on, false)
		} finally {
			nb.close()
		}
	})
})

test('a port in use is reported, and nothing is left listening', async () => {
	await withDir(async (dataDir) => {
		const f = fakeSources()
		const taken = dgram.createSocket('udp4')
		await new Promise((r) => taken.bind(0, '0.0.0.0', r))
		const ports = {dhcp: await freePort(), pxe: await freePort(), tftp: taken.address().port}
		const nb = createNetboot({dataDir, sources: f.sources, fetchImpl: f.fetchImpl, ports, interfaces: () => IFACES, readRoute: async () => ROUTE, log: () => {}})
		try {
			const st = await nb.turnOn()
			assert.equal(st.running, false)
			assert.equal(st.problem.kind, 'busy')
			assert.match(st.problem.message, new RegExp(`port ${ports.tftp}`))
			// The DHCP port it had already opened was let go.
			const again = dgram.createSocket('udp4')
			await new Promise((resolve, reject) => (again.once('error', reject), again.bind(ports.dhcp, '0.0.0.0', resolve)))
			again.close()
		} finally {
			taken.close()
			nb.close()
		}
	})
})

test('a failed download is reported and it stays off', async () => {
	await withDir(async (dataDir) => {
		await mkdir(join(dataDir, 'netboot'), {recursive: true})
		const nb = createNetboot({dataDir, fetchImpl: async () => ({ok: false, status: 503}), interfaces: () => IFACES, log: () => {}})
		const st = await nb.turnOn()
		assert.equal(st.on, true)
		assert.equal(st.running, false)
		assert.equal(st.problem.kind, 'download')
		assert.match(st.problem.message, /503/)
		nb.close()
	})
})
