import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {closeSync, constants, openSync, readFileSync, writeSync} from 'node:fs'
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'
import WebSocket from 'ws'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {cloudUserData, isWindowsClientLabel, omarchyConfiguration, windowsAnswerFile} from '../omarchyd/machine-media.mjs'
import {backupProgress, createMachines, findChecksum, minDiskGb} from '../omarchyd/machines.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

test('minDiskGb keeps a published disk from being shrunk', () => {
	assert.equal(minDiskGb('cloud', {kind: 'cloud'}), 4)
	assert.equal(minDiskGb('omarchy', {kind: 'iso', install: 'omarchy'}), 20)
	assert.equal(minDiskGb('windows', {kind: 'windows'}), 64)
	assert.equal(minDiskGb('cloud', {kind: 'cloud', minDiskGb: 40}), 40)
	assert.equal(minDiskGb('cloud', {kind: 'cloud', minDiskGb: 0}), 4)
})

test('catalog: reads a local file:// catalog without GitHub', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-cat-'))
	after(() => rm(root, {recursive: true, force: true}))
	const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64'
	const catalog = join(root, 'catalog.json')
	await writeFile(
		catalog,
		JSON.stringify({
			version: 1,
			images: [{id: 'local-os', familyId: 'debian', name: 'LocalOS', version: '1', arch, kind: 'cloud', url: 'https://example.test/os.qcow2', checksums: {url: 'https://example.test/SHA256SUMS', algorithm: 'sha256'}, sizeMb: 1, adminGroup: 'sudo'}],
		}),
	)
	let fetched = 0
	const m = createMachines({
		dataDir: join(root, 'data'),
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => {
			fetched++
			return new Response('', {status: 503})
		},
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
	})
	await m.ready
	const images = await m.procedures['machines.osImages'].run()
	assert.equal(fetched, 0, 'must not call GitHub')
	assert.equal(images.length, 1)
	assert.equal(images[0].id, 'local-os')
	assert.equal(images[0].name, 'LocalOS')
})

test('findChecksum reads GNU and BSD checksum lists', () => {
	const h = 'a'.repeat(64)
	assert.equal(findChecksum(`${'b'.repeat(64)}  other.img\n${h} *disk.img\n`, 'disk.img', 'sha256'), h)
	assert.equal(findChecksum(`SHA256 (disk.img) = ${h}\n`, 'disk.img', 'sha256'), h)
	assert.equal(findChecksum(`${h}  disk.img\n`, 'disk.img', 'sha512'), null)
	assert.equal(findChecksum(`${h}  disk.img.part\n`, 'disk.img', 'sha256'), null)
})

test('install media: desktop cloud-init, Omarchy disk layout, Windows answer file', () => {
	const ud = cloudUserData({host: 'box', username: 'chris', hash: '$6$x', cloudInit: {packages: ['ubuntu-desktop-minimal', 'bad;rm -rf /'], commands: [['systemctl', 'set-default', 'graphical.target']], graphical: true}})
	assert.match(ud, /packages:\n  - 'ubuntu-desktop-minimal'\n/)
	assert.ok(!ud.includes('rm -rf'), 'unsafe package names dropped')
	assert.match(ud, /  - \["systemctl","set-default","graphical.target"\]/)
	assert.match(ud, /avahi-daemon\.service/, 'a default-off guest has its mDNS turned off even when the name is free')
	assert.match(ud, /power_state:\n  mode: reboot/)
	const cfg = omarchyConfiguration({host: 'om', diskSizeGb: 40})
	const parts = cfg.disk_config.device_modifications[0].partitions
	assert.equal(cfg.disk_config.device_modifications[0].device, '/dev/vda')
	assert.equal(parts[0].start.value + parts[0].size.value + parts[1].size.value + 1024 ** 2, 40 * 1024 ** 3)
	assert.equal(isWindowsClientLabel('CCCOMA_X64FRE_EN-US_DV9'), true)
	assert.equal(isWindowsClientLabel('ARCH_202611'), false)
	const xml = windowsAnswerFile({computerName: 'MY-PC & stuff', username: 'chris', password: 'hunter2 secret'})
	assert.ok(!xml.includes('hunter2'), 'password not in plain text')
	assert.match(xml, /<ComputerName>MY-PCstuff<\/ComputerName>/)
	assert.match(xml, /BypassTPMCheck/)
	assert.match(xml, /<Name>chris<\/Name>/)
	assert.equal(Buffer.from(/<Value>([^<]+)<\/Value>/.exec(xml)[1], 'base64').toString('utf16le'), 'hunter2 secretPassword')
})

test('backup progress converts the units virsh prints before dividing', () => {
	const job = (done, total) => `Job type:         Unbounded   \nOperation:        Backup\nData processed:   ${done}\nData remaining:   1.000 GiB\nData total:       ${total}\n`
	assert.equal(backupProgress(job('300.000 MiB', '4.000 GiB')), 7)
	assert.equal(backupProgress(job('1.000 GiB', '4.000 GiB')), 23)
	assert.equal(backupProgress(job('2.000 GiB', '2.000 GiB')), 90)
	assert.equal(backupProgress(job('0.000 B', '2.000 GiB')), 0)
	assert.equal(backupProgress('Job type:         None\n'), null)
})

describe('omarchyd machines', () => {
	let root, data, d, fixture, fixtureUrl, auth
	const doms = new Map()
	const seen = {userData: '', xml: '', media: {}, calls: []}
	const image = randomBytes(256 * 1024)

	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'virsh' || cmd === 'qemu-img') seen.calls.push([cmd, ...(args[0] === '-c' ? args.slice(2) : args)].join(' '))
		if (cmd === 'virsh') {
			const a = args[0] === '-c' ? args.slice(2) : args
			switch (a[0]) {
				case 'suspend':
					doms.set(a[1], 'paused')
					return ''
				case 'resume':
					doms.set(a[1], 'running')
					return ''
				case 'managedsave':
					doms.set(a[1], 'shut off')
					return ''
				case 'managedsave-remove':
					return ''
				case 'blockresize':
				case 'change-media':
				case 'domstats':
				case 'domifaddr':
					return ''
				case 'version':
					return 'Compiled against library: libvirt 10.0.0\nUsing library: libvirt 10.0.0\nUsing API: QEMU 10.0.0\nRunning hypervisor: QEMU 9.0.0\n'
				case 'qemu-monitor-command':
					return `VM status: running (${a.at(-1)})\n`
				case 'backup-begin': {
					const bx = await readFile(a[3], 'utf8')
					for (const [, f] of bx.matchAll(/<target file='([^']+)'/g)) await writeFile(f, 'live-copy')
					return 'Backup started\n'
				}
				case 'domjobinfo':
					return a.includes('--completed') ? 'Job type:         Completed\n' : 'Job type:         None\n'
				case '--version':
					return '10.0.0\n'
				case 'list':
					if (seen.failList) throw new Error('virsh list: error: failed to connect to the hypervisor')
					return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
				case 'domuuid':
					throw new Error(`virsh domuuid: error: failed to get domain '${a[1]}'`)
				case 'define': {
					if (seen.failDefine) throw new Error("virsh define: error: unsupported configuration: domain configuration does not support video model 'virtio'")
					seen.xml = await readFile(a[1], 'utf8')
					const name = /<name>(.+?)<\/name>/.exec(seen.xml)[1]
					if (!doms.has(name)) doms.set(name, 'shut off')
					return ''
				}
				case 'start':
					doms.set(a[1], 'running')
					return ''
				case 'shutdown':
					doms.set(a[1], 'shut off')
					return ''
				case 'destroy':
					if (seen.failDestroy) throw new Error('virsh destroy: error: Failed to terminate domain')
					doms.set(a[1], 'shut off')
					return ''
				case 'reboot':
					return ''
				case 'undefine':
					if (seen.failUndefine) throw new Error('virsh undefine: error: Failed to undefine domain')
					doms.delete(a[1])
					return ''
			}
			throw new Error(`virsh ${a[0]} not simulated`)
		}
		if (cmd === 'qemu-img') {
			if (args[0] === 'info' && seen.virtualGb) return JSON.stringify({format: 'qcow2', 'virtual-size': seen.virtualGb * 1024 ** 3, 'actual-size': 4096})
			if (args[0] === 'convert') await copyFile(args.at(-2), args.at(-1))
			if (args[0] === 'create') await writeFile(args[3], 'blank')
			return 'qemu-img version 9.0\n'
		}
		if (cmd === 'xorriso') {
			if (args.includes('-pvd_info')) return `Volume Id    : ${/Win11/.test(args[1]) ? 'CCCOMA_X64FRE_EN-US_DV9' : 'ARCH_202611'}\n`
			for (const f of args.slice(args.indexOf('-rock') + 1)) seen.media[f] = await readFile(join(opts.cwd, f), 'utf8')
			seen.userData = seen.media['user-data'] ?? seen.userData
			await writeFile(args[args.indexOf('-output') + 1], 'iso')
			return ''
		}
		if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
		throw new Error(`${cmd} not simulated`)
	}

	before(async () => {
		root = await mkdtemp('/tmp/om-m-')
		data = join(root, 'data')
		const sum = createHash('sha256').update(image).digest('hex')
		fixture = http.createServer((req, res) => {
			const files = {
				'/catalog.json': JSON.stringify({
					version: 1,
					images: [
						{id: 'testos-amd64', familyId: 'debian', name: 'TestOS', variantName: 'Server', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://fixture.test/img/test.qcow2', checksums: {url: 'https://fixture.test/img/SHA256SUMS', algorithm: 'sha256'}, sizeMb: 1, adminGroup: 'sudo', cloudInit: {packages: ['task-gnome-desktop'], commands: [['systemctl', 'set-default', 'graphical.target']], graphical: true}},
						{id: 'bados-amd64', familyId: 'debian', name: 'BadOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://fixture.test/img/bad.qcow2', checksums: {url: 'https://fixture.test/img/SHA256SUMS', algorithm: 'sha256'}, sizeMb: 1},
						{id: 'omarchy-9-amd64', familyId: 'omarchy', name: 'Omarchy', version: '9', arch: 'amd64', kind: 'iso', install: 'omarchy', url: 'https://fixture.test/img/omarchy.iso', sha256: createHash('sha256').update(image).digest('hex'), sizeMb: 1},
						{id: 'insecure', name: 'Plain HTTP', version: '1', arch: 'amd64', kind: 'cloud', url: 'http://fixture.test/x.img', checksums: {url: 'https://fixture.test/s', algorithm: 'sha256'}},
					],
				}),
				'/img/test.qcow2': image,
				'/img/omarchy.iso': image,
				'/img/bad.qcow2': randomBytes(1000),
				'/img/SHA256SUMS': `${sum} *test.qcow2\n${'0'.repeat(64)} *bad.qcow2\n`,
			}
			const body = files[req.url]
			if (body === undefined) return res.writeHead(404).end()
			res.writeHead(200, {'content-length': Buffer.byteLength(body)}).end(body)
		})
		await new Promise((r) => fixture.listen(0, '127.0.0.1', r))
		fixtureUrl = `http://127.0.0.1:${fixture.address().port}`
		await mkdir(join(root, 'home/Downloads'), {recursive: true})
		await writeFile(join(root, 'home/Downloads/Win11_25H2_English_x64.iso'), 'win')
		await writeFile(join(root, 'home/Downloads/archlinux.iso'), 'arch')
		const kvm = join(root, 'kvm')
		await writeFile(kvm, '')
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({
			port: 0,
			dataDir: data,
			home: join(root, 'home'),
			machineOptions: {run, kvmDevice: kvm, catalogUrl: 'https://fixture.test/catalog.json', fetchImpl: (u, init) => fetch(String(u).replace('https://fixture.test', fixtureUrl), init)},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	})
	after(async () => {
		await d?.close()
		fixture?.close()
		if (root) await rm(root, {recursive: true, force: true})
	})
	const call = async (path, input, kind = 'mutation') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') Object.assign(init.headers, {'content-type': 'application/json'}), (init.body = JSON.stringify(input ?? null))
		else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		const body = await r.json()
		if (body.error) {
			const e = new Error(body.error.message)
			e.status = r.status
			throw e
		}
		return body.result.data
	}
	const q = (path, input) => call(path, input, 'query')
	const until = async (fn, ms = 5000) => {
		const end = Date.now() + ms
		for (;;) {
			const v = await fn()
			if (v) return v
			if (Date.now() > end) throw new Error('timed out')
			await new Promise((r) => setTimeout(r, 50))
		}
	}
	const spec = {cores: 1, memoryGb: 1, diskSizeGb: 10, arch: 'amd64', username: 'chris', password: 'hunter2 secret'}
	let id

	test('capabilities and catalog (plain-HTTP entries are dropped)', async () => {
		const caps = await q('machines.capabilities')
		assert.equal(caps.libvirtAvailable, true)
		assert.equal(caps.kvmAvailable, true)
		const imgs = await q('machines.osImages')
		assert.deepEqual(imgs.map((i) => [i.id, i.state]), [['testos-amd64', 'available'], ['bados-amd64', 'available'], ['omarchy-9-amd64', 'available']])
	})

	test('create: verifies the download, hashes the password, defines and starts the machine', async () => {
		await assert.rejects(call('machines.create', {...spec, name: 'Box', osId: 'testos-amd64', username: 'root'}), /lower-case username/)
		;({id} = await call('machines.create', {...spec, name: 'Box', osId: 'testos-amd64'}))
		const m = await until(async () => (await q('machines.list')).find((x) => x.id === id && x.state === 'running'))
		assert.equal(m.name, 'Box')
		assert.match(seen.userData, /passwd: '\$6\$/)
		assert.ok(!seen.userData.includes('hunter2'), 'plaintext password never written')
		assert.match(seen.xml, /<backend type='passt'\/>/)
		assert.match(seen.xml, /<graphics type='vnc' socket='[^']+vnc\.sock'\/>/)
		assert.match(seen.xml, /<domain type='kvm'>/)
		assert.doesNotMatch(seen.xml, /qemu-xhci/, 'q35 brings its own USB controller')
		assert.match(seen.xml, /<channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'\/>/)
		assert.match(seen.userData, /qemu-guest-agent/)
		assert.match(seen.userData, /python3/)
		assert.match(seen.userData, /\["systemctl","enable","--now","qemu-guest-agent"\]/)
		assert.match(seen.userData, /task-gnome-desktop/)
		assert.match(seen.userData, /power_state/)
		assert.ok(!/\b[0-9a-f]{64}\b/.test(seen.userData), 'pairing fingerprint is not written into cloud-init')
		assert.equal((await q('machines.details', {id})).options.agent, true)
		assert.equal((await stat(join(data, 'machines/vms', id, 'disk.qcow2'))).size, image.length)
		assert.equal((await q('machines.osImages'))[0].state, 'downloaded')
		await assert.rejects(call('machines.create', {...spec, name: 'box', osId: 'testos-amd64'}), /already exists/)
	})

	test('create: a checksum mismatch fails and keeps nothing', async () => {
		const {id: bad} = await call('machines.create', {...spec, name: 'Bad', osId: 'bados-amd64'})
		const m = await until(async () => (await q('machines.list')).find((x) => x.id === bad && x.state === 'error'))
		assert.match(m.errorMessage, /checksum/)
		assert.equal((await q('machines.osImages')).find((i) => i.id === 'bados-amd64').state, 'failed')
		await call('machines.uninstall', {id: bad})
	})

	test('port forwards: validated, then written into the definition', async () => {
		await assert.rejects(call('machines.updateSettings', {id, portForwards: [{protocol: 'tcp', hostPort: 8080, guestPort: 80}]}), /between 40000/)
		await assert.rejects(call('machines.updateSettings', {id, portForwards: [{protocol: 'tcp', hostPort: 42222, guestPort: 22}, {protocol: 'tcp', hostPort: 42222, guestPort: 23}]}), /already forwarded/)
		await call('machines.updateSettings', {id, portForwards: [{protocol: 'tcp', hostPort: 42222, guestPort: 22}]})
		assert.match(seen.xml, /<portForward proto='tcp'><range start='42222' to='22'\/><\/portForward>/)
		assert.equal((await q('machines.list')).find((x) => x.id === id).portForwards[0].hostPort, 42222)
	})

	test('console: a ticket opens the VNC socket once; no ticket, no screen', async () => {
		const sockPath = join(data, 'machines/vms', id, 'vnc.sock')
		const vnc = net.createServer((s) => {
			s.write('RFB 003.008\n')
			s.on('data', (x) => s.write(x))
		})
		try {
			await new Promise((resolve, reject) => {
				vnc.once('error', reject)
				vnc.listen(sockPath, () => {
					vnc.off('error', reject)
					resolve()
				})
			})
			const wsUrl = `${d.url.replace('http', 'ws')}/machines/console?machineId=${id}`
			const refused = new WebSocket(`${wsUrl}&ticket=nope`, ['binary'])
			await new Promise((r) => refused.on('error', r))
			const termTicket = await call('user.createWebSocketTicket', {target: 'terminal'})
			const wrongKind = new WebSocket(`${wsUrl}&ticket=${termTicket}`, ['binary'])
			await new Promise((r) => wrongKind.on('error', r))
			const ticket = await call('user.createWebSocketTicket', {target: 'machines'})
			const ws = new WebSocket(`${wsUrl}&ticket=${ticket}`, ['binary'])
			const first = await new Promise((r, j) => (ws.once('message', (m) => r(m.toString())), ws.once('error', j)))
			assert.equal(first, 'RFB 003.008\n')
			ws.send(Buffer.from('ping'))
			assert.equal(await new Promise((r) => ws.once('message', (m) => r(m.toString()))), 'ping')
			ws.close()
			const reused = new WebSocket(`${wsUrl}&ticket=${ticket}`, ['binary'])
			await new Promise((r) => reused.on('error', r))
		} finally {
			vnc.close()
		}
	})

	test('Omarchy installs itself from its ISO with a cidata drive (hash only)', async () => {
		const {id: om} = await call('machines.create', {...spec, name: 'Omarchy', osId: 'omarchy-9-amd64', diskSizeGb: 40})
		await until(async () => (await q('machines.list')).find((x) => x.id === om && x.state === 'running'))
		const creds = JSON.parse(seen.media['user_credentials.json'])
		assert.equal(creds.users[0].username, 'chris')
		assert.match(creds.users[0].enc_password, /^\$6\$/)
		assert.equal(creds.encryption_password, undefined)
		assert.ok(!seen.media['user_credentials.json'].includes('hunter2'))
		const omCfg = JSON.parse(seen.media['user_configuration.json'])
		assert.equal(omCfg.disk_config.disk_encryption, undefined)
		assert.equal(omCfg.hostname, 'omarchy')
		assert.deepEqual(omCfg.packages, ['qemu-guest-agent'])
		assert.deepEqual(omCfg.services, ['qemu-guest-agent'])
		assert.equal((await q('machines.details', {id: om})).cloudInit.username, 'chris')
		await assert.rejects(call('machines.updateCloudInit', {id: om, username: 'chris', hostname: 'omarchy', password: 'secret'}), /doesn’t use cloud-init/)
		assert.match(seen.xml, /<os firmware='efi'>/)
		assert.match(seen.xml, /omarchy-9-amd64\.iso'\/><target dev='sda' bus='sata'\/><boot order='2'\/>/)
		assert.match(seen.xml, /disk\.qcow2'\/><target dev='vda' bus='virtio'\/><boot order='1'\/>/)
		assert.match(seen.xml, /seed\.iso'\/><target dev='sdb' bus='sata'\/><readonly\/>/)
		await call('machines.uninstall', {id: om})
	})

	test('your own ISOs: Windows installs itself with an answer file that is removed after; others boot to install by hand', async () => {
		const isos = await q('machines.localIsos')
		const win = isos.find((i) => /Win11/.test(i.id))
		const arch = isos.find((i) => /archlinux/.test(i.id))
		assert.deepEqual([win.platform, win.requiresCredentials, win.manualSetup], ['windows', true, false])
		assert.deepEqual([arch.platform, arch.requiresCredentials, arch.manualSetup], ['linux', false, true])
		await assert.rejects(call('machines.create', {...spec, name: 'Win', osId: win.id, diskSizeGb: 40}), /between 64/)
		const {id: w} = await call('machines.create', {...spec, name: 'Win', osId: win.id, diskSizeGb: 64})
		await until(async () => (await q('machines.list')).find((x) => x.id === w && x.state === 'running'))
		assert.match(seen.media['autounattend.xml'], /<Name>chris<\/Name>/)
		assert.match(seen.xml, /<model type='e1000e'\/>/)
		assert.match(seen.xml, /<model type='vga'\/>/)
		assert.match(seen.xml, /disk\.qcow2'\/><target dev='sda' bus='sata'\/><boot order='1'\/>/)
		assert.match(seen.xml, /answer\.iso/)
		await call('machines.forceStop', {id: w})
		assert.ok(!seen.xml.includes('answer.iso'), 'answer file detached')
		await assert.rejects(stat(join(data, 'machines/vms', w, 'answer.iso')))
		await call('machines.uninstall', {id: w})
		const {id: a} = await call('machines.create', {name: 'Arch ISO', osId: arch.id, cores: 1, memoryGb: 1, diskSizeGb: 10})
		await until(async () => (await q('machines.list')).find((x) => x.id === a && x.state === 'running'))
		assert.match(seen.xml, /archlinux\.iso'\/><target dev='sda' bus='sata'\/><boot order='2'\/>/)
		assert.ok(!/seed\.iso|answer\.iso/.test(seen.xml))
		await call('machines.uninstall', {id: a})
	})

	test('a setup that failed at the last step is finished by Start; displays use standard VGA', async () => {
		seen.failDefine = true
		const {id: f} = await call('machines.create', {...spec, name: 'Flaky', osId: 'testos-amd64'})
		const m = await until(async () => (await q('machines.list')).find((x) => x.id === f && x.state === 'error'))
		assert.match(m.errorMessage, /video model/)
		seen.failDefine = false
		await call('machines.start', {id: f})
		await until(async () => (await q('machines.list')).find((x) => x.id === f && x.state === 'running'))
		assert.match(seen.xml, /<video><model type='vga'\/><\/video>/)
		await call('machines.uninstall', {id: f})
	})

	test('details: hardware, drives, boot order and options of a machine', async () => {
		const det = await q('machines.details', {id})
		assert.equal(det.vmid >= 100, true)
		assert.deepEqual([det.hardware.sockets, det.hardware.cores, det.hardware.memoryMb, det.hardware.cpuType, det.hardware.machineType], [1, 1, 1024, 'host', 'q35'])
		assert.deepEqual(det.hardware.disks.map((x) => [x.id, x.device, x.bus, x.target, x.role]), [['disk0', 'disk', 'virtio', 'vda', null], ['seed', 'cdrom', 'sata', 'sda', 'seed']])
		assert.deepEqual(det.boot, ['disk0'])
		assert.equal(det.cloudInit.username, 'chris')
		assert.match(det.hardware.mac, /^52:54:00:/)
		const node = await q('machines.node')
		assert.ok(node.threads >= 1 && node.memoryTotalMb > 0)
		assert.equal(node.libvirtVersion, '10.0.0')
		assert.equal(node.qemuVersion, '9.0.0', 'the QEMU version is the running hypervisor, not the libvirt API line')
		assert.ok(node.videoModels.includes('vga'))
	})

	test('hardware: changes while running are kept for the next start; Restart applies them', async () => {
		await assert.rejects(call('machines.updateHardware', {id, sockets: 1, cores: 9999}), /Sockets × cores/)
		await assert.rejects(call('machines.updateHardware', {id, mac: '01:00:5e:00:00:01'}), /unicast MAC/)
		await call('machines.updateHardware', {id, memoryMb: 1536, cpuType: 'qemu64', nic: 'e1000', linkDown: true, mac: '52:54:00:aa:bb:cc'})
		assert.match(seen.xml, /<memory unit='MiB'>1536<\/memory>/)
		assert.match(seen.xml, /<model fallback='allow'>qemu64<\/model><topology sockets='1' dies='1' cores='1' threads='1'\/>/)
		assert.match(seen.xml, /<mac address='52:54:00:aa:bb:cc'\/><model type='e1000'\/><link state='down'\/>/)
		assert.equal((await q('machines.list')).find((x) => x.id === id).pending, true)
		seen.calls.length = 0
		await call('machines.restart', {id})
		assert.ok(seen.calls.includes(`virsh shutdown omarchy-${id}`) && seen.calls.includes(`virsh start omarchy-${id}`), 'a full stop and start')
		await until(async () => !(await q('machines.list')).find((x) => x.id === id).pending)
		await call('machines.updateHardware', {id, memoryMb: 1024, cpuType: 'host', nic: 'virtio', linkDown: false})
		await call('machines.forceStop', {id})
		await call('machines.start', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'running')
	})

	test('drives: the IDE bus is refused on a q35 machine before anything is saved', async () => {
		const before = (await q('machines.details', {id})).hardware.disks.map((x) => [x.id, x.bus])
		await assert.rejects(call('machines.addDisk', {id, sizeGb: 1, bus: 'ide'}), /IDE is only available on the i440fx/)
		await assert.rejects(call('machines.updateDisk', {id, diskId: 'disk0', bus: 'ide'}), /IDE is only available on the i440fx/)
		assert.deepEqual((await q('machines.details', {id})).hardware.disks.map((x) => [x.id, x.bus]), before)
	})

	test('options: notes, protection, guest agent, boot menu', async () => {
		await call('machines.updateOptions', {id, notes: 'Web <server>', protection: true, agent: true, bootMenu: true, onBoot: true, startupOrder: 2, startupDelay: 10})
		assert.match(seen.xml, /<description>Web &lt;server&gt;<\/description>/)
		assert.equal((await q('machines.list')).find((x) => x.id === id).notes, 'Web <server>', 'the list carries the notes, so the assistant can search them (#1110)')
		assert.match(seen.xml, /org\.qemu\.guest_agent\.0/)
		assert.match(seen.xml, /<bootmenu enable='yes'/)
		await assert.rejects(call('machines.uninstall', {id}), /protected/)
		await assert.rejects(call('machines.updateOptions', {id, name: 'Renamed', startupDelay: 9999}), /Start delay/)
		assert.equal((await q('machines.details', {id})).name, 'Box', 'a rejected request does not rename the machine')
		await call('machines.updateOptions', {id, protection: false, agent: false, bootMenu: false, onBoot: false, notes: ''})
		assert.ok(!seen.xml.includes('guest_agent'))
		assert.equal('notes' in (await q('machines.list')).find((x) => x.id === id), false, 'no notes, no field')
	})

	test('drives: add a SCSI disk, grow it live, CD/DVD media, boot order; removing needs a shut-down machine', async () => {
		const {diskId} = await call('machines.addDisk', {id, sizeGb: 8, bus: 'scsi', cache: 'writeback'})
		assert.equal(diskId, 'disk1')
		assert.match(seen.xml, /<controller type='scsi' model='virtio-scsi'><driver iothread='1'\/><\/controller>/)
		assert.match(seen.xml, /cache='writeback' discard='unmap'\/><source file='[^']+disk1\.qcow2'\/><target dev='sdb' bus='scsi'\/>/)
		await assert.rejects(call('machines.resizeDisk', {id, diskId, sizeGb: 4}), /only grow/)
		await call('machines.resizeDisk', {id, diskId, sizeGb: 16})
		assert.ok(seen.calls.includes(`virsh blockresize omarchy-${id} sdb 16G`))
		await assert.rejects(call('machines.removeDisk', {id, diskId}), /Shut down/)
		await assert.rejects(call('machines.addCdrom', {id}), /Shut down/)
		await call('machines.forceStop', {id})
		const {diskId: cd} = await call('machines.addCdrom', {id})
		const arch = (await q('machines.localIsos')).find((i) => /archlinux/.test(i.id))
		await call('machines.setMedia', {id, diskId: cd, iso: arch.id})
		assert.match(seen.xml, new RegExp(`archlinux\\.iso'/><target dev='sdc' bus='sata'/><readonly/>`))
		await call('machines.setBootOrder', {id, order: [cd, 'disk0', 'net']})
		assert.match(seen.xml, /archlinux\.iso'\/><target dev='sdc' bus='sata'\/><boot order='1'\/>/)
		assert.match(seen.xml, /<boot order='3'\/><\/interface>/)
		await assert.rejects(call('machines.setBootOrder', {id, order: ['nope']}), /boot device/)
		await call('machines.setMedia', {id, diskId: cd, iso: null})
		assert.ok(!seen.xml.includes('archlinux.iso'))
		await call('machines.removeDisk', {id, diskId, deleteFile: true})
		await assert.rejects(stat(join(data, 'machines/vms', id, 'disk1.qcow2')))
		await call('machines.removeDisk', {id, diskId: cd})
		await assert.rejects(call('machines.removeDisk', {id, diskId: 'disk0'}), /only disk/)
		assert.deepEqual((await q('machines.details', {id})).boot, ['disk0', 'net'])
		await call('machines.setBootOrder', {id, order: ['disk0']})
	})

	test('cloud-init: new SSH keys and password (hash only) for the next boot; private keys refused', async () => {
		await assert.rejects(call('machines.updateCloudInit', {id, sshKeys: ['-----BEGIN OPENSSH PRIVATE KEY-----']}), /private key/)
		const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl chris@laptop'
		await call('machines.updateCloudInit', {id, username: 'chris', hostname: 'web-1', sshKeys: [key], password: 'new secret pw'})
		assert.match(seen.userData, /ssh_authorized_keys:\n {6}- 'ssh-ed25519 AAAAC3/)
		assert.match(seen.userData, /chpasswd:[\s\S]*password: '\$6\$/)
		assert.match(seen.userData, /hostname: web-1/)
		assert.ok(!seen.userData.includes('new secret pw'))
		assert.match(seen.userData, /qemu-guest-agent/)
		assert.match(seen.userData, /python3/)
		assert.ok(!seen.userData.includes('task-gnome-desktop'), 'a later cloud-init edit must not replay catalog desktop packages')
		assert.ok(!seen.userData.includes('power_state'), 'a later cloud-init edit must not replay graphical power_state')
		assert.ok(!seen.userData.includes('enable-linger'), 'a later cloud-init edit must not replay linger')
		assert.deepEqual((await q('machines.details', {id})).cloudInit, {username: 'chris', hostname: 'web-1', sshKeys: [key]})
	})

	test('snapshots: taken, restored and deleted while shut down, with the settings of the moment', async () => {
		await call('machines.start', {id})
		await assert.rejects(call('machines.snapshot', {id, name: 'before'}), /Shut down/)
		await call('machines.forceStop', {id})
		await assert.rejects(call('machines.snapshot', {id, name: 'bad name!'}), /Name the snapshot/)
		await call('machines.snapshot', {id, name: 'before', description: 'clean install'})
		assert.ok(seen.calls.some((c) => /^qemu-img snapshot -c before .+disk\.qcow2$/.test(c)))
		await call('machines.updateHardware', {id, memoryMb: 2048})
		await call('machines.revertSnapshot', {id, name: 'before'})
		assert.ok(seen.calls.some((c) => /^qemu-img snapshot -a before /.test(c)))
		assert.equal((await q('machines.details', {id})).hardware.memoryMb, 1024)
		const before = (await q('machines.list')).find((x) => x.id === id).diskSizeGb
		await call('machines.resizeDisk', {id, diskId: 'disk0', sizeGb: before + 5})
		assert.equal((await q('machines.list')).find((x) => x.id === id).diskSizeGb, before + 5)
		seen.virtualGb = before
		await call('machines.revertSnapshot', {id, name: 'before'})
		seen.virtualGb = undefined
		assert.equal((await q('machines.list')).find((x) => x.id === id).diskSizeGb, before, 'the list shows the size the image has after the rollback')
		await call('machines.deleteSnapshot', {id, name: 'before'})
		assert.deepEqual((await q('machines.details', {id})).snapshots, [])
	})

	test('backups: to Home → Backups → Machines (stopped and live), restored as a new machine; clone', async () => {
		const {backupId} = await call('machines.backup', {id, notes: 'nightly'})
		await until(async () => (await q('machines.backups', {id})).some((b) => b.id === backupId))
		const dir = join(root, 'home/Backups/Machines', backupId)
		assert.equal(await readFile(join(dir, 'disk0.qcow2')).then((b) => b.length), image.length)
		const meta = JSON.parse(await readFile(join(dir, 'machine.json'), 'utf8'))
		assert.equal(meta.machine.name, 'Box')
		assert.equal(meta.machine.tasks, undefined)
		assert.ok(!JSON.stringify(meta).includes('hunter2'))
		const list = await q('machines.backups', {id})
		assert.equal(list[0].id, backupId)
		assert.equal(list[0].notes, 'nightly')
		const {id: restored} = await call('machines.restoreBackup', {backupId})

		const r = await until(async () => (await q('machines.list')).find((x) => x.id === restored && x.state === 'stopped'))
		assert.equal(r.name, 'Box (2)')
		assert.equal((await stat(join(data, 'machines/vms', restored, 'disk.qcow2'))).size, image.length)
		const {id: copy} = await call('machines.clone', {id, name: 'Box clone'})
		await until(async () => (await q('machines.list')).find((x) => x.id === copy && x.state === 'stopped'))
		assert.notEqual((await q('machines.details', {id: copy})).hardware.mac, (await q('machines.details', {id})).hardware.mac)
		await call('machines.start', {id})
		const {backupId: live} = await call('machines.backup', {id})
		await until(async () => (await q('machines.backups', {id})).some((b) => b.id === live))
		assert.ok(seen.calls.some((c) => c.startsWith(`virsh backup-begin omarchy-${id} --backupxml`)))
		assert.equal(await readFile(join(root, 'home/Backups/Machines', live, 'disk0.qcow2'), 'utf8'), 'live-copy')
		assert.equal((await q('machines.backups', {id})).find((b) => b.id === live).live, true)
		for (const b of [backupId, live]) await call('machines.deleteBackup', {backupId: b})
		assert.deepEqual(await q('machines.backups', {id}), [])
		await call('machines.uninstall', {id: restored})
		await call('machines.uninstall', {id: copy})
	})

	test('pause, resume, hibernate; monitor; task history', async () => {
		await call('machines.pause', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'suspended')
		await call('machines.resume', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'running')
		assert.match((await call('machines.monitor', {id, command: 'info status'})).output, /VM status: running \(info status\)/)
		await assert.rejects(call('machines.monitor', {id, command: 'migrate "exec:touch /tmp/x"'}), /isn’t available here/)
		await assert.rejects(call('machines.monitor', {id, command: 'drive_add 0 file=/etc/shadow'}), /isn’t available here/)
		await call('machines.hibernate', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'hibernated')
		await call('machines.start', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'running')
		// A hibernated machine shows Resume. It's off with its memory saved, so Resume starts it
		// (libvirt restores the image); libvirt's own resume would answer "domain is not running".
		await call('machines.hibernate', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'hibernated')
		const before = seen.calls.length
		await call('machines.resume', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'running')
		const sent = seen.calls.slice(before).filter((c) => c.startsWith('virsh '))
		assert.ok(sent.includes(`virsh start omarchy-${id}`), sent.join(' | '))
		assert.equal(sent.some((c) => c.startsWith('virsh resume ')), false)
		const tasks = (await q('machines.details', {id})).tasks.map((t) => t.type)
		for (const t of ['create', 'hardware', 'snapshot', 'backup', 'pause', 'hibernate']) assert.ok(tasks.includes(t), `task ${t} recorded`)
		assert.ok((await q('machines.tasks')).every((t) => t.machineName))
		const mine = (await q('machines.details', {id})).tasks
		assert.ok(mine.length > 0 && mine.every((t) => t.by === 'Chris'), JSON.stringify(mine.map((t) => [t.type, t.by])))
		assert.ok((await q('machines.tasks')).every((t) => t.by === 'Chris'))
	})

	test('uninstall leaves the machine when its state cannot be read', async () => {
		const disk = join(data, 'machines/vms', id, 'disk.qcow2')
		seen.failList = true
		try {
			const before = seen.calls.length
			await assert.rejects(call('machines.uninstall', {id}), /was not deleted because its state could not be read/)
			assert.equal(seen.calls.slice(before).some((c) => /^virsh (destroy|undefine) /.test(c)), false)
			await stat(disk)
			assert.ok((await q('machines.list')).some((x) => x.id === id), 'the list still loads, and the machine is still on it')
			const saved = JSON.parse(await readFile(join(data, 'machines/machines.json'), 'utf8'))
			assert.ok(saved.machines.some((x) => x.id === id))
			assert.equal(doms.get(`omarchy-${id}`), 'running')
		} finally {
			seen.failList = false
		}
	})

	test('uninstall leaves the disk when the machine will not shut down', async () => {
		const disk = join(data, 'machines/vms', id, 'disk.qcow2')
		seen.failDestroy = true
		try {
			const before = seen.calls.length
			await assert.rejects(call('machines.uninstall', {id}), /was not deleted because it could not be shut down/)
			assert.equal(seen.calls.slice(before).some((c) => c.startsWith('virsh undefine ')), false)
			await stat(disk)
			assert.ok((await q('machines.list')).some((x) => x.id === id))
			assert.equal(doms.get(`omarchy-${id}`), 'running')
		} finally {
			seen.failDestroy = false
		}
		seen.failUndefine = true
		try {
			await assert.rejects(call('machines.uninstall', {id}), /was not deleted because it could not be removed from libvirt/)
			await stat(disk)
			assert.ok((await q('machines.list')).some((x) => x.id === id))
			assert.equal(doms.has(`omarchy-${id}`), true)
		} finally {
			seen.failUndefine = false
		}
	})

	test('stop, start, uninstall', async () => {
		await call('machines.forceStop', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'stopped')
		await call('machines.start', {id})
		await until(async () => (await q('machines.list')).find((x) => x.id === id).state === 'running')
		await call('machines.uninstall', {id})
		assert.deepEqual(await q('machines.list'), [])
		assert.equal(doms.size, 0)
		await assert.rejects(stat(join(data, 'machines/vms', id)))
	})
})

describe('machines.json registry', () => {
	const open = (dataDir) => createMachines({dataDir, run: async () => '', kvmDevice: join(dataDir, 'kvm'), catalogUrl: 'https://example.invalid/catalog.json', fetchImpl: async () => ({ok: false})})

	test('a truncated machines.json is unchanged after ready/list, and the machine list is empty', async (t) => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-m-bad-'))
		const logs = []
		t.mock.method(console, 'error', (...args) => logs.push(args.map(String).join(' ')))
		try {
			const file = join(root, 'machines', 'machines.json')
			const damaged = '{"machines":[{"id":"abcd1234","name":"Kept","secret":"do-not-log"'
			await mkdir(join(root, 'machines'), {recursive: true})
			await writeFile(file, damaged)
			const machines = open(root)
			await machines.ready
			assert.deepEqual(await machines.procedures['machines.list'].run(), [])
			assert.equal(await readFile(file, 'utf8'), damaged)
			assert.equal(logs.length, 1)
			assert.match(logs[0], /machines\.json/)
			assert.equal(logs[0].includes(root), false)
			assert.equal(logs[0].includes('do-not-log'), false)
			assert.equal(logs[0].includes('abcd1234'), false)
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	})

	test('a valid machines.json still loads its machines', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-m-ok-'))
		try {
			const file = join(root, 'machines', 'machines.json')
			await mkdir(join(root, 'machines'), {recursive: true})
			await writeFile(file, JSON.stringify({machines: [{id: 'abcd1234', name: 'Kept', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, state: 'stopped', portForwards: [], createdAt: 1, layout: {video: 'virtio', disks: []}}]}))
			const machines = open(root)
			await machines.ready
			const listed = await machines.procedures['machines.list'].run()
			assert.equal(listed.length, 1)
			assert.equal(listed[0].id, 'abcd1234')
			assert.equal(listed[0].name, 'Kept')
			const saved = JSON.parse(await readFile(file, 'utf8'))
			assert.equal(saved.machines[0].id, 'abcd1234')
			assert.equal(saved.machines[0].name, 'Kept')
			assert.equal(saved.machines[0].layout.video, 'vga')
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	})
})

test('Start on a failed clone does not boot the original machine\'s disks', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-clone-'))
	const dataDir = join(root, 'data')
	const id = 'a1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const disk1 = join(vm, 'disk1.qcow2')
	const defined = []
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(disk0, 'disk-zero')
		await writeFile(disk1, 'disk-one')
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Source',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					diskSizeGb: 10,
					state: 'stopped',
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:33',
					boot: ['disk0', 'disk1'],
					layout: {
						firmware: 'bios',
						machineType: 'q35',
						nic: 'virtio',
						video: 'vga',
						disks: [
							{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10},
							{id: 'disk1', file: disk1, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10},
						],
					},
				}],
			}),
		)
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const run = async (cmd, args) => {
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
				if (a[0] === 'define') {
					defined.push(await readFile(a[1], 'utf8'))
					return ''
				}
				if (a[0] === 'start') return ''
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				const src = args.at(-2)
				const dst = args.at(-1)
				if (src === disk1) {
					await writeFile(dst, 'partial')
					throw new Error('qemu-img: No space left on device')
				}
				await copyFile(src, dst)
				return ''
			}
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice})
		await machines.ready
		const {id: copyId} = await machines.procedures['machines.clone'].run({id, name: 'Source copy'})
		const end = Date.now() + 5000
		let copy
		for (;;) {
			copy = (await machines.procedures['machines.list'].run()).find((m) => m.id === copyId)
			if (copy?.state === 'error') break
			if (Date.now() > end) throw new Error(`clone did not reach error (state ${copy?.state})`)
			await new Promise((r) => setTimeout(r, 20))
		}
		assert.match(copy.errorMessage, /No space left on device/)
		await assert.rejects(
			() => machines.procedures['machines.start'].run({id: copyId}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'Source copy didn’t finish setting up. Delete it and create it again.',
		)
		assert.equal(defined.some((xml) => xml.includes(disk0) || xml.includes(disk1)), false)
		const after = (await machines.procedures['machines.list'].run()).find((m) => m.id === copyId)
		assert.equal(after.state, 'error')
		assert.equal(await readFile(disk0, 'utf8'), 'disk-zero')
		assert.equal(await readFile(disk1, 'utf8'), 'disk-one')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Start still finishes an error machine whose disks are already in its folder', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-own-'))
	const dataDir = join(root, 'data')
	const id = 'b1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const defined = []
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(disk0, 'own-disk')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Almost',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					diskSizeGb: 10,
					state: 'error',
					errorMessage: 'define failed',
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:44',
					boot: ['disk0'],
					layout: {
						firmware: 'bios',
						machineType: 'q35',
						nic: 'virtio',
						video: 'vga',
						disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}],
					},
				}],
			}),
		)
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		let started = false
		const run = async (cmd, args) => {
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') defined.push(await readFile(a[1], 'utf8'))
				if (a[0] === 'start') started = true
				if (a[0] === 'list') return started ? ' Id   Name   State\n------------------\n -    omarchy-b1b2c3d4   running\n' : ' Id   Name   State\n------------------\n'
				return ''
			}
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice})
		await machines.ready
		assert.equal(await machines.procedures['machines.start'].run({id}), true)
		assert.equal(started, true)
		assert.equal(defined.length, 1)
		assert.ok(defined[0].includes(disk0))
		const saved = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8'))
		const rec = saved.machines.find((m) => m.id === id)
		assert.equal(rec.state, undefined)
		assert.equal(rec.errorMessage, undefined)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('A partial disk.qcow2.part left installing is not booted', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-part-'))
	const dataDir = join(root, 'data')
	const id = 'c1d2e3f4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const virsh = []
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(join(vm, 'disk.qcow2.part'), 'partial')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'CutOff',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					diskSizeGb: 10,
					state: 'installing',
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:55',
					boot: ['disk0'],
					layout: {
						firmware: 'bios',
						machineType: 'q35',
						nic: 'virtio',
						video: 'vga',
						disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}],
					},
				}],
			}),
		)
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const run = async (cmd, args) => {
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				virsh.push(a[0])
				if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
			}
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice})
		await machines.ready
		const listed = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
		assert.equal(listed.state, 'error')
		assert.equal(listed.errorMessage, 'Setup was interrupted. Delete this machine and create it again.')
		await assert.rejects(
			() => machines.procedures['machines.start'].run({id}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'CutOff didn’t finish setting up. Delete it and create it again.',
		)
		assert.equal(virsh.includes('define') || virsh.includes('start'), false)
		assert.equal(await readFile(join(vm, 'disk.qcow2.part'), 'utf8'), 'partial')
		await assert.rejects(() => stat(disk0))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

async function cloudCreate({root, run}) {
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	await writeFile(
		catalog,
		JSON.stringify({
			version: 1,
			images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: 'a'.repeat(64), sizeMb: 1, adminGroup: 'sudo'}],
		}),
	)
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => {
			throw new Error('catalog image should already be on disk')
		},
		run,
		kvmDevice,
	})
	await machines.ready
	await mkdir(join(dataDir, 'machines', 'images'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2'), 'cloud-image-bytes')
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2.sha256'), `${'a'.repeat(64)}\n`)
	return machines
}

const untilMachine = async (machines, id, state) => {
	const end = Date.now() + 5000
	for (;;) {
		const m = (await machines.procedures['machines.list'].run()).find((x) => x.id === id)
		if (m?.state === state) return m
		if (Date.now() > end) throw new Error(`machine did not reach ${state} (state ${m?.state})`)
		await new Promise((r) => setTimeout(r, 20))
	}
}

async function createFromCatalog({root, bytes, sha, fetchImpl}) {
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	await writeFile(
		catalog,
		JSON.stringify({
			version: 1,
			images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sha, sizeMb: 1, adminGroup: 'sudo'}],
		}),
	)
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const image = join(dataDir, 'machines', 'images', 'testos-amd64.qcow2')
	await mkdir(join(dataDir, 'machines', 'images'), {recursive: true})
	await writeFile(image, bytes)
	let libvirt = 'shut off'
	let name = ''
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
		if (cmd === 'xorriso') {
			await writeFile(args[args.indexOf('-output') + 1], 'iso')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'convert') {
			await writeFile(args.at(-1), 'disk')
			return ''
		}
		if (cmd === 'virsh') {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'define') name = /<name>([^<]+)<\/name>/.exec(await readFile(a[1], 'utf8'))[1]
			if (a[0] === 'start') libvirt = 'running'
			if (a[0] === 'list') return ` Id   Name   State\n------------------\n${name ? ` -    ${name}   ${libvirt}\n` : ''}`
		}
		return ''
	}
	const machines = createMachines({dataDir, catalogUrl: `file://${catalog}`, fetchImpl, run, kvmDevice})
	await machines.ready
	const {id} = await machines.procedures['machines.create'].run({name: 'Repin', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
	await untilMachine(machines, id, 'running')
	return image
}

test('a cached image is downloaded again when the catalog pin no longer matches it', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-repin-'))
	try {
		const newBytes = Buffer.from('new-up-image')
		const newSha = createHash('sha256').update(newBytes).digest('hex')
		let fetches = 0
		const image = await createFromCatalog({
			root,
			bytes: Buffer.from('old-up-image'),
			sha: newSha,
			fetchImpl: async () => {
				fetches += 1
				return new Response(newBytes, {headers: {'content-length': String(newBytes.length)}})
			},
		})
		assert.equal(fetches, 1)
		assert.equal(await readFile(image, 'utf8'), 'new-up-image')
		assert.equal((await readFile(`${image}.sha256`, 'utf8')).trim(), newSha)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a second machine waits when the catalog pin changes during a download', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-repin-share-'))
	try {
		const oldBytes = Buffer.from('old-disk')
		const newBytes = Buffer.from('new-disk-bytes')
		const oldSha = createHash('sha256').update(oldBytes).digest('hex')
		const newSha = createHash('sha256').update(newBytes).digest('hex')
		const dataDir = join(root, 'data')
		const catalog = join(root, 'catalog.json')
		const imageRow = (sha) => ({id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sha, sizeMb: 1, adminGroup: 'sudo'})
		await writeFile(catalog, JSON.stringify({version: 1, images: [imageRow(oldSha)]}))
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const cache = join(dataDir, 'machines', 'images', 'testos-amd64.qcow2')
		let release
		const hold = new Promise((r) => (release = r))
		let fetches = 0
		const fetchImpl = async () => {
			fetches += 1
			const first = fetches === 1
			if (first) await hold
			const body = first ? oldBytes : newBytes
			return new Response(body, {headers: {'content-length': String(body.length)}})
		}
		const domains = new Map()
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') {
				await writeFile(args[args.indexOf('-output') + 1], 'iso')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await new Promise((r) => setTimeout(r, 40))
				const copied = readFileSync(args.at(-2))
				await writeFile(args.at(-1), copied)
				return ''
			}
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') domains.set(/<name>([^<]+)<\/name>/.exec(await readFile(a[1], 'utf8'))[1], 'shut off')
				if (a[0] === 'start') domains.set(a[1], 'running')
				if (a[0] === 'list') return ` Id   Name   State\n------------------\n${[...domains].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
			}
			return ''
		}
		const machines = createMachines({dataDir, catalogUrl: `file://${catalog}`, fetchImpl, run, kvmDevice, catalogTtlMs: 0})
		await machines.ready
		const spec = {osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false}
		const {id: first} = await machines.procedures['machines.create'].run({...spec, name: 'First'})
		const end = Date.now() + 3000
		while (fetches < 1) {
			if (Date.now() > end) throw new Error('the first download did not start')
			await new Promise((r) => setTimeout(r, 10))
		}
		await writeFile(catalog, JSON.stringify({version: 1, images: [imageRow(newSha)]}))
		const {id: second} = await machines.procedures['machines.create'].run({...spec, name: 'Second'})
		await new Promise((r) => setTimeout(r, 80))
		release()
		await untilMachine(machines, first, 'running')
		await untilMachine(machines, second, 'running')
		assert.equal(fetches, 2)
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', first, 'disk.qcow2'), 'utf8'), 'old-disk')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', second, 'disk.qcow2'), 'utf8'), 'new-disk-bytes')
		assert.equal(await readFile(cache, 'utf8'), 'new-disk-bytes')
		assert.equal((await readFile(`${cache}.sha256`, 'utf8')).trim(), newSha)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a cached image that still matches its pin is kept, and stamped once', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-stamp-'))
	try {
		const bytes = Buffer.from('same-image')
		const sha = createHash('sha256').update(bytes).digest('hex')
		const image = await createFromCatalog({
			root,
			bytes,
			sha,
			fetchImpl: async () => {
				throw new Error('the matching image should stay on disk')
			},
		})
		assert.equal(await readFile(image, 'utf8'), 'same-image')
		assert.equal((await readFile(`${image}.sha256`, 'utf8')).trim(), sha)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('qemu-img convert failure keeps a partial disk off disk.qcow2', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-conv-'))
	const defined = []
	try {
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') {
				await writeFile(args[args.indexOf('-output') + 1], 'iso')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args.at(-1), 'partial')
				throw new Error('qemu-img: No space left on device')
			}
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') defined.push(await readFile(a[1], 'utf8'))
				if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
				return ''
			}
			return ''
		}
		const machines = await cloudCreate({root, run})
		const {id} = await machines.procedures['machines.create'].run({name: 'Half', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		const m = await untilMachine(machines, id, 'error')
		assert.match(m.errorMessage, /No space left on device/)
		const vm = join(root, 'data', 'machines', 'vms', id)
		await assert.rejects(() => stat(join(vm, 'disk.qcow2')))
		assert.equal(await readFile(join(vm, 'disk.qcow2.part'), 'utf8'), 'partial')
		await assert.rejects(
			() => machines.procedures['machines.start'].run({id}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'Half didn’t finish setting up. Delete it and create it again.',
		)
		assert.equal(defined.length, 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Start finishes when define fails after the disk is no longer a partial disk', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-def-'))
	const defined = []
	let started = false
	let defines = 0
	try {
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') {
				await writeFile(args[args.indexOf('-output') + 1], 'iso')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args.at(-1), 'finished-disk')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'resize') return ''
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') {
					defines++
					if (defines === 1) throw new Error('virsh define: unsupported configuration')
					defined.push(await readFile(a[1], 'utf8'))
					return ''
				}
				if (a[0] === 'start') {
					started = true
					return ''
				}
				if (a[0] === 'list') return started ? ' Id   Name   State\n------------------\n -    placeholder   running\n' : ' Id   Name   State\n------------------\n'
				return ''
			}
			return ''
		}
		const machines = await cloudCreate({root, run})
		const {id} = await machines.procedures['machines.create'].run({name: 'Almost', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		const m = await untilMachine(machines, id, 'error')
		assert.match(m.errorMessage, /unsupported configuration/)
		const vm = join(root, 'data', 'machines', 'vms', id)
		const disk0 = join(vm, 'disk.qcow2')
		assert.equal(await readFile(disk0, 'utf8'), 'finished-disk')
		await assert.rejects(() => stat(join(vm, 'disk.qcow2.part')))
		assert.equal(await machines.procedures['machines.start'].run({id}), true)
		assert.equal(started, true)
		assert.equal(defined.length, 1)
		assert.ok(defined[0].includes(disk0))
		assert.equal(defined[0].includes('disk.qcow2.part'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

const busyConflict = (name) => (err) => err instanceof RpcError && err.code === 'CONFLICT' && err.message === `${name} is busy`

test('revert drops a hibernated machine’s saved memory', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-revert-'))
	const dataDir = join(root, 'data')
	const id = 'a1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const calls = []
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(disk0, 'disk')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Sleeper',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					memoryMb: 1024,
					diskSizeGb: 10,
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:33',
					boot: ['disk0'],
					hibernated: true,
					snapshots: [{name: 'before', description: '', createdAt: 1, config: {sockets: 1, cores: 1, memoryMb: 1024, cpuType: 'host', layout: {firmware: 'bios', machineType: 'q35', video: 'vga', nic: 'virtio'}, disks: ['disk0'], files: [disk0]}}],
					layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
				}],
			}),
		)
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'virsh' || cmd === 'qemu-img') calls.push([cmd, ...a].join(' '))
			if (cmd === 'virsh' && a[0] === 'list') return ` Id   Name   State\n------------------\n -    omarchy-${id}   shut off\n`
			if (cmd === 'virsh' && a[0] === 'managedsave-remove') throw new Error('error: Requested operation is not valid: domain does not have a managed save image')
			if (cmd === 'virsh' && a[0] === 'define') return ''
			if (cmd === 'qemu-img' && args[0] === 'snapshot' && args[1] === '-l') return `Snapshot list:\nID        TAG               VM SIZE                DATE     VM CLOCK\n1         before                  0  2024-01-01 00:00:00   00:00:00.000\n`
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm')})
		await machines.ready
		await machines.procedures['machines.revertSnapshot'].run({id, name: 'before'})
		assert.ok(calls.includes(`virsh managedsave-remove omarchy-${id}`))
		const saved = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines.find((m) => m.id === id)
		assert.equal(saved.hibernated ?? false, false)
		const listed = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
		assert.notEqual(listed.state, 'hibernated')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('clone keeps the source busy until the copy finishes', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-busy-'))
	const dataDir = join(root, 'data')
	const id = 'a1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	let release
	let copying = false
	const gate = new Promise((r) => {
		release = r
	})
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(disk0, 'disk')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Source',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					memoryMb: 1024,
					diskSizeGb: 10,
					portForwards: [{id: 'pf1', protocol: 'tcp', hostPort: 2200, guestPort: 22}],
					createdAt: 1,
					mac: '52:54:00:11:22:33',
					boot: ['disk0'],
					options: {onBoot: false},
					usbDevices: [{id: 'stick-1', vendorId: '10c4', productId: 'ea60', serial: 'ABC'}],
					usbLive: ['stick-1'],
					lastUsbError: 'stuck',
					layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
				}],
			}),
		)
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				copying = true
				await gate
				await copyFile(args.at(-2), args.at(-1))
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
			if (cmd === 'virsh' && a[0] === 'list') return ` Id   Name   State\n------------------\n -    omarchy-${id}   shut off\n`
			if (cmd === 'virsh' && a[0] === 'define') return ''
			if (cmd === 'virsh' && a[0] === 'start') return ''
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm')})
		await machines.ready
		await machines.procedures['machines.updateOptions'].run({id, onBoot: true})
		const pending = machines.procedures['machines.clone'].run({id, name: 'Source copy'})
		const end = Date.now() + 5000
		while (!copying) {
			if (Date.now() > end) throw new Error('clone did not start copying')
			await new Promise((r) => setTimeout(r, 10))
		}
		await assert.rejects(() => machines.procedures['machines.start'].run({id}), busyConflict('Source'))
		await assert.rejects(() => machines.procedures['machines.uninstall'].run({id}), busyConflict('Source'))
		release()
		const {id: copyId} = await pending
		const deadline = Date.now() + 5000
		for (;;) {
			const copy = (await machines.procedures['machines.list'].run()).find((m) => m.id === copyId)
			if (copy?.state === 'stopped') break
			if (Date.now() > deadline) throw new Error(`clone did not finish (state ${copy?.state})`)
			await new Promise((r) => setTimeout(r, 10))
		}
		assert.equal(await machines.procedures['machines.start'].run({id}), true)
		const saved = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8'))
		const source = saved.machines.find((m) => m.id === id)
		const copy = saved.machines.find((m) => m.id === copyId)
		assert.deepEqual(source.usbDevices.map((d) => d.id), ['stick-1'])
		assert.deepEqual(source.usbLive, ['stick-1'])
		assert.equal(source.lastUsbError, 'stuck')
		assert.deepEqual(copy.usbDevices, [])
		assert.equal(copy.usbLive, undefined)
		assert.equal(copy.lastUsbError, undefined)
		assert.equal(copy.options.onBoot, true)
		assert.deepEqual(copy.portForwards, [])
	} finally {
		release()
		await rm(root, {recursive: true, force: true})
	}
})

test('paused and stopping machines resize and back up on the live path', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-pause-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const id = 'a1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const calls = []
	let domainState = 'paused'
	try {
		await mkdir(vm, {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(disk0, 'disk')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Paused',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					memoryMb: 1024,
					diskSizeGb: 10,
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:33',
					boot: ['disk0'],
					layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
				}],
			}),
		)
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'virsh' || cmd === 'qemu-img') calls.push([cmd, ...a].join(' '))
			if (cmd === 'virsh' && a[0] === 'list') {
				if (!domainState) return ' Id   Name   State\n------------------\n'
				return ` Id   Name   State\n------------------\n -    omarchy-${id}   ${domainState}\n`
			}
			if (cmd === 'virsh' && a[0] === 'backup-begin') {
				const bx = await readFile(a[3], 'utf8')
				for (const [, f] of bx.matchAll(/<target file='([^']+)'/g)) await writeFile(f, 'live-copy')
				return 'Backup started\n'
			}
			if (cmd === 'virsh' && a[0] === 'domjobinfo') return a.includes('--completed') ? 'Job type:         Completed\n' : 'Job type:         None\n'
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await copyFile(args.at(-2), args.at(-1))
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
			return ''
		}
		const files = {resolve: async () => ({real: home})}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm'), files})
		await machines.ready
		await machines.procedures['machines.resizeDisk'].run({id, diskId: 'disk0', sizeGb: 12})
		assert.ok(calls.includes(`virsh blockresize omarchy-${id} vda 12G`))
		assert.equal(calls.some((c) => c.startsWith('qemu-img resize ')), false)
		calls.length = 0
		domainState = 'in shutdown'
		await machines.procedures['machines.resizeDisk'].run({id, diskId: 'disk0', sizeGb: 13})
		assert.ok(calls.includes(`virsh blockresize omarchy-${id} vda 13G`))
		calls.length = 0
		domainState = 'shut off'
		await machines.procedures['machines.resizeDisk'].run({id, diskId: 'disk0', sizeGb: 14})
		assert.ok(calls.some((c) => c.startsWith('qemu-img resize ')))
		assert.equal(calls.some((c) => c.includes('blockresize')), false)
		calls.length = 0
		domainState = null
		await machines.procedures['machines.resizeDisk'].run({id, diskId: 'disk0', sizeGb: 15})
		assert.ok(calls.some((c) => c.startsWith('qemu-img resize ')))
		assert.equal(calls.some((c) => c.includes('blockresize')), false)
		calls.length = 0
		domainState = 'paused'
		const {backupId} = await machines.procedures['machines.backup'].run({id})
		const deadline = Date.now() + 5000
		for (;;) {
			const listed = await machines.procedures['machines.backups'].run({id})
			if (listed.some((b) => b.id === backupId)) break
			if (Date.now() > deadline) throw new Error('paused backup did not finish')
			await new Promise((r) => setTimeout(r, 20))
		}
		assert.ok(calls.some((c) => c.startsWith(`virsh backup-begin omarchy-${id} `)))
		assert.equal(calls.some((c) => /must be running/.test(c)), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('hardware and drive changes are refused while a backup is busy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-set-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const id = 'a1b2c3d4'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	let release
	let copying = false
	const gate = new Promise((r) => {
		release = r
	})
	try {
		await mkdir(vm, {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(disk0, 'disk')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Box',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					memoryMb: 1024,
					diskSizeGb: 10,
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:33',
					boot: ['disk0'],
					layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
				}],
			}),
		)
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				copying = true
				await gate
				await copyFile(args.at(-2), args.at(-1))
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
			if (cmd === 'virsh' && a[0] === 'list') return ' Id   Name   State\n------------------\n'
			if (cmd === 'virsh' && a[0] === 'define') return ''
			return ''
		}
		const files = {resolve: async () => ({real: home})}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm'), files})
		await machines.ready
		const pending = machines.procedures['machines.backup'].run({id})
		const end = Date.now() + 5000
		while (!copying) {
			if (Date.now() > end) throw new Error('backup did not start copying')
			await new Promise((r) => setTimeout(r, 10))
		}
		const before = await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')
		await assert.rejects(() => machines.procedures['machines.updateHardware'].run({id, nic: 'e1000'}), busyConflict('Box'))
		await assert.rejects(() => machines.procedures['machines.updateDisk'].run({id, diskId: 'disk0', bus: 'sata'}), busyConflict('Box'))
		assert.equal(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8'), before)
		release()
		await pending
	} finally {
		release()
		await rm(root, {recursive: true, force: true})
	}
})

test('a machine saved before drive layouts lists the cloud drives', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-layout-'))
	const dataDir = join(root, 'data')
	const oldId = 'aaaaaaaa'
	const keptId = 'bbbbbbbb'
	const oldVm = join(dataDir, 'machines', 'vms', oldId)
	const keptVm = join(dataDir, 'machines', 'vms', keptId)
	try {
		await mkdir(oldVm, {recursive: true})
		await mkdir(keptVm, {recursive: true})
		await writeFile(join(oldVm, 'disk.qcow2'), 'old-disk')
		await writeFile(join(oldVm, 'seed.iso'), 'old-seed')
		await writeFile(join(keptVm, 'disk.qcow2'), 'kept-disk')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [
					{id: oldId, name: 'Old', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, portForwards: [], createdAt: 1, mac: '52:54:00:00:00:01'},
					{id: keptId, name: 'Kept', osId: 'testos-amd64', cores: 1, memoryGb: 1, memoryMb: 1024, diskSizeGb: 8, portForwards: [], createdAt: 1, mac: '52:54:00:00:00:02', boot: ['disk0'], layout: {firmware: 'efi', machineType: 'q35', nic: 'e1000e', video: 'vga', disks: [{id: 'disk0', file: join(keptVm, 'disk.qcow2'), device: 'disk', bus: 'sata', format: 'qcow2', sizeGb: 8}]}},
				],
			}),
		)
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'virsh' && a[0] === 'list') return ' Id   Name   State\n------------------\n'
			if (cmd === 'virsh' && a[0] === 'define') return ''
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm')})
		await machines.ready
		const old = await machines.procedures['machines.details'].run({id: oldId})
		assert.deepEqual(
			old.hardware.disks.map((d) => [d.id, d.device, d.bus, d.format, d.role]),
			[['disk0', 'disk', 'virtio', 'qcow2', null], ['seed', 'cdrom', 'sata', 'raw', 'seed']],
		)
		assert.deepEqual([old.hardware.firmware, old.hardware.nic, old.hardware.video, old.hardware.machineType], ['bios', 'virtio', 'vga', 'q35'])
		await machines.procedures['machines.updateHardware'].run({id: oldId, nic: 'e1000'})
		const kept = await machines.procedures['machines.details'].run({id: keptId})
		assert.deepEqual(kept.hardware.disks.map((d) => [d.id, d.device, d.bus]), [['disk0', 'disk', 'sata']])
		assert.equal(kept.hardware.nic, 'e1000e')
		assert.equal(kept.hardware.firmware, 'efi')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('backup folders without machine.json are removed on start and by delete', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-bak-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const backups = join(home, 'Backups', 'Machines')
	const orphan = join(backups, 'cut-short')
	const good = join(backups, 'kept-backup')
	const photos = join(home, 'Photos')
	const meta = JSON.stringify({format: 1, machine: {name: 'Kept'}})
	try {
		await mkdir(orphan, {recursive: true})
		await mkdir(good, {recursive: true})
		await mkdir(photos, {recursive: true})
		await writeFile(join(orphan, 'disk0.qcow2'), 'partial')
		await writeFile(join(good, 'machine.json'), meta)
		await writeFile(join(good, 'disk0.qcow2'), 'full')
		await writeFile(join(backups, 'notes.txt'), 'keep')
		await writeFile(join(photos, 'pic.txt'), 'keep')
		await writeFile(join(root, 'kvm'), '')
		const files = {resolve: async (virtual) => (virtual === '/Home' ? {real: home} : Promise.reject(new Error('no')))}
		const machines = createMachines({dataDir, run: async () => '', kvmDevice: join(root, 'kvm'), files})
		await machines.ready
		await assert.rejects(() => stat(orphan))
		assert.equal(await readFile(join(good, 'machine.json'), 'utf8'), meta)
		assert.equal(await readFile(join(backups, 'notes.txt'), 'utf8'), 'keep')
		assert.equal(await readFile(join(photos, 'pic.txt'), 'utf8'), 'keep')
		await assert.rejects(() => machines.procedures['machines.deleteBackup'].run({backupId: 'cut-short'}), (err) => err instanceof RpcError && err.code === 'NOT_FOUND')
		const late = join(backups, 'late-cut')
		await mkdir(late, {recursive: true})
		await writeFile(join(late, 'disk0.qcow2'), 'partial')
		assert.equal(await machines.procedures['machines.deleteBackup'].run({backupId: 'late-cut'}), true)
		await assert.rejects(() => stat(late))
		assert.equal(await readFile(join(good, 'machine.json'), 'utf8'), meta)
		await assert.rejects(() => machines.procedures['machines.deleteBackup'].run({backupId: 'not-there'}), (err) => err instanceof RpcError && err.code === 'NOT_FOUND')
		const names = await readdir(home)
		assert.ok(names.includes('Photos'))
		assert.ok(names.includes('Backups'))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an imported raw disk is defined as qcow2 only when the copy is qcow2', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-imp-'))
	const dataDir = join(root, 'data')
	const raw0 = join(root, 'vdisk1.img')
	const raw1 = join(root, 'vdisk2.img')
	const defined = []
	try {
		await writeFile(raw0, 'raw-one')
		await writeFile(raw1, 'raw-two')
		await writeFile(join(root, 'kvm'), '')
		const run = async (cmd, args) => {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args.at(-1), 'copied')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'info') {
				const format = String(args.at(-1)).endsWith('disk1.qcow2') ? 'raw' : 'qcow2'
				return JSON.stringify({format, 'virtual-size': 1024 ** 3, 'actual-size': 4096})
			}
			if (cmd === 'virsh' && a[0] === 'define') {
				defined.push(await readFile(a[1], 'utf8'))
				return ''
			}
			if (cmd === 'virsh' && a[0] === 'list') return ' Id   Name   State\n------------------\n'
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'kvm')})
		await machines.ready
		const {id} = await machines.importVm({name: 'Win11', firmware: 'bios', disks: [{file: raw0, bus: 'virtio', format: 'raw'}, {file: raw1, bus: 'sata', format: 'raw'}]})
		const end = Date.now() + 5000
		for (;;) {
			const state = machines.importState(id)
			if (state.done) {
				assert.equal(state.error, null)
				break
			}
			if (Date.now() > end) throw new Error('import did not finish')
			await new Promise((r) => setTimeout(r, 10))
		}
		const xml = defined.at(-1)
		assert.match(xml, /type='qcow2'[^>]*\/><source file='[^']*disk\.qcow2'/)
		assert.match(xml, /type='raw'[^>]*\/><source file='[^']*disk1\.qcow2'/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Pause and Resume report "pausing" and "resuming", then the libvirt state straight away', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-pause-'))
	try {
		let name = ''
		let libvirt = 'shut off'
		let hold = null
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') {
				await writeFile(args[args.indexOf('-output') + 1], 'iso')
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args.at(-1), 'disk')
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') name = /<name>([^<]+)<\/name>/.exec(await readFile(a[1], 'utf8'))[1]
				if (a[0] === 'start') libvirt = 'running'
				if (a[0] === 'suspend' || a[0] === 'resume') {
					await hold
					libvirt = a[0] === 'suspend' ? 'paused' : 'running'
				}
				if (a[0] === 'list') return ` Id   Name   State\n------------------\n${libvirt === 'shut off' && !name ? '' : ` -    ${name}   ${libvirt}\n`}`
			}
			return ''
		}
		const machines = await cloudCreate({root, run})
		const {id} = await machines.procedures['machines.create'].run({name: 'Napper', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		await untilMachine(machines, id, 'running')
		const state = async () => (await machines.procedures['machines.list'].run()).find((m) => m.id === id).state
		for (const [verb, during, after] of [['pause', 'pausing', 'suspended'], ['resume', 'resuming', 'running']]) {
			let release
			hold = new Promise((r) => (release = r))
			const done = machines.procedures[`machines.${verb}`].run({id})
			await new Promise((r) => setTimeout(r, 50))
			assert.equal(await state(), during)
			release()
			await done
			assert.equal(await state(), after, `${verb} shows the real state at once`)
		}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('your own ISOs: a folder with more than 50 ISOs lists only 50', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-isos-'))
	try {
		await mkdir(join(root, 'home'), {recursive: true})
		for (let i = 0; i < 70; i++) await writeFile(join(root, 'home', `disc-${String(i).padStart(2, '0')}.iso`), 'iso')
		const machines = createMachines({dataDir: join(root, 'data'), run: async (cmd) => (cmd === 'xorriso' ? 'Volume Id    : DISC\n' : ''), kvmDevice: join(root, 'kvm'), files: {resolve: async (p) => ({real: p.replace('/Home', join(root, 'home')), top: 'Home'})}})
		await machines.ready
		assert.equal((await machines.procedures['machines.localIsos'].run()).length, 50)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a second machine made from an image that is already downloading follows its progress', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-share-'))
	try {
		const bytes = Buffer.alloc(100_000, 7)
		const catalog = join(root, 'catalog.json')
		await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update(bytes).digest('hex'), sizeMb: 1, adminGroup: 'sudo'}]}))
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') await writeFile(args[args.indexOf('-output') + 1], 'iso')
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args.at(-1), 'disk')
			return ''
		}
		const fetchImpl = async () => {
			let sent = 0
			const body = new ReadableStream({
				async pull(controller) {
					if (sent >= bytes.length) return controller.close()
					await new Promise((r) => setTimeout(r, 40))
					controller.enqueue(bytes.subarray(sent, (sent += 10_000)))
				},
			})
			return new Response(body, {headers: {'content-length': String(bytes.length)}})
		}
		const machines = createMachines({dataDir: join(root, 'data'), catalogUrl: `file://${catalog}`, fetchImpl, run, kvmDevice})
		await machines.ready
		const make = (name) => machines.procedures['machines.create'].run({name, osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		const {id: a} = await make('a')
		await new Promise((r) => setTimeout(r, 120))
		const {id: b} = await make('b')
		let shared = false
		let sawDownload = false
		for (;;) {
			const list = await machines.procedures['machines.list'].run()
			const ma = list.find((m) => m.id === a)
			const mb = list.find((m) => m.id === b)
			if (ma.state === 'downloading' && mb.state === 'downloading') {
				sawDownload = true
				shared = ma.installProgress > 0 && ma.installProgress === mb.installProgress
				const detail = await machines.procedures['machines.details'].run({id: b})
				assert.equal(detail.state, 'downloading')
				assert.equal(detail.installProgress, mb.installProgress)
			}
			if (list.every((m) => m.state === 'running' || m.state === 'stopped')) break
			if (list.some((m) => m.state === 'error')) throw new Error(`a machine failed: ${list.map((m) => `${m.name} ${m.state} ${m.errorMessage}`).join('; ')}`)
			await new Promise((r) => setTimeout(r, 15))
		}
		assert.equal(sawDownload, true)
		assert.equal(shared, true)
		assert.ok(a)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a download with no known size says Downloading and leaves the percent off', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-unknown-'))
	try {
		const bytes = Buffer.alloc(50_000, 3)
		const catalog = join(root, 'catalog.json')
		await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update(bytes).digest('hex'), sizeMb: 0, adminGroup: 'sudo'}]}))
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') await writeFile(args[args.indexOf('-output') + 1], 'iso')
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args.at(-1), 'disk')
			return ''
		}
		const fetchImpl = async () => {
			let sent = 0
			const body = new ReadableStream({
				async pull(controller) {
					if (sent >= bytes.length) return controller.close()
					await new Promise((r) => setTimeout(r, 30))
					controller.enqueue(bytes.subarray(sent, (sent += 10_000)))
				},
			})
			return new Response(body)
		}
		const machines = createMachines({dataDir: join(root, 'data'), catalogUrl: `file://${catalog}`, fetchImpl, run, kvmDevice})
		await machines.ready
		const {id} = await machines.procedures['machines.create'].run({name: 'Plain', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		let saw = false
		for (;;) {
			const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
			if (row.state === 'downloading') {
				saw = true
				assert.equal(row.installProgress, undefined)
			}
			if (row.state === 'running' || row.state === 'stopped') break
			if (row.state === 'error') throw new Error(row.errorMessage)
			await new Promise((r) => setTimeout(r, 15))
		}
		assert.equal(saw, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a cached image is not shown as downloading while its checksum is checked', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-cached-'))
	try {
		const bytes = Buffer.alloc(64, 9)
		const catalog = join(root, 'catalog.json')
		await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: createHash('sha256').update(bytes).digest('hex'), sizeMb: 1, adminGroup: 'sudo'}]}))
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		const image = join(root, 'data', 'machines', 'images', 'testos-amd64.qcow2')
		await mkdir(join(root, 'data', 'machines', 'images'), {recursive: true})
		execFileSync('mkfifo', [image])
		let fetched = false
		const fetchImpl = async () => {
			fetched = true
			throw new Error('the cached image should not be downloaded')
		}
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
			if (cmd === 'xorriso') await writeFile(args[args.indexOf('-output') + 1], 'iso')
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args.at(-1), 'disk')
			return ''
		}
		const machines = createMachines({dataDir: join(root, 'data'), catalogUrl: `file://${catalog}`, fetchImpl, run, kvmDevice})
		await machines.ready
		const pending = machines.procedures['machines.create'].run({name: 'Cached', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2'})
		let fd = null
		const deadline = Date.now() + 3000
		while (Date.now() < deadline) {
			try {
				fd = openSync(image, constants.O_WRONLY | constants.O_NONBLOCK)
				break
			} catch (error) {
				if (error.code !== 'ENXIO') throw error
				await new Promise((r) => setTimeout(r, 10))
			}
		}
		assert.ok(fd, 'the checksum check should be reading the cached image')
		const row = (await machines.procedures['machines.list'].run()).find((m) => m.name === 'Cached')
		assert.ok(row)
		assert.notEqual(row.state, 'downloading')
		writeSync(fd, bytes)
		closeSync(fd)
		const {id} = await pending
		assert.equal(fetched, false)
		const done = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
		assert.notEqual(done.state, 'downloading')
		assert.notEqual(done.state, 'error')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a machine set to the VirtIO display keeps it across a restart when this server has virtio-vga', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-video-'))
	try {
		const dataDir = join(root, 'data')
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		const stateFile = join(dataDir, 'machines', 'machines.json')
		const entry = (id, video) => ({id, vmid: 100, name: id, osId: 'x', cores: 1, memoryGb: 1, diskSizeGb: 10, portForwards: [], createdAt: 1, layout: {firmware: 'efi', machineType: 'q35', nic: 'virtio', video, disks: []}})
		await writeFile(stateFile, JSON.stringify({machines: [entry('abcdef01', 'virtio')]}))
		const open = (devices) => createMachines({dataDir, run: async (cmd) => (cmd === 'qemu-system-x86_64' ? devices : ''), kvmDevice: join(root, 'kvm')})
		const videoAfterRestart = async (devices) => {
			const machines = open(devices)
			await machines.ready
			return JSON.parse(await readFile(stateFile, 'utf8')).machines[0].layout.video
		}
		assert.equal(await videoAfterRestart('name "virtio-vga", bus PCI'), 'virtio', 'virtio-vga is available: the owner’s choice stays')
		assert.equal(await videoAfterRestart('name "virtio-vga", bus PCI'), 'virtio', 'and stays on every later start')
		assert.equal(await videoAfterRestart(''), 'vga', 'without virtio-vga the old display is still replaced')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a Windows Server ISO you install by hand gets the SATA disk and e1000e network card Setup can see', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-winiso-'))
	try {
		const dataDir = join(root, 'data')
		await mkdir(join(root, 'home'), {recursive: true})
		await writeFile(join(root, 'home', 'Win_Server_2022.iso'), 'iso')
		await writeFile(join(root, 'home', 'archlinux.iso'), 'iso')
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		let xml = ''
		let name = ''
		let started = false
		const run = async (cmd, args) => {
			if (cmd === 'qemu-img' && args[0] === 'create') await writeFile(args[3], 'blank')
			if (cmd === 'xorriso') return `Volume Id    : ${/Win_Server/.test(args[1]) ? 'SSS_X64FREE_EN-US_DV9' : 'ARCH_202611'}\n`
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') (xml = await readFile(a[1], 'utf8')), (name = /<name>([^<]+)<\/name>/.exec(xml)[1])
				if (a[0] === 'start') started = true
				if (a[0] === 'list') return started ? ` Id   Name   State\n------------------\n -    ${name}   running\n` : ' Id   Name   State\n------------------\n'
				return ''
			}
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice, arch: 'amd64', files: {resolve: async (p) => ({real: p.replace('/Home', join(root, 'home')), top: 'Home'})}})
		await machines.ready
		const isos = await machines.procedures['machines.localIsos'].run()
		const server = isos.find((i) => /Win_Server/.test(i.id))
		const arch = isos.find((i) => /archlinux/.test(i.id))
		assert.equal(server.arch, 'amd64')
		assert.equal(arch.arch, 'amd64')
		assert.deepEqual([server.platform, server.requiresCredentials, server.manualSetup], ['windows', false, true])
		const spec = {cores: 1, memoryGb: 1, diskSizeGb: 10}
		const {id} = await machines.procedures['machines.create'].run({...spec, name: 'Server', osId: server.id})
		await untilMachine(machines, id, 'running')
		assert.match(xml, /<model type='e1000e'\/>/)
		assert.ok(!/bus='virtio'/.test(xml), 'Setup has no virtio storage driver')
		const {id: other} = await machines.procedures['machines.create'].run({...spec, name: 'Arch', osId: arch.id})
		await untilMachine(machines, other, 'running')
		assert.match(xml, /<target dev='vda' bus='virtio'\/>/, 'other ISOs keep the virtio layout')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('on an ARM server (Omarchy on Apple Silicon) a machine is an aarch64 "virt" machine with UEFI, SCSI for its seed drive and virtio graphics', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-arm-'))
	const dataDir = join(root, 'data')
	const id = 'a9b8c7d6'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	const seed = join(vm, 'seed.iso')
	const defined = []
	try {
		await mkdir(vm, {recursive: true})
		await writeFile(disk0, 'disk')
		await writeFile(seed, 'seed')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{
					id,
					name: 'Arm box',
					osId: 'ubuntu-24.04-server-arm64',
					cores: 2,
					memoryGb: 2,
					diskSizeGb: 10,
					portForwards: [],
					createdAt: 1,
					mac: '52:54:00:11:22:66',
					boot: ['disk0'],
					layout: {
						firmware: 'bios',
						machineType: 'q35',
						nic: 'virtio',
						video: 'vga',
						disks: [
							{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10},
							{id: 'seed', role: 'seed', file: seed, device: 'cdrom', bus: 'sata', format: 'raw'},
						],
					},
				}],
			}),
		)
		const kvmDevice = join(root, 'kvm')
		await writeFile(kvmDevice, '')
		let started = false
		const run = async (cmd, args) => {
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') defined.push(await readFile(a[1], 'utf8'))
				if (a[0] === 'start') started = true
				if (a[0] === 'list') return started ? ` Id   Name   State\n------------------\n -    omarchy-${id}   running\n` : ' Id   Name   State\n------------------\n'
			}
			return ''
		}
		await mkdir(join(root, 'home'), {recursive: true})
		await writeFile(join(root, 'home', 'alpine.iso'), 'iso')
		const machines = createMachines({dataDir, run, kvmDevice, arch: 'arm64', files: {resolve: async (p) => ({real: p.replace('/Home', join(root, 'home')), top: 'Home'})}, catalogUrl: 'https://example.invalid/catalog.json', fetchImpl: async () => new Response('', {status: 503})})
		await machines.ready
		assert.equal((await machines.procedures['machines.localIsos'].run()).find((i) => /alpine/.test(i.id)).arch, 'arm64')
		await machines.procedures['machines.start'].run({id})
		const xml = defined[0]
		assert.match(xml, /<os firmware='efi'><type arch='aarch64' machine='virt'>hvm<\/type>/)
		assert.doesNotMatch(xml, /x86_64|q35|<apic\/>|bus='sata'|bus='ide'/)
		assert.match(xml, /disk\.qcow2'\/><target dev='vda' bus='virtio'\/>/)
		assert.match(xml, /seed\.iso'\/><target dev='sda' bus='scsi'\/>/)
		assert.match(xml, /<vcpu>2<\/vcpu>\n  <iothreads>1<\/iothreads>/)
		assert.match(xml, /<driver name='qemu' type='qcow2' discard='unmap' iothread='1'\/><source file='[^']*disk\.qcow2'\/>/)
		assert.match(xml, /<controller type='scsi' model='virtio-scsi'><driver iothread='1'\/><\/controller>/)
		assert.match(xml, /device='cdrom'><driver name='qemu' type='raw'\/>/)
		assert.match(xml, /<video><model type='virtio'\/><\/video>/)
		assert.match(xml, /<controller type='usb' model='qemu-xhci'\/>\n    <input type='tablet' bus='usb'\/>/)
		const images = await machines.procedures['machines.osImages'].run()
		assert.ok(images.some((i) => i.arch === 'arm64' && i.id === 'ubuntu-24.04-server-arm64'))
		assert.ok(images.some((i) => i.arch === 'amd64'))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an x86 server’s machines are unchanged', async () => {
	const {readFile: rf} = await import('node:fs/promises')
	const catalog = JSON.parse(await rf(new URL('../omarchyd/machine-catalog.json', import.meta.url), 'utf8'))
	const ids = [...catalog.images, ...(catalog.encryptedImages ?? [])].map((i) => i.id)
	for (const id of ['omarchy-4.6.1-amd64', 'omarchy-4.5.0-amd64', 'ubuntu-26.10-desktop-amd64', 'ubuntu-26.10-server-amd64', 'ubuntu-26.10-desktop-arm64', 'ubuntu-26.10-server-arm64', 'fedora-45-desktop-amd64', 'fedora-45-server-amd64', 'alpine-3.25.0-amd64', 'cachyos-desktop-261123-amd64', 'ubuntu-26.04-desktop-amd64', 'debian-13-server-amd64', 'debian-12-server-amd64', 'ubuntu-22.04-server-amd64', 'opensuse-leap-16.1-amd64', 'rocky-10-server-amd64', 'cachyos-desktop-amd64']) assert.ok(ids.includes(id))
	assert.equal(ids.includes('linuxmint-22.3-cinnamon-amd64'), false)
	assert.equal(ids.includes('omarchy-4.6.0-amd64'), false)
	assert.equal(catalog.images.some((i) => i.id === 'omarchy-4.6.1-amd64'), false)
	const omarchy46 = catalog.encryptedImages.find((i) => i.id === 'omarchy-4.6.1-amd64')
	assert.equal(omarchy46.version, '4.6.1')
	assert.equal(omarchy46.install, 'omarchy')
	assert.equal(omarchy46.kind, 'iso')
	assert.equal(omarchy46.requiresDiskEncryption, true)
	assert.equal(catalog.images.find((i) => i.id === 'omarchy-4.5.0-amd64').requiresDiskEncryption, undefined)
	assert.equal(/password/i.test(JSON.stringify(catalog)), false)
	const prior = catalog.images.find((i) => i.id === 'ubuntu-26.04-desktop-amd64')
	for (const id of ['ubuntu-26.10-desktop-amd64', 'ubuntu-26.10-desktop-arm64']) {
		const image = catalog.images.find((i) => i.id === id)
		assert.equal(image.version, '26.10')
		assert.deepEqual(image.cloudInit, prior.cloudInit)
		assert.match(image.url, /\/stonking\/release\/ubuntu-26\.10-server-cloudimg-/)
	}
	const fedora44 = catalog.images.find((i) => i.id === 'fedora-44-desktop-amd64')
	const fedora45 = catalog.images.find((i) => i.id === 'fedora-45-desktop-amd64')
	assert.equal(fedora45.version, '45')
	assert.deepEqual(fedora45.cloudInit, fedora44.cloudInit)
	assert.equal(catalog.images.find((i) => i.id === 'fedora-45-server-amd64').url, fedora45.url)
	const alpine324 = catalog.images.find((i) => i.id === 'alpine-3.24.1-amd64')
	const alpine325 = catalog.images.find((i) => i.id === 'alpine-3.25.0-amd64')
	assert.equal(alpine325.version, '3.25.0')
	assert.equal(alpine325.firmware, 'efi')
	assert.deepEqual(alpine325.cloudInit, alpine324.cloudInit)
	assert.equal(catalog.images.find((i) => i.id === 'up-0.2.0-dev-amd64'), undefined)
	const up040 = catalog.images.find((i) => i.id === 'up-0.4.0-amd64')
	assert.equal(up040.familyId, 'up')
	assert.equal(up040.version, '0.4.0')
	assert.equal(up040.kind, 'cloud')
	assert.equal(up040.firmware, 'efi')
	assert.equal(up040.adminGroup, 'wheel')
	assert.equal(up040.minDiskGb, 40)
	assert.equal(up040.sha256, '88e9da4b6988d3bbc2d71c82cc9b5cc91d0ab6845895ad8b27f3faa0df2d01d2')
	assert.equal(up040.sizeMb, 1974)
	assert.equal(up040.url, 'https://github.com/calledtoconstruct/up/releases/download/0.4.0/up-0.4.0-amd64.qcow2')
	const cachy = catalog.images.find((i) => i.id === 'cachyos-desktop-261123-amd64')
	assert.equal(cachy.version, '261123')
	assert.equal(cachy.install, 'manual')
	assert.equal(cachy.kind, 'iso')
	for (const i of catalog.images.filter((x) => x.arch === 'arm64')) {
		assert.match(i.url, /arm64/)
		assert.equal(i.firmware, 'efi')
		assert.match(i.checksums.url, /^https:\/\/(cloud-images\.ubuntu\.com|cloud\.debian\.org)\//)
	}
})

// Shut down asks the guest to power off and libvirt returns at once. A guest that ignores it must not
// stay on: the machine shows Stopping, and after its time it is turned off, but only when nothing else
// happened to it meanwhile. Every way the wait ends without a turn-off leaves a note, unless the user chose.
async function shutdownFixture({ignore, options = {}, grace = 400, long = 900, poll = 40, files = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-shutdown-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const id = 'aa11bb22'
	const dom = `omarchy-${id}`
	const vmDir = join(dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(root, 'kvm'), '')
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{
				id,
				vmid: 100,
				name: 'Stubborn',
				osId: 'testos-amd64',
				cores: 1,
				memoryGb: 1,
				memoryMb: 1024,
				diskSizeGb: 10,
				portForwards: [],
				createdAt: 1,
				mac: '52:54:00:11:22:44',
				boot: ['disk0'],
				options,
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(vmDir, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}),
	)
	const calls = []
	const s = {state: 'running', listFails: 0, domid: '7', domidFails: false, destroyHold: null, destroyError: null, qemuHold: null, pingHold: null, shutdownHold: null, bootId: 'boot-a'}
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : (args ?? [])
		if (cmd === 'qemu-img') {
			if (a[0] === 'info' && s.qemuHold) await s.qemuHold
			return a[0] === 'info' ? JSON.stringify({'virtual-size': 10 * 1024 ** 3, 'actual-size': 1024}) : ''
		}
		if (cmd !== 'virsh') return ''
		calls.push(a.join(' '))
		if (a[0] === 'list') {
			if (s.listFails > 0) {
				s.listFails--
				throw new Error('libvirt is restarting')
			}
			return ` Id   Name   State\n------------------\n -    ${dom}   ${s.state}\n`
		}
		if (a[0] === 'domid') {
			if (s.domidFails) throw new Error('failed to get domain')
			return `${s.domid}\n`
		}
		if (a[0] === 'shutdown') {
			if (s.shutdownHold) await s.shutdownHold
			// A guest that answers powers off a moment later; one that ignores it stays running.
			if (!ignore) setTimeout(() => (s.state = 'shut off'), 60)
			return ''
		}
		if (a[0] === 'destroy') {
			if (s.destroyHold) await s.destroyHold
			if (s.destroyError) throw new Error(s.destroyError)
			s.state = 'shut off'
			return ''
		}
		if (a[0] === 'start') {
			s.state = 'running'
			return ''
		}
		if (a[0] === 'suspend') {
			s.state = 'paused'
			return ''
		}
		return ''
	}
	// The guest agent answers nothing; pingHold keeps a connector install waiting on it.
	const qemuAgent = () => ({
		ping: async () => {
			if (s.pingHold) await s.pingHold
			throw new Error('no guest agent')
		},
	})
	// Another MODC on the same data folder, as after a restart (resumeShutdownWaits).
	const open = () => createMachines({dataDir, run, qemuAgent, kvmDevice: join(root, 'kvm'), shutdownGraceMs: grace, shutdownLongGraceMs: long, shutdownPollMs: poll, bootId: async () => s.bootId, ...(files ? {files: {resolve: async () => ({real: home})}} : {})})
	const machines = open()
	await machines.ready
	const listed = async () => (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
	const until = async (fn, ms = 3000) => {
		const end = Date.now() + ms
		while (!(await fn())) {
			if (Date.now() > end) return false
			await new Promise((r) => setTimeout(r, 20))
		}
		return true
	}
	const tasks = async () => (await machines.procedures['machines.tasks'].run()).filter((t) => t.machineId === id)
	const notes = async () => (await tasks()).filter((t) => t.type === 'shutdown-wait').map((t) => t.detail)
	const destroyed = () => calls.filter((c) => c === `destroy ${dom}`).length
	const p = (name, input = {}) => machines.procedures[name].run({id, ...input})
	const close = () => rm(root, {recursive: true, force: true})
	const stateFile = join(dataDir, 'machines', 'machines.json')
	return {root, id, dom, calls, s, machines, listed, until, tasks, notes, destroyed, p, close, open, stateFile}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PAST = 800 // past the default 400ms grace

test('Shut down turns off a virtual machine that ignores it, after the grace period', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		const before = Date.now()
		await f.p('machines.stop')
		assert.ok(f.calls.includes(`shutdown ${f.dom}`), 'asks the guest first')
		const row = await f.listed()
		assert.equal(row.state, 'stopping', 'shows Stopping while it waits')
		assert.equal(row.shutdownWait, true)
		assert.ok(row.shutdownBy >= before + 400 && row.shutdownBy <= Date.now() + 400, 'says when it will be turned off')
		assert.equal(f.destroyed(), 0, 'not forced before the grace period')
		assert.ok(await f.until(async () => (await f.listed()).state === 'stopped'), 'ends up stopped')
		assert.equal(f.destroyed(), 1, 'turned off once, after the grace period')
		assert.ok((await f.tasks()).some((t) => t.type === 'stop' && t.status === 'ok' && /was still on 1 second after Shut down, so it was turned off/.test(t.detail ?? '')), 'its history says why')
		assert.deepEqual(await f.notes(), [])
	} finally {
		await f.close()
	}
})

test('Shut down that the guest answers is never forced, and leaves no note', async () => {
	const f = await shutdownFixture({ignore: false})
	try {
		await f.p('machines.stop')
		assert.ok(await f.until(async () => (await f.listed()).state === 'stopped'), 'ends up stopped')
		await sleep(PAST)
		assert.equal(f.destroyed(), 0)
		assert.deepEqual(await f.notes(), [])
	} finally {
		await f.close()
	}
})

test('details say a Shut down is waiting, and when it ends', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		const d = await f.p('machines.details')
		assert.equal(d.shutdownWait, true)
		assert.equal(typeof d.shutdownBy, 'number')
		assert.equal(d.options.shutdownTimeout, 180, 'the default choice')
	} finally {
		await f.close()
	}
})

test('Stop while Shut down waits turns it off once, with no second turn-off', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		await f.p('machines.forceStop')
		assert.equal(f.destroyed(), 1, 'Stop turns it off at once')
		await sleep(PAST)
		assert.equal(f.destroyed(), 1, 'the wait does not force it again')
		assert.deepEqual(await f.notes(), [], 'the user chose Stop: no note')
	} finally {
		await f.close()
	}
})

test('Start during the wait ends it at once', async () => {
	// A slow poll keeps the watch's own check from noticing first: only Start's own cancel ends it here.
	const f = await shutdownFixture({ignore: true, grace: 1500, poll: 1000})
	try {
		await f.p('machines.stop')
		await f.p('machines.start').catch(() => {})
		await assert.rejects(f.p('machines.cancelShutdown'), /isn’t waiting to shut down/)
		await sleep(2000)
		assert.equal(f.destroyed(), 0, 'a machine started again is left running')
	} finally {
		await f.close()
	}
})

test('Keep it on ends the wait without turning it off', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		assert.equal(await f.p('machines.cancelShutdown'), true)
		assert.equal((await f.listed()).shutdownWait, undefined, 'no longer waiting')
		assert.equal((await f.listed()).state, 'running')
		await sleep(PAST)
		assert.equal(f.destroyed(), 0)
		assert.deepEqual(await f.notes(), ['Shut down cancelled'])
		await assert.rejects(f.p('machines.cancelShutdown'), /isn’t waiting/)
	} finally {
		await f.close()
	}
})

test('"Keep waiting" never turns it off, and Stop and Keep it on still work', async () => {
	const f = await shutdownFixture({ignore: true, options: {shutdownTimeout: 0}})
	try {
		await f.p('machines.stop')
		const row = await f.listed()
		assert.equal(row.shutdownWait, true)
		assert.equal(row.shutdownBy, null, 'no time: it keeps waiting')
		await sleep(1300)
		assert.equal(f.destroyed(), 0, 'not turned off past every grace period')
		assert.equal((await f.listed()).state, 'stopping', 'still waiting')
		await f.p('machines.cancelShutdown')
		assert.deepEqual(await f.notes(), ['Shut down cancelled'])
		await f.p('machines.stop')
		await f.p('machines.forceStop')
		assert.equal(f.destroyed(), 1)
	} finally {
		await f.close()
	}
})

test('the 10-minute choice waits the longer time', async () => {
	const f = await shutdownFixture({ignore: true, options: {shutdownTimeout: 600}, grace: 300, long: 1200})
	try {
		const before = Date.now()
		await f.p('machines.stop')
		assert.ok((await f.listed()).shutdownBy >= before + 1200)
		await sleep(700)
		assert.equal(f.destroyed(), 0, 'not at the 3-minute time')
		assert.ok(await f.until(async () => f.destroyed() === 1), 'turned off at the 10-minute time')
	} finally {
		await f.close()
	}
})

test('the choice is checked and saved', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await assert.rejects(f.p('machines.updateOptions', {shutdownTimeout: 30}), /3 minutes, 10 minutes, or keep waiting/)
		await assert.rejects(f.p('machines.updateOptions', {shutdownTimeout: '600'}), /3 minutes, 10 minutes, or keep waiting/)
		await f.p('machines.updateOptions', {shutdownTimeout: 600})
		assert.equal((await f.p('machines.details')).options.shutdownTimeout, 600)
		assert.equal((await f.listed()).shutdownTimeout, 600)
	} finally {
		await f.close()
	}
})

test('a moment its state can’t be read leaves it on, and its history says so', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		f.s.listFails = 1
		await sleep(PAST)
		assert.equal(f.destroyed(), 0, 'not forced without a clear view the whole time')
		assert.deepEqual(await f.notes(), ['Shut down wasn’t finished: its state couldn’t be checked, so it wasn’t turned off. Use Stop to turn it off'])
		assert.equal((await f.listed()).state, 'running', 'no longer shown as Stopping')
	} finally {
		await f.close()
	}
})

test('a failed domain id read at the end is "couldn’t check", not "started again"', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		f.s.domidFails = true
		await sleep(PAST)
		assert.equal(f.destroyed(), 0)
		assert.deepEqual(await f.notes(), ['Shut down wasn’t finished: its state couldn’t be checked, so it wasn’t turned off. Use Stop to turn it off'])
	} finally {
		await f.close()
	}
})

test('a guest that went off and started again during the wait is not forced', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		await sleep(60)
		f.s.domid = '8' // libvirt gives a domain a new id each time it starts
		await sleep(PAST)
		assert.equal(f.destroyed(), 0)
		assert.deepEqual(await f.notes(), ['Shut down wasn’t finished: it started again'])
	} finally {
		await f.close()
	}
})

test('a guest that suspends itself, or is paused, is not forced', async () => {
	for (const [state, why] of [['pmsuspended', 'it suspended itself'], ['paused', 'it was paused']]) {
		const f = await shutdownFixture({ignore: true})
		try {
			await f.p('machines.stop')
			f.s.state = state
			await sleep(PAST)
			assert.equal(f.destroyed(), 0, `${state}: what it holds in memory is kept`)
			assert.deepEqual(await f.notes(), [`Shut down wasn’t finished: ${why}`])
		} finally {
			await f.close()
		}
	}
})

test('Shut down on a paused machine is refused', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		f.s.state = 'paused'
		await assert.rejects(f.p('machines.stop'), /Stubborn is paused\. Resume it first, or use Stop\./)
		assert.ok(!f.calls.includes(`shutdown ${f.dom}`))
		await sleep(PAST)
		assert.equal(f.destroyed(), 0)
	} finally {
		await f.close()
	}
})

test('a backup that really starts during the wait is never cut off', async () => {
	const f = await shutdownFixture({ignore: true, files: true, grace: 2000})
	try {
		await f.p('machines.stop')
		const started = await f.p('machines.backup')
		assert.ok(started?.backupId, 'the backup began')
		await sleep(2600)
		assert.equal(f.destroyed(), 0, 'not turned off under the backup')
		assert.ok((await f.notes()).includes('Shut down wasn’t finished: a backup started'))
	} finally {
		await f.close()
	}
})

test('a backup that fails its checks leaves the wait running', async () => {
	const f = await shutdownFixture({ignore: true}) // no files: the backup is refused up front
	try {
		await f.p('machines.stop')
		await assert.rejects(f.p('machines.backup'), /files aren’t available/)
		assert.ok(await f.until(async () => f.destroyed() === 1), 'still turned off after the grace period')
	} finally {
		await f.close()
	}
})

test('another task during the wait ends it, with a note', async () => {
	const f = await shutdownFixture({ignore: true, grace: 2000})
	try {
		await f.p('machines.stop')
		// Growing a disk on a running machine resizes it live (virsh blockresize): that's work on the domain.
		await f.p('machines.resizeDisk', {diskId: 'disk0', sizeGb: 20})
		assert.ok(f.calls.some((c) => c.startsWith(`blockresize ${f.dom}`)), 'the resize ran live')
		await sleep(2600)
		assert.equal(f.destroyed(), 0)
		assert.deepEqual(await f.notes(), ['Shut down wasn’t finished: a drive was being resized'])
	} finally {
		await f.close()
	}
})

test('settings changes during the wait still let Shut down finish the job', async () => {
	const f = await shutdownFixture({ignore: true, grace: 1500})
	try {
		await f.p('machines.stop')
		await f.p('machines.updateOptions', {notes: 'Old build server'})
		await f.p('machines.updateHardware', {memoryMb: 2048})
		assert.ok(await f.until(async () => f.destroyed() === 1, 5000), 'turned off after the grace period')
		assert.deepEqual(await f.notes(), [])
	} finally {
		await f.close()
	}
})

test('deleting the machine during the wait ends it, and nothing is turned off afterwards', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		await f.p('machines.uninstall')
		const before = f.destroyed()
		await sleep(PAST)
		assert.equal(f.destroyed(), before, 'no turn-off for a machine that is gone')
	} finally {
		await f.close()
	}
})

test('a guest that powers off just as it is turned off gets no Stop entry', async () => {
	const f = await shutdownFixture({ignore: true})
	f.s.destroyError = 'Requested operation is not valid: domain is not running'
	try {
		await f.p('machines.stop')
		assert.ok(await f.until(async () => f.destroyed() === 1))
		await sleep(100)
		assert.ok(!(await f.tasks()).some((t) => t.type === 'stop'), 'it shut down by itself')
	} finally {
		await f.close()
	}
})

test('a turn-off that fails says so', async () => {
	const f = await shutdownFixture({ignore: true})
	f.s.destroyError = 'libvirt lost the domain'
	try {
		await f.p('machines.stop')
		assert.ok(await f.until(async () => (await f.tasks()).some((t) => t.type === 'stop' && t.status === 'error')))
		const t = (await f.tasks()).find((x) => x.type === 'stop')
		assert.match(t.message, /It couldn’t be turned off: libvirt lost the domain/)
		assert.doesNotMatch(t.detail, /so it was turned off/)
	} finally {
		await f.close()
	}
})

test('while the turn-off is happening, Start and Keep it on wait instead of undoing it', async () => {
	const f = await shutdownFixture({ignore: true})
	let release
	f.s.destroyHold = new Promise((r) => (release = r))
	try {
		await f.p('machines.stop')
		assert.ok(await f.until(async () => f.destroyed() === 1), 'the turn-off started')
		await assert.rejects(f.p('machines.start'), /busy/)
		await assert.rejects(f.p('machines.cancelShutdown'), /being turned off/)
		assert.equal((await f.listed()).shutdownWait, undefined, 'no longer offering Stop for the wait')
		release()
		assert.ok(await f.until(async () => (await f.listed()).state === 'stopped'))
		await f.p('machines.start')
		await sleep(PAST)
		assert.equal(f.destroyed(), 1, 'a machine started after the turn-off is left running')
	} finally {
		await f.close()
	}
})

test('a backup still being checked when the turn-off happens never becomes a live backup', async () => {
	const f = await shutdownFixture({ignore: true, files: true})
	let release
	f.s.qemuHold = new Promise((r) => (release = r))
	try {
		await f.p('machines.stop')
		const backup = f.p('machines.backup')
		assert.ok(await f.until(async () => f.destroyed() === 1), 'the wait ran out while the backup was checking its disks')
		release()
		// It sees the machine is off now: either an offline backup goes ahead, or it's refused. Never a live one.
		await backup.catch((error) => assert.match(String(error.message), /was turned off just now|being turned off/))
		assert.ok(!f.calls.some((c) => c.startsWith('backup-begin')), 'no live backup of a machine that is off')
	} finally {
		await f.close()
	}
})

test('changing the choice to Keep waiting during the wait stops the turn-off', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		await f.p('machines.updateOptions', {shutdownTimeout: 0})
		const row = await f.listed()
		assert.equal(row.state, 'stopping', 'still waiting')
		assert.equal(row.shutdownBy, null, 'no turn-off time any more')
		await sleep(PAST)
		assert.equal(f.destroyed(), 0, 'never turned off at the old time')
		assert.deepEqual(await f.notes(), [])
	} finally {
		await f.close()
	}
})

test('changing Keep waiting to 3 minutes during the wait turns it off, counting from Shut down', async () => {
	const f = await shutdownFixture({ignore: true, options: {shutdownTimeout: 0}})
	try {
		const pressed = Date.now()
		await f.p('machines.stop')
		await sleep(150)
		assert.equal(f.destroyed(), 0)
		await f.p('machines.updateOptions', {shutdownTimeout: 180})
		const by = (await f.listed()).shutdownBy
		assert.ok(by >= pressed + 400 && by <= pressed + 600, 'the new time counts from the first press')
		assert.ok(await f.until(async () => f.destroyed() === 1), 'turned off at the new time')
	} finally {
		await f.close()
	}
})

test('pressing Shut down again keeps the first turn-off time', async () => {
	const f = await shutdownFixture({ignore: true, grace: 1000})
	try {
		await f.p('machines.stop')
		const first = (await f.listed()).shutdownBy
		await sleep(300)
		await f.p('machines.stop')
		assert.equal((await f.listed()).shutdownBy, first, 'the deadline doesn’t move')
		const forcedBy = Date.now()
		assert.ok(await f.until(async () => f.destroyed() === 1, 3000))
		assert.ok(Date.now() - forcedBy < 1000, 'turned off about when first promised, not a second later')
	} finally {
		await f.close()
	}
})

test('a connector install refuses while Shut down waits, and Shut down refuses while one installs', async () => {
	const f = await shutdownFixture({ignore: true})
	try {
		await f.p('machines.stop')
		await assert.rejects(f.p('machines.installConnector', {username: 'chris'}), /is shutting down/)
		await f.p('machines.cancelShutdown')
		// While the power button is being pressed (before the wait is set up), an install is refused too.
		let pressed
		f.s.shutdownHold = new Promise((r) => (pressed = r))
		const stopping = f.p('machines.stop')
		await sleep(30)
		await assert.rejects(f.p('machines.installConnector', {username: 'chris'}), /is shutting down/)
		pressed()
		await stopping
		await f.p('machines.cancelShutdown')
		let release
		f.s.pingHold = new Promise((r) => (release = r))
		const install = f.p('machines.installConnector', {username: 'chris'})
		await sleep(50)
		// The power button would shut it down part way through the install, so Shut down is refused.
		const shutdowns = f.calls.filter((c) => c.startsWith(`shutdown ${f.dom}`)).length
		await assert.rejects(f.p('machines.stop'), /is installing the connector/)
		assert.equal(f.calls.filter((c) => c.startsWith(`shutdown ${f.dom}`)).length, shutdowns, 'no power button press')
		await sleep(PAST)
		assert.equal(f.destroyed(), 0, 'not cut off while the connector installs')
		release()
		await install.catch(() => {})
	} finally {
		await f.close()
	}
})

test('adding a drive during the wait is a setting: Shut down still finishes the job', async () => {
	const f = await shutdownFixture({ignore: true, grace: 1500})
	try {
		await f.p('machines.stop')
		await f.p('machines.addDisk', {sizeGb: 1})
		assert.ok((await f.tasks()).some((t) => t.type === 'add-disk' && t.status === 'ok'), 'the drive was added')
		assert.ok(await f.until(async () => f.destroyed() === 1, 5000), 'turned off after the grace period')
	} finally {
		await f.close()
	}
})

// MODC restarting during a wait: the wait is kept on the machine, so the next MODC can pick it up.
async function restartDuringWait(f, change = () => {}) {
	await f.p('machines.stop')
	const saved = await readFile(f.stateFile, 'utf8')
	assert.ok(JSON.parse(saved).machines[0].shutdownWait, 'the wait is saved with the machine')
	// The first MODC stops (its wait ends here); the folder is left as it was when it stopped.
	await f.p('machines.cancelShutdown')
	await writeFile(f.stateFile, saved)
	change()
	const next = f.open()
	await next.ready
	return next
}

test('after MODC restarts, a wait for the same boot goes on and turns it off on time', async () => {
	const f = await shutdownFixture({ignore: true, grace: 1200})
	try {
		const pressed = Date.now()
		const next = await restartDuringWait(f)
		const row = (await next.procedures['machines.list'].run()).find((m) => m.id === f.id)
		await f.until(async () => (await next.procedures['machines.list'].run()).find((m) => m.id === f.id)?.shutdownWait === true)
		const again = (await next.procedures['machines.list'].run()).find((m) => m.id === f.id)
		assert.equal(again.state, 'stopping', `waiting again (was ${row?.state})`)
		assert.ok(again.shutdownBy >= pressed + 1200 && again.shutdownBy <= pressed + 1400, 'the time counts from the first press')
		assert.ok(await f.until(async () => f.destroyed() === 1, 4000), 'turned off by the new MODC')
	} finally {
		await f.close()
	}
})

test('after MODC restarts, a machine that started again in the meantime is left on with a note', async () => {
	const f = await shutdownFixture({ignore: true, grace: 600})
	try {
		const next = await restartDuringWait(f, () => (f.s.domid = '9'))
		await sleep(1200)
		assert.equal(f.destroyed(), 0)
		const tasks = (await next.procedures['machines.tasks'].run()).filter((t) => t.machineId === f.id && t.type === 'shutdown-wait').map((t) => t.detail)
		assert.ok(tasks.includes('Shut down wasn’t finished: MODC restarted and it had started again'), tasks.join(' | '))
		assert.ok(!JSON.parse(await readFile(f.stateFile, 'utf8')).machines[0].shutdownWait, 'the saved wait is gone')
	} finally {
		await f.close()
	}
})

test('after the server itself restarts, a machine on a new boot with the same domain id is left on', async () => {
	const f = await shutdownFixture({ignore: true, grace: 600})
	try {
		// libvirt numbers domains from 1 again after the host boots, so the id alone can match a new boot.
		const next = await restartDuringWait(f, () => (f.s.bootId = 'boot-b'))
		await sleep(1200)
		assert.equal(f.destroyed(), 0, 'a freshly booted machine is never turned off')
		const tasks = (await next.procedures['machines.tasks'].run()).filter((t) => t.machineId === f.id && t.type === 'shutdown-wait').map((t) => t.detail)
		assert.ok(tasks.some((t) => t.startsWith('Shut down wasn’t finished: the server restarted')), tasks.join(' | '))
	} finally {
		await f.close()
	}
})

test('after MODC restarts, a paused machine is left alone with a note', async () => {
	const f = await shutdownFixture({ignore: true, grace: 600})
	try {
		const next = await restartDuringWait(f, () => (f.s.state = 'paused'))
		await sleep(1200)
		assert.equal(f.destroyed(), 0)
		const tasks = (await next.procedures['machines.tasks'].run()).filter((t) => t.machineId === f.id && t.type === 'shutdown-wait').map((t) => t.detail)
		assert.ok(tasks.includes('Shut down wasn’t finished: it was paused'), tasks.join(' | '))
	} finally {
		await f.close()
	}
})

test('after MODC restarts, start on boot leaves a machine that was asked to shut down alone', async () => {
	const f = await shutdownFixture({ignore: true, grace: 600, options: {onBoot: true}})
	try {
		await restartDuringWait(f, () => (f.s.state = 'shut off'))
		await sleep(300)
		assert.ok(!f.calls.includes(`start ${f.dom}`), 'not started again')
		assert.equal(f.destroyed(), 0)
	} finally {
		await f.close()
	}
})

const mdnsMask = (cmd) => cmd?.path === 'systemctl' && Array.isArray(cmd.args) && cmd.args[0] === 'mask' && cmd.args.includes('avahi-daemon.service') && cmd.args.includes('avahi-daemon.socket')
	|| (cmd?.path === '/bin/sh' && String(cmd.args?.[1] ?? '').includes('systemctl mask avahi-daemon.service avahi-daemon.socket'))

// serverHostname defaults to lan-box, the published name of the fixture VM.
async function mdnsStartFixture({osId = 'ubuntu-24.04-server-amd64', lanIdentity, agentUp = true, execExit = 0, nixos = false, osInfo, serverHostname = 'lan-box', alreadyRunning = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-mdns-'))
	const dataDir = join(root, 'data')
	const id = 'abcd1234'
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	await mkdir(vm, {recursive: true})
	await writeFile(disk0, 'disk')
	const record = {
		id,
		name: 'Lan box',
		osId,
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 10,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		vmid: 100,
		options: {agent: true},
		tasks: [],
		snapshots: [],
		boot: ['disk0'],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [{id: 'disk0', file: disk0, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}],
		},
		...(lanIdentity === true ? {lanIdentity: true} : {}),
		...(nixos ? {nixos: true} : {}),
	}
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [record]}))
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	let started = alreadyRunning
	const run = async (cmd, args) => {
		if (cmd === 'virsh') {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'start' || a[0] === 'reboot') started = true
			if (a[0] === 'shutdown') started = false
			if (a[0] === 'list') return started ? ` Id   Name   State\n------------------\n -    omarchy-${id}   running\n` : ' Id   Name   State\n------------------\n'
			if (a[0] === 'domuuid') throw new Error(`virsh domuuid: error: failed to get domain 'omarchy-${id}'`)
			return ''
		}
		// Its macvtap is already there, with the VM's MAC.
		if (cmd === 'ip' && args[0] === 'link' && args[1] === 'show') return `9: ${args.at(-1)}@enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n    link/ether 52:54:00:11:22:33 brd ff:ff:ff:ff:ff:ff\n`
		return ''
	}
	const execs = []
	const qemuAgent = () => ({
		ping: async () => {
			if (!agentUp) throw new Error('guest agent is not connected')
		},
		osInfo: async () => osInfo ?? {},
		exec: async (cmd) => {
			execs.push(cmd)
			return {pid: execs.length}
		},
		status: async () => ({exited: true, exitcode: execExit, out: '', err: execExit ? 'Unit avahi-daemon.service not found.' : ''}),
	})
	const machines = createMachines({
		dataDir,
		run,
		kvmDevice,
		qemuAgent,
		serverHostname: () => serverHostname,
		catalogUrl: 'https://example.invalid/catalog.json',
		fetchImpl: async () => new Response('', {status: 503}),
		connectorAgentWaitMs: 250,
		connectorEnrollTimeoutMs: 250,
		statsIntervalMs: 60_000,
		watchIdleMs: 1,
	})
	await machines.ready
	return {
		id,
		execs,
		machines,
		start: () => machines.procedures['machines.start'].run({id}),
		restart: () => machines.procedures['machines.restart'].run({id}),
		cancel: () => machines.procedures['machines.moveCancel'].run({id}),
		untilExec: async (pred, ms = 2000) => {
			const end = Date.now() + ms
			while (Date.now() < end) {
				if (execs.some(pred)) return true
				await new Promise((r) => setTimeout(r, 20))
			}
			return execs.some(pred)
		},
		close: () => rm(root, {recursive: true, force: true}),
	}
}

test('cancelling a move of a switch-off VM masks guest Avahi', async () => {
	const f = await mdnsStartFixture()
	try {
		const back = await f.cancel()
		assert.equal(back.ok, true)
		assert.equal(await f.untilExec(mdnsMask), true, 'move-cancel start must exec systemctl mask avahi-daemon.service avahi-daemon.socket')
	} finally {
		await f.close()
	}
})

test('starting an ordinary VM masks its Avahi', async () => {
	const f = await mdnsStartFixture({serverHostname: 'desk'})
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec(mdnsMask), true, 'start must exec systemctl mask avahi-daemon.service avahi-daemon.socket')
	} finally {
		await f.close()
	}
})

test('start of a Linux VM with LAN identity off masks guest Avahi', async () => {
	const f = await mdnsStartFixture()
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec(mdnsMask), true, 'start must exec systemctl mask avahi-daemon.service avahi-daemon.socket')
	} finally {
		await f.close()
	}
})

test('start of a VM with LAN identity on does not mask guest Avahi', async () => {
	const f = await mdnsStartFixture({lanIdentity: true})
	try {
		assert.equal(await f.start(), true)
		await new Promise((r) => setTimeout(r, 300))
		assert.equal(f.execs.some(mdnsMask), false)
	} finally {
		await f.close()
	}
})

test('start of a Windows VM with no guest agent does not fail', async () => {
	const f = await mdnsStartFixture({osId: 'local:Win11_25H2_English_x64.iso', agentUp: false})
	try {
		assert.equal(await f.start(), true)
	} finally {
		await f.close()
	}
})

test('start of a Windows VM with a guest agent disables mDNS and LLMNR', async () => {
	const f = await mdnsStartFixture({osId: 'local:Win11_25H2_English_x64.iso'})
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec((cmd) => cmd?.path === 'reg.exe' && cmd.args?.includes('EnableMDNS')), true)
		assert.equal(await f.untilExec((cmd) => cmd?.path === 'reg.exe' && cmd.args?.includes('EnableMulticast')), true)
		assert.equal(f.execs.some(mdnsMask), false)
	} finally {
		await f.close()
	}
})

test('start of a Windows ISO whose name has no win still disables guest mDNS', async () => {
	const f = await mdnsStartFixture({
		osId: 'local:/Home/SERVER_EVAL_x64FRE_en-us.iso',
		osInfo: {id: 'mswindows', name: 'Microsoft Windows'},
	})
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec((cmd) => cmd?.path === 'reg.exe' && cmd.args?.includes('EnableMDNS')), true, 'Windows start must run windowsMdnsOffCommands even when osId has no win')
		assert.equal(await f.untilExec((cmd) => cmd?.path === 'reg.exe' && cmd.args?.includes('EnableMulticast')), true)
		assert.equal(f.execs.some(mdnsMask), false)
		assert.equal(f.execs.some((cmd) => cmd?.path === 'systemctl'), false)
	} finally {
		await f.close()
	}
})

test('start of an Alpine VM with LAN identity off stops Avahi with OpenRC', async () => {
	const f = await mdnsStartFixture({osId: 'alpine-3.24.1-amd64'})
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec((cmd) => cmd?.path === 'rc-service' && cmd.args?.[0] === 'avahi-daemon' && cmd.args?.[1] === 'stop'), true)
		assert.equal(f.execs.some(mdnsMask), false)
	} finally {
		await f.close()
	}
})

test('restart of a Linux VM with LAN identity off masks guest Avahi', async () => {
	const f = await mdnsStartFixture()
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec(mdnsMask), true)
		f.execs.length = 0
		assert.equal(await f.restart(), true)
		assert.equal(await f.untilExec(mdnsMask), true, 'restart must exec the Avahi mask again')
	} finally {
		await f.close()
	}
})

test('a missing Avahi unit does not fail VM start', async () => {
	const f = await mdnsStartFixture({execExit: 1})
	try {
		assert.equal(await f.start(), true)
		assert.equal(await f.untilExec(mdnsMask), true)
	} finally {
		await f.close()
	}
})

test('omarchyd ready masks Avahi on a default-off VM that is already running', async () => {
	const f = await mdnsStartFixture({alreadyRunning: true, serverHostname: 'desk'})
	try {
		assert.equal(await f.untilExec(mdnsMask), true, 'ready must exec the Avahi mask for a running default-off VM')
	} finally {
		await f.close()
	}
})

test('omarchyd ready leaves Avahi alone on a LAN-identity VM that is already running', async () => {
	const f = await mdnsStartFixture({alreadyRunning: true, lanIdentity: true})
	try {
		await new Promise((r) => setTimeout(r, 300))
		assert.equal(f.execs.some(mdnsMask), false)
	} finally {
		await f.close()
	}
})

test('omarchyd ready masks Avahi on a joined default-off VM that is already running', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-mdns-joined-'))
	const dataDir = join(root, 'data')
	const id = 'abcd1234'
	const hostId = 'abc123abc123'
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id, name: 'Lan box', osId: 'ubuntu-24.04-server-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10,
			portForwards: [], createdAt: 1, mac: '52:54:00:11:22:33', vmid: 100, hostId,
			options: {agent: true}, tasks: [], snapshots: [], boot: ['disk0'],
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
		}],
	}))
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const execs = []
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice,
		connector: {
			list: async () => [{id: hostId, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name, args) => {
				if (name === 'vm-state') return {[`omarchy-${id}`]: 'running'}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
				if (name === 'vm-ga-ping') return {return: {}}
				if (name === 'vm-ga-exec') {
					execs.push(args)
					return {pid: execs.length}
				}
				if (name === 'vm-ga-status') return {exited: true, exitcode: 0, out: '', err: ''}
				return 'ok'
			},
		},
		serverHostname: () => 'desk',
		catalogUrl: 'https://example.invalid/catalog.json',
		fetchImpl: async () => new Response('', {status: 503}),
		connectorAgentWaitMs: 250,
		connectorEnrollTimeoutMs: 250,
		statsIntervalMs: 60_000,
		watchIdleMs: 1,
	})
	try {
		await machines.ready
		const joinedMask = (args) => /avahi-daemon/.test(JSON.stringify(args ?? {}))
		const end = Date.now() + 2000
		while (Date.now() < end && !execs.some(joinedMask)) await new Promise((r) => setTimeout(r, 20))
		assert.equal(execs.some(joinedMask), true, 'ready must mask Avahi on a running joined default-off VM')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

async function lanCreateFixture({wireless = false, sysfsWireless = false, connector = null, files = null, failDefine = false, isOwner = () => true} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-'))
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	await writeFile(
		catalog,
		JSON.stringify({
			version: 1,
			images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: 'a'.repeat(64), sizeMb: 1, adminGroup: 'sudo'}],
		}),
	)
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	await mkdir(join(dataDir, 'machines', 'images'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2'), 'cloud-image-bytes')
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2.sha256'), `${'a'.repeat(64)}\n`)
	let wirelessNow = wireless
	let sysfsNow = sysfsWireless
	let failDefineNow = failDefine
	const ifaceNow = () => (wirelessNow || sysfsNow ? 'wlan0' : 'enp5s0')
	const helperCalls = []
	const taps = new Map()
	let xml = ''
	let userData = ''
	let libvirt = ''
	let domainName = ''
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'sudo' || (cmd === '/usr/bin/sudo')) {
			helperCalls.push([cmd, ...args])
			if (args.includes('lan-macvtap-add')) {
				const at = args.indexOf('lan-macvtap-add')
				const tap = args[at + 2]
				taps.set(tap, args[at + 4] ?? '')
				return `${tap}\n`
			}
			if (args.includes('lan-macvtap-del')) taps.delete(args[args.indexOf('lan-macvtap-del') + 1])
			return 'ok\n'
		}
		if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) {
			if (sysfsNow) return 'phy80211\n'
			throw new Error('ls: cannot access wireless: No such file or directory')
		}
		if (cmd === 'ip') {
			const iface = ifaceNow()
			if (args[0] === '-o' && args.includes('route')) return `default via 192.168.1.1 dev ${iface}\n`
			if (args[0] === '-j') return JSON.stringify([{ifname: iface, link_type: 'ether', ifindex: 2}])
			if (args[0] === '-d') return wirelessNow ? `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500 wifi\n` : `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500\n`
			if (args[0] === 'link' && args[1] === 'show') {
				const dev = args.includes('dev') ? args[args.indexOf('dev') + 1] : args.at(-1)
				if (String(dev).startsWith('mv-') && !taps.has(dev)) throw new Error(`Device "${dev}" does not exist.`)
				return `2: ${dev}: <BROADCAST,MULTICAST,UP>\n    link/ether ${taps.get(dev) || '52:54:00:00:00:01'} brd ff:ff:ff:ff:ff:ff\n`
			}
			return ''
		}
		if (cmd === 'iw') {
			if (wirelessNow) return `Interface ${ifaceNow()}\n\ttype managed\n`
			throw new Error('iw: not a wireless interface')
		}
		if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts.input}).toString()
		if (cmd === 'xorriso') {
			if (opts.cwd) {
				try {
					userData = await readFile(join(opts.cwd, 'user-data'), 'utf8')
				} catch {}
			}
			await writeFile(args[args.indexOf('-output') + 1], 'iso')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'convert') {
			await writeFile(args.at(-1), 'disk')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'resize') return ''
		if (cmd === 'virsh') {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'define') {
				if (failDefineNow) throw new Error('define failed')
				xml = await readFile(a[1], 'utf8')
				domainName = /<name>([^<]+)<\/name>/.exec(xml)[1]
				if (!libvirt) libvirt = 'shut off'
			}
			if (a[0] === 'start') libvirt = 'running'
			if (a[0] === 'destroy' || a[0] === 'shutdown') libvirt = 'shut off'
			if (a[0] === 'undefine') {
				libvirt = ''
				domainName = ''
			}
			if (a[0] === 'list') return ` Id   Name   State\n------------------\n${domainName ? ` -    ${domainName}   ${libvirt}\n` : ''}`
			if (a[0] === 'domuuid') throw new Error(`virsh domuuid: error: failed to get domain '${a[1]}'`)
			return ''
		}
		return ''
	}
	const machines = createMachines({
		dataDir,
		isOwner,
		catalogUrl: `file://${catalog}`,
		fetchImpl: async () => {
			throw new Error('catalog image should already be on disk')
		},
		run,
		kvmDevice,
		catalogTtlMs: 0,
		...(connector ? {connector} : {}),
		...(files ? {files} : {}),
	})
	await machines.ready
	return {
		root,
		dataDir,
		helperCalls,
		machines,
		xml: () => xml,
		userData: () => userData,
		setWireless: (value) => {
			wirelessNow = value === true
		},
		setFailDefine: (value) => {
			failDefineNow = value === true
		},
		create: (input) => machines.procedures['machines.create'].run({osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', ...input}),
		list: () => machines.procedures['machines.list'].run(),
		uninstall: (id) => machines.procedures['machines.uninstall'].run({id}),
		forceStop: (id) => machines.procedures['machines.forceStop'].run({id}),
		clone: (input) => machines.procedures['machines.clone'].run(input),
		restore: (input) => machines.procedures['machines.restoreBackup'].run(input),
		updateHardware: (input) => machines.procedures['machines.updateHardware'].run(input),
		start: (id) => machines.procedures['machines.start'].run({id}),
		updateCloudInit: (input) => machines.procedures['machines.updateCloudInit'].run(input),
		move: (input) => machines.procedures['machines.move'].run(input),
		record: async (id) => JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines.find((row) => row.id === id),
		close: () => rm(root, {recursive: true, force: true}),
	}
}

test('create with LAN identity on Ethernet stores the switch and uses an ethernet NIC', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan box', lanIdentity: true})
		const listed = await untilMachine(f.machines, id, 'running')
		assert.equal(listed.networkMode, 'bridged')
		assert.equal((await f.record(id)).lanIdentity, true)
		assert.match(f.xml(), /<interface type='ethernet'>/)
		assert.match(f.xml(), new RegExp(`dev='mv-${id}'`))
		assert.doesNotMatch(f.xml(), /backend type='passt'/)
		assert.ok(f.helperCalls.some((call) => call.includes('lan-macvtap-add') && call.includes(`mv-${id}`)), 'define must ask the helper for the macvtap')
		assert.doesNotMatch(f.userData(), /avahi-daemon\.service/)
	} finally {
		await f.close()
	}
})

test('create with the LAN identity switch omitted keeps passt and nat', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Nat box'})
		const listed = await untilMachine(f.machines, id, 'running')
		assert.equal(listed.networkMode, 'nat')
		assert.notEqual((await f.record(id)).lanIdentity, true)
		assert.match(f.xml(), /<backend type='passt'\/>/)
		assert.doesNotMatch(f.xml(), /interface type='ethernet'/)
		assert.equal(f.helperCalls.length, 0)
		assert.match(f.userData(), /avahi-daemon\.service/, 'a default-off guest has its mDNS turned off even when the name is free')
	} finally {
		await f.close()
	}
})

test('create with LAN identity on Wi-Fi is refused', async () => {
	const f = await lanCreateFixture({wireless: true})
	try {
		await assert.rejects(
			f.create({name: 'Wifi box', lanIdentity: true}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A wired connection is needed.',
		)
	} finally {
		await f.close()
	}
})

test('create with LAN identity refuses the server hostname', async () => {
	const f = await lanCreateFixture()
	try {
		await assert.rejects(f.create({name: os.hostname(), lanIdentity: true}))
	} finally {
		await f.close()
	}
})

test('a LAN identity VM whose MAC changed gets its macvtap set to the new MAC', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan mac', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		const adds = () => f.helperCalls.filter((call) => call.includes('lan-macvtap-add'))
		const before = adds().length
		assert.ok(before >= 1)
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		await f.start(id)
		assert.equal(adds().length, before, 'an unchanged MAC reuses the macvtap')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		await f.updateHardware({id, mac: '52:54:00:ab:cd:ef'})
		for (let i = 0; i < 100 && (await f.record(id))?.mac !== '52:54:00:ab:cd:ef'; i++) await new Promise((r) => setTimeout(r, 20))
		assert.equal((await f.record(id))?.mac, '52:54:00:ab:cd:ef')
		await f.start(id)
		assert.equal(adds().length, before + 1)
		assert.equal(adds().at(-1).at(-1), '52:54:00:ab:cd:ef')
	} finally {
		await f.close()
	}
})

test('a member cannot clone a VM that has its own address on the network', async () => {
	let owner = true
	const f = await lanCreateFixture({isOwner: () => owner})
	try {
		const {id} = await f.create({name: 'Lan src', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		owner = false
		await assert.rejects(f.clone({id, name: 'Lan copy'}), (err) => err instanceof RpcError && err.code === 'FORBIDDEN' && /its own address on the network/.test(err.message))
		assert.equal((await f.list()).some((m) => m.name === 'Lan copy'), false)
	} finally {
		await f.close()
	}
})

test('deleting a LAN identity VM removes its macvtap', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan gone', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await f.uninstall(id)
		assert.ok(f.helperCalls.some((call) => call.includes('lan-macvtap-del') && call.includes(`mv-${id}`)), 'delete must ask the helper to remove the macvtap')
	} finally {
		await f.close()
	}
})

const lanServerHost = () => os.hostname().split('.')[0].toLowerCase()

test('cloud-init update refuses the server hostname when LAN identity is on', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan seed', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await assert.rejects(
			f.updateCloudInit({id, hostname: lanServerHost()}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A guest cannot use this server’s name.',
		)
	} finally {
		await f.close()
	}
})

test('clone of a LAN identity VM refuses the server hostname', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan clone', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		await assert.rejects(
			f.clone({id, name: lanServerHost()}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A guest cannot use this server’s name.',
		)
	} finally {
		await f.close()
	}
})

test('clone of a LAN identity VM is refused on Wi-Fi', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Lan wifi clone', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		f.setWireless(true)
		await assert.rejects(
			f.clone({id, name: 'Lan wifi copy'}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A wired connection is needed.',
		)
	} finally {
		await f.close()
	}
})

test('restore of a LAN identity VM refuses the server hostname', async () => {
	const home = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-home-'))
	const backupId = 'lanbak1'
	const f = await lanCreateFixture({
		files: {resolve: async (p) => ({real: String(p).replace('/Home', join(home, 'home')), top: 'Home'})},
	})
	try {
		const dir = join(home, 'home', 'Backups', 'Machines', backupId)
		await mkdir(dir, {recursive: true})
		await writeFile(join(dir, 'disk0.qcow2'), 'disk')
		await writeFile(
			join(dir, 'machine.json'),
			JSON.stringify({
				format: 1,
				machine: {
					id: 'abcd1234',
					name: 'Lan restore',
					osId: 'testos-amd64',
					cores: 1,
					memoryGb: 1,
					diskSizeGb: 10,
					lanIdentity: true,
					mac: '52:54:00:11:22:33',
					layout: {
						firmware: 'bios',
						machineType: 'q35',
						nic: 'virtio',
						video: 'vga',
						disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}],
					},
				},
			}),
		)
		await assert.rejects(
			f.restore({backupId, name: lanServerHost()}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A guest cannot use this server’s name.',
		)
	} finally {
		await f.close()
		await rm(home, {recursive: true, force: true})
	}
})

test('create with LAN identity is refused when only sysfs reports Wi-Fi', async () => {
	const f = await lanCreateFixture({sysfsWireless: true})
	try {
		await assert.rejects(
			f.create({name: 'Sysfs wifi', lanIdentity: true}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A wired connection is needed.',
		)
	} finally {
		await f.close()
	}
})

test('a joined computer without the root helper refuses a LAN identity VM up front', async () => {
	const hostId = 'abc123abc123'
	const calls = []
	const f = await lanCreateFixture({
		connector: {
			list: async () => [{id: hostId, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				calls.push(name)
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, hostname: 'pc', wiredLan: true, lanHelper: false}
				return 'ok'
			},
		},
	})
	try {
		await assert.rejects(
			f.create({name: 'Lan remote', lanIdentity: true, hostId}),
			(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && /run the connector installer again on that computer/.test(err.message),
		)
		assert.ok(!calls.some((c) => c === 'vm-create' || c === 'vm-define'), 'nothing is made there')
	} finally {
		await f.close()
	}
})

test('moving a LAN identity VM off this server removes its macvtap', async () => {
	const hostId = 'abc123abc123'
	const f = await lanCreateFixture({
		connector: {
			list: async () => [{id: hostId, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, hostname: 'pc', wiredLan: true}
				if (name === 'vm-migrate-probe') return {ok: true}
				if (name === 'vm-backup-put' || name === 'vm-backup-import' || name === 'vm-define' || name === 'vm-backup-delete') return 'ok'
				if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
				return 'ok'
			},
		},
	})
	try {
		const {id} = await f.create({name: 'Lan move', lanIdentity: true})
		await untilMachine(f.machines, id, 'running')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		await f.move({id, hostId, mode: 'offline'})
		assert.ok(f.helperCalls.some((call) => call.includes('lan-macvtap-del') && call.includes(`mv-${id}`)), 'move off this server must ask the helper to remove the macvtap')
	} finally {
		await f.close()
	}
})

test('a failed move of a LAN identity VM onto this server removes the leftover macvtap', async () => {
	const hostId = 'abc123abc123'
	const id = 'abcd1234'
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-rollback-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{
				id,
				name: 'Lan back',
				osId: 'debian',
				cores: 1,
				memoryGb: 1,
				diskSizeGb: 8,
				state: 'stopped',
				hostId,
				lanIdentity: true,
				mac: '52:54:00:11:22:33',
				layout: {
					firmware: 'bios',
					machineType: 'q35',
					nic: 'virtio',
					video: 'vga',
					disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}],
				},
				boot: ['disk0'],
			}],
		}),
	)
	const helperCalls = []
	const taps = new Set()
	const blobs = {'disk0.qcow2': Buffer.from('disk-bytes'), 'machine.json': Buffer.from('{"ok":true}')}
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const machines = createMachines({
		dataDir,
		run: async (cmd, args) => {
			if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
				helperCalls.push([cmd, ...args])
				if (args.includes('lan-macvtap-add')) {
					const tap = args[args.indexOf('lan-macvtap-add') + 2]
					taps.add(tap)
					return `${tap}\n`
				}
				if (args.includes('lan-macvtap-del')) taps.delete(args[args.indexOf('lan-macvtap-del') + 1])
				return 'ok\n'
			}
			if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
			if (cmd === 'ip') {
				if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
				if (args[0] === 'link' && args[1] === 'show') {
					const dev = args.includes('dev') ? args[args.indexOf('dev') + 1] : args.at(-1)
					if (String(dev).startsWith('mv-') && !taps.has(dev)) throw new Error(`Device "${dev}" does not exist.`)
					return `2: ${dev}: <BROADCAST,MULTICAST,UP>\n`
				}
				return ''
			}
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args.at(-1), 'disk')
				return ''
			}
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'define') throw new Error('define failed')
				if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
				if (a[0] === 'domuuid') throw new Error(`virsh domuuid: error: failed to get domain '${a[1]}'`)
				return ''
			}
			return ''
		},
		kvmDevice,
		connector: {
			list: async () => [{id: hostId, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_hid, name, callArgs) => {
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40, hostname: 'pc', wiredLan: true}
				if (name === 'vm-state') return {[`omarchy-${id}`]: 'shut off'}
				if (name === 'vm-backup') return 'ok'
				if (name === 'vm-backup-files') return {files: Object.entries(blobs).map(([file, buf]) => ({name: file, size: buf.length}))}
				if (name === 'vm-backup-chunk') {
					const buf = blobs[callArgs.name]
					const slice = buf.subarray(callArgs.offset, callArgs.offset + callArgs.length)
					return {data: slice.toString('base64'), bytes: slice.length}
				}
				if (name === 'vm-backup-delete' || name === 'vm-undefine' || name === 'vm-start') return 'ok'
				if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
				return 'ok'
			},
		},
	})
	await machines.ready
	try {
		await assert.rejects(machines.procedures['machines.move'].run({id, hostId: 'server', mode: 'offline'}), /define failed/)
		assert.ok(helperCalls.some((call) => call.includes('lan-macvtap-del') && call.includes(`mv-${id}`)), 'move rollback on this server must ask the helper to remove the macvtap')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a machine that is off can be given its own address, and go back to the server’s', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Late lan'})
		await untilMachine(f.machines, id, 'running')
		await assert.rejects(f.updateHardware({id, lanIdentity: true}), /Shut down Late lan first/)
		await assert.rejects(f.updateHardware({id, lanIdentity: 'yes'}), /true or false/)
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		await f.updateHardware({id, lanIdentity: true})
		assert.equal((await untilMachine(f.machines, id, 'stopped')).networkMode, 'bridged')
		assert.equal((await f.record(id)).lanIdentity, true)
		assert.match(f.xml(), /<interface type='ethernet'>/)
		assert.ok(f.helperCalls.some((call) => call.includes('lan-macvtap-add') && call.includes(`mv-${id}`)))
		// Saving something else leaves it as it is.
		await f.updateHardware({id, memoryMb: 2048})
		assert.equal((await f.record(id)).lanIdentity, true)
		await f.updateHardware({id, lanIdentity: false})
		assert.equal((await f.record(id)).lanIdentity, undefined)
		assert.match(f.xml(), /<backend type='passt'\/>/)
		assert.ok(f.helperCalls.some((call) => call.includes('lan-macvtap-del') && call.includes(`mv-${id}`)))
	} finally {
		await f.close()
	}
})

test('without a cable, or when it can’t be saved, a machine keeps the address it had', async () => {
	const f = await lanCreateFixture()
	try {
		const {id} = await f.create({name: 'Stays nat'})
		await untilMachine(f.machines, id, 'running')
		await f.forceStop(id)
		await untilMachine(f.machines, id, 'stopped')
		f.setWireless(true)
		await assert.rejects(f.updateHardware({id, lanIdentity: true}), /wired connection/)
		f.setWireless(false)
		f.setFailDefine(true)
		await assert.rejects(f.updateHardware({id, lanIdentity: true}))
		f.setFailDefine(false)
		assert.equal((await untilMachine(f.machines, id, 'stopped')).networkMode, 'nat')
		await f.updateHardware({id, memoryMb: 2048})
		assert.match(f.xml(), /<backend type='passt'\/>/)
	} finally {
		await f.close()
	}
})
