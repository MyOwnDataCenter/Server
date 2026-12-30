import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'
import {readLxcStatus, remoteHostStatus} from '../omarchyd/remote-containers.mjs'

const DEB_IMG = {
	type: 'container',
	architecture: 'x86_64',
	aliases: [{name: 'debian/12'}],
	properties: {os: 'Debian', release: '12', variant: 'default', architecture: 'amd64'},
}

test('a joined computer is not told to skip certificate checks', () => {
	const src = readFile(new URL('../omarchyd/remote-containers.mjs', import.meta.url), 'utf8')
	return src.then((text) => {
		assert.doesNotMatch(text, /fsSLk/)
		assert.doesNotMatch(text, /\| bash/)
		assert.doesNotMatch(text, /api\/setup\/machines-add-lxc/)
	})
})

test('readLxcStatus maps unavailable Incus with setup command', () => {
	const s = readLxcStatus({available: false, reason: 'Incus isn’t installed', setupCommand: 'machines-add-lxc'})
	assert.equal(s.available, false)
	assert.match(s.reason, /Incus/)
	assert.equal(s.setupCommand, 'machines-add-lxc')
})

test('containers.hostStatus on a remote computer surfaces setup when Incus is missing', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	const mod = createContainers({
		run: async () => JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}}),
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name, args, timeout) => {
				calls.push({id, name, args, timeout})
				if (name === 'lxc-status') return JSON.stringify({available: false, reason: 'Incus isn’t installed on this computer yet.', setupCommand: 'machines-add-lxc'})
				throw new Error('unexpected')
			},
		},
	})
	const s = await mod.procedures['containers.hostStatus'].run({hostId})
	assert.equal(s.available, false)
	assert.equal(s.hostName, 'Kitchen')
	assert.equal(s.setupCommand, 'machines-add-lxc')
	assert.deepEqual(calls.map((c) => c.name), ['lxc-status'])
})

test('containers.hostStatus keeps the setup name and does not build a download command', async () => {
	const hostId = 'abcdabcdabcd'
	const mod = createContainers({
		run: async () => '',
		connector: {
			list: async () => [{id: hostId, name: 'Jules', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, name) => {
				if (name === 'lxc-status') return JSON.stringify({available: false, reason: 'Incus isn’t installed on this computer yet.', setupCommand: 'machines-add-lxc'})
				throw new Error('unexpected')
			},
		},
	})
	const s = await mod.procedures['containers.hostStatus'].run({hostId})
	assert.equal(s.hostName, 'Jules')
	assert.equal(s.setupCommand, 'machines-add-lxc')
	assert.doesNotMatch(s.setupCommand, /curl|http/)
})

test('create on a remote host refuses when Incus is unavailable', async () => {
	const hostId = 'abcdabcdabcd'
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Garage', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name) => {
				if (name === 'lxc-status') return JSON.stringify({available: false, reason: 'No Incus', setupCommand: 'machines-add-lxc'})
				if (name === 'lxc-list') return '[]'
				throw new Error('unexpected ' + name)
			},
		},
	})
	await assert.rejects(
		() =>
			mod.procedures['containers.create'].run({
				hostId,
				name: 'web',
				image: 'debian/12',
				diskGiB: 8,
			}),
		(err) => {
			assert.equal(err.code, 'PRECONDITION_FAILED')
			assert.match(err.message, /Garage/)
			assert.match(err.message, /Set up/)
			assert.doesNotMatch(err.message, /curl|fsSLk/)
			return true
		},
	)
})

test('remote create applies a root password and SSH key on that computer', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq chris@laptop'
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Garage', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-status') return JSON.stringify({available: true, version: '6'})
				if (name === 'lxc-list') return '[]'
				if (name === 'lxc-launch') return JSON.stringify({name: args.name})
				if (name === 'lxc-first-setup') return JSON.stringify({ok: true})
				throw new Error('unexpected ' + name)
			},
		},
	})
	await assert.rejects(
		() => mod.procedures['containers.create'].run({hostId, name: 'web', image: 'debian/12', diskGiB: 8, rootPassword: 'short'}),
		/8 to 128/,
	)
	await assert.rejects(
		() => mod.procedures['containers.create'].run({hostId, name: 'web', image: 'debian/12', diskGiB: 8, sshKey: 'not a key'}),
		/SSH public key/,
	)
	assert.equal(calls.some((c) => c.name === 'lxc-launch'), false)
	await mod.procedures['containers.create'].run({
		hostId,
		name: 'web',
		image: 'debian/12',
		diskGiB: 8,
		rootPassword: 'correct-horse',
		sshKey: key,
	})
	const launchAt = calls.findIndex((c) => c.name === 'lxc-launch')
	const setup = calls.find((c) => c.name === 'lxc-first-setup')
	assert.ok(launchAt >= 0)
	assert.ok(setup)
	assert.ok(calls.indexOf(setup) > launchAt)
	assert.equal(setup.id, hostId)
	assert.equal(setup.args.name, 'web')
	assert.equal(setup.args.password, 'correct-horse')
	assert.equal(setup.args.sshKey, key)
	assert.equal(setup.args.command, undefined)
	assert.equal(calls.some((c) => c.name === 'lxc-guest-exec'), false)
	assert.equal(JSON.stringify(calls).includes('chpasswd'), false)
})

test('creating a container on a joined computer installs the connector as the container’s root', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	let execs = 0
	let launched = null
	const mod = createContainers({
		user: 'owneracct',
		connectorEnrollTimeoutMs: 400,
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			pair: async (input) => {
				calls.push({name: 'pair', input})
				return {token: 't', ca: 'a'.repeat(64), source: 'https://example.test', port: 7780, addresses: [{address: '10.0.0.1'}]}
			},
			list: async () => {
				const agents = [{id: hostId, name: 'Garage', online: true, allowed: {containers: true}, on: {containers: true}, info: {user: 'garageuser'}}]
				if (execs > 0) agents.push({id: 'bbbbbbbbbbbb', containerOf: 'web', online: true})
				return agents
			},
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-status') return JSON.stringify({available: true, version: '6'})
				if (name === 'lxc-list') {
					if (!launched) return []
					return [{name: launched, type: 'container', status: 'Running', config: {'image.os': 'Debian'}}]
				}
				if (name === 'lxc-launch') {
					launched = args.name
					return JSON.stringify({name: args.name})
				}
				if (name === 'lxc-first-setup') return JSON.stringify({ok: true})
				if (name === 'lxc-guest-exec') {
					execs += 1
					return {ok: true}
				}
				throw new Error('unexpected ' + name)
			},
			caCertificate: async () => '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
		},
	})
	await mod.procedures['containers.create'].run({
		hostId,
		name: 'web',
		image: 'debian/12',
		diskGiB: 8,
		rootPassword: 'correct-horse',
		connector: true,
		connectorUsername: 'garageuser',
	})
	const end = Date.now() + 3_000
	while (Date.now() < end && !calls.some((c) => c.name === 'lxc-guest-exec' && JSON.stringify(c.args).includes('--user-enroll-only'))) {
		await new Promise((r) => setTimeout(r, 20))
	}
	const setupAt = calls.findIndex((c) => c.name === 'lxc-first-setup')
	const execAt = calls.findIndex((c) => c.name === 'lxc-guest-exec')
	assert.ok(setupAt >= 0 && execAt > setupAt, 'the connector install follows root setup')
	const guest = calls.filter((c) => c.name === 'lxc-guest-exec')
	assert.doesNotMatch(guest.map((c) => (c.args.args ?? []).join(' ')).join('\n'), /garageuser|useradd/)
	assert.equal(guest.some((c) => c.args.path === 'loginctl' && c.args.args?.includes('root')), true)
	assert.equal(guest.some((c) => (c.args.args ?? []).join(' ').includes('--user-enroll-only')), true)
	assert.equal(calls.some((c) => JSON.stringify(c).includes('owneracct')), false)
	assert.equal(calls.some((c) => c.name === 'pair' && c.input?.containerOf === 'web'), true)
})

test('creating a container is allowed to outlast the short web timeout', async () => {
	const src = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	const slow = src.match(/export const SLOW = new Set\(\[([\s\S]*?)\]\)/)
	assert.ok(slow, 'SLOW set')
	assert.match(slow[1], /'containers\.create'/)
})

test('list still returns a joined computer’s containers when this server has no Incus', async () => {
	const hostId = 'abcdabcdabcd'
	const missing = Object.assign(new Error('spawn incus ENOENT'), {code: 'ENOENT'})
	const mod = createContainers({
		run: async () => {
			throw missing
		},
		connector: {
			list: async () => [{id: hostId, name: 'Jules', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, name) => {
				if (name === 'lxc-list')
					return JSON.stringify([
						{
							name: 'edge',
							type: 'container',
							status: 'Running',
							config: {'image.os': 'Debian', 'image.release': '12'},
							devices: {},
							state: {network: {}},
						},
					])
				return '[]'
			},
		},
	})
	const rows = await mod.procedures['containers.list'].run()
	assert.deepEqual(
		rows.map((r) => [r.name, r.hostId]),
		[['edge', hostId]],
	)
})

test('list merges local and remote containers with hostId', async () => {
	const hostId = 'abcdabcdabcd'
	const remote = [
		{
			name: 'edge',
			type: 'container',
			status: 'Running',
			config: {'image.os': 'Alpine', 'image.release': '3.21'},
			devices: {},
			state: {network: {}},
		},
	]
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([{name: 'local', type: 'container', status: 'Running', config: {}, devices: {}, state: {network: {}}}])
			return JSON.stringify({environment: {}})
		},
		connector: {
			list: async () => [{id: hostId, name: 'Loft', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name) => {
				if (name === 'lxc-list') return JSON.stringify(remote)
				return '[]'
			},
		},
	})
	const rows = await mod.procedures['containers.list'].run()
	assert.deepEqual(
		rows.map((r) => [r.name, r.hostId]),
		[
			['edge', hostId],
			['local', 'server'],
		],
	)
})

const NIXOS_IMAGE = {
	type: 'container',
	architecture: 'x86_64',
	aliases: [{name: 'nixos/24.11'}],
	properties: {os: 'nixos', release: '24.11', variant: 'default', architecture: 'amd64'},
}

const NIXOS_CONFIG = `{ config, pkgs, modulesPath, ... }:
{
  imports = [ "\${modulesPath}/virtualisation/lxc-container.nix" ];
  system.stateVersion = "24.11";
}
`

test('remote NixOS create writes config on host then launches with share', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	const dir = await mkdtemp(join(os.tmpdir(), 'remote-nix-'))
	const mod = createContainers({
		dataDir: dir,
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([NIXOS_IMAGE, DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-status') return JSON.stringify({available: true, version: '6', project: 'default'})
				if (name === 'lxc-list') return '[]'
				if (name === 'lxc-ensure-nixos-image') return JSON.stringify({ok: true, alias: 'modc/nixos', imported: true})
				if (name === 'lxc-write-config') return JSON.stringify({ok: true, path: '/tmp/share'})
				if (name === 'lxc-launch') return JSON.stringify({name: args.name})
				throw new Error('unexpected ' + name)
			},
		},
	})
	await mod.procedures['containers.create'].run({
		hostId,
		name: 'nixedge',
		image: 'nixos/24.11',
		diskGiB: 8,
		nixosConfig: NIXOS_CONFIG,
	})
	const names = calls.map((c) => c.name)
	assert.ok(names.includes('lxc-status'))
	assert.ok(names.includes('lxc-ensure-nixos-image'))
	assert.ok(names.includes('lxc-write-config'))
	assert.ok(names.includes('lxc-launch'))
	const write = calls.find((c) => c.name === 'lxc-write-config')
	assert.equal(write.args.name, 'nixedge')
	assert.match(write.args.configuration, /stateVersion/)
	const launch = calls.find((c) => c.name === 'lxc-launch')
	assert.equal(launch.args.source, 'modc/nixos')
	assert.equal(launch.args.nixosShare, true)
	assert.ok(launch.args.configs.some((c) => c === 'security.nesting=true'))
})

test('remoteHostStatus requires an online agent', async () => {
	await assert.rejects(
		() =>
			remoteHostStatus({
				connector: {call: async () => '{}'},
				agents: [{id: 'abcdabcdabcd', name: 'Away', online: false}],
				hostId: 'abcdabcdabcd',
			}),
		(err) => err.code === 'PRECONDITION_FAILED',
	)
})
test('remote create refuses when System containers was not granted', async () => {
	const hostId = 'abcdabcdabcd'
	const calls = []
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Den', online: true, allowed: {containers: false}, on: {containers: false}}],
			call: async (id, name) => {
				calls.push(name)
				throw new Error('unexpected ' + name)
			},
		},
	})
	await assert.rejects(
		() =>
			mod.procedures['containers.create'].run({
				hostId,
				name: 'web',
				image: 'debian/12',
				diskGiB: 8,
			}),
		(err) => err.code === 'FORBIDDEN' && /System containers/.test(err.message),
	)
	assert.deepEqual(calls, [])
})

test('power with hostId targets that host when the same name exists twice', async () => {
	const hostA = 'aaaaaaaaaaaa'
	const hostB = 'bbbbbbbbbbbb'
	const row = (status) => ({name: 'web', type: 'container', status, config: {}, devices: {}, state: {network: {}}})
	const calls = []
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			return ''
		},
		connector: {
			list: async () => [
				{id: hostA, name: 'A', online: true, allowed: {containers: true}, on: {containers: true}},
				{id: hostB, name: 'B', online: true, allowed: {containers: true}, on: {containers: true}},
			],
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-list') return JSON.stringify([row(id === hostA ? 'Stopped' : 'Running')])
				if (name === 'lxc-start' || name === 'lxc-pause') return ''
				throw new Error('unexpected ' + name)
			},
		},
	})
	await mod.procedures['containers.start'].run({name: 'web', hostId: hostB})
	assert.deepEqual(
		calls.filter((c) => c.name === 'lxc-start').map((c) => c.id),
		[hostB],
	)
	await mod.procedures['containers.pause'].run({name: 'web', hostId: hostB})
	assert.deepEqual(
		calls.filter((c) => c.name === 'lxc-pause').map((c) => c.id),
		[hostB],
	)
})

test('power without hostId refuses when the same name exists on two computers', async () => {
	const hostA = 'aaaaaaaaaaaa'
	const hostB = 'bbbbbbbbbbbb'
	const row = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, state: {network: {}}}
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			return ''
		},
		connector: {
			list: async () => [
				{id: hostA, name: 'A', online: true, allowed: {containers: true}, on: {containers: true}},
				{id: hostB, name: 'B', online: true, allowed: {containers: true}, on: {containers: true}},
			],
			call: async (_id, name) => {
				if (name === 'lxc-list') return JSON.stringify([row])
				throw new Error('unexpected ' + name)
			},
		},
	})
	await assert.rejects(
		() => mod.procedures['containers.start'].run({name: 'web'}),
		(err) => err.code === 'CONFLICT' && /more than one container named web/i.test(err.message),
	)
})

test('create on one server does not need a host when there is no swarm', async () => {
	const calls = []
	const mod = createContainers({
		run: async (args) => {
			calls.push(args)
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
	})
	assert.deepEqual(await mod.procedures['containers.create'].run({name: 'web', image: 'debian/12', diskGiB: 4}), {name: 'web'})
	assert.ok(calls.some((args) => args[0] === 'launch' && args[2] === 'web'))
})

test('create will not reuse a name that is already on another computer', async () => {
	let launched = false
	const hostId = 'abcdabcdabcd'
	const row = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}}
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'launch') launched = true
			if (args[0] === 'list') return JSON.stringify([row])
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, name) => {
				if (name === 'lxc-launch') launched = true
				if (name === 'lxc-list') return JSON.stringify([row])
				if (name === 'lxc-status') return JSON.stringify({available: true})
				return '[]'
			},
		},
	})
	await assert.rejects(
		() => mod.procedures['containers.create'].run({hostId, name: 'web', image: 'debian/12', diskGiB: 8}),
		(err) => err.code === 'CONFLICT' && /already a container named web/.test(err.message),
	)
	assert.equal(launched, false)
	let serverLaunched = false
	const local = createContainers({
		run: async (args) => {
			if (args[0] === 'launch') serverLaunched = true
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (_id, name) => {
				if (name === 'lxc-list') return JSON.stringify([row])
				if (name === 'lxc-status') return JSON.stringify({available: true})
				return '[]'
			},
		},
	})
	assert.deepEqual(await local.procedures['containers.create'].run({name: 'web', image: 'debian/12', diskGiB: 8}), {name: 'web'})
	assert.equal(serverLaunched, true)
})

test('create launches while another computer is offline', async () => {
	const launches = []
	const mod = createContainers({
		run: async (args) => {
			if (args[0] === 'launch') launches.push('server')
			if (args[0] === 'list') return '[]'
			if (args[0] === 'image') return JSON.stringify([DEB_IMG])
			return ''
		},
		connector: {
			list: async () => [
				{id: 'abcdabcdabcd', name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}},
				{id: 'bbbbbbbbbbbb', name: 'Den', online: false, allowed: {containers: true}, on: {containers: true}},
			],
			call: async (id, name) => {
				if (name === 'lxc-launch') {
					launches.push(id)
					return ''
				}
				if (id === 'bbbbbbbbbbbb') throw new Error('Den is offline right now')
				if (name === 'lxc-status') return JSON.stringify({available: true})
				if (name === 'lxc-list') return '[]'
				return '[]'
			},
		},
	})
	await mod.procedures['containers.create'].run({name: 'web', image: 'debian/12', diskGiB: 8})
	await mod.procedures['containers.create'].run({hostId: 'abcdabcdabcd', name: 'web', image: 'debian/12', diskGiB: 8})
	assert.deepEqual(launches, ['server', 'abcdabcdabcd'])
})

test('a job on one computer is not shown on another container with the same name', async () => {
	let release
	const hostId = 'abcdabcdabcd'
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-job-'))
	const row = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}}
	try {
		const mod = createContainers({
			backupsDir: dir,
			now: () => Date.UTC(2026, 10, 26, 18, 0, 0),
			run: async (args) => {
				if (args[0] === 'list') return JSON.stringify([row])
				if (args[0] === 'export') {
					await new Promise((r) => (release = r))
					return ''
				}
				return ''
			},
			connector: {
				list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
				call: async (_id, name) => {
					if (name === 'lxc-list') return JSON.stringify([row])
					return ''
				},
			},
		})
		await mod.procedures['containers.backup'].run({name: 'web', hostId: 'server'})
		const until = Date.now() + 1000
		while (!release && Date.now() < until) await new Promise((r) => setTimeout(r, 10))
		const rows = await mod.procedures['containers.list'].run()
		assert.equal(rows.find((item) => item.hostId === 'server').job, 'backing up')
		assert.equal(rows.find((item) => item.hostId === hostId).job, null)
	} finally {
		if (release) release()
		await rm(dir, {recursive: true, force: true})
	}
})

const HOST = 'abcdabcdabcd'
const settle = () => new Promise((r) => setTimeout(r, 30))

function remoteBox({rows, call, run, now, files, backupsDir, snapshots} = {}) {
	const hostId = HOST
	const calls = []
	const listed = rows ?? [
		{
			name: 'edge',
			type: 'container',
			status: 'Running',
			config: {'image.os': 'Debian', 'image.release': '12'},
			devices: {},
			expanded_devices: {root: {size: '8GiB'}},
			state: {network: {}},
			snapshots: snapshots ?? [],
		},
	]
	const mod = createContainers({
		run:
			run ??
			(async (args) => {
				if (args[0] === 'list') return '[]'
				if (args[0] === 'image') return JSON.stringify([DEB_IMG])
				if (args[0] === 'query') return JSON.stringify({environment: {server_version: '6', project: 'default'}})
				throw new Error('local incus ' + args.join(' '))
			}),
		now,
		files,
		backupsDir,
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name, args, timeout) => {
				calls.push({id, name, args, timeout})
				if (call) {
					const out = await call(id, name, args, timeout)
					if (out !== undefined) return out
				}
				if (name === 'lxc-status') return JSON.stringify({available: true, version: '6'})
				if (name === 'lxc-list') return JSON.stringify(listed)
				if (name === 'lxc-launch') return JSON.stringify({name: args?.name})
				if (name === 'lxc-first-setup') return JSON.stringify({ok: true})
				if (name === 'lxc-templates') return JSON.stringify([])
				return JSON.stringify({ok: true})
			},
		},
	})
	return {mod, calls, hostId, p: mod.procedures}
}

test('remote list keeps snapshots from the joined computer', async () => {
	const {p} = remoteBox({snapshots: [{name: 'edge/before-update', created_at: '2026-01-02T03:04:05Z'}]})
	const row = (await p['containers.list'].run()).find((c) => c.name === 'edge')
	assert.deepEqual(row.snapshots, [{name: 'before-update', createdAt: '2026-01-02T03:04:05Z'}])
	assert.equal(row.hostId, HOST)
})

test('snapshot create, restore and delete run on the computer that hosts the container', async () => {
	const {p, calls, hostId} = remoteBox()
	await assert.rejects(() => p['containers.snapshot'].run({name: 'edge', hostId, snapshot: 'bad name'}), /snapshot name/)
	assert.equal(calls.some((c) => c.name === 'lxc-snapshot'), false)
	await p['containers.snapshot'].run({name: 'edge', hostId, snapshot: 'before-update'})
	await p['containers.restoreSnapshot'].run({name: 'edge', hostId, snapshot: 'before-update'})
	await p['containers.deleteSnapshot'].run({name: 'edge', hostId, snapshot: 'before-update'})
	assert.deepEqual(
		calls.filter((c) => c.name === 'lxc-snapshot').map((c) => c.args),
		[
			{name: 'edge', snapshot: 'before-update', action: 'create'},
			{name: 'edge', snapshot: 'before-update', action: 'restore'},
			{name: 'edge', snapshot: 'before-update', action: 'delete'},
		],
	)
	assert.ok(calls.filter((c) => c.name === 'lxc-snapshot').every((c) => c.id === hostId && c.args.command === undefined))
	const allowAt = calls.findIndex((c) => c.name === 'lxc-allow-backups')
	const snapAt = calls.findIndex((c) => c.name === 'lxc-snapshot')
	assert.equal(allowAt >= 0 && snapAt > allowAt, true)
})

test('setRootPassword on a remote container uses first-setup, not a shell', async () => {
	const {p, calls, hostId} = remoteBox()
	await assert.rejects(() => p['containers.setRootPassword'].run({name: 'edge', hostId, password: 'short'}), /8 to 128/)
	await p['containers.setRootPassword'].run({name: 'edge', hostId, password: 'correct horse'})
	const setup = calls.find((c) => c.name === 'lxc-first-setup')
	assert.deepEqual(setup.args, {name: 'edge', password: 'correct horse'})
	assert.equal(setup.id, hostId)
	assert.equal(calls.some((c) => c.name === 'lxc-guest-exec'), false)
})

test('resources and options on a remote container use allowlisted config, and the disk does not shrink', async () => {
	const {p, calls, hostId} = remoteBox()
	await assert.rejects(() => p['containers.setResources'].run({name: 'edge', hostId, diskGiB: 4}), /grow but not shrink/)
	assert.equal(calls.some((c) => c.name === 'lxc-config'), false)
	await p['containers.setResources'].run({name: 'edge', hostId, cpus: 1, cpuAllowance: 50, cpuPriority: 3, memoryMiB: 512, swap: false, diskGiB: 16})
	await p['containers.setResources'].run({name: 'edge', hostId, cpuAllowance: null})
	await p['containers.setOptions'].run({name: 'edge', hostId, autostart: true, bootOrder: 10, bootDelay: 5, protected: true, notes: 'Pi-hole', tags: ['dns', 'Home']})
	await assert.rejects(() => p['containers.setOptions'].run({name: 'edge', hostId, notes: 'x'.repeat(2001)}), /2000/)
	await assert.rejects(() => p['containers.setOptions'].run({name: 'edge', hostId, tags: ['Not A Tag']}), /Tags/)
	const configs = calls.filter((c) => c.name === 'lxc-config')
	assert.deepEqual(configs[0].args, {
		name: 'edge',
		set: {
			'limits.cpu': '1',
			'limits.cpu.allowance': '50%',
			'limits.cpu.priority': '3',
			'limits.memory': '512MiB',
			'limits.memory.swap': 'false',
		},
		unset: [],
		diskGiB: 16,
	})
	assert.deepEqual(configs[1].args, {name: 'edge', set: {}, unset: ['limits.cpu.allowance']})
	assert.equal(configs[2].args.set['boot.autostart'], 'true')
	assert.equal(configs[2].args.set['boot.autostart.priority'], '10')
	assert.equal(configs[2].args.set['boot.autostart.delay'], '5')
	assert.equal(configs[2].args.set['security.protection.delete'], 'true')
	assert.equal(configs[2].args.set['user.modc.notes'], 'Pi-hole')
	assert.equal(configs[2].args.set['user.modc.tags'], 'dns,home')
	assert.ok(configs.every((c) => c.id === hostId && c.args.command === undefined))
})

test('a port on a remote container is published on that computer, and ignores this server’s containers', async () => {
	const hostId = HOST
	const calls = []
	const mod = createContainers({
		reservedPorts: [7780],
		run: async (args) => {
			if (args[0] === 'list') {
				return JSON.stringify([
					{
						name: 'local',
						type: 'container',
						status: 'Running',
						config: {},
						devices: {'port-tcp-8080': {type: 'proxy', listen: 'tcp:0.0.0.0:8080', connect: 'tcp:127.0.0.1:80'}},
						state: {network: {}},
					},
				])
			}
			throw new Error('local incus ' + args.join(' '))
		},
		connector: {
			list: async () => [{id: hostId, name: 'Kitchen', online: true, allowed: {containers: true}, on: {containers: true}}],
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'lxc-list') {
					return JSON.stringify([
						{
							name: 'edge',
							type: 'container',
							status: 'Running',
							config: {},
							devices: {'port-tcp-9000': {type: 'proxy', listen: 'tcp:0.0.0.0:9000', connect: 'tcp:127.0.0.1:80'}},
							state: {network: {}},
						},
					])
				}
				if (name === 'lxc-add-port' || name === 'lxc-remove-port' || name === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error('unexpected ' + name)
			},
		},
	})
	const p = mod.procedures
	await assert.rejects(() => p['containers.addPort'].run({name: 'edge', hostId, hostPort: 80, containerPort: 80}), /1024 or higher/)
	assert.equal(calls.some((c) => c.name === 'lxc-allow-backups'), false)
	await assert.rejects(() => p['containers.addPort'].run({name: 'edge', hostId, hostPort: 9000, containerPort: 80}), /edge already uses port 9000/)
	await p['containers.addPort'].run({name: 'edge', hostId, protocol: 'tcp', hostPort: 8080, containerPort: 80})
	await p['containers.removePort'].run({name: 'edge', hostId, protocol: 'udp', hostPort: 8080})
	assert.deepEqual(calls.find((c) => c.name === 'lxc-add-port').args, {name: 'edge', protocol: 'tcp', hostPort: 8080, containerPort: 80})
	assert.deepEqual(calls.find((c) => c.name === 'lxc-remove-port').args, {name: 'edge', protocol: 'udp', hostPort: 8080})
	assert.ok(calls.filter((c) => c.name.startsWith('lxc-')).every((c) => c.id === hostId))
	const allowAt = calls.findIndex((c) => c.name === 'lxc-allow-backups')
	const addAt = calls.findIndex((c) => c.name === 'lxc-add-port')
	assert.equal(allowAt >= 0 && addAt > allowAt, true)
})

test('files on a remote container are listed, pulled and pushed on that computer', async () => {
	const home = await mkdtemp(join(os.tmpdir(), 'remote-ct-files-'))
	try {
		await mkdir(join(home, 'Downloads'))
		const files = {resolve: async (v) => ({real: join(home, v.replace(/^\/Home/, ''))})}
		const staged = new Map()
		const {mod, p, calls, hostId} = remoteBox({
			files,
			call: async (_id, name, args) => {
				if (name === 'lxc-list-dir') return JSON.stringify({path: args.path, entries: [{name: 'hello.txt', type: 'file', size: 5}]})
				if (name === 'lxc-file-stage') {
					const token = '0123456789abcdef'
					staged.set(token, Buffer.from('hello'))
					return JSON.stringify({token, size: 5, name: 'hello.txt', dir: false})
				}
				if (name === 'lxc-file-chunk') {
					const buf = staged.get(args.token)
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
				}
				if (name === 'lxc-file-drop') {
					staged.delete(args.token)
					return JSON.stringify({ok: true})
				}
				if (name === 'lxc-push-file') return JSON.stringify({path: args.path})
				return undefined
			},
		})
		const dir = await p['containers.files'].run({name: 'edge', hostId, path: '/root'})
		assert.deepEqual(dir.entries, [{name: 'hello.txt', type: 'file', size: 5}])
		await assert.rejects(() => p['containers.files'].run({name: 'edge', hostId, path: '/root/../etc'}), /full path/)
		const copied = await mod.copyOutTo({name: 'edge', hostId, path: '/root/hello.txt'}, '/Home/Downloads')
		assert.equal(copied.path, '/Home/Downloads/hello.txt')
		assert.equal(await readFile(join(home, 'Downloads/hello.txt'), 'utf8'), 'hello')
		assert.equal(calls.some((c) => c.name === 'lxc-pull-file'), false)
		assert.equal(calls.some((c) => c.name === 'lxc-file-drop'), true)
		await mod.writeFile('edge', '/root/up.txt', Buffer.from('xyz'), hostId)
		const push = calls.find((c) => c.name === 'lxc-push-file')
		assert.equal(push.args.path, '/root/up.txt')
		assert.equal(Buffer.from(push.args.data, 'base64').toString(), 'xyz')
		assert.equal(push.args.command, undefined)
		assert.ok(calls.filter((c) => c.name.startsWith('lxc-')).every((c) => c.id === hostId))
		assert.equal(calls.some((c) => c.name === 'lxc-guest-exec'), false)
	} finally {
		await rm(home, {recursive: true, force: true})
	}
})

test('backups stay on the computer that hosts the container', async () => {
	let release
	const {p, calls, hostId} = remoteBox({
		now: () => Date.UTC(2026, 10, 26, 18, 0, 0),
		call: async (_id, name, args) => {
			if (name === 'lxc-backup') return JSON.stringify({file: args.file})
			if (name === 'lxc-backups') {
				return JSON.stringify([{file: 'edge--20261126T180000Z.tar.gz', name: 'edge', createdAt: '2026-11-26T18:00:00Z', size: 12}])
			}
			if (name === 'lxc-restore-backup') {
				await new Promise((r) => (release = r))
				return JSON.stringify({name: args.as})
			}
			if (name === 'lxc-delete-backup') return JSON.stringify({ok: true})
			return undefined
		},
	})
	const {file} = await p['containers.backup'].run({name: 'edge', hostId})
	assert.equal(file, 'edge--20261126T180000Z.tar.gz')
	await settle()
	const made = calls.find((c) => c.name === 'lxc-backup')
	assert.deepEqual(made.args, {name: 'edge', file})
	assert.ok(made.timeout >= 30 * 60_000)
	assert.deepEqual(await p['containers.backups'].run({name: 'edge', hostId}), [{file, name: 'edge', createdAt: '2026-11-26T18:00:00Z', size: 12}])
	await p['containers.restoreBackup'].run({file, as: 'edge-old', hostId})
	const pending = (await p['containers.list'].run()).find((c) => c.name === 'edge-old')
	assert.equal(pending.hostId, hostId)
	assert.equal(pending.pending, true)
	release()
	await settle()
	assert.deepEqual(calls.find((c) => c.name === 'lxc-restore-backup').args, {file, as: 'edge-old'})
	await p['containers.deleteBackup'].run({file, hostId})
	assert.deepEqual(calls.find((c) => c.name === 'lxc-delete-backup').args, {file})
	assert.ok(calls.filter((c) => /backup/.test(c.name)).every((c) => c.id === hostId))
})

test('clone and templates stay on the hosting computer and are not copied here', async () => {
	let release
	const {p, calls, hostId} = remoteBox({
		call: async (_id, name, args) => {
			if (name === 'lxc-copy') {
				await new Promise((r) => (release = r))
				return JSON.stringify({name: args.as})
			}
			if (name === 'lxc-templates') {
				return JSON.stringify([{alias: 'modc/base', name: 'base', os: 'debian', release: '12', size: 4, createdAt: null, from: 'edge'}])
			}
			if (name === 'lxc-publish' || name === 'lxc-delete-template' || name === 'lxc-launch') return JSON.stringify({ok: true, name: args?.name})
			return undefined
		},
	})
	await p['containers.clone'].run({name: 'edge', as: 'edge-2', hostId})
	const pending = (await p['containers.list'].run()).find((c) => c.name === 'edge-2')
	assert.equal(pending.hostId, hostId)
	assert.equal(pending.pending, true)
	release()
	await settle()
	assert.deepEqual(calls.find((c) => c.name === 'lxc-copy').args, {name: 'edge', as: 'edge-2'})
	assert.ok(calls.find((c) => c.name === 'lxc-copy').timeout >= 30 * 60_000)
	await assert.rejects(() => p['containers.create'].run({hostId, name: 'nope', image: 'template:modc/missing', diskGiB: 8}), /that computer/)
	await p['containers.create'].run({hostId, name: 'from-base', image: 'template:modc/base', diskGiB: 8})
	const launch = calls.find((c) => c.name === 'lxc-launch')
	assert.equal(launch.args.source, 'modc/base')
	assert.equal(String(launch.args.source).startsWith('images:'), false)
	await p['containers.saveTemplate'].run({name: 'edge', template: 'saved', hostId})
	await settle()
	assert.deepEqual(calls.find((c) => c.name === 'lxc-publish').args, {name: 'edge', template: 'saved'})
	const allowAt = calls.findIndex((c) => c.name === 'lxc-allow-backups')
	const publishAt = calls.findIndex((c) => c.name === 'lxc-publish')
	assert.equal(allowAt >= 0 && publishAt > allowAt, true)
	await p['containers.deleteTemplate'].run({template: 'base', hostId})
	assert.deepEqual(calls.find((c) => c.name === 'lxc-delete-template').args, {template: 'base'})
	assert.equal(calls.some((c) => c.args && c.args.command), false)
})

test('the container page sends sign-in, ports, backups and files to the hosting computer', async () => {
	const ui = [
		await readFile(new URL('../web/src/containers/CreateContainerSheet.tsx', import.meta.url), 'utf8'),
		await readFile(new URL('../web/src/containers/ContainerDetail.tsx', import.meta.url), 'utf8'),
	].join('\n')
	assert.doesNotMatch(ui, /Sign-in stays with the image/)
	assert.match(ui, /rootPassword: password \|\| undefined/)
	assert.match(ui, /sshKey: sshKey\.trim\(\) \|\| undefined/)
	assert.match(ui, /Applied on that computer/)
	assert.match(ui, /not stored/)
	assert.match(ui, /containers\.addPort[\s\S]{0,280}hostId/)
	assert.match(ui, /containers\.backup[\s\S]{0,180}hostId/)
	assert.match(ui, /kind: 'container'[\s\S]{0,240}hostId/)
	assert.doesNotMatch(ui, /Browse files/)
	const filesUi = await readFile(new URL('../web/src/screens/Files.tsx', import.meta.url), 'utf8')
	assert.match(filesUi, /containers\/files\/download\?[\s\S]{0,320}hostId/)
	assert.match(filesUi, /containers\/files\/upload\?[\s\S]{0,320}hostId/)
	assert.match(ui, /this server/)
	assert.match(ui, /hosts this container|hostLabel/)
	assert.doesNotMatch(ui, /Virtual machines/)
	const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	const download = server.slice(server.indexOf("'/api/containers/files/download'"), server.indexOf("'/api/containers/files/upload'"))
	const upload = server.slice(server.indexOf("'/api/containers/files/upload'"), server.indexOf("'/api/swarm/files/upload'"))
	assert.match(download, /hostId/)
	assert.match(upload, /hostId/)
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	const proxiedDown = app.slice(app.indexOf("'/containers/files/download'"), app.indexOf("'/containers/files/upload'"))
	const proxiedUp = app.slice(app.indexOf("'/containers/files/upload'"), app.indexOf("'/swarm/files/upload'"))
	assert.match(proxiedDown, /hostId/)
	assert.match(proxiedUp, /hostId/)
})
