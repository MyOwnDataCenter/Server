import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {access, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {containerFrom, createContainers, importNixosImage, libraryFrom, setupCommand} from '../omarchyd/containers.mjs'
import {macvlanName} from '../omarchyd/guest-lan.mjs'
import {fileUrl, incusSocketPath} from '../omarchyd/incus-files.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const img = (os, release, alias, {arch = 'x86_64', type = 'container', variant = 'default'} = {}) => ({
	type,
	size: 120e6,
	aliases: [{name: alias}, {name: `${alias}/default`}, {name: `${alias}/default/amd64`}],
	properties: {os, release, variant, architecture: arch, description: `${os} ${release}`},
})

test('the library reads images as the image server lists them (architecture x86_64, properties amd64)', () => {
	const real = [
		{
			type: 'container',
			architecture: 'x86_64',
			size: 98765432,
			aliases: [{name: 'debian/12/default/amd64'}, {name: 'debian/bookworm/default/amd64'}, {name: 'debian/12/amd64'}, {name: 'debian/bookworm'}, {name: 'debian/12/default'}, {name: 'debian/12'}],
			properties: {architecture: 'amd64', description: 'Debian bookworm amd64 (20261126_05:24)', os: 'Debian', release: 'bookworm', serial: '20261126_05:24', type: 'squashfs', variant: 'default'},
		},
		{type: 'virtual-machine', architecture: 'x86_64', aliases: [{name: 'debian/12'}], properties: {architecture: 'amd64', os: 'Debian', release: 'bookworm', variant: 'default'}},
		{type: 'container', architecture: 'aarch64', aliases: [{name: 'debian/12/arm64'}], properties: {architecture: 'arm64', os: 'Debian', release: 'bookworm', variant: 'default'}},
	]
	const lib = libraryFrom(real, 'x86_64')
	assert.deepEqual(lib.map((d) => d.os), ['debian'])
	assert.deepEqual(lib[0].releases.map((r) => r.alias), ['debian/12'])
	assert.deepEqual(libraryFrom(real, 'aarch64'), [], 'an arm64 image with only an arch-specific alias is skipped')
	assert.equal(real.filter((i) => i.properties.architecture === 'x86_64').length, 0)
})

test('the library keeps the listed systems for this architecture, newest first, containers only', () => {
	const lib = libraryFrom(
		[
			img('Debian', '12', 'debian/12'),
			img('Debian', '13', 'debian/13'),
			img('Debian', '11', 'debian/11'),
			img('Debian', '12', 'debian/12', {arch: 'aarch64'}),
			img('Debian', '12', 'debian/12/cloud', {variant: 'cloud'}),
			img('Ubuntu', '24.04', 'ubuntu/24.04', {type: 'virtual-machine'}),
			img('Alpine', 'edge', 'alpine/edge'),
			img('Alpine', '3.21', 'alpine/3.21'),
			img('Gentoo', 'current', 'gentoo/current'),
			img('Slackware', '15.0', 'slackware/15.0'),
		],
		'x86_64',
	)
	assert.deepEqual(
		lib.map((d) => d.os),
		['debian', 'alpine', 'gentoo'],
		'Slackware is not offered; the Ubuntu entry was a VM image',
	)
	assert.deepEqual(
		lib[0].releases.map((r) => r.alias),
		['debian/13', 'debian/12', 'debian/11'],
	)
	assert.deepEqual(
		lib[1].releases.map((r) => r.alias),
		['alpine/3.21', 'alpine/edge'],
	)
})

test('a container from incus list: addresses, opened ports, limits and snapshots', () => {
	const c = containerFrom({
		name: 'web',
		type: 'container',
		status: 'Running',
		config: {'image.os': 'Debian', 'image.release': 'bookworm', 'limits.cpu': '2', 'limits.memory': '1024MiB'},
		devices: {'port-tcp-8080': {type: 'proxy', listen: 'tcp:0.0.0.0:8080', connect: 'tcp:127.0.0.1:80'}, other: {type: 'disk'}},
		expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}},
		state: {memory: {usage: 512 * 1024 ** 2}, network: {lo: {addresses: [{family: 'inet', address: '127.0.0.1', scope: 'local'}]}, eth0: {addresses: [{family: 'inet', address: '10.20.30.4', scope: 'global'}, {family: 'inet6', address: 'fe80::1', scope: 'link'}]}}},
		snapshots: [{name: 'web/before', created_at: '2026-11-26T10:00:00Z'}],
	})
	assert.equal(c.status, 'running')
	assert.equal(c.cpus, 2)
	assert.equal(c.memory, '1024MiB')
	assert.equal(c.disk, '8GiB')
	assert.equal(c.memoryUsedGiB, 0.5)
	assert.deepEqual(c.addresses, [{family: 'IPv4', address: '10.20.30.4'}])
	assert.deepEqual(c.ports, [{protocol: 'tcp', hostPort: 8080, containerPort: 80}])
	assert.deepEqual(c.snapshots, [{name: 'before', createdAt: '2026-11-26T10:00:00Z'}])
})

function fakeIncus({list = [], images = [img('Debian', '12', 'debian/12')], fail = null} = {}) {
	const calls = []
	const run = async (args) => {
		calls.push(args)
		if (fail && fail(args)) throw Object.assign(new Error('Command failed'), {stderr: 'Error: Not allowed by project restrictions'})
		if (args[0] === 'list') return JSON.stringify(list)
		if (args[0] === 'image') return JSON.stringify(images)
		if (args[0] === 'query' && args[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}})
		return ''
	}
	return {run, calls}
}

test('create launches the picked system with its limits, and refuses bad names and systems not in the library', async () => {
	const f = fakeIncus()
	const ct = createContainers({run: f.run})
	const p = ct.procedures
	await assert.rejects(p['containers.create'].run({name: 'Bad Name', image: 'debian/12'}), /lowercase/)
	await assert.rejects(p['containers.create'].run({name: 'web', image: 'evil/latest'}), /isn’t in the library/)
	await assert.rejects(p['containers.create'].run({name: 'web', image: 'debian/12; rm -rf /'}), /Pick a system/)
	assert.deepEqual(await p['containers.create'].run({name: 'web', image: 'debian/12', cpus: 1, memoryMiB: 512, diskGiB: 4}), {name: 'web'})
	await new Promise((r) => setTimeout(r, 10))
	assert.deepEqual(
		f.calls.find((a) => a[0] === 'launch'),
		['launch', 'images:debian/12', 'web', '--config', 'limits.cpu=1', '--config', 'limits.memory=512MiB', '--device', 'root,size=4GiB'],
	)
})

test('create installs the connector only when connector is true', async () => {
	const f = statefulIncus()
	const execs = []
	const run = async (args, opts) => {
		if (args[0] === 'exec') {
			execs.push(args)
			return ''
		}
		return f.run(args, opts)
	}
	const ct = createContainers({
		run,
		connectorEnrollTimeoutMs: 200,
		connector: {
			pair: async () => ({token: 't', ca: 'a'.repeat(64), source: 'https://example.test', port: 7780, addresses: [{address: '10.0.0.1'}]}),
			list: async () => [{id: 'agent', containerOf: 'joined', online: true}],
			caCertificate: async () => 'cert',
		},
	})
	const p = ct.procedures
	await p['containers.create'].run({name: 'plain', image: 'debian/12'})
	await p['containers.create'].run({name: 'off', image: 'debian/12', connector: false})
	await new Promise((r) => setTimeout(r, 150))
	assert.equal(execs.some((args) => args.join(' ').includes('--user-enroll-only') || args.join(' ').includes('useradd')), false, 'omitted and connector false do not install')
	await p['containers.create'].run({name: 'joined', image: 'debian/12', connector: true, connectorUsername: 'joseph'})
	const end = Date.now() + 3_000
	while (Date.now() < end && !execs.some((args) => args.join(' ').includes('--user-enroll-only'))) await new Promise((r) => setTimeout(r, 20))
	const joined = execs.filter((args) => args[1] === 'joined').map((args) => args.join(' '))
	assert.equal(joined.some((line) => line.includes('--user-enroll-only')), true)
	assert.equal(joined.some((line) => line.includes('enable-linger') && line.includes('root')), true)
	assert.equal(joined.some((line) => line.includes('joseph')), false)
})

test('remote create installs the connector only when connector is true', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	let launched = null
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([img('Debian', '12', 'debian/12')])
			if (args[0] === 'query') return JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}})
			return ''
		},
		connectorEnrollTimeoutMs: 200,
		connector: {
			list: async () => [{id: hostId, name: 'Garage', online: true, allowed: {containers: true}, on: {containers: true}}, {id: 'bbbbbbbbbbbb', containerOf: 'joined', online: true}],
			pair: async () => ({token: 't', ca: 'a'.repeat(64), source: 'https://example.test', port: 7780, addresses: [{address: '10.0.0.1'}]}),
			caCertificate: async () => 'cert',
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-status') return JSON.stringify({available: true, version: '6'})
				if (name === 'lxc-launch') {
					launched = args.name
					return JSON.stringify({name: args.name})
				}
				if (name === 'lxc-list') {
					if (!launched) return []
					return [{name: launched, type: 'container', status: 'Running', config: {'image.os': 'Debian'}}]
				}
				if (name === 'lxc-guest-exec') return {ok: true}
				throw new Error(`unexpected ${name}`)
			},
		},
	})
	await mod.procedures['containers.create'].run({hostId, name: 'plain', image: 'debian/12', diskGiB: 8})
	assert.equal(calls.some((c) => c.name === 'lxc-guest-exec'), false)
	calls.length = 0
	launched = null
	await mod.procedures['containers.create'].run({hostId, name: 'joined', image: 'debian/12', diskGiB: 8, connector: true, connectorUsername: 'joseph'})
	const end = Date.now() + 3_000
	while (Date.now() < end && !calls.some((c) => c.name === 'lxc-guest-exec' && JSON.stringify(c.args).includes('--user-enroll-only'))) await new Promise((r) => setTimeout(r, 20))
	const guest = calls.filter((c) => c.name === 'lxc-guest-exec')
	assert.equal(guest.length > 0, true)
	assert.equal(guest[0].id, hostId)
	assert.equal(guest[0].args.name, 'joined')
	assert.match(JSON.stringify(guest), /enable-linger/)
	assert.match(JSON.stringify(guest), /"root"/)
	assert.doesNotMatch(JSON.stringify(guest), /joseph/)
})

test('NixOS image import falls back to a tarball when sqfs2tar is missing', async () => {
	const calls = []
	const run = async (args) => {
		calls.push(args)
		if (args[1] === 'import' && String(args[2]).endsWith('.squashfs')) throw Object.assign(new Error('incus exited 1'), {stderr: 'exec: "sqfs2tar": executable file not found in $PATH'})
		return ''
	}
	let converted = ''
	await importNixosImage({
		run,
		squash: '/tmp/rootfs.squashfs',
		meta: '/tmp/metadata.tar.xz',
		alias: 'modc/nixos',
		toTar: async (squash) => {
			converted = squash
			return '/tmp/rootfs.tar'
		},
	})
	assert.equal(converted, '/tmp/rootfs.squashfs')
	assert.deepEqual(calls.at(-1).slice(0, 5), ['image', 'import', '/tmp/metadata.tar.xz', '/tmp/rootfs.tar', '--alias'])
})

test('NixOS image import does not hide a different failure', async () => {
	await assert.rejects(
		() => importNixosImage({
			run: async () => { throw new Error('checksum mismatch') },
			squash: '/tmp/a.squashfs',
			meta: '/tmp/m.tar.xz',
			alias: 'modc/nixos',
			toTar: async () => '/tmp/a.tar',
		}),
		/checksum mismatch/,
	)
})

test('a container that stops as it is created shows why', async () => {
	const cts = new Map()
	const run = async (args) => {
		const [cmd, ...rest] = args
		if (cmd === 'list') return JSON.stringify([...cts.values()])
		if (cmd === 'image' && rest[0] === 'list') return JSON.stringify([img('Debian', '12', 'debian/12')])
		if (cmd === 'query') return JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}})
		if (cmd === 'launch') {
			cts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped', config: {}})
			return ''
		}
		if (cmd === 'console') return 'Fatal glibc error: CPU does not support x86-64-v3\n'
		if (cmd === 'delete') {
			cts.delete(rest[0])
			return ''
		}
		if (cmd === 'exec') return ''
		return ''
	}
	const p = createContainers({run, user: 'owneracct'}).procedures
	await p['containers.create'].run({name: 'db', image: 'debian/12', rootPassword: 'correct horse battery'})
	const end = Date.now() + 2_000
	let row
	while (Date.now() < end) {
		row = (await p['containers.list'].run()).find((c) => c.name === 'db')
		if (row?.error) break
		await new Promise((r) => setTimeout(r, 20))
	}
	assert.match(row?.error ?? '', /x86-64-v3/)
	await p['containers.delete'].run({name: 'db'})
	assert.equal((await p['containers.list'].run()).some((c) => c.name === 'db'), false)
})

test('a container that is still being created shows in the list, and a failed one shows why', async () => {
	let finish
	const f = fakeIncus()
	const run = async (args) => (args[0] === 'launch' ? new Promise((_r, reject) => (finish = () => reject(Object.assign(new Error('x'), {stderr: 'Error: Failed instance creation: no space left'})))) : f.run(args))
	const p = createContainers({run}).procedures
	await p['containers.create'].run({name: 'db', image: 'debian/12'})
	assert.equal((await p['containers.list'].run()).find((c) => c.name === 'db').status, 'creating')
	finish()
	await new Promise((r) => setTimeout(r, 10))
	const failed = (await p['containers.list'].run()).find((c) => c.name === 'db')
	assert.equal(failed.status, 'error')
	assert.match(failed.error, /no space left/)
	await p['containers.delete'].run({name: 'db'})
	assert.equal((await p['containers.list'].run()).length, 0, 'deleting a failed creation just clears it')
})

test('ports: 1024 and up, never this server’s own, never twice; added as an Incus proxy device', async () => {
	const f = fakeIncus({list: [{name: 'a', type: 'container', status: 'Running', devices: {'port-tcp-9000': {type: 'proxy', connect: 'tcp:127.0.0.1:9000'}}}, {name: 'b', type: 'container', status: 'Running'}]})
	const allowed = []
	let features = false
	const run = async (args) => {
		if (args[0] === 'project' && args[1] === 'get') return features ? 'allow\n' : ''
		return f.run(args)
	}
	const p = createContainers({run, reservedPorts: [2021, 7780], allowBackups: async () => { features = true; allowed.push('allow') }}).procedures
	await assert.rejects(p['containers.addPort'].run({name: 'b', hostPort: 80, containerPort: 80}), /1024 or higher/)
	assert.equal(allowed.length, 0, 'a refused port does not call the helper')
	await assert.rejects(p['containers.addPort'].run({name: 'b', hostPort: 7780, containerPort: 80}), /own/)
	await assert.rejects(p['containers.addPort'].run({name: 'b', hostPort: 9000, containerPort: 80}), /a already uses port 9000/)
	await p['containers.addPort'].run({name: 'b', hostPort: 8080, containerPort: 80})
	assert.deepEqual(f.calls.at(-1), ['config', 'device', 'add', 'b', 'port-tcp-8080', 'proxy', 'listen=tcp:0.0.0.0:8080', 'connect=tcp:127.0.0.1:80'])
	await p['containers.removePort'].run({name: 'b', protocol: 'udp', hostPort: 8080})
	assert.deepEqual(f.calls.at(-1), ['config', 'device', 'remove', 'b', 'port-udp-8080'])
})

test('Incus errors come back in plain words, and a slow shutdown offers Force stop', async () => {
	const f = fakeIncus({list: [{name: 'web', type: 'container', status: 'Running'}], fail: (a) => a[0] === 'stop' && a.includes('--timeout')})
	const p = createContainers({run: f.run}).procedures
	await assert.rejects(p['containers.stop'].run({name: 'web'}), /STOP_TIMED_OUT: web didn’t shut down.*Not allowed by project restrictions/)
	await p['containers.forceStop'].run({name: 'web'})
	assert.deepEqual(f.calls.at(-1), ['stop', 'web', '--force'])
})

test('not set up yet: the status says why and gives the one-time setup (sudo is run by the owner, never by MODC)', async () => {
	const missing = createContainers({run: async () => Promise.reject(Object.assign(new Error('spawn incus ENOENT'), {code: 'ENOENT'})), user: 'chris'}).procedures
	const s = await missing['containers.status'].run()
	assert.equal(s.available, false)
	assert.match(s.reason, /isn’t installed/)
	assert.equal(s.setupCommand, 'machines-add-lxc')
	assert.equal(setupCommand(), 'machines-add-lxc')
	const {readFile} = await import('node:fs/promises')
	const script = await readFile(new URL('../bin/machines-add-lxc', import.meta.url), 'utf8')
	assert.match(script, /usermod -aG incus "\$USER_NAME"/)
	assert.doesNotMatch(script, /usermod[^\n]*incus-admin/, 'never the admin group: that is root-equivalent')
	assert.match(script, /systemctl enable incus\.socket incus\.service incus-user\.socket/, 'Incus itself starts at boot, so containers set to start with the server do')
	assert.match(script, /start --no-block/, 'starting never blocks on systemd')
	assert.match(script, /timeout \d+ sudo incus admin waitready/, 'waiting for Incus has a time limit, so the script can’t hang')
	assert.doesNotMatch(script, /incus-startup/, 'Arch’s incus package has no incus-startup.service')
	assert.match(script, /setfacl -m "u:\$USER_NAME:rw" "\$SOCKET"/, 'the account can reach Incus’s per-user socket straight away, without a restart')
	assert.match(script, /incus-user\.socket\.d\/modc-/, 'and again each time the socket is created (a systemd drop-in)')
	const src = await readFile(new URL('../omarchyd/containers.mjs', import.meta.url), 'utf8')
	assert.doesNotMatch(src, /'sg'/, 'never through sg: Arch doesn’t ship it, and it failed as if Incus weren’t installed')
	const denied = createContainers({run: async () => Promise.reject(Object.assign(new Error('x'), {stderr: 'Error: permission denied'}))}).procedures
	assert.match((await denied['containers.status'].run()).reason, /Run the setup/)
	const ok = createContainers({run: fakeIncus().run}).procedures
	assert.deepEqual(await ok['containers.status'].run(), {available: true, version: '6.8', project: 'user-1000'})
})

test('the terminal opens a root shell only in a running container', async () => {
	const f = fakeIncus({list: [{name: 'up', type: 'container', status: 'Running'}, {name: 'down', type: 'container', status: 'Stopped'}]})
	const ct = createContainers({run: f.run})
	assert.deepEqual((await ct.shellFor('up')).command, ['incus', 'exec', 'up', '--env', 'TERM=xterm-256color', '--', 'su', '-l'])
	await assert.rejects(ct.shellFor('down'), /isn’t running/)
	await assert.rejects(ct.shellFor('missing'), /No such container/)
	await assert.rejects(ct.shellFor('../etc'), /lowercase/)
})

test('a container that exists only on another computer is not opened with this server’s incus', async () => {
	const f = fakeIncus({list: []})
	const connector = {
		async list() {
			return [{id: 'a97bfffb5c03', name: 'jules', online: true, allowed: {containers: true}, on: {containers: true}}]
		},
		async call(_id, action) {
			if (action === 'lxc-list') return [{name: 'modc-probe', type: 'container', status: 'Running'}]
			return []
		},
	}
	const ct = createContainers({run: f.run, connector})
	await assert.rejects(ct.shellFor('modc-probe', 'console'), /another computer/)
	assert.equal(f.calls.some((args) => args[0] === 'console' || args[0] === 'exec'), false)
})

test('a computer with containers switched off does not drop connectors that were not listed', async () => {
	const released = []
	const f = fakeIncus({list: [{name: 'web', type: 'container', status: 'Running'}]})
	const connector = {
		async list() {
			return [{id: 'a97bfffb5c03', name: 'jules', online: true, allowed: {containers: false}, on: {containers: false}}]
		},
		async call() {
			return []
		},
		async releaseAbsentContainers(names, hostId) {
			released.push({names: [...names], hostId})
		},
	}
	const ct = createContainers({run: f.run, connector})
	const rows = await ct.procedures['containers.list'].run()
	assert.equal(rows.some((row) => row.name === 'web'), true)
	assert.equal(released.some((row) => row.hostId === 'a97bfffb5c03'), false)
	assert.ok(released.some((row) => row.hostId === 'server' && row.names.includes('web')))
})

test('omarchyd: members can list containers; Incus mutations stay owner-only', async () => {
	const {mkdtemp, readFile, rm, writeFile} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const {openAccounts} = await import('../omarchyd/accounts.mjs')
	const {startOmarchyd} = await import('../omarchyd/server.mjs')
	const {ALLOWED} = await import('../server/app.mjs')
	for (const name of ['containers.status', 'containers.list', 'containers.images', 'containers.create', 'containers.delete', 'containers.addPort', 'containers.installConnector']) assert.ok(ALLOWED[name], name)
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-ct-'))
	const data = join(root, 'd')
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	const d = await startOmarchyd({port: 0, dataDir: data, home: root, containerOptions: {run: fakeIncus({list: [{name: 'web', type: 'container', status: 'Running'}]}).run}})
	try {
		const login = async (userId) => {
			const body = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId, password: 'correct horse', client: {id: 's'}})})).json()
			return `Bearer ${body.result.data.accessToken}`
		}
		const owner = await login('owner')
		const member = await login('member')
		const ownerList = await (await fetch(`${d.url}/trpc/containers.list`, {headers: {authorization: owner}})).json()
		assert.equal(ownerList.result.data[0].name, 'web')
		const memberList = await (await fetch(`${d.url}/trpc/containers.list`, {headers: {authorization: member}})).json()
		assert.equal(memberList.result.data[0].name, 'web')
		const memberStatus = await (await fetch(`${d.url}/trpc/containers.status`, {headers: {authorization: member}})).json()
		assert.equal(memberStatus.result.data.available, true)
		const start = await (await fetch(`${d.url}/trpc/containers.start`, {method: 'POST', headers: {authorization: member, 'content-type': 'application/json'}, body: JSON.stringify({name: 'web'})})).json()
		assert.match(start.error?.json?.message || start.error?.message || JSON.stringify(start), /owner|manage containers/i)
	} finally {
		await d.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a container move from another computer keeps the signed-in account on the transfer', async () => {
	const {mkdtemp, rm} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const {openAccounts} = await import('../omarchyd/accounts.mjs')
	const {startOmarchyd} = await import('../omarchyd/server.mjs')
	const jules = 'a97bfffb5c03'
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-ct-move-'))
	const data = join(root, 'd')
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const d = await startOmarchyd({
		port: 0,
		dataDir: data,
		home: root,
		containerOptions: {
			run: async (args) => {
				if (args[0] === 'list') return '[]'
				if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
				if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
				return ''
			},
			connector: {
				list: async () => [{id: jules, name: 'jules', online: true, allowed: {containers: true}, on: {containers: true}, metrics: {disks: [{mount: '/', total: 100 * 1024 ** 3, used: 10 * 1024 ** 3}], mem: {total: 16 * 1024 ** 3, used: 2 * 1024 ** 3}}}],
				call: async (_id, verb) => {
					if (verb === 'lxc-list') return JSON.stringify([{name: 'debian-1', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}])
					if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-allow-backups') return ''
					throw Object.assign(new Error(`unexpected ${verb}`), {code: 'BAD_GATEWAY'})
				},
			},
		},
	})
	try {
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 's'}})})).json()
		const owner = `Bearer ${login.result.data.accessToken}`
		await fetch(`${d.url}/trpc/resource.buffers.set`, {method: 'POST', headers: {authorization: owner, 'content-type': 'application/json'}, body: JSON.stringify({disk: {fixed: 1}, memory: {fixed: 1}})})
		const moved = await (await fetch(`${d.url}/trpc/containers.move`, {method: 'POST', headers: {authorization: owner, 'content-type': 'application/json'}, body: JSON.stringify({name: 'debian-1', hostId: jules, toHostId: 'server', mode: 'offline'})})).json()
		assert.equal(moved.error, undefined)
		assert.match(moved.result.data.jobId, /^[0-9a-f]{16}$/)
		assert.equal(moved.result.data.hostId, 'server')
		const jobId = moved.result.data.jobId
		let job = null
		const deadline = Date.now() + 3000
		while (Date.now() < deadline) {
			const listed = await (await fetch(`${d.url}/trpc/transfers.list`, {headers: {authorization: owner}})).json()
			job = (listed.result?.data ?? []).find((row) => row.id === jobId) ?? null
			if (job && job.state !== 'running' && job.state !== 'queued') break
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
		assert.equal(job?.state, 'failed')
		assert.doesNotMatch(String(job?.error ?? ''), /can’t keep transfers/)
	} finally {
		await d.close()
		await rm(root, {recursive: true, force: true})
	}
})

function statefulIncus() {
	const calls = []
	const cts = new Map([['web', {name: 'web', type: 'container', status: 'Running', config: {'limits.cpu': '1'}, devices: {}, expanded_devices: {root: {size: '8GiB'}}, state: {cpu: {usage: 0}, network: {eth0: {counters: {bytes_received: 0, bytes_sent: 0}}}}}]])
	const images = []
	const run = async (args, opts = {}) => {
		calls.push({args, input: opts.input === undefined ? undefined : String(opts.input)})
		const [cmd, ...rest] = args
		if (cmd === 'list') return JSON.stringify([...cts.values()])
		if (cmd === 'image' && rest[0] === 'list') return JSON.stringify(rest[1] === 'images:' ? [img('Debian', '12', 'debian/12')] : images)
		if (cmd === 'launch') cts.set(rest[1], {name: rest[1], type: 'container', status: 'Running', config: {}})
		if (cmd === 'copy') cts.set(rest[1], {...cts.get(rest[0]), name: rest[1]})
		if (cmd === 'import') cts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped'})
		if (cmd === 'publish') images.push({type: 'container', aliases: [{name: rest[2]}], properties: {os: 'debian', release: '12'}})
		if (cmd === 'export') {
			const {writeFile} = await import('node:fs/promises')
			await writeFile(rest[1], 'backup')
		}
		if (cmd === 'config' && rest[0] === 'set') for (const kv of rest.slice(2)) cts.get(rest[1]).config[kv.split('=')[0]] = kv.slice(kv.indexOf('=') + 1)
		if (cmd === 'file' && rest[0] === 'pull') {
			const dest = rest.at(-1)
			if (dest && dest !== '-') {
				const {writeFile} = await import('node:fs/promises')
				await writeFile(dest, 'hello')
			}
			return Buffer.from('hello')
		}
		return ''
	}
	return {run, calls, cts}
}
const settle = () => new Promise((r) => setTimeout(r, 20))

test('start with the server, order, protection, notes and tags are Incus settings; protection stops delete', async () => {
	const f = statefulIncus()
	const p = createContainers({run: f.run}).procedures
	await p['containers.setOptions'].run({name: 'web', autostart: true, bootOrder: 10, bootDelay: 5, protected: true, notes: 'Pi-hole for the house', tags: ['dns', 'Home']})
	const c = (await p['containers.list'].run())[0]
	assert.equal(c.autostart, true)
	assert.equal(c.bootOrder, 10)
	assert.equal(c.bootDelay, 5)
	assert.equal(c.protected, true)
	assert.equal(c.notes, 'Pi-hole for the house')
	assert.deepEqual(c.tags, ['dns', 'home'])
	await assert.rejects(p['containers.delete'].run({name: 'web'}), /protected/)
	await assert.rejects(p['containers.setOptions'].run({name: 'web', tags: ['not a tag!']}), /Tags/)
})

test('resources change live, and the disk only grows', async () => {
	const f = statefulIncus()
	const p = createContainers({run: f.run}).procedures
	await p['containers.setResources'].run({name: 'web', cpus: 1, cpuAllowance: 50, cpuPriority: 3, memoryMiB: 512, swap: false, diskGiB: 16})
	assert.deepEqual(f.calls.find((c) => c.args[1] === 'set').args, ['config', 'set', 'web', 'limits.cpu=1', 'limits.cpu.allowance=50%', 'limits.cpu.priority=3', 'limits.memory=512MiB', 'limits.memory.swap=false'])
	assert.deepEqual(f.calls.at(-1).args, ['config', 'device', 'set', 'web', 'root', 'size=16GiB'])
	await assert.rejects(p['containers.setResources'].run({name: 'web', diskGiB: 4}), /grow but not shrink/)
})

test('a root password and SSH key go in on stdin after the container starts, never in the arguments', async () => {
	const f = statefulIncus()
	const p = createContainers({run: f.run}).procedures
	await assert.rejects(p['containers.create'].run({name: 'db', image: 'debian/12', rootPassword: 'short'}), /8 to 128/)
	await assert.rejects(p['containers.create'].run({name: 'db', image: 'debian/12', sshKey: 'not a key'}), /SSH public key/)
	const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq chris@laptop'
	await p['containers.create'].run({name: 'db', image: 'debian/12', rootPassword: 'correct horse battery', sshKey: key, autostart: true})
	await settle()
	const launch = f.calls.find((c) => c.args[0] === 'launch').args
	assert.ok(launch.includes('boot.autostart=true'))
	assert.ok(!f.calls.some((c) => c.args.join(' ').includes('correct horse')), 'the password never appears in a command line')
	assert.equal(f.calls.find((c) => c.args.includes('chpasswd')).input, 'root:correct horse battery\n')
	assert.equal(f.calls.find((c) => c.args.some((a) => a.includes('authorized_keys'))).input, `${key}\n`)
	assert.equal(f.calls.some((c) => c.args.join(' ').includes('useradd')), false, 'no connector was offered, so create does not install one')
})

test('creating a container installs the connector as the container’s root, after the root password is set', async () => {
	const f = statefulIncus()
	const pairCalls = []
	const ct = createContainers({
		run: f.run,
		user: 'owneracct',
		connectorEnrollTimeoutMs: 400,
		connector: {
			pair: async (input) => {
				pairCalls.push(input)
				return {token: 't', ca: 'a'.repeat(64), source: 'https://example.test', port: 7780, addresses: [{address: '10.0.0.1'}]}
			},
			list: async () => {
				const installed = f.calls.some((c) => c.args[0] === 'exec' && c.args.join(' ').includes('--user-enroll-only'))
				return installed ? [{id: 'agent1', name: 'db', online: true, containerOf: 'db'}] : []
			},
			caCertificate: async () => '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
		},
	})
	const created = await ct.procedures['containers.create'].run({name: 'db', image: 'debian/12', rootPassword: 'correct horse battery', connector: true, connectorUsername: 'owneracct'})
	assert.deepEqual(created, {name: 'db'})
	const end = Date.now() + 3_000
	let row = null
	while (Date.now() < end) {
		row = (await ct.procedures['containers.list'].run()).find((c) => c.name === 'db')
		if (row?.error || (row && !row.pending && !row.job && pairCalls.some((p) => p.containerOf === 'db'))) break
		await new Promise((r) => setTimeout(r, 20))
	}
	assert.equal(row?.error ?? null, null)
	assert.equal(row?.pending ?? false, false)
	assert.equal(pairCalls.some((p) => p.containerOf === 'db'), true, 'create installs the connector')
	const execs = f.calls.filter((c) => c.args[0] === 'exec').map((c) => c.args.join(' '))
	const chpasswdAt = execs.findIndex((line) => line.includes('chpasswd'))
	const enrollAt = execs.findIndex((line) => line.includes('--user-enroll-only'))
	assert.ok(chpasswdAt >= 0 && enrollAt > chpasswdAt, 'the root password is in place before the connector')
	assert.equal(execs.some((line) => line.includes('useradd')), false)
	assert.equal(execs.some((line) => line.includes('enable-linger') && line.includes('root')), true)
})

test('clone, save as a template, and create from the template', async () => {
	const f = statefulIncus()
	let features = false
	const run = async (args, opts) => {
		if (args[0] === 'project' && args[1] === 'get') return features ? 'allow\n' : ''
		return f.run(args, opts)
	}
	const p = createContainers({run, allowBackups: async () => { features = true }}).procedures
	await p['containers.clone'].run({name: 'web', as: 'web-2'})
	await settle()
	assert.ok((await p['containers.list'].run()).some((c) => c.name === 'web-2'))
	await assert.rejects(p['containers.clone'].run({name: 'web', as: 'web-2'}), /already/)
	await p['containers.saveTemplate'].run({name: 'web', template: 'base'})
	await settle()
	const publish = f.calls.find((c) => c.args[0] === 'publish').args
	assert.match(publish[1], /^web\/modc-template-\d+$/, 'published from a snapshot, so it can stay running')
	assert.ok(f.calls.some((c) => c.args[0] === 'snapshot' && c.args[1] === 'delete'), 'the temporary snapshot is removed')
	assert.deepEqual((await p['containers.templates'].run()).map((t) => t.name), ['base'])
	await p['containers.create'].run({name: 'web-3', image: 'template:modc/base'})
	await settle()
	assert.equal(f.calls.findLast((c) => c.args[0] === 'launch').args[1], 'modc/base')
	await assert.rejects(p['containers.create'].run({name: 'web-4', image: 'template:modc/nope'}), /template isn’t on this server/)
})

test('first snapshot and port use ask the helper when backups are already allowed', async () => {
	const f = fakeIncus({list: [{name: 'b', type: 'container', status: 'Stopped'}]})
	const allowed = []
	const run = async (args) => {
		if (args[0] === 'project' && args[1] === 'get') {
			if (args[3] === 'restricted.backups') return 'allow\n'
			return '\n'
		}
		return f.run(args)
	}
	const p = createContainers({
		run,
		allowBackups: async () => { allowed.push('allow') },
	}).procedures
	await assert.rejects(p['containers.snapshot'].run({name: 'b', snapshot: 'before'}), /machines-add-lxc/)
	await assert.rejects(p['containers.restoreSnapshot'].run({name: 'b', snapshot: 'before'}), /machines-add-lxc/)
	await assert.rejects(p['containers.addPort'].run({name: 'b', hostPort: 8080, containerPort: 80}), /machines-add-lxc/)
	assert.equal(allowed.length, 3)
})

test('first snapshot fails when the helper returns and snapshots are still not allowed', async () => {
	const f = fakeIncus({list: [{name: 'b', type: 'container', status: 'Stopped'}]})
	const run = async (args) => {
		if (args[0] === 'project' && args[1] === 'get') {
			if (args[3] === 'restricted.backups') return 'allow\n'
			return '\n'
		}
		return f.run(args)
	}
	const p = createContainers({
		run,
		allowBackups: async () => {},
	}).procedures
	await assert.rejects(p['containers.snapshot'].run({name: 'b', snapshot: 'before'}), /machines-add-lxc/)
	assert.equal(f.calls.some((c) => c[0] === 'snapshot' && c[1] === 'create'), false)
})

test('saving a template asks the helper before the temporary snapshot', async () => {
	const f = statefulIncus()
	const order = []
	let features = false
	const run = async (args, opts) => {
		if (args[0] === 'project' && args[1] === 'get') return features ? 'allow\n' : ''
		order.push(args[0] === 'snapshot' && args[1] === 'create' ? 'snapshot create' : args[0])
		return f.run(args, opts)
	}
	const p = createContainers({
		run,
		allowBackups: async () => { features = true; order.push('allow') },
	}).procedures
	await p['containers.saveTemplate'].run({name: 'web', template: 'base'})
	await settle()
	const allowAt = order.indexOf('allow')
	const snapAt = order.indexOf('snapshot create')
	assert.equal(allowAt >= 0 && snapAt > allowAt, true)
})

test('backups: export to the backups folder, list, restore under a new name, delete', async () => {
	const {mkdtemp, rm, readdir} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-backups-'))
	try {
		const f = statefulIncus()
		const p = createContainers({run: f.run, backupsDir: dir, now: () => Date.UTC(2026, 10, 26, 18, 0, 0)}).procedures
		const {file} = await p['containers.backup'].run({name: 'web'})
		assert.equal(file, 'web--20261126T180000Z.tar.gz')
		await settle()
		assert.deepEqual(f.calls.find((c) => c.args[0] === 'export').args, ['export', 'web', join(dir, file), '--instance-only'])
		assert.deepEqual((await p['containers.backups'].run({name: 'web'})).map((b) => [b.file, b.createdAt]), [[file, '2026-11-26T18:00:00Z']])
		await assert.rejects(p['containers.restoreBackup'].run({file}), /already a container named web/)
		await p['containers.restoreBackup'].run({file, as: 'web-old'})
		await settle()
		assert.ok((await p['containers.list'].run()).some((c) => c.name === 'web-old'))
		await assert.rejects(p['containers.restoreBackup'].run({file: '../../etc/passwd'}), /No such backup/)
		await p['containers.deleteBackup'].run({file})
		assert.deepEqual(await readdir(dir), [])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('live graphs: CPU share and network speed between samples', async () => {
	const f = statefulIncus()
	let t = 0
	const ct = createContainers({run: f.run, now: () => t})
	const p = ct.procedures
	await p['containers.stats'].run()
	t = 5000
	const web = f.cts.get('web')
	web.state = {cpu: {usage: 2.5e9}, network: {eth0: {counters: {bytes_received: 512 * 1024 * 5, bytes_sent: 0}}}}
	const s = await p['containers.stats'].run()
	assert.deepEqual(s['c:web'].cpu, [50])
	assert.deepEqual(s['c:web'].rxKBs, [512])
	assert.deepEqual(s['c:web'].txKBs, [0])
	assert.ok(Array.isArray(s['c:web'].t))
	assert.equal(s['c:web'].memPct, undefined)
})

test('an open container samples that computer, including one on another computer', async () => {
	const f = statefulIncus()
	let t = 0
	const local = createContainers({run: f.run, now: () => t})
	const first = await local.procedures['containers.stats'].run({id: 'c:web'})
	assert.ok(first['c:web'])
	t = 5000
	f.cts.get('web').state = {cpu: {usage: 2.5e9}, network: {eth0: {counters: {bytes_received: 512 * 1024 * 5, bytes_sent: 0}}}}
	const sampled = await local.procedures['containers.stats'].run({id: 'c:web'})
	assert.deepEqual(sampled['c:web'].cpu, [50])
	const hosts = []
	const remote = createContainers({
		run: f.run,
		now: () => 0,
		connector: {
			list: async () => [{id: '0123456789ab', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id) => {
				hosts.push(id)
				return '[]'
			},
		},
	})
	await remote.procedures['containers.stats'].run({id: 'c:0123456789ab:web'})
	assert.deepEqual(hosts, ['0123456789ab'])
})

test('incusSocketPath prefers the user socket', () => {
	const exists = (path) => path === '/var/lib/incus/unix.socket' || path === '/var/lib/incus/unix.socket.user'
	assert.equal(incusSocketPath({}, '/home/chris', exists), '/var/lib/incus/unix.socket.user')
	assert.equal(fileUrl('web', '/root', 'user-1000').includes('project=user-1000'), true)
	assert.equal(incusSocketPath({INCUS_SOCKET: '/tmp/custom.incus.socket'}, '/home/chris', (path) => path === '/tmp/custom.incus.socket' || exists(path)), '/tmp/custom.incus.socket')
})

test('files: list a folder, copy a file to the server, and refuse paths that climb out', async () => {
	const {mkdtemp, rm, readFile, mkdir} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const home = await mkdtemp(join(os.tmpdir(), 'ct-files-'))
	try {
		await mkdir(join(home, 'Downloads'))
		const f = statefulIncus()
		const files = {resolve: async (v) => ({real: join(home, v.replace(/^\/Home/, ''))})}
		const asked = []
		const fileRequest = async (_method, urlPath, opts = {}) => {
			asked.push(urlPath)
			const guest = new URL(urlPath, 'http://incus').searchParams.get('path')
			if (guest === '/root') return {status: 200, headers: {'x-incus-type': 'directory'}, body: Buffer.from(JSON.stringify(['etc', 'hello.txt']))}
			if (opts.headersOnly && guest === '/root/etc') return {status: 200, headers: {'x-incus-type': 'directory'}, body: Buffer.alloc(0)}
			if (opts.headersOnly && guest === '/root/hello.txt') return {status: 200, headers: {'x-incus-type': 'file', 'content-length': '12'}, body: Buffer.alloc(0)}
			return {status: 404, headers: {}, body: Buffer.alloc(0)}
		}
		const ct = createContainers({run: f.run, files, fileRequest})
		const p = ct.procedures
		const dir = await p['containers.files'].run({name: 'web', path: '/root'})
		assert.deepEqual(dir.entries, [
			{name: 'etc', type: 'folder', size: null, dir: true},
			{name: 'hello.txt', type: 'file', size: 12, dir: false},
		])
		assert.equal(asked.some((url) => url.includes('path=%2Froot')), true)
		assert.equal(asked.every((url) => url.includes(`project=user-${os.userInfo().uid}`)), true)
		assert.equal(f.calls.some((call) => call.args[0] === 'exec'), false)
		await assert.rejects(p['containers.files'].run({name: 'web', path: '/root/../etc'}), /full path/)
		const res = await ct.copyOutTo({hostId: 'server', name: 'web', path: '/root/hello.txt'}, '/Home/Downloads')
		assert.equal(res.path, '/Home/Downloads/hello.txt')
		assert.equal(await readFile(join(home, 'Downloads/hello.txt'), 'utf8'), 'hello')
		const again = await ct.copyOutTo({hostId: 'server', name: 'web', path: '/root/hello.txt'}, '/Home/Downloads')
		assert.equal(again.path, '/Home/Downloads/hello (copy 1).txt')
		assert.equal(await readFile(join(home, 'Downloads/hello (copy 1).txt'), 'utf8'), 'hello')
	} finally {
		await rm(home, {recursive: true, force: true})
	}
})

test('local files listing opens the socket chosen by incusSocketPath', async () => {
	const {mkdtemp, rm} = await import('node:fs/promises')
	const http = await import('node:http')
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-files-sock-'))
	const socket = join(dir, 'unix.socket.user')
	const asked = []
	const server = http.createServer((req, res) => {
		asked.push(req.url)
		const guest = new URL(req.url, 'http://incus').searchParams.get('path')
		if (guest === '/root') {
			res.writeHead(200, {'x-incus-type': 'directory', 'content-type': 'application/json'})
			res.end(JSON.stringify(['hello.txt']))
			return
		}
		if (guest === '/root/hello.txt') {
			res.writeHead(200, {'x-incus-type': 'file', 'content-length': '12'})
			res.end()
			return
		}
		res.writeHead(404)
		res.end()
	})
	await new Promise((resolve) => server.listen(socket, resolve))
	const prevDir = process.env.INCUS_DIR
	const prevSock = process.env.INCUS_SOCKET
	delete process.env.INCUS_SOCKET
	process.env.INCUS_DIR = dir
	try {
		assert.equal(incusSocketPath(), socket)
		const f = statefulIncus()
		const ct = createContainers({run: f.run})
		const listed = await ct.procedures['containers.files'].run({name: 'web', path: '/root'})
		assert.deepEqual(listed.entries, [{name: 'hello.txt', type: 'file', size: 12, dir: false}])
		assert.equal(asked.some((url) => url.includes('path=%2Froot')), true)
		assert.equal(asked.every((url) => url.includes(`project=user-${os.userInfo().uid}`)), true)
	} finally {
		if (prevSock === undefined) delete process.env.INCUS_SOCKET
		else process.env.INCUS_SOCKET = prevSock
		if (prevDir === undefined) delete process.env.INCUS_DIR
		else process.env.INCUS_DIR = prevDir
		await new Promise((resolve) => server.close(resolve))
		await rm(dir, {recursive: true, force: true})
	}
})

test('Machines → Add offers a computer, a virtual machine, and an LXC container, and the container item opens setup or the library', async () => {
	const {readFile} = await import('node:fs/promises')
	const manager = await readFile(new URL('../web/src/fleet/MachineManager.tsx', import.meta.url), 'utf8')
	const menu = manager.slice(manager.indexOf('role="menu"'), manager.indexOf('{newContainer && <NewContainerSheet'))
	for (const item of ['Add a computer', 'Add a virtual machine', 'Add a container', 'Move a VM or container from Proxmox']) assert.match(menu, new RegExp(`>\\s*${item}\\s*<`), item)
	assert.doesNotMatch(menu, />\s*Create a virtual machine\s*</)
	// The Proxmox item opens the same screen as Settings › Move from Proxmox, in a sheet over Machines.
	assert.match(manager, /setFromProxmox\(true\)/)
	assert.match(manager, /<Sheet open onClose=\{\(\) => setFromProxmox\(false\)\} label="Move from Proxmox" tall>\s*<ProxmoxPage onClose=\{\(\) => setFromProxmox\(false\)\} \/>/)
	const settings = await readFile(new URL('../web/src/screens/ServerSettings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /label="Move from Proxmox"/, 'still in Settings too')
	const ui = await readFile(new URL('../web/src/containers/CreateContainerSheet.tsx', import.meta.url), 'utf8')
	assert.match(ui, /export function NewContainerSheet[\s\S]*<SetUp [\s\S]*<CreateContainer /)
})

test('status asks Incus for /1.0 (incus info has no --format), and clearing the CPU cap unsets it', async () => {
	const f = statefulIncus()
	const p = createContainers({run: f.run}).procedures
	await p['containers.status'].run()
	assert.deepEqual(f.calls[0].args, ['query', '/1.0'])
	await p['containers.setResources'].run({name: 'web', cpuAllowance: null})
	assert.ok(f.calls.some((c) => c.args.join(' ') === 'config unset web limits.cpu.allowance'))
})

test('incus gets a closed stdin unless something is sent: incus launch reads a config from an open stdin and waited forever', async () => {
	const {execIncus} = await import('../omarchyd/containers.mjs')
	const out = await execIncus('sh', ['-c', 'cat; echo done'], {timeout: 3000})
	assert.equal(out.trim(), 'done')
	assert.equal((await execIncus('sh', ['-c', 'cat'], {input: 'secret\n', timeout: 3000})).trim(), 'secret')
	const seen = []
	await execIncus('sh', ['-c', 'printf "Retrieving image: rootfs: 45%% (12MB/s)\\r"; echo ok'], {timeout: 3000, onOutput: (t) => seen.push(t)})
	assert.match(seen.join(''), /45%/)
})

test('a container still being created shows Incus’s progress and is marked pending', async () => {
	let progress
	const f = statefulIncus()
	const run = async (args, opts) => {
		if (args[0] === 'launch') {
			opts.onOutput('Retrieving image: rootfs: 45% (12.3MB/s)\r')
			return new Promise((r) => (progress = r))
		}
		return f.run(args, opts)
	}
	const p = createContainers({run}).procedures
	await p['containers.create'].run({name: 'db', image: 'debian/12'})
	const row = (await p['containers.list'].run()).find((c) => c.name === 'db')
	assert.equal(row.pending, true)
	assert.equal(row.status, 'creating')
	assert.equal(row.progress, 'Downloading 45%')
	progress()
})

test('a new container Incus already lists stays “creating” until launch finishes, so Start can’t race it', async () => {
	let done
	const f = statefulIncus()
	const run = async (args, opts) => {
		if (args[0] === 'launch') {
			f.cts.set('fresh', {name: 'fresh', type: 'container', status: 'Stopped', config: {'image.os': 'Ubuntu'}})
			return new Promise((r) => (done = r))
		}
		return f.run(args, opts)
	}
	const p = createContainers({run}).procedures
	await p['containers.create'].run({name: 'fresh', image: 'debian/12'})
	await new Promise((r) => setTimeout(r, 10))
	const row = (await p['containers.list'].run()).find((c) => c.name === 'fresh')
	assert.equal(row.job, 'creating')
	done()
	await new Promise((r) => setTimeout(r, 10))
	assert.equal((await p['containers.list'].run()).find((c) => c.name === 'fresh').job, null)
})

test('Console opens the container’s own console; Root shell opens a shell; a root password goes in on stdin', async () => {
	const f = statefulIncus()
	const ct = createContainers({run: f.run})
	assert.deepEqual((await ct.shellFor('web', 'console')).command, ['incus', 'console', 'web'])
	assert.deepEqual((await ct.shellFor('web')).command, ['incus', 'exec', 'web', '--env', 'TERM=xterm-256color', '--', 'su', '-l'])
	await assert.rejects(ct.procedures['containers.setRootPassword'].run({name: 'web', password: 'short'}), /8 to 128/)
	await ct.procedures['containers.setRootPassword'].run({name: 'web', password: 'correct horse'})
	const call = f.calls.find((c) => c.args.includes('chpasswd'))
	assert.equal(call.input, 'root:correct horse\n')
	assert.ok(!f.calls.some((c) => c.args.join(' ').includes('correct horse')))
})

test('Show every system lists Incus’s whole library; creating accepts any of them', async () => {
	const {libraryFrom} = await import('../omarchyd/containers.mjs')
	const imgs = [img('Debian', '12', 'debian/12'), img('Kali', 'current', 'kali/current'), img('Slackware', '15.0', 'slackware/15.0')]
	assert.deepEqual(libraryFrom(imgs, 'x86_64').map((d) => d.os), ['debian'])
	assert.deepEqual(libraryFrom(imgs, 'x86_64', {all: true}).map((d) => d.os), ['debian', 'kali', 'slackware'])
})

test('template files: an Incus image imports as is; a plain root filesystem (a Proxmox template) gets a description first', async () => {
	const {mkdtemp, rm, mkdir, writeFile} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const {execFileSync} = await import('node:child_process')
	const home = await mkdtemp(join(os.tmpdir(), 'ct-tpl-'))
	try {
		await mkdir(join(home, 'Downloads'))
		const big = (await import('node:crypto')).randomBytes(3 * 1024 * 1024)
		await writeFile(join(home, 'metadata.yaml'), 'architecture: x86_64\n')
		await writeFile(join(home, 'filler'), big)
		execFileSync('tar', ['-czf', join(home, 'Downloads', 'my-image.tar.gz'), '-C', home, 'metadata.yaml', 'filler'])
		await mkdir(join(home, 'root', 'etc'), {recursive: true})
		await writeFile(join(home, 'root', 'etc', 'hostname'), 'x')
		await writeFile(join(home, 'root', 'filler'), big)
		execFileSync('tar', ['-cJf', join(home, 'Downloads', 'debian-12-standard_12.7-1_amd64.tar.xz'), '-C', join(home, 'root'), '.'])
		const f = statefulIncus()
		const files = {resolve: async (v) => ({real: join(home, v.replace(/^\/Home\/?/, ''))})}
		const p = createContainers({run: f.run, files}).procedures
		const list = await p['containers.templateFiles'].run()
		assert.deepEqual(list.files.map((x) => x.name), ['debian-12-standard_12.7-1_amd64.tar.xz', 'my-image.tar.gz'])
		await p['containers.importTemplate'].run({path: '/Home/Downloads/my-image.tar.gz'})
		await p['containers.importTemplate'].run({path: '/Home/Downloads/debian-12-standard_12.7-1_amd64.tar.xz'})
		await new Promise((r) => setTimeout(r, 1500))
		const imports = f.calls.filter((c) => c.args[0] === 'image' && c.args[1] === 'import').map((c) => c.args)
		assert.deepEqual(imports.find((a) => a.includes('modc/my-image')), ['image', 'import', join(home, 'Downloads', 'my-image.tar.gz'), '--alias', 'modc/my-image'])
		const rootfs = imports.find((a) => a.at(-1) === 'modc/debian-12-standard-12-7-1-amd64')
		assert.ok(rootfs, JSON.stringify(imports))
		assert.match(rootfs[2], /meta\.tar\.gz$/, 'a generated metadata tarball goes first')
		assert.equal(rootfs[3], join(home, 'Downloads', 'debian-12-standard_12.7-1_amd64.tar.xz'))
		await assert.rejects(p['containers.importTemplate'].run({path: '/Home/../etc/passwd.tar.gz'}), /Home|template file|No such/)
		await assert.rejects(p['containers.importTemplate'].run({path: '/Home/Downloads/notes.txt'}), /template file/)
	} finally {
		await rm(home, {recursive: true, force: true})
	}
})

async function reachCheck(failures) {
	const {mkdtemp, writeFile, chmod, rm} = await import('node:fs/promises')
	const os = await import('node:os')
	const {join} = await import('node:path')
	const {spawnSync} = await import('node:child_process')
	const {readFile} = await import('node:fs/promises')
	const script = await readFile(new URL('../bin/machines-add-lxc', import.meta.url), 'utf8')
	const block = script.slice(script.indexOf('step "Checking that $USER_NAME can reach Incus'), script.indexOf('step "Allowing container backups"'))
	assert.ok(block.length > 100, 'reach check block')
	const t = await mkdtemp(join(os.tmpdir(), 'modc-lxc-reach-'))
	try {
		await writeFile(join(t, 'incus'), `#!/bin/bash\nn=$(cat "${t}/n" 2>/dev/null || echo 0); echo $((n+1)) >"${t}/n"\nif [ "$n" -lt ${failures} ]; then echo "Error: connection refused (try $n)" >&2; exit 1; fi\necho ok\n`)
		await writeFile(join(t, 'timeout'), '#!/bin/bash\nshift\nexec "$@"\n')
		await chmod(join(t, 'incus'), 0o755)
		await chmod(join(t, 'timeout'), 0o755)
		const head = `set -euo pipefail\nUSER_NAME=chris\nok() { echo "OK $*"; }\nstep() { echo "STEP $*"; }\nfail() { echo "FAIL $*" >&2; exit 1; }\nsleep() { :; }\n`
		await writeFile(join(t, 'run.sh'), head + block + 'echo REACHED_END\n')
		const r = spawnSync('bash', [join(t, 'run.sh')], {encoding: 'utf8', env: {...process.env, PATH: `${t}:${process.env.PATH}`}})
		const tries = Number(await readFile(join(t, 'n'), 'utf8'))
		return {status: r.status, out: r.stdout, err: r.stderr, tries}
	} finally {
		await rm(t, {recursive: true, force: true})
	}
}

test('machines-add-lxc: a slow first contact with Incus is waited for, not reported as a failure', async () => {
	const r = await reachCheck(4)
	assert.equal(r.status, 0, r.err)
	assert.match(r.out, /OK chris can reach Incus now/)
	assert.match(r.out, /REACHED_END/)
	assert.equal(r.tries, 5)
})

test('machines-add-lxc: when Incus never answers, it stops after about a minute and shows what Incus said', async () => {
	const r = await reachCheck(1000)
	assert.equal(r.status, 1)
	assert.equal(r.tries, 30)
	assert.match(r.err, /Error: connection refused/)
	assert.match(r.err, /FAIL .*after a minute/)
	assert.doesNotMatch(r.out, /REACHED_END/)
})

test('a complete container list drops NixOS shares for containers that are gone', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-shares-'))
	try {
		for (const name of ['nixos-1', 'sweep-nixos', 'debian-1', 'abcd1234']) await mkdir(join(dir, 'nixos-configs', name), {recursive: true})
		let sweeps = 0
		const ct = createContainers({
			run: fakeIncus({list: [{name: 'debian-1', type: 'container', status: 'Running'}]}).run,
			dataDir: dir,
			liveMachineNames: () => ({names: new Set(['Fedora Server']), ids: new Set(['7f0911e5'])}),
			forgetContainers: () => {
				sweeps++
				return {names: []}
			},
		})
		await ct.procedures['containers.list'].run()
		await assert.rejects(() => access(join(dir, 'nixos-configs', 'nixos-1')))
		await assert.rejects(() => access(join(dir, 'nixos-configs', 'sweep-nixos')))
		await access(join(dir, 'nixos-configs', 'debian-1'))
		await access(join(dir, 'nixos-configs', 'abcd1234'))
		assert.deepEqual([...(ct.containerNames() ?? [])], ['debian-1'])
		await ct.procedures['containers.list'].run()
		assert.equal(sweeps, 1)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('an incomplete container list leaves NixOS shares alone', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-shares-'))
	try {
		await mkdir(join(dir, 'nixos-configs', 'nixos-1'), {recursive: true})
		const ct = createContainers({
			run: fakeIncus({list: []}).run,
			dataDir: dir,
			connector: {list: async () => [{id: 'jules', online: false}], call: async () => { throw new Error('offline') }},
			forgetContainers: () => ({names: []}),
			liveMachineNames: () => ({names: new Set(), ids: new Set()}),
		})
		await ct.procedures['containers.list'].run()
		await access(join(dir, 'nixos-configs', 'nixos-1'))
		assert.equal(ct.containerNames(), null)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a callback that is not ready yet does not drop NixOS shares', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-shares-'))
	try {
		await mkdir(join(dir, 'nixos-configs', 'nixos-1'), {recursive: true})
		const ct = createContainers({
			run: fakeIncus({list: [{name: 'debian-1', type: 'container', status: 'Running'}]}).run,
			dataDir: dir,
			forgetContainers: () => false,
		})
		await ct.procedures['containers.list'].run()
		await access(join(dir, 'nixos-configs', 'nixos-1'))
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('deleting a container removes its NixOS share and names it for the trace sweep', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-shares-'))
	try {
		await mkdir(join(dir, 'nixos-configs', 'db'), {recursive: true})
		await mkdir(join(dir, 'nixos-configs', 'abcd1234'), {recursive: true})
		const cts = [{name: 'db', type: 'container', status: 'Running', config: {}}]
		const run = async (args) => {
			if (args[0] === 'list') return JSON.stringify(cts)
			if (args[0] === 'query') return JSON.stringify({environment: {server_version: '6', project: 'user-1000'}})
			if (args[0] === 'delete') {
				cts.splice(0, cts.length)
				return ''
			}
			return ''
		}
		const forgotten = []
		const ct = createContainers({
			run,
			dataDir: dir,
			liveMachineNames: () => ({names: new Set(['Fedora Server']), ids: new Set(['7f0911e5'])}),
			forgetContainers: (info) => {
				forgotten.push(info)
				return {names: []}
			},
		})
		await ct.procedures['containers.delete'].run({name: 'db'})
		await assert.rejects(() => access(join(dir, 'nixos-configs', 'db')))
		await access(join(dir, 'nixos-configs', 'abcd1234'))
		const last = forgotten.at(-1)
		assert.equal(last.only, true)
		assert.equal(last.name, 'db')
		assert.equal(last.liveNames.has('db'), false)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a failed container list keeps the previous pace and retries', async () => {
	let lists = 0
	let fail = false
	const run = async (args) => {
		if (args[0] === 'list') {
			lists++
			if (fail) throw new Error('incus down')
			return JSON.stringify([{name: 'web', type: 'container', status: 'Running', state: {cpu: {usage: 1}}}])
		}
		return ''
	}
	const clock = {t: 0}
	const pace = {
		fastest: () => 'normal',
		systemLevel: () => 'ultra',
		containerMs: (level) => (level === 'normal' ? 4_000 : 60_000),
	}
	const ct = createContainers({run, now: () => clock.t, pace})
	await ct.procedures['containers.stats'].run()
	assert.equal(lists, 1)
	clock.t = 5_000
	fail = true
	await ct.procedures['containers.stats'].run()
	assert.equal(lists, 2)
	await ct.procedures['containers.stats'].run()
	assert.equal(lists, 3, 'a failed list does not wait out the slower system rate')
})

function lanIncus({list = [], failNicAttach = false} = {}) {
	const calls = []
	const cts = new Map(list.map((row) => [row.name, {...row, config: {...(row.config ?? {})}, devices: {...(row.devices ?? {})}}]))
	const run = async (args) => {
		calls.push(args)
		const [cmd, ...rest] = args
		if (cmd === 'list') return JSON.stringify([...cts.values()])
		if (cmd === 'image' && rest[0] === 'list') return JSON.stringify([img('Debian', '12', 'debian/12'), img('Alpine', '3.21', 'alpine/3.21'), img('NixOS', '26.11', 'nixos/26.11')])
		if (cmd === 'query' && rest[0] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}})
		if (cmd === 'launch') {
			const name = rest[1]
			const config = {}
			const devices = {}
			for (let i = 2; i < rest.length; i++) {
				if (rest[i] === '--config') {
					const [k, ...v] = String(rest[++i] ?? '').split('=')
					config[k] = v.join('=')
				} else if (rest[i] === '--device') {
					const spec = String(rest[++i] ?? '')
					const [dev, ...pairs] = spec.split(',')
					devices[dev] = Object.fromEntries(pairs.map((p) => p.split('=')))
				}
			}
			const osName = String(rest[0] ?? '').includes('alpine') ? 'Alpine' : String(rest[0] ?? '').includes('nixos') ? 'NixOS' : 'Debian'
			cts.set(name, {name, type: 'container', status: 'Running', config: {...config, 'image.os': osName}, devices, expanded_devices: {root: {size: '8GiB'}}})
			return ''
		}
		if (cmd === 'copy') {
			const src = cts.get(rest[0])
			cts.set(rest[1], {...src, name: rest[1], config: {...(src?.config ?? {})}, devices: {...(src?.devices ?? {})}})
			return ''
		}
		if (cmd === 'init') {
			const config = {}
			for (let i = 2; i < rest.length; i++) {
				if (rest[i] === '--config') {
					const [k, ...v] = String(rest[++i] ?? '').split('=')
					config[k] = v.join('=')
				}
			}
			cts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped', config: {...config, 'image.os': config['image.os'] || 'Debian'}, devices: {}})
			return ''
		}
		if (cmd === 'start' || cmd === 'restart') {
			const row = cts.get(rest[0])
			if (row) row.status = 'Running'
			return ''
		}
		if (cmd === 'delete') {
			cts.delete(rest[0])
			return ''
		}
		if (cmd === 'config' && rest[0] === 'set') {
			const row = cts.get(rest[1])
			if (row) for (const kv of rest.slice(2)) row.config[kv.split('=')[0]] = kv.slice(kv.indexOf('=') + 1)
			return ''
		}
		if (cmd === 'config' && rest[0] === 'device') {
			if (failNicAttach && (rest[1] === 'add' || rest[1] === 'override' || rest[1] === 'set')) {
				throw new Error('Failed to attach managed network')
			}
			const row = cts.get(rest[2] ?? rest[1])
			if (row && (rest[0] === 'device') && (rest[1] === 'add' || rest[1] === 'override' || rest[1] === 'set')) {
				const name = rest[1] === 'add' || rest[1] === 'override' || rest[1] === 'set' ? rest[3] : rest[2]
				const target = cts.get(rest[2])
				if (target) {
					target.devices = target.devices ?? {}
					const pairs = rest[1] === 'add' ? rest.slice(5) : rest.slice(4)
					target.devices[rest[3]] = Object.fromEntries(pairs.map((p) => String(p).split('=')))
					if (rest[1] === 'add' && rest[4] && !String(rest[4]).includes('=')) target.devices[rest[3]].type = rest[4]
				}
			}
			return ''
		}
		if (cmd === 'exec') return ''
		return ''
	}
	return {run, calls, cts}
}

function lanHost({wireless = false, sysfsWireless = false} = {}) {
	const helperCalls = []
	const macvlans = new Set()
	const iface = wireless || sysfsWireless ? 'wlan0' : 'enp5s0'
	const lanRun = async (cmd, args) => {
		if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
			helperCalls.push([cmd, ...args])
			if (args.includes('lan-incus-macvlan-add')) macvlans.add(args[args.indexOf('lan-incus-macvlan-add') + 2])
			if (args.includes('lan-incus-macvlan-del')) macvlans.delete(args[args.indexOf('lan-incus-macvlan-del') + 1])
			if (args.includes('lan-macvlan-add')) macvlans.add(args[args.indexOf('lan-macvlan-add') + 2])
			if (args.includes('lan-macvlan-del')) macvlans.delete(args[args.indexOf('lan-macvlan-del') + 1])
			return 'ok\n'
		}
		if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) {
			if (sysfsWireless) return 'phy80211\n'
			throw new Error('ls: cannot access wireless: No such file or directory')
		}
		if (cmd === 'ip') {
			if (args[0] === '-o' && args.includes('route')) return `default via 192.168.1.1 dev ${iface}\n`
			if (args[0] === '-j') return JSON.stringify([{ifname: args.includes('dev') ? args[args.indexOf('dev') + 1] : iface, link_type: 'ether', ifindex: 2}])
			if (args[0] === '-d') return wireless ? `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500 wifi\n` : `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500\n`
			if (args[0] === 'link' && args[1] === 'show') {
				const dev = args.includes('dev') ? args[args.indexOf('dev') + 1] : args.at(-1)
				if (String(dev).startsWith('mc-') && !macvlans.has(dev)) throw new Error(`Device "${dev}" does not exist.`)
				return `2: ${dev}: <BROADCAST,MULTICAST,UP>\n`
			}
			return ''
		}
		if (cmd === 'iw') {
			if (wireless) return `Interface ${iface}\n\ttype managed\n`
			throw new Error('iw: not a wireless interface')
		}
		return ''
	}
	return {lanRun, helperCalls, macvlans}
}

async function until(fn, ms = 2000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (await fn()) return
		await new Promise((r) => setTimeout(r, 20))
	}
	throw new Error('timed out')
}

const mdnsMask = (args) => args?.[0] === 'exec' && args.includes('systemctl') && args.includes('mask') && args.includes('avahi-daemon.service')

test('create without LAN identity keeps the private bridge', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({serverHostname: () => 'desk', run: incus.run, lanRun: host.lanRun}).procedures
	assert.deepEqual(await p['containers.create'].run({name: 'web', image: 'debian/12'}), {name: 'web'})
	await until(() => incus.calls.some((a) => a[0] === 'launch'))
	const launch = incus.calls.find((a) => a[0] === 'launch')
	assert.equal(launch.some((part) => String(part).includes('nictype=physical') || String(part).includes('macvlan')), false)
	assert.equal(host.helperCalls.length, 0)
	await until(async () => (await p['containers.list'].run()).some((c) => c.name === 'web' && !c.pending))
	const row = (await p['containers.list'].run()).find((c) => c.name === 'web')
	assert.equal(row.networkMode, 'nat')
	assert.notEqual(row.lanIdentity, true)
	assert.equal(incus.calls.some(mdnsMask), true, 'a default-off container has its mDNS turned off even when the name is free')
})

test('creating a container named like this server turns its mDNS off', async () => {
	const incus = lanIncus()
	const p = createContainers({serverHostname: () => 'web', run: incus.run, lanRun: lanHost().lanRun}).procedures
	assert.deepEqual(await p['containers.create'].run({name: 'web', image: 'debian/12'}), {name: 'web'})
	await until(() => incus.calls.some(mdnsMask))
})

test('LAN identity create does not ask the user Incus client for a physical NIC', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	assert.deepEqual(await p['containers.create'].run({name: 'web', image: 'debian/12', lanIdentity: true}), {name: 'web'})
	await until(() => incus.calls.some((a) => a[0] === 'launch'))
	const launch = incus.calls.find((a) => a[0] === 'launch')
	assert.equal(launch.some((part) => String(part).includes('nictype=physical')), false, 'restricted project must not be asked for a physical NIC')
	assert.equal(incus.calls.some((args) => args.some((part) => String(part).includes('nictype=physical'))), false, 'user Incus client must not attach nictype=physical')
	assert.ok(host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes('enp5s0') && call.includes('mc-web')), 'helper must attach a managed network the project can use')
	assert.equal(launch.some((part) => String(part).includes('network=mc-web')), true, 'container NIC must use the managed network')
	assert.equal(host.helperCalls.some((call) => call.includes('lan-macvlan-add')), false, 'container create must not use the raw host macvlan verb')
})

test('create with LAN identity on Ethernet records the LAN mode and asks the helper to add mc-web', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	assert.deepEqual(await p['containers.create'].run({name: 'web', image: 'debian/12', lanIdentity: true}), {name: 'web'})
	await until(() => host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes('mc-web')))
	await until(() => incus.calls.some((a) => a[0] === 'launch' && a.some((part) => String(part).includes('network=mc-web'))))
	await until(async () => (await p['containers.list'].run()).some((c) => c.name === 'web' && !c.pending))
	const row = (await p['containers.list'].run()).find((c) => c.name === 'web')
	assert.equal(row.lanIdentity, true)
	assert.equal(row.networkMode, 'bridged')
	assert.equal(row.lanMacvlan, 'mc-web')
	assert.equal(incus.cts.get('web').config['user.modc.lanMacvlan'], 'mc-web')
})

test('create with LAN identity hashes a long container name into a legal macvlan ifname', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	const long = 'verylongname1'
	const want = macvlanName(long)
	assert.notEqual(want, `mc-${long}`)
	await p['containers.create'].run({name: long, image: 'debian/12', lanIdentity: true})
	await until(() => host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes(want)))
	await until(async () => (await p['containers.list'].run()).some((c) => c.name === long && !c.pending))
	assert.equal((await p['containers.list'].run()).find((c) => c.name === long).lanMacvlan, want)
})

test('create with LAN identity on Wi-Fi is refused', async () => {
	const incus = lanIncus()
	const host = lanHost({wireless: true})
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await assert.rejects(
		p['containers.create'].run({name: 'web', image: 'debian/12', lanIdentity: true}),
		(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message === 'A wired connection is needed.',
	)
	assert.equal(host.helperCalls.length, 0)
})

test('create with LAN identity refuses the server hostname', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	const hostName = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
	if (!/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostName)) return
	await assert.rejects(
		p['containers.create'].run({name: hostName, image: 'debian/12', lanIdentity: true}),
		(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && /server.s name/.test(err.message),
	)
})

test('omarchyd boot protects a running switch-off container that Incus started', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'boot.autostart': 'true'}}]})
	const containers = createContainers({serverHostname: () => 'web', run: incus.run, lanRun: lanHost().lanRun})
	await containers.ready
	assert.equal(incus.calls.some(mdnsMask), true, 'boot must exec the Avahi mask for an autostart container')
})

test('omarchyd boot retries container protection after Incus list fails', async () => {
	let lists = 0
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'boot.autostart': 'true'}}]})
	const run = async (args) => {
		if (args[0] === 'list') {
			lists += 1
			if (lists === 1) throw new Error('Incus is not ready')
		}
		return incus.run(args)
	}
	const containers = createContainers({serverHostname: () => 'web', run, lanRun: lanHost().lanRun})
	await containers.ready
	assert.equal(incus.calls.some(mdnsMask), true, 'boot must protect the container after Incus starts answering')
})

test('containers.ready can catch a boot protection failure', async () => {
	const containers = createContainers({run: async () => { throw new Error('Incus is not ready') }, lanRun: lanHost().lanRun})
	assert.equal(typeof containers.ready.catch, 'function')
	await containers.ready.catch(() => {})
})

test('omarchyd boot reattaches a running LAN-identity container after the macvlan is gone', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web', 'boot.autostart': 'true'}, devices: {eth0: {network: 'incusbr-1000'}}}]})
	const host = lanHost()
	const containers = createContainers({run: incus.run, lanRun: host.lanRun})
	await containers.ready
	assert.equal(host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes('mc-web')), true, 'boot must recreate the container macvlan')
	assert.equal(incus.cts.get('web').devices.eth0.network, 'mc-web')
	assert.equal(incus.calls.some(mdnsMask), false)
})

test('starting an ordinary container masks its Avahi, and boot does too', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian'}}]})
	const c = createContainers({serverHostname: () => 'desk', run: incus.run, lanRun: lanHost().lanRun})
	assert.deepEqual(await c.procedures['containers.start'].run({name: 'web'}), {ok: true})
	assert.equal(incus.calls.some(mdnsMask), true)
	incus.calls.length = 0
	await c.ready
	assert.equal(incus.calls.some(mdnsMask), true)
})

test('start of a container named like this server execs the Avahi mask', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian'}}]})
	const host = lanHost()
	const p = createContainers({serverHostname: () => 'web', run: incus.run, lanRun: host.lanRun}).procedures
	assert.deepEqual(await p['containers.start'].run({name: 'web'}), {ok: true})
	assert.equal(incus.calls.some(mdnsMask), true, 'start must exec the Avahi mask')
})

test('start of an Alpine container uses OpenRC mDNS-off', async () => {
	const incus = lanIncus({list: [{name: 'alp', type: 'container', status: 'Stopped', config: {'image.os': 'Alpine'}}]})
	const p = createContainers({serverHostname: () => 'alp', run: incus.run, lanRun: lanHost().lanRun}).procedures
	await p['containers.start'].run({name: 'alp'})
	assert.equal(incus.calls.some((args) => args[0] === 'exec' && args.includes('rc-service') && args.includes('avahi-daemon')), true)
	assert.equal(incus.calls.some(mdnsMask), false)
})

test('start of a NixOS container uses the systemd Avahi mask', async () => {
	const incus = lanIncus({list: [{name: 'nix', type: 'container', status: 'Stopped', config: {'image.os': 'NixOS', 'user.modc.nixos': 'true'}}]})
	const p = createContainers({serverHostname: () => 'nix', run: incus.run, lanRun: lanHost().lanRun}).procedures
	await p['containers.start'].run({name: 'nix'})
	assert.equal(incus.calls.some((args) => args[0] === 'exec' && args.join(' ').includes('avahi-daemon.service') && args.join(' ').includes('mask')), true)
})

test('start of a LAN identity container does not mask Avahi', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web'}}]})
	const host = lanHost()
	host.macvlans.add('mc-web')
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await p['containers.start'].run({name: 'web'})
	assert.equal(incus.calls.some(mdnsMask), false)
})

test('deleting a LAN identity container removes its macvlan', async () => {
	const incus = lanIncus()
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await p['containers.create'].run({name: 'web', image: 'debian/12', lanIdentity: true})
	await until(async () => (await p['containers.list'].run()).some((c) => c.name === 'web' && !c.pending))
	await p['containers.delete'].run({name: 'web'})
	assert.ok(host.helperCalls.some((call) => call.includes('lan-incus-macvlan-del') && call.includes('mc-web')), 'delete must ask the helper to remove the macvlan')
})

test('clone of a LAN identity container refuses the server hostname', async () => {
	const hostName = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
	if (!/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostName)) return
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web'}}]})
	const host = lanHost()
	host.macvlans.add('mc-web')
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await assert.rejects(p['containers.clone'].run({name: 'web', as: hostName}))
})

test('clone of a LAN identity container gets its own macvlan', async () => {
	const incus = lanIncus({list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web'}, devices: {eth0: {network: 'mc-web'}}}]})
	const host = lanHost()
	host.macvlans.add('mc-web')
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await p['containers.clone'].run({name: 'web', as: 'web-2'})
	await until(() => host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes('mc-web-2')))
	await until(async () => (await p['containers.list'].run()).some((c) => c.name === 'web-2' && !c.pending))
	assert.equal((await p['containers.list'].run()).find((c) => c.name === 'web-2').lanMacvlan, 'mc-web-2')
	assert.equal(incus.cts.get('web-2').devices.eth0.network, 'mc-web-2')
	assert.equal(incus.cts.get('web-2').devices.eth0.nictype, undefined)
})

test('clone of a LAN identity container fails when the managed network cannot be attached', async () => {
	const incus = lanIncus({
		failNicAttach: true,
		list: [{name: 'web', type: 'container', status: 'Running', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web'}, devices: {eth0: {network: 'mc-web'}}}],
	})
	const host = lanHost()
	host.macvlans.add('mc-web')
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await p['containers.clone'].run({name: 'web', as: 'web-2'})
	await until(async () => {
		const row = (await p['containers.list'].run()).find((c) => c.name === 'web-2')
		return Boolean(row?.error) || (!row?.pending && !incus.cts.has('web-2'))
	})
	assert.equal(incus.cts.has('web-2'), false, 'failed NIC attach must not leave the clone')
	assert.match(String((await p['containers.list'].run()).find((c) => c.name === 'web-2')?.error ?? ''), /managed network|attach|Incus|Failed/i)
})

async function writeLanBackup(dir, file) {
	const work = await mkdtemp(join(os.tmpdir(), 'ct-lan-bak-'))
	try {
		await mkdir(join(work, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
		await writeFile(join(work, 'backup', 'container', 'backup.yaml'), `container:
  architecture: x86_64
  config:
    user.modc.lanIdentity: "true"
    user.modc.lanMacvlan: mc-web
    image.os: Debian
  devices:
    root:
      size: 8GiB
      type: disk
`)
		await writeFile(join(work, 'backup', 'container', 'rootfs', 'etc', 'hostname'), 'web\n')
		execFileSync('tar', ['-czf', join(dir, file), '-C', work, 'backup'])
	} finally {
		await rm(work, {recursive: true, force: true})
	}
}

test('restore of a LAN identity container gets its own macvlan', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-lan-restore-'))
	try {
		const file = 'web--20261126T180000Z.tar.gz'
		await writeLanBackup(dir, file)
		const incus = lanIncus()
		const host = lanHost()
		const p = createContainers({run: incus.run, lanRun: host.lanRun, backupsDir: dir}).procedures
		await p['containers.restoreBackup'].run({file, as: 'web-old'})
		await until(() => host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes(macvlanName('web-old'))))
		await until(async () => (await p['containers.list'].run()).some((c) => c.name === 'web-old' && !c.pending))
		assert.equal((await p['containers.list'].run()).find((c) => c.name === 'web-old').lanMacvlan, macvlanName('web-old'))
		assert.equal(incus.cts.get('web-old').devices.eth0.network, macvlanName('web-old'))
		assert.equal(incus.cts.get('web-old').devices.eth0.nictype, undefined)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('restore of a LAN identity container fails when the managed network cannot be attached', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-lan-restore-nic-'))
	try {
		const file = 'web--20261126T180000Z.tar.gz'
		await writeLanBackup(dir, file)
		const incus = lanIncus({failNicAttach: true})
		const host = lanHost()
		const p = createContainers({run: incus.run, lanRun: host.lanRun, backupsDir: dir}).procedures
		await p['containers.restoreBackup'].run({file, as: 'web-old'})
		await until(async () => {
			const row = (await p['containers.list'].run()).find((c) => c.name === 'web-old')
			return Boolean(row?.error) || (!row?.pending && !incus.cts.has('web-old'))
		})
		assert.equal(incus.cts.has('web-old'), false, 'failed NIC attach must not leave the restored container')
		assert.match(String((await p['containers.list'].run()).find((c) => c.name === 'web-old')?.error ?? ''), /LAN network|attach|Failed/i)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('start of a LAN identity container fails when the managed network cannot be attached', async () => {
	const incus = lanIncus({
		failNicAttach: true,
		list: [{name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian', 'user.modc.lanIdentity': 'true', 'user.modc.lanMacvlan': 'mc-web'}, devices: {eth0: {network: 'incusbr-1000'}}}],
	})
	const host = lanHost()
	const p = createContainers({run: incus.run, lanRun: host.lanRun}).procedures
	await assert.rejects(p['containers.start'].run({name: 'web'}))
	assert.notEqual(incus.cts.get('web').devices.eth0.network, 'mc-web')
})

test('restore of a LAN identity container refuses the server hostname before minting a macvlan', async () => {
	const hostName = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
	if (!/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostName)) return
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-lan-restore-name-'))
	try {
		const file = 'web--20261126T180000Z.tar.gz'
		await writeLanBackup(dir, file)
		const incus = lanIncus()
		const host = lanHost()
		const p = createContainers({run: incus.run, lanRun: host.lanRun, backupsDir: dir}).procedures
		await p['containers.restoreBackup'].run({file, as: hostName})
		await until(async () => {
			const row = (await p['containers.list'].run()).find((c) => c.name === hostName)
			return Boolean(row?.error) || (!row?.pending && !incus.cts.has(hostName))
		})
		assert.equal(host.helperCalls.some((call) => call.includes('lan-incus-macvlan-add') && call.includes(macvlanName(hostName))), false, 'restore must not mint a macvlan for the server hostname')
		assert.match(String((await p['containers.list'].run()).find((c) => c.name === hostName)?.error ?? ''), /server.s name/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
