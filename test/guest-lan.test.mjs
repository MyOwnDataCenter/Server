import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createMachines} from '../omarchyd/machines.mjs'
import {chosenAppLanName, createApps, rewriteAppLanCompose} from '../omarchyd/apps.mjs'
import YAML from 'yaml'

const readUi = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

import {defaultRun, dispatchMain, HelperError} from '../helper/helper.mjs'
import {connectorCloudInit} from '../omarchyd/guest-install.mjs'
import {cloudUserData, windowsAnswerFile} from '../omarchyd/machine-media.mjs'
import {
	ethernetLanLink,
	guestHostnameAllowed,
	lanIdentityWanted,
	alpineGuest,
	alpineMdnsOffCommands,
	linuxMdnsOffCommands,
	macvlanName,
	macvtapName,
	mgmtMac,
	vmNicXml,
	windowsMdnsOffCommands,
} from '../omarchyd/guest-lan.mjs'

test('LAN identity is off unless the owner turns it on', () => {
	assert.equal(lanIdentityWanted(true), true)
	assert.equal(lanIdentityWanted(false), false)
	assert.equal(lanIdentityWanted(undefined), false)
	assert.equal(lanIdentityWanted('true'), false)
	assert.equal(lanIdentityWanted(1), false)
})

test('Wi-Fi cannot take a LAN identity', () => {
	assert.deepEqual(ethernetLanLink({iface: 'wlan0', type: 1, wireless: true}), {ok: false, reason: 'A wired connection is needed.'})
	assert.deepEqual(ethernetLanLink({iface: 'enp5s0', type: 1, wireless: false}), {ok: true, iface: 'enp5s0'})
	assert.deepEqual(ethernetLanLink({iface: 'tun0', type: 65534, wireless: false}), {ok: false, reason: 'A wired connection is needed.'})
})

test('a guest may not claim the server hostname', () => {
	assert.equal(guestHostnameAllowed('up-linux', 'quito'), true)
	assert.equal(guestHostnameAllowed('quito', 'quito'), false)
	assert.equal(guestHostnameAllowed('Quito', 'quito'), false)
	assert.equal(guestHostnameAllowed('Quito!', 'quito'), false)
	assert.equal(guestHostnameAllowed('My Box', 'my-box'), false)
})

test('Linux mDNS-off commands disable and mask Avahi and write resolved MulticastDNS=no', () => {
	const commands = linuxMdnsOffCommands()
	assert.deepEqual(commands[0], ['systemctl', 'disable', '--now', 'avahi-daemon.service', 'avahi-daemon.socket'])
	assert.deepEqual(commands[1], ['systemctl', 'mask', 'avahi-daemon.service', 'avahi-daemon.socket'])
	assert.ok(commands.some((argv) => argv.includes('mask') && argv.includes('avahi-daemon.service')))
	assert.ok(commands.some((argv) => argv.join(' ').includes('MulticastDNS=no')))
})

test('Alpine mDNS-off commands stop and disable Avahi with OpenRC', () => {
	assert.equal(alpineGuest('alpine-3.24.1-amd64', ''), true)
	assert.equal(alpineGuest('', 'alpine'), true)
	assert.equal(alpineGuest('debian-12', 'debian'), false)
	assert.equal(alpineGuest('modc-nixos-24.11-amd64', 'nixos'), false)
	assert.deepEqual(alpineMdnsOffCommands(), [
		['rc-service', 'avahi-daemon', 'stop'],
		['rc-update', 'del', 'avahi-daemon'],
	])
})

test('Windows mDNS-off commands disable mDNS and LLMNR and survive reboot', () => {
	const commands = windowsMdnsOffCommands()
	assert.ok(commands.length >= 2)
	for (const command of commands) {
		assert.equal(typeof command.path, 'string')
		assert.ok(Array.isArray(command.args))
		assert.match(command.path, /^[A-Za-z][A-Za-z0-9._+-]*$/)
	}
	const text = commands.map((command) => [command.path, ...command.args].join(' ')).join('\n')
	assert.match(text, /EnableMDNS/)
	assert.match(text, /EnableMulticast/)
	assert.match(text, /REG_DWORD/)
})

test('macvtap and macvlan names stay valid Linux ifnames', () => {
	assert.equal(macvtapName('abcd1234'), 'mv-abcd1234')
	assert.equal(macvlanName('web'), 'mc-web')
	assert.equal(macvlanName('home-assistant'), `mc-${createHash('sha256').update('home-assistant').digest('hex').slice(0, 12)}`)
	assert.equal(macvlanName('Home'), `mc-${createHash('sha256').update('Home').digest('hex').slice(0, 12)}`)
	for (const name of [macvtapName('abcd1234'), macvlanName('web'), macvlanName('home-assistant'), macvlanName('Home')]) {
		assert.match(name, /^[a-z0-9-]{1,15}$/)
	}
})

test('VM NIC XML stays on passt unless LAN identity is on', () => {
	const forwards = "<portForward proto='tcp'><range start='2222' to='22'/></portForward>"
	const order = "<boot order='1'/>"
	const off = vmNicXml({lanIdentity: false, mac: '52:54:00:12:34:56', nic: 'virtio', linkDown: true, forwards, tap: 'mv-abcd1234', order})
	assert.equal(off, `<interface type='user'><backend type='passt'/><mac address='52:54:00:12:34:56'/><model type='virtio'/><link state='down'/>${forwards}${order}</interface>`)
	assert.match(off, /backend type='passt'/)
	assert.doesNotMatch(off, /interface type='ethernet'/)

	const on = vmNicXml({lanIdentity: true, management: true, mac: '52:54:00:12:34:56', nic: 'virtio', linkDown: false, forwards, tap: 'mv-abcd1234', order})
	assert.match(on, /<interface type='ethernet'><target dev='mv-abcd1234' managed='no'\/>/, 'libvirt opens the helper’s macvtap instead of making a tap')
	assert.match(on, /interface type='ethernet'/)
	assert.match(on, /dev='mv-abcd1234'/)
	assert.match(on, /backend type='passt'/, 'own-address guests get a private management link')
	assert.match(on, /<ip address='10\.87\.80\.2' family='ipv4' prefix='24'\/>/)
	assert.match(on, new RegExp(`mac address='${mgmtMac('52:54:00:12:34:56')}'`))
	assert.doesNotMatch(on, /portForward/)
	assert.notEqual(mgmtMac('52:54:00:12:34:56'), '52:54:00:12:34:56')
	assert.match(mgmtMac('52:54:00:12:34:56'), /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/)
	assert.equal(parseInt(mgmtMac('52:54:00:12:34:56').slice(0, 2), 16) & 1, 0)

	const remote = vmNicXml({lanIdentity: true, mac: '52:54:00:12:34:56', nic: 'virtio', tap: 'mv-abcd1234', order})
	assert.equal(remote, `<interface type='ethernet'><target dev='mv-abcd1234' managed='no'/><mac address='52:54:00:12:34:56'/><model type='virtio'/>${order}</interface>`)
	assert.doesNotMatch(remote, /backend type='passt'/)
})

test('first boot turns a default-off guest’s mDNS off even when the name is free', () => {
	const plain = cloudUserData({host: 'box', username: 'chris', hash: '$6$x'})
	for (const command of linuxMdnsOffCommands()) assert.ok(plain.includes(JSON.stringify(command)))
	const wrapped = cloudUserData({host: 'box', username: 'chris', hash: '$6$x', cloudInit: connectorCloudInit({familyId: 'debian'})})
	for (const command of linuxMdnsOffCommands()) assert.ok(wrapped.includes(JSON.stringify(command)))
	assert.match(wrapped, /qemu-guest-agent/)
	const alpine = cloudUserData({host: 'box', username: 'chris', hash: '$6$x', familyId: 'alpine', osId: 'alpine-3.24.1-amd64'})
	assert.match(alpine, /rc-service","avahi-daemon","stop"|rc-service avahi-daemon stop/)
	assert.equal(linuxMdnsOffCommands().some((command) => alpine.includes(JSON.stringify(command))), false)
	const on = cloudUserData({host: 'box', username: 'chris', hash: '$6$x', lanIdentity: true})
	assert.equal(linuxMdnsOffCommands().some((command) => on.includes(JSON.stringify(command))), false)
})

test('the Windows answer file turns mDNS and LLMNR off for a default-off PC even when the name is free', () => {
	const plain = windowsAnswerFile({computerName: 'pc', username: 'chris', password: 'p'})
	assert.match(plain, /EnableMDNS/)
	assert.match(plain, /EnableMulticast/)
	assert.match(plain, /\/d 0/)
	const on = windowsAnswerFile({computerName: 'BOX', username: 'chris', password: 'p', lanIdentity: true})
	assert.doesNotMatch(on, /EnableMDNS|EnableMulticast/)
})

const helperEnv = {SUDO_USER: 'chris', SUDO_UID: '1000', SUDO_GID: '1000'}

// selfNs: the namespace the helper runs in (net:[1] is this server's own). Each test pid has its own, but 4343
// is the owner's shell, in this server's network.
function helperWorld({iface = 'enp5s0', wireless = false, missing = new Set(), access = 'incusbr-1000', selfNs = 'net:[1]', unreadableNs = false, silentDhcp = false, nmcliFail = false, nmRunning = true, nmReloadFail = false, nmConfWriteFail = false, nmProbeFail = false, nmProbeError = 'Error: NetworkManager is not running.'} = {}) {
	const ran = []
	const owned = []
	const files = new Map()
	let currentNs = selfNs
	// What each process the world started was run as (/proc/PID/cmdline).
	const cmdlines = new Map()
	const fs = {
		readFile: async (p) => {
			const cmd = /^\/proc\/(\d+)\/cmdline$/.exec(p)?.[1]
			if (cmd && cmdlines.has(Number(cmd))) return cmdlines.get(Number(cmd))
			if (files.has(p)) return files.get(p)
			if (p === '/etc/passwd') return 'chris:x:1000:1000::/home/chris:/bin/bash\n'
			if (p === '/proc/4242/status') return 'Name:\tapp\nUid:\t1000\t1000\t1000\t1000\n'
			if (p === '/proc/4343/status') return 'Name:\tbash\nUid:\t1000\t1000\t1000\t1000\n'
			if (p === '/proc/7/status') return 'Name:\tother\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/8/status') return 'Name:\trootapp\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/8/cgroup') return '0::/system.slice/docker-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.scope\n'
			if (p === '/proc/9/status') return 'Name:\tdockerd\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/9/cgroup') return '0::/system.slice/docker.service\n'
			if (p === '/proc/10/status') return 'Name:\totherroot\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/10/cgroup') return '0::/system.slice/docker-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.scope\n'
			if (p === '/proc/11/status') return 'Name:\tshared\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/11/cgroup') return '0::/system.slice/docker-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.scope\n'
			if (p === '/proc/12/status') return 'Name:\touthome\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/12/cgroup') return '0::/system.slice/docker-dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd.scope\n'
			if (p === '/proc/13/status') return 'Name:\tforeign\nUid:\t0\t0\t0\t0\n'
			if (p === '/proc/13/cgroup') return '0::/system.slice/docker-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.scope\n'
			if (p === '/sys/class/net/mc-web/address') return '00:11:22:33:44:66\n'
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		readdir: async (p) => {
			if (wireless && p === `/sys/class/net/${iface}/wireless`) return ['phy80211']
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		realpath: async (p) => p,
		readlink: async (p) => {
			if (unreadableNs) throw Object.assign(new Error('EACCES'), {code: 'EACCES'})
			if (p === '/proc/1/ns/net') return 'net:[1]'
			if (p === '/proc/self/ns/net') return currentNs
			const pid = /^\/proc\/(\d+)\/ns\/net$/.exec(p)?.[1]
			if (pid === '4343') return 'net:[1]'
			if (pid) return `net:[${pid}00]`
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		stat: async (p) => {
			if (p === '/var/lib/omarchy-server/omarchyd/apps/installed/web') return {uid: 1000}
			if (p === '/var/lib/other/apps/installed/web') return {uid: 1001}
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		chown: async (p, uid, gid) => void owned.push([p, uid, gid]),
		chmod: async () => {},
		mkdir: async () => {},
		writeFile: async (p, data) => {
			if (nmConfWriteFail && p === '/etc/NetworkManager/conf.d/omarchy-lan-macvlan.conf') {
				throw Object.assign(new Error('EACCES'), {code: 'EACCES'})
			}
			files.set(p, String(data))
		},
		unlink: async (p) => {
			if (!files.has(p)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			files.delete(p)
		},
	}
	const run = async (cmd, args = []) => {
		ran.push([cmd, ...args])
		if (cmd === 'ip' && args[0] === '-o' && args[1] === 'route' && args.includes('default')) {
			return `default via 192.168.1.1 dev ${iface} proto dhcp src 192.168.1.20 metric 100\n`
		}
		if (cmd === 'ip' && args.includes('-j') && args.includes('link')) {
			const name = args.at(-1) === 'dev' ? args.at(-2) : args.at(-1)
			if (missing.has(name) && name !== iface) throw new Error(`Device "${name}" does not exist.`)
			const ifindex = name === iface ? 2 : 12
			return JSON.stringify([{ifindex, ifname: name, link_type: 'ether', address: '00:11:22:33:44:66'}])
		}
		if (cmd === 'ip' && args[0] === 'link' && args[1] === 'add') {
			missing.delete(args[args.indexOf('name') + 1])
			return ''
		}
		if (cmd === 'ip' && args[0] === '-d' && args.includes('link')) {
			const name = args.at(-1)
			return wireless
				? `${name}: <BROADCAST,MULTICAST,UP> mtu 1500\n    wifi\n`
				: `${name}: <BROADCAST,MULTICAST,UP> mtu 1500\n    link/ether 00:11:22:33:44:55\n`
		}
		if (cmd === 'iw') {
			if (wireless) return `Interface ${iface}\n\ttype managed\n`
			throw new Error('not a wireless device')
		}
		if (cmd === 'ip' && (args[0] === 'link' && (args[1] === 'delete' || args[1] === 'del'))) {
			const name = args.at(-1)
			if (missing.has(name)) throw new Error(`Cannot find device "${name}"`)
			missing.add(name)
			return ''
		}
		if (cmd === 'ip' && args[0] === 'link' && args[1] === 'show') {
			const name = args.at(-1)
			if (missing.has(name)) throw new Error(`Device "${name}" does not exist.`)
			return `${name}\n`
		}
		if (cmd === 'nmcli' && args[0] === '-t' && args[1] === '-f' && args[2] === 'RUNNING' && args[3] === 'general') {
			if (nmProbeFail) throw new Error(nmProbeError)
			return nmRunning ? 'running\n' : 'not running\n'
		}
		if (cmd === 'nmcli' && args[0] === 'general' && args[1] === 'reload') {
			if (nmReloadFail) throw new Error('Error: NetworkManager reload failed.')
			return ''
		}
		if (cmd === 'nmcli' && args[0] === 'device' && args[1] === 'set' && args.includes('managed') && args.includes('no')) {
			if (nmcliFail) throw new Error('Error: Device managed set failed.')
			return ''
		}
		if (cmd === 'incus' && args[0] === 'network' && args[1] === 'show') {
			const name = args[2]
			if (missing.has(name)) throw new Error(`Network not found`)
			return `name: ${name}\n`
		}
		if (cmd === 'incus' && args[0] === 'project' && args[1] === 'get' && args[3] === 'restricted.networks.access') {
			return `${access}\n`
		}
		if (cmd === 'incus' && args[0] === 'project' && args[1] === 'get' && args[3] === 'restricted') {
			return 'true\n'
		}
		if (cmd === 'nsenter' && args.includes('show')) {
			const name = args.at(-1)
			if (missing.has(name)) throw new Error(`Device "${name}" does not exist.`)
			return `${name}\n`
		}
		if (cmd === 'nsenter' && args.includes('lan-macvlan-dhcp')) {
			const pid = args[args.indexOf('-t') + 1]
			const dev = args.at(-1)
			const prev = currentNs
			currentNs = `net:[${pid}00]`
			try {
				await dispatchMain('lan-macvlan-dhcp', [dev], {env: helperEnv, uid: 0, fs, run, openSocket, schedule, spawn, kill})
			} finally {
				currentNs = prev
			}
			return ''
		}
		if (cmd === 'runuser' && args.includes('inspect')) {
			const id = String(args.at(-1) || '')
			if (id === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') return '8 omarchy-web /home/chris/.local/share/omarchy-server/omarchyd/apps/installed/web\n'
			if (id === 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc') return '11 other-stack /home/other/app\n'
			if (id === 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd') return '12 omarchy-web /var/lib/omarchy-server/omarchyd/apps/installed/web\n'
			if (id === 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') return '13 omarchy-web /var/lib/other/apps/installed/web\n'
			throw new Error('No such container')
		}
		return ''
	}
	const spawned = []
	const dhcp = {device: '', sent: [], scheduled: []}
	const openSocket = (iface) => {
		dhcp.device = iface
		const handlers = {message: []}
		return {
			bind(_port, _addr, cb) { cb?.() },
			bindToDevice(name) { dhcp.device = name },
			setBroadcast() {},
			on(event, fn) { if (event === 'message') handlers.message.push(fn) },
			send(buf, _port, _addr) {
				dhcp.sent.push(Buffer.from(buf))
				if (silentDhcp) return
				const xid = buf.readUInt32BE(4)
				const reply = dhcpReply(xid, dhcp.sent.length === 1 ? 2 : 5)
				for (const fn of handlers.message) fn(reply)
			},
			close() {},
		}
	}
	const schedule = (fn, ms) => {
		dhcp.scheduled.push({fn, ms})
		return dhcp.scheduled.length
	}
	const pids = []
	const killed = []
	let nextPid = 9000
	const spawn = (cmd, args) => {
		spawned.push([cmd, ...args])
		const pid = ++nextPid
		pids.push(pid)
		cmdlines.set(pid, [cmd, ...args].join('\0'))
		return {pid, unref() {}}
	}
	const kill = (pid) => void killed.push(pid)
	const call = (verb, args) => dispatchMain(verb, args, {env: helperEnv, uid: 0, fs, run, openSocket, schedule, spawn, kill})
	return {ran, owned, call, dhcp, spawned, pids, killed, cmdlines, files, fs}
}

function dhcpReply(xid, type) {
	const buf = Buffer.alloc(300)
	buf[0] = 2
	buf[1] = 1
	buf[2] = 6
	buf.writeUInt32BE(xid >>> 0, 4)
	buf[16] = 192
	buf[17] = 168
	buf[18] = 1
	buf[19] = 40
	buf.writeUInt32BE(0x63825363, 236)
	let i = 240
	buf[i++] = 53
	buf[i++] = 1
	buf[i++] = type
	buf[i++] = 1
	buf[i++] = 4
	buf[i++] = 255
	buf[i++] = 255
	buf[i++] = 255
	buf[i++] = 0
	buf[i++] = 3
	buf[i++] = 4
	buf[i++] = 192
	buf[i++] = 168
	buf[i++] = 1
	buf[i++] = 1
	buf[i++] = 51
	buf[i++] = 4
	buf.writeUInt32BE(120, i)
	i += 4
	buf[i++] = 54
	buf[i++] = 4
	buf[i++] = 192
	buf[i++] = 168
	buf[i++] = 1
	buf[i++] = 1
	buf[i++] = 255
	return buf.subarray(0, i)
}

test('lan-macvtap-add creates a bridge macvtap on the Ethernet LAN NIC and prints the tap name', async () => {
	const {ran, owned, call} = helperWorld({missing: new Set(['mv-abcd1234'])})
	const printed = await call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234', 'chris'])
	assert.ok(ran.some((argv) => argv.join(' ') === 'ip link add link enp5s0 name mv-abcd1234 type macvtap mode bridge'))
	assert.deepEqual(owned, [['/dev/tap12', 1000, 1000]])
	assert.equal(printed, 'mv-abcd1234')
})

test('lan-macvtap-add gives the macvtap the VM’s own MAC, also when it already exists', async () => {
	const made = helperWorld({missing: new Set(['mv-abcd1234'])})
	await made.call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234', 'chris', '52:54:00:12:34:56'])
	assert.ok(made.ran.some((argv) => argv.join(' ') === 'ip link add link enp5s0 name mv-abcd1234 address 52:54:00:12:34:56 type macvtap mode bridge'))
	const there = helperWorld()
	await there.call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234', 'chris', '52:54:00:12:34:56'])
	assert.ok(there.ran.some((argv) => argv.join(' ') === 'ip link set dev mv-abcd1234 address 52:54:00:12:34:56'))
	assert.equal(there.ran.some((argv) => argv.includes('add') && argv.includes('macvtap')), false)
	assert.deepEqual(there.owned, [['/dev/tap12', 1000, 1000]], 'an existing one is handed to the user too')
	for (const bad of ['01:00:5e:00:00:01', 'zz:54:00:12:34:56', '52:54:00:12:34', "52:54:00:12:34:56'"]) {
		await assert.rejects(helperWorld({missing: new Set(['mv-abcd1234'])}).call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234', 'chris', bad]), /Unknown address/, bad)
	}
})

test('lan-macvtap-add removes a macvtap it made when a later step fails', async () => {
	const w = helperWorld({missing: new Set(['mv-abcd1234'])})
	w.fs.chown = async () => {
		throw new Error('EPERM')
	}
	await assert.rejects(w.call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234', 'chris']), /EPERM/)
	assert.ok(w.ran.some((argv) => argv[0] === 'ip' && argv[1] === 'link' && (argv[2] === 'delete' || argv[2] === 'del') && argv.includes('mv-abcd1234')))
})

test('lan-macvtap-del deletes the same macvtap name', async () => {
	const {ran, call} = helperWorld()
	assert.equal(await call('lan-macvtap-del', ['mv-abcd1234']), 'ok')
	assert.ok(ran.some((argv) => argv[0] === 'ip' && argv.includes('delete') && argv.includes('mv-abcd1234')))
})

test('helper rejects a device name eth0', async () => {
	const {call} = helperWorld()
	await assert.rejects(call('lan-macvtap-add', ['enp5s0', 'eth0', 'chris']), /Unknown name/)
	await assert.rejects(call('lan-macvtap-del', ['eth0']), /Unknown name/)
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'eth0']), /Unknown name/)
	await assert.rejects(call('lan-macvlan-del', ['eth0']), /Unknown name/)
})

test('helper rejects device names longer than 15 characters', async () => {
	const {call} = helperWorld()
	await assert.rejects(call('lan-macvtap-add', ['enp5s0', 'mv-abcd1234xxxxx', 'chris']), /Unknown name/)
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-home-assistant']), /Unknown name/)
})

test('helper rejects an iface that is not the current Ethernet LAN NIC', async () => {
	const {call} = helperWorld()
	await assert.rejects(call('lan-macvtap-add', ['eth0', 'mv-abcd1234', 'chris']), /Unknown name/)
	await assert.rejects(call('lan-macvlan-add', ['wlan0', 'mc-web']), /Unknown name/)
})

test('helper refuses LAN identity verbs when the current LAN is Wi-Fi', async () => {
	const {call} = helperWorld({iface: 'wlan0', wireless: true})
	await assert.rejects(call('lan-macvtap-add', ['wlan0', 'mv-abcd1234', 'chris']), /wired connection is needed/)
	await assert.rejects(call('lan-macvlan-add', ['wlan0', 'mc-web']), /wired connection is needed/)
})

test('lan-macvlan-add creates a macvlan on the Ethernet LAN NIC', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web'])})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	assert.ok(ran.some((argv) => argv[0] === 'ip' && argv.includes('add') && argv.includes('mc-web') && argv.includes('macvlan')))
})

test('lan-macvlan-add is idempotent when the host already has the device', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web'])})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	assert.equal(ran.filter((argv) => argv[0] === 'ip' && argv.includes('add') && argv.includes('mc-web')).length, 1)
	ran.length = 0
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	assert.equal(ran.some((argv) => argv[0] === 'ip' && argv.includes('add') && argv.includes('mc-web')), false)
})

test('lan-macvlan-add keeps NetworkManager from owning mc-web', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web'])})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	assert.ok(ran.some((argv) => argv[0] === 'nmcli' && argv.includes('mc-web') && argv.includes('managed') && argv.includes('no')), 'NetworkManager must not own mc-web')
})

test('lan-macvlan-add has udev keep NetworkManager off mc-* before the device is created, adding to the host’s own rules', async () => {
	const {ran, call, files} = helperWorld({missing: new Set(['mc-web'])})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	const rule = files.get('/etc/udev/rules.d/80-omarchy-lan-macvlan.rules')
	assert.match(String(rule), /KERNEL=="mc-\*", ENV\{NM_UNMANAGED\}="1"/)
	const conf = files.get('/etc/NetworkManager/conf.d/omarchy-lan-macvlan.conf')
	assert.equal(String(conf), '[device-omarchy-lan-macvlan]\nmatch-device=interface-name:mc-*\nmanaged=0\n')
	assert.equal(String(conf).includes('unmanaged-devices='), false)
	const addAt = ran.findIndex((argv) => argv[0] === 'ip' && argv.includes('add') && argv.includes('mc-web') && argv.includes('macvlan'))
	const reloadAt = ran.findIndex((argv) => argv[0] === 'udevadm' && argv.includes('--reload'))
	const nmReloadAt = ran.findIndex((argv) => argv[0] === 'nmcli' && argv[1] === 'general' && argv[2] === 'reload')
	assert.ok(addAt >= 0 && reloadAt >= 0 && reloadAt < addAt)
	assert.ok(nmReloadAt >= 0 && nmReloadAt < addAt)
})

test('lan-macvlan-add fails when NetworkManager cannot be kept off mc-web', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmcliFail: true, nmRunning: true})
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-web']), /NetworkManager could not be kept off/)
})

test('lan-macvlan-add fails when NetworkManager cannot reload the mc-* rule', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmReloadFail: true, nmRunning: true})
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-web']), /NetworkManager could not be kept off/)
})

test('lan-macvlan-add fails when NetworkManager cannot write the mc-* rule', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmConfWriteFail: true, nmRunning: true})
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-web']), /NetworkManager could not be kept off/)
})

test('lan-macvlan-add still works when nmcli is there but NetworkManager is not running', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmcliFail: true, nmRunning: false})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
})

test('lan-macvlan-add still works when nmcli reports that NetworkManager is not running', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmProbeFail: true})
	assert.equal(await call('lan-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
})

test('lan-macvlan-add fails when nmcli cannot say whether NetworkManager is running', async () => {
	const {call} = helperWorld({missing: new Set(['mc-web']), nmProbeFail: true, nmProbeError: 'Error: nmcli exploded'})
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-web']), /NetworkManager could not be kept off/)
})

test('lan-macvlan-attach deletes a newly created mc-web when NetworkManager cannot be kept off', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web']), nmcliFail: true, nmRunning: true})
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '4242']), /NetworkManager could not be kept off/)
	assert.equal(ran.some((argv) => argv[0] === 'ip' && argv.includes('delete') && argv.includes('mc-web')), true)
})

test('lan-macvlan-add deletes a newly created mc-web when NetworkManager cannot be kept off', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web']), nmcliFail: true, nmRunning: true})
	await assert.rejects(call('lan-macvlan-add', ['enp5s0', 'mc-web']), /NetworkManager could not be kept off/)
	assert.equal(ran.some((argv) => argv[0] === 'ip' && argv.includes('delete') && argv.includes('mc-web')), true)
})

function helperCliFailure(error) {
	if (error instanceof HelperError) return error.message
	return `The helper failed\n${error?.stack ?? error}`
}

test('a DHCP timeout from lan-macvlan-attach fails with The LAN address did not arrive', {timeout: 15_000}, async () => {
	const {call} = helperWorld({silentDhcp: true})
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '4242']), (error) => {
		const surfaced = helperCliFailure(error)
		assert.match(surfaced, /The LAN address did not arrive/)
		assert.doesNotMatch(surfaced, /listOnTimeout/)
		return true
	})
})

test('lan-macvlan-dhcp binds to the macvlan, takes a lease, and renews it', async () => {
	const {ran, call, dhcp, spawned} = helperWorld({selfNs: 'net:[424200]'})
	assert.equal(await call('lan-macvlan-dhcp', ['mc-web']), '192.168.1.40')
	assert.equal(dhcp.device, 'mc-web')
	assert.ok(dhcp.sent.length >= 2, 'DHCP must discover and request on the macvlan')
	assert.ok(ran.some((argv) => argv[0] === 'ip' && argv.includes('addr') && argv.includes('192.168.1.40/24') && argv.includes('mc-web')))
	assert.ok(dhcp.scheduled.some((row) => row.ms === 60_000) || spawned.some((argv) => argv.includes('lan-macvlan-renew') && argv.includes('mc-web')), 'the lease must be renewed')
})

test('lan-macvlan-attach moves the macvlan into the container and asks it to DHCP', async () => {
	const {ran, call} = helperWorld()
	assert.equal(await call('lan-macvlan-attach', ['mc-web', '4242']), 'ok')
	assert.ok(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 4242'))
	assert.ok(ran.some((argv) => argv[0] === 'nsenter' && argv.includes('4242') && argv.includes('mc-web') && argv.includes('lan-macvlan-dhcp')))
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '7']), /Unknown name|container/)
	await assert.rejects(call('lan-macvlan-attach', ['eth0', '4242']), /Unknown name/)
})

test('lan-macvlan-attach accepts a rootful container process', async () => {
	const {ran, call} = helperWorld()
	assert.equal(await call('lan-macvlan-attach', ['mc-web', '8']), 'ok')
	assert.ok(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 8'))
})

test('lan-macvlan-attach refuses a runtime daemon', async () => {
	const {ran, call} = helperWorld()
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '9']), /Unknown container/)
	assert.equal(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 9'), false)
})

test('lan-macvlan-attach refuses another user’s root container', async () => {
	const {ran, call} = helperWorld()
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '10']), /Unknown container/)
	assert.equal(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 10'), false)
})

test('lan-macvlan-attach refuses a shared-engine container this user does not own', async () => {
	const {ran, call} = helperWorld()
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '11']), /Unknown container/)
	assert.equal(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 11'), false)
})

test('lan-macvlan-attach accepts a rootful app stored outside home', async () => {
	const {ran, call} = helperWorld()
	assert.equal(await call('lan-macvlan-attach', ['mc-web', '12']), 'ok')
	assert.ok(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 12'))
})

test('lan-macvlan-attach refuses an outside-home app directory this user does not own', async () => {
	const {ran, call} = helperWorld()
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '13']), /Unknown container/)
	assert.equal(ran.some((argv) => argv.join(' ') === 'ip link set mc-web netns 13'), false)
})

test('LAN identity rewrite drops a leftover lan network from the compose file', () => {
	const baked = 'services:\n  server:\n    image: x\n    hostname: hostlanon\n    networks:\n      - lan\n      - private\nnetworks:\n  lan:\n    driver: macvlan\n  private:\n    driver: bridge\n'
	const out = YAML.parse(rewriteAppLanCompose(baked, {appId: 'hostlanfix', lanIdentity: true}))
	assert.equal(out.networks?.lan, undefined)
	assert.equal(out.networks?.private?.driver, 'bridge')
	assert.deepEqual(out.services.server.networks, ['private'])
})

test('a chosen LAN name is sanitized, and an empty name keeps the generated one', () => {
	assert.equal(chosenAppLanName('home-assistant', 'HA.local', 'quito'), 'ha')
	assert.equal(chosenAppLanName('home-assistant', '', 'quito'), 'home-assistant')
	assert.equal(chosenAppLanName('home-assistant', '  ', 'quito'), 'home-assistant')
})

test('LAN identity rewrite uses the chosen hostname', () => {
	const baked = 'services:\n  web:\n    image: x\n'
	const out = YAML.parse(rewriteAppLanCompose(baked, {appId: 'home-assistant', lanIdentity: true, lanName: 'ha'}))
	assert.equal(out.services.web.hostname, 'ha')
})

test('DHCP renew is stopped on a second lease and when the macvlan is deleted', async () => {
	const world = helperWorld({selfNs: 'net:[424200]'})
	assert.equal(await world.call('lan-macvlan-dhcp', ['mc-web']), '192.168.1.40')
	assert.ok(world.spawned.some((argv) => argv.includes('lan-macvlan-renew') && argv.includes('mc-web')), 'dhcp must start a renewer')
	const first = world.pids[0]
	assert.ok(first, 'the renewer must have a pid')
	assert.equal(await world.call('lan-macvlan-dhcp', ['mc-web']), '192.168.1.40')
	assert.ok(world.killed.includes(first), 'a second dhcp must stop the previous renewer')
	const second = world.pids.at(-1)
	assert.notEqual(second, first)
	assert.equal(await world.call('lan-macvlan-del', ['mc-web']), 'ok')
	assert.ok(world.killed.includes(second), 'delete must stop the renewer')
})

test('creation sheets offer own address on the network and stay off on Wi-Fi', () => {
	for (const file of ['../web/src/containers/CreateContainerSheet.tsx', '../web/src/screens/Store.tsx']) {
		const src = readUi(file)
		assert.match(src, /Own address on the network/, file)
		assert.match(src, /Uses this server’s network\. Cannot change this server’s name\./, file)
		assert.match(src, file.includes('CreateContainerSheet') ? /Gets its own address and name on your network\. The connector uses a private link to this server\./ : /Gets its own address and name on your network\. It can’t reach this server itself\./, file)
		assert.match(src, /A wired connection is needed\./, file)
		assert.match(src, /lanIdentity/, file)
		assert.match(src, /lanIdentity:\s*true/, file)
	}
})

test('app install asks for a LAN name only when own address is on', () => {
	const src = readUi('../web/src/screens/Store.tsx')
	assert.match(src, /Name on your network/)
	assert.match(src, /Other devices can open this name with \.local/)
	assert.match(src, /lanName/)
	assert.match(src, /lanOn \? \{lanIdentity: true/)
	assert.match(src, /\{lanOn && \(/)
	assert.doesNotMatch(src, /lanOn && !lanName/)
	assert.match(src, /system\.getHostname/)
	assert.match(src, /info\?\.hostname/)
	assert.match(src, /-app/)
})

test('bridged machine, container, and app pages show the LAN address and .local name', () => {
	const vm = readUi('../web/src/machines/page/VmMachinePage.tsx')
	assert.match(vm, /networkMode === 'bridged'/)
	assert.match(vm, /\.local/)
	assert.doesNotMatch(vm, /if \(m\.networkMode === 'bridged'\) return null/)
	const container = readUi('../web/src/containers/ContainerDetail.tsx')
	assert.match(container, /\.local/)
	assert.match(container, /lanIdentity|networkMode === 'bridged'/)
	const app = readUi('../web/src/AppSheet.tsx')
	assert.match(app, /\.local/)
	assert.match(app, /lanIdentity/)
})

test('Store does not offer own address on the network for a VM install', () => {
	const src = readUi('../web/src/screens/Store.tsx')
	assert.doesNotMatch(src, /chosen\.kind === 'computer' \? chosen\.id : \(\(machines\.data/)
	assert.match(src, /chosen\?\.kind !== 'guest'|chosen\.kind !== 'guest'|kind === 'guest'/)
	assert.match(src, /Own address on the network/)
})

test('Store reads wiredLan for app install without machines.capabilities', () => {
	const src = readUi('../web/src/screens/Store.tsx')
	assert.match(src, /apps\.hostLan/)
	assert.doesNotMatch(src, /machines\.capabilities/)
	assert.match(src, /lanIdentity:\s*true/)
	assert.match(src, /A wired connection is needed\./)
})

test('a joined computer with VMs off can still report wiredLan for app install', async () => {
	const root = await mkdtemp(join(tmpdir(), 'guest-lan-apps-host-'))
	const hostId = 'abc123abc123'
	const calls = []
	const apps = createApps({
		dataDir: join(root, 'data'),
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		run: async (cmd) => {
			if (cmd === 'podman' || cmd === 'docker-compose' || cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
			throw new Error(`${cmd} not simulated`)
		},
		appHost: async (id) => (id === hostId ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : null),
		callAgent: async (_id, name) => {
			calls.push(name)
			if (name === 'vm-status') throw new Error('This computer doesn’t allow virtual machines')
			if (name === 'lxc-status') throw new Error('This computer doesn’t allow system containers')
			if (name === 'lan-link') return {wiredLan: true}
			throw new Error(`unexpected connector call ${name}`)
		},
	})
	try {
		const hostLan = apps.procedures['apps.hostLan']
		assert.equal(typeof hostLan?.run, 'function', 'apps.hostLan must report wiredLan for app install')
		const status = await hostLan.run({hostId})
		assert.equal(status.wiredLan, true)
		assert.equal(calls.includes('vm-status'), false)
		assert.equal(calls.includes('lxc-status'), false)
		assert.deepEqual(calls, ['lan-link'])
	} finally {
		apps.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a bridged VM on a joined computer reports the LAN IPv4 from inspect', async () => {
	const root = await mkdtemp(join(tmpdir(), 'guest-lan-remote-'))
	const dataDir = join(root, 'data')
	const hostId = 'abc123abc123'
	const id = 'abcd1234'
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id,
			vmid: 2,
			name: 'Lan remote',
			hostId,
			osId: 'testos-amd64',
			cores: 1,
			memoryGb: 1,
			memoryMb: 1024,
			diskSizeGb: 10,
			mac: '52:54:00:11:22:33',
			lanIdentity: true,
			options: {agent: true},
			layout: {
				firmware: 'bios',
				machineType: 'q35',
				nic: 'virtio',
				video: 'vga',
				disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}],
			},
		}],
	}))
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const machines = createMachines({
		dataDir,
		kvmDevice,
		run: async () => '',
		connector: {
			list: async () => [{id: hostId, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_hid, name) => {
				if (name === 'vm-inspect') return {state: 'running', disks: [], guestIps: ['192.168.1.40', '127.0.0.1']}
				if (name === 'vm-state') return {[`omarchy-${id}`]: 'running'}
				return 'ok'
			},
		},
	})
	try {
		await machines.ready
		const details = await machines.procedures['machines.details'].run({id})
		assert.equal(details.networkMode, 'bridged')
		assert.deepEqual(details.guestIps, ['192.168.1.40'])
	} finally {
		await machines.close?.()
		await rm(root, {recursive: true, force: true})
	}
})

test('lan-macvlan-del deletes the macvlan, and a missing device returns ok', async () => {
	const present = helperWorld()
	assert.equal(await present.call('lan-macvlan-del', ['mc-web']), 'ok')
	assert.ok(present.ran.some((argv) => argv[0] === 'ip' && argv.includes('delete') && argv.includes('mc-web')))
	const missing = helperWorld({missing: new Set(['mc-web', 'mv-abcd1234'])})
	assert.equal(await missing.call('lan-macvlan-del', ['mc-web']), 'ok')
	assert.equal(await missing.call('lan-macvtap-del', ['mv-abcd1234']), 'ok')
})

test('lan-incus-macvlan-add creates a managed macvlan network and allows it on the user project', async () => {
	const {ran, call} = helperWorld({missing: new Set(['mc-web'])})
	assert.equal(await call('lan-incus-macvlan-add', ['enp5s0', 'mc-web']), 'ok')
	assert.deepEqual(ran.find((row) => row[0] === 'incus' && row[1] === 'network' && row[2] === 'create'), ['incus', 'network', 'create', 'mc-web', '--type=macvlan', 'parent=enp5s0'])
	assert.equal(ran.some((row) => row[0] === 'ip' && row.includes('macvlan')), false)
	const access = ran.find((row) => row[0] === 'incus' && row[1] === 'project' && row[2] === 'set' && String(row[4] ?? '').startsWith('restricted.networks.access='))
	assert.ok(access, 'helper must add the managed network to restricted.networks.access')
	assert.match(String(access[4]), /incusbr-1000/)
	assert.match(String(access[4]), /mc-web/)
	assert.equal(ran.some((row) => row.some((part) => String(part).includes('restricted.devices.nic'))), false)
})

test('helper loads when node:ffi is unavailable', async () => {
	const helper = new URL('../helper/helper.mjs', import.meta.url).pathname
	const flags = []
	try {
		await defaultRun(process.execPath, ['--no-experimental-ffi', '-e', ''])
		flags.push('--no-experimental-ffi')
	} catch {}
	const out = await defaultRun(process.execPath, [...flags, '--input-type=module', '-e', 'await import(process.argv[1]); process.stdout.write("ok")', helper])
	assert.equal(out, 'ok')
})

test('helper defaultRun closes stdin so a child waiting on EOF finishes', async () => {
	const out = await defaultRun(process.execPath, ['-e', 'const t=setTimeout(()=>{process.stdout.write("open"); process.exit(0)},800); process.stdin.resume(); process.stdin.on("end",()=>{clearTimeout(t); process.stdout.write("eof")})'])
	assert.equal(out, 'eof')
})

test('helper defaultRun keeps SUDO_USER for the dhcp child', async () => {
	const saved = {
		SUDO_USER: process.env.SUDO_USER,
		SUDO_UID: process.env.SUDO_UID,
		SUDO_GID: process.env.SUDO_GID,
	}
	process.env.SUDO_USER = 'chris'
	process.env.SUDO_UID = '1000'
	process.env.SUDO_GID = '1000'
	try {
		const out = await defaultRun(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({user: process.env.SUDO_USER || "", uid: process.env.SUDO_UID || "", gid: process.env.SUDO_GID || ""}))'])
		assert.deepEqual(JSON.parse(out), {user: 'chris', uid: '1000', gid: '1000'})
		await assert.rejects(
			dispatchMain('lan-macvlan-dhcp', ['mc-web'], {env: {}, uid: 0}),
			/Run this through sudo as the owner of this server/,
		)
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
})

test('lan-incus-macvlan-del removes the managed network and the project allowance', async () => {
	const {ran, call} = helperWorld({access: 'incusbr-1000,mc-web'})
	assert.equal(await call('lan-incus-macvlan-del', ['mc-web']), 'ok')
	assert.ok(ran.some((row) => row[0] === 'incus' && row[1] === 'network' && row[2] === 'delete' && row[3] === 'mc-web'))
	const access = ran.find((row) => row[0] === 'incus' && row[1] === 'project' && row[2] === 'set' && String(row[4] ?? '').startsWith('restricted.networks.access='))
	assert.ok(access, 'delete must drop the project network allowance')
	assert.match(String(access[4]), /incusbr-1000/)
	assert.equal(String(access[4]).includes('mc-web'), false)
})

test('the LAN verbs never set an address or route in this server’s own network', async () => {
	// Run directly (not inside a guest), DHCP and renew refuse before touching anything.
	for (const verb of ['lan-macvlan-dhcp', 'lan-macvlan-renew']) {
		const {ran, call} = helperWorld()
		await assert.rejects(call(verb, ['mc-web']), /only runs inside a guest’s network/)
		assert.equal(ran.some((argv) => argv[0] === 'ip' && (argv.includes('addr') || argv.includes('route'))), false, verb)
	}
	// Attach refuses a process in this server's network, such as the owner's own shell, before moving anything.
	const {ran, call} = helperWorld()
	await assert.rejects(call('lan-macvlan-attach', ['mc-web', '4343']), /shares this server’s network/)
	assert.equal(ran.some((argv) => argv.includes('netns') || argv[0] === 'nsenter'), false)
	// When namespaces can't be read, it refuses rather than guess.
	const blind = helperWorld({unreadableNs: true, selfNs: 'net:[424200]'})
	await assert.rejects(blind.call('lan-macvlan-attach', ['mc-web', '4242']), /shares this server’s network/)
	await assert.rejects(blind.call('lan-macvlan-dhcp', ['mc-web']), /only runs inside a guest’s network/)
})

test('stopping a renewer never kills a process that reused its pid', async () => {
	const world = helperWorld({selfNs: 'net:[424200]'})
	await world.call('lan-macvlan-dhcp', ['mc-web'])
	const first = world.pids[0]
	// The renewer ended and an unrelated process got its pid.
	world.cmdlines.set(first, '/usr/sbin/sshd\0-D')
	await world.call('lan-macvlan-del', ['mc-web'])
	assert.equal(world.killed.includes(first), false)
})
