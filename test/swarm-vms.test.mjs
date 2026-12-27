import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'
import {createUsb} from '../omarchyd/usb.mjs'

test('machines.list reports hostId server when the file has none', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-vms-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [{id: 'abcd1234', name: 'Old', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped'}]}))
	const m = createMachines({dataDir: data, run: async () => '', kvmDevice: join(root, 'no-kvm')})
	await m.ready
	const rows = await m.procedures['machines.list'].run()
	assert.equal(rows[0].hostId, 'server')
	const saved = JSON.parse(await readFile(join(data, 'machines', 'machines.json'), 'utf8'))
	assert.equal(saved.machines[0].hostId, 'server')
	await rm(root, {recursive: true, force: true})
})

async function waitUntil(fn, ms = 2000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (await fn()) return
		await new Promise((r) => setTimeout(r, 25))
	}
	throw new Error('timed out')
}

async function readyHarness(calls, {fail, holdFetch, fetchReport} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-create-'))
	const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64'
	const other = arch === 'arm64' ? 'amd64' : 'arm64'
	const catalog = {version: 1, images: [
		{id: 'debian-12', familyId: 'debian', name: 'Debian', version: '12', arch, kind: 'cloud', url: 'https://example.test/os.qcow2', sha256: 'ab'.repeat(32), sizeMb: 1, adminGroup: 'sudo'},
		{id: 'debian-12-other', familyId: 'debian', name: 'Debian', version: '12', arch: other, kind: 'cloud', url: 'https://example.test/os-other.qcow2', sha256: 'cd'.repeat(32), sizeMb: 1, adminGroup: 'sudo'},
	]}
	const seen = []
	const machines = createMachines({
		dataDir: join(root, 'data'),
		catalogUrl: 'https://example.test/catalog.json',
		fetchImpl: async () => ({ok: true, json: async () => catalog}),
		run: async (cmd, args) => {
			seen.push([cmd, ...(args ?? [])])
			if (cmd === 'openssl') return '$6$salt$hash\n'
			if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
			if (cmd === 'virsh' && args?.[0] === '--version') {
				if (fail === 'virsh-version') throw new Error('virsh missing')
				return '10.0.0\n'
			}
			if (cmd === 'virsh') throw new Error('local virsh')
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => ({percent: 0.5, step: 'download'}),
			call: async (id, name, args, _timeout, onProgress) => {
				if (name === fail) throw new Error('define failed')
				calls.push({id, name, args})
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch, threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga', 'virtio', 'none']}
				if (name === 'vm-fetch') {
					const report = fetchReport ? fetchReport() : {percent: 0.5, step: 'download'}
					onProgress?.(report)
					const hold = typeof holdFetch === 'function' ? holdFetch() : holdFetch
					if (hold) await hold
					return '/images/debian-12'
				}
				return 'ok'
			},
		},
	})
	await machines.ready
	return {root, machines, seen, arch}
}

test('remote create stores hostId and does not define locally', async () => {
	const calls = []
	const {machines, seen, arch} = await readyHarness(calls)
	const {id} = await machines.procedures['machines.create'].run(
		{hostId: 'abc123abc123', name: 'Box', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'},
		{auth: {role: 'owner', userId: 'owner'}},
	)
	assert.match(id, /^[a-f0-9]{8}$/)
	await waitUntil(async () => {
		const state = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)?.state
		return state !== 'installing' && state !== 'downloading'
	})
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
	assert.equal(row.hostId, 'abc123abc123')
	assert.notEqual(row.state, 'error')
	assert.ok(calls.some((c) => c.name === 'vm-fetch' && c.id === 'abc123abc123'))
	assert.ok(calls.some((c) => c.name === 'vm-define'))
	const seed = calls.find((c) => c.name === 'vm-seed')
	assert.ok(seed)
	const seedText = JSON.stringify(seed.args)
	assert.match(seedText, /qemu-guest-agent/)
	assert.match(seedText, /python3/)
	assert.match(seed.args.files['user-data'], /\["loginctl","enable-linger","chris"\]/)
	assert.equal(seedText.includes('install.sh'), false)
	assert.equal(seedText.includes('--token'), false)
	assert.equal(seedText.includes('hunter2'), false)
	assert.equal(seen.some((c) => c[0] === 'virsh' && c.includes('define')), false)
})

test('a remote image download says Downloading and the percent', async () => {
	let release = () => {}
	const holdFetch = new Promise((r) => (release = r))
	const calls = []
	const {machines, root} = await readyHarness(calls, {holdFetch})
	try {
		const {id} = await machines.procedures['machines.create'].run(
			{hostId: 'abc123abc123', name: 'Pull', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'},
			{auth: {role: 'owner'}},
		)
		await waitUntil(async () => {
			const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
			return row?.state === 'downloading' && row.installProgress === 50
		})
		release()
		await waitUntil(async () => {
			const state = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)?.state
			return state === 'running' || state === 'stopped' || state === 'error'
		})
		const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
		assert.notEqual(row.state, 'downloading')
		assert.notEqual(row.state, 'error')
		const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
		assert.match(server, /call: \(id, name, args, timeout, onProgress\) => connector\.call\(id, name, args, timeout, onProgress\)/)
	} finally {
		release()
		await rm(root, {recursive: true, force: true})
	}
})

test('two remote downloads on one computer keep their own percents', async () => {
	const gates = []
	let n = 0
	const calls = []
	const {machines, root} = await readyHarness(calls, {
		holdFetch: () => new Promise((resolve) => gates.push(resolve)),
		fetchReport: () => ({percent: n++ === 0 ? 0.2 : 0.81, step: 'download'}),
	})
	try {
		const owner = {auth: {role: 'owner'}}
		const {id: first} = await machines.procedures['machines.create'].run(
			{hostId: 'abc123abc123', name: 'One', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'},
			owner,
		)
		const {id: second} = await machines.procedures['machines.create'].run(
			{hostId: 'abc123abc123', name: 'Two', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'},
			owner,
		)
		await waitUntil(async () => {
			const rows = await machines.procedures['machines.list'].run()
			const a = rows.find((m) => m.id === first)
			const b = rows.find((m) => m.id === second)
			return a?.installProgress === 20 && b?.installProgress === 81
		})
	} finally {
		for (const release of gates) release()
		await rm(root, {recursive: true, force: true})
	}
})

test('remote create failure is an error row and not a local domain', async () => {
	const calls = []
	const {machines, seen} = await readyHarness(calls, {fail: 'vm-define'})
	const {id} = await machines.procedures['machines.create'].run(
		{hostId: 'abc123abc123', name: 'Bad', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'},
		{auth: {role: 'owner'}},
	)
	await waitUntil(async () => (await machines.procedures['machines.list'].run()).find((m) => m.id === id)?.state === 'error')
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
	assert.match(row.errorMessage, /define failed/)
	assert.equal(seen.some((c) => c[0] === 'virsh'), false)
})

test('a Home ISO is refused and a member cannot create remotely', async () => {
	const calls = []
	const {machines} = await readyHarness(calls)
	await assert.rejects(
		machines.procedures['machines.create'].run({hostId: 'abc123abc123', name: 'Iso', osId: 'local:/Home/win.iso', cores: 1, memoryGb: 1, diskSizeGb: 64, username: 'chris', password: 'hunter2'}, {auth: {role: 'owner'}}),
		(e) => e.code === 'PRECONDITION_FAILED' && /ISO is on this server/.test(e.message),
	)
	await assert.rejects(
		machines.procedures['machines.create'].run({hostId: 'abc123abc123', name: 'Nope', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'}, {auth: {role: 'member'}}),
		(e) => e.code === 'FORBIDDEN',
	)
	assert.equal(calls.some((c) => c.name === 'vm-fetch'), false)
})

test('hostId server still creates locally', async () => {
	const calls = []
	const {machines, seen} = await readyHarness(calls)
	const {id} = await machines.procedures['machines.create'].run({hostId: 'server', name: 'Here', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'}, {auth: {role: 'member'}})
	assert.match(id, /^[a-f0-9]{8}$/)
	assert.equal(calls.some((c) => c.name === 'vm-fetch' || c.name === 'vm-define'), false)
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
	assert.equal(row.hostId, 'server')
	assert.ok(seen.some((c) => c[0] === 'virsh' && c[1] === '--version'))
})

test('local create still throws when virsh --version fails', async () => {
	const calls = []
	const {machines} = await readyHarness(calls, {fail: 'virsh-version'})
	await assert.rejects(
		machines.procedures['machines.create'].run({hostId: 'server', name: 'Here', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, username: 'chris', password: 'hunter2'}, {auth: {role: 'member'}}),
		(e) => e.code === 'PRECONDITION_FAILED' && /libvirt and QEMU/.test(e.message),
	)
	assert.equal(calls.some((c) => c.name === 'vm-fetch' || c.name === 'vm-define'), false)
})

test('osImages returns both catalog architectures and the form keeps the host’s', async () => {
	const {machines, arch} = await readyHarness([])
	const images = await machines.procedures['machines.osImages'].run()
	const other = arch === 'arm64' ? 'amd64' : 'arm64'
	assert.ok(images.some((i) => i.id === 'debian-12' && i.arch === arch))
	assert.ok(images.some((i) => i.id === 'debian-12-other' && i.arch === other))
	const form = await readFile(new URL('../web/src/CreateMachine.tsx', import.meta.url), 'utf8')
	assert.match(form, /i\.arch === hostArch/)
})

test('an interrupted remote install is an error and is not resumed', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-cut-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [{id: 'abcd1234', name: 'Cut', hostId: 'abc123abc123', osId: 'debian-12', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'installing'}]}))
	const machines = createMachines({dataDir: data, run: async () => '', kvmDevice: join(root, 'no-kvm'), connector: {pair: async () => { throw new Error('no pair') }, list: async () => [], call: async () => 'ok', progress: () => null}})
	await machines.ready
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === 'abcd1234')
	assert.equal(row.state, 'error')
	assert.equal(row.errorMessage, 'Creating it was interrupted. Delete it and create it again.')
	await rm(root, {recursive: true, force: true})
})

const box = {id: 'abcd1234', name: 'Box', hostId: 'abc123abc123', osId: 'debian-12', cores: 1, memoryGb: 1, memoryMb: 1024, diskSizeGb: 8, mac: '52:54:00:11:22:33', cloudInit: {username: 'chris', hostname: 'box'}, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'}, {id: 'seed', role: 'seed', file: 'seed.iso', device: 'cdrom', bus: 'sata', format: 'raw'}]}, options: {agent: true}, boot: ['disk0'], portForwards: []}

async function readyWithBox(calls, {offline = false, state = 'running', freeGb = 40, answer, machine = box} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-box-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine]}))
	const machines = createMachines({
		dataDir: data,
		catalogUrl: fileURLToPath(new URL('../omarchyd/machine-catalog.json', import.meta.url)),
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: !offline, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (id, name, args) => {
				if (offline) throw new Error('offline')
				calls.push({id, name, args})
				if (answer) {
					const custom = answer(name, args)
					if (custom !== undefined) return custom
				}
				if (name === 'vm-state') return {'omarchy-abcd1234': state}
				if (name === 'vm-inspect') return {state, disks: [{file: 'disk.qcow2', virtualGb: 8, usedGb: 1}]}
				if (name === 'vm-stats') return ''
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb, videoModels: ['vga']}
				if (name === 'vm-usb-list') return {devices: [{vendorId: '10c4', productId: 'ea60', bus: '1', device: '4', serial: '0001', manufacturer: 'Silicon Labs', product: 'CP2102', name: 'CP2102'}]}
				if (name === 'vm-backup-list') return []
				if (name === 'vm-snap-list') return 'Snapshot list:\n1         before                  0  2024-01-01 00:00:00   00:00:00.000\n'
				if (name === 'vm-dumpxml') return ''
				if (name === 'vm-monitor') return 'status ok'
				return 'ok'
			},
		},
	})
	await machines.ready
	return {machines, root, data}
}

test('remote power, options, cloud-init, and uninstall use the host; a snapshot waits until the machine is shut down', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls)
	const auth = {auth: {role: 'owner'}}
	await machines.procedures['machines.start'].run({id: 'abcd1234'}, auth)
	assert.equal(calls.some((c) => c.name === 'vm-start' && c.args.guestId === 'abcd1234'), true)
	await machines.procedures['machines.updateOptions'].run({id: 'abcd1234', notes: 'hi'}, auth)
	assert.ok(calls.some((c) => c.name === 'vm-define'))
	await machines.procedures['machines.updateCloudInit'].run({id: 'abcd1234', username: 'chris', hostname: 'box', sshKeys: []}, auth)
	const seeded = calls.find((c) => c.name === 'vm-seed')
	assert.ok(seeded)
	const userData = seeded.args.files['user-data']
	assert.match(userData, /qemu-guest-agent/)
	assert.match(userData, /python3/)
	assert.match(userData, /systemctl/)
	assert.equal(userData.includes('secret-pass'), false)
	await assert.rejects(machines.procedures['machines.snapshot'].run({id: 'abcd1234', name: 's'}, auth), /Shut down Box first/)
	assert.equal(calls.some((c) => c.name === 'vm-ga-exec' && /--user-enroll-only|enable-linger/.test(JSON.stringify(c.args))), false)
	calls.length = 0
	await machines.procedures['machines.uninstall'].run({id: 'abcd1234'}, auth)
	assert.equal(calls[0].name, 'vm-undefine')
	const left = await machines.procedures['machines.list'].run()
	assert.equal(left.some((m) => m.id === 'abcd1234'), false)
})

test('restarting Alpine continues the connector wait and keeps the catalog shell', async () => {
	const calls = []
	const alpine = {...box, name: 'Alpine', osId: 'alpine-3.24.1-amd64'}
	const {machines} = await readyWithBox(calls, {machine: alpine})
	const auth = {auth: {role: 'owner'}}
	await machines.procedures['machines.restart'].run({id: 'abcd1234'}, auth)
	await waitUntil(async () => calls.some((c) => c.name === 'vm-ga-ping'))
	assert.equal(calls.some((c) => c.name === 'vm-ga-ping' && c.args?.guestId === 'abcd1234'), true)
	const tasks = await machines.procedures['machines.tasks'].run()
	assert.equal(tasks.some((t) => t.machineId === 'abcd1234' && t.type === 'connector' && t.status === 'running'), true)
	calls.length = 0
	await machines.procedures['machines.updateCloudInit'].run({id: 'abcd1234', username: 'chris', hostname: 'box', sshKeys: []}, auth)
	const userData = calls.find((c) => c.name === 'vm-seed')?.args?.files?.['user-data'] ?? ''
	assert.match(userData, /shell: \/bin\/ash/)
	assert.match(userData, /qemu-guest-agent-openrc/)
	assert.match(userData, /'sudo'/)
	const addAt = userData.indexOf('apk add')
	const startAt = userData.indexOf('rc-service qemu-guest-agent start')
	assert.ok(addAt >= 0 && startAt > addAt)
	assert.doesNotMatch(userData, /loginctl/)
	assert.doesNotMatch(userData, /systemctl/)
})

test('an old Up Linux machine keeps the wheel group and the python package', async () => {
	const calls = []
	const old = {...box, name: 'Up', osId: 'up-0.2.0-dev-amd64'}
	const {machines} = await readyWithBox(calls, {machine: old})
	await machines.procedures['machines.updateCloudInit'].run({id: 'abcd1234', username: 'chris', hostname: 'box', sshKeys: []}, {auth: {role: 'owner'}})
	const userData = calls.find((c) => c.name === 'vm-seed')?.args?.files?.['user-data'] ?? ''
	assert.match(userData, /groups: \[wheel\]/)
	assert.match(userData, /'python'/)
	assert.doesNotMatch(userData, /python3/)
	assert.doesNotMatch(userData, /groups: \[sudo\]/)
})

test('restarting Debian does not start a connector wait', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls)
	await machines.procedures['machines.restart'].run({id: 'abcd1234'}, {auth: {role: 'owner'}})
	// Give anything a restart starts in the background time to run.
	await new Promise((r) => setTimeout(r, 400))
	assert.equal(calls.some((c) => c.name === 'vm-ga-exec' && /--user-enroll-only|enable-linger/.test(JSON.stringify(c.args))), false)
	const tasks = await machines.procedures['machines.tasks'].run()
	assert.equal(tasks.some((t) => t.type === 'connector'), false)
})

test('remote list reads virsh state from the host and keeps the row when the host is offline', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls, {offline: true})
	const rows = await machines.procedures['machines.list'].run()
	assert.equal(rows[0].state, 'stopped')
	assert.equal(calls.some((c) => c.name === 'vm-state'), false)
})

test('remote list reads running from the host', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls)
	const rows = await machines.procedures['machines.list'].run()
	assert.equal(rows.find((m) => m.id === 'abcd1234').state, 'running')
	assert.ok(calls.some((c) => c.name === 'vm-state'))
})

test('remote define keeps linkDown', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls)
	await machines.procedures['machines.updateHardware'].run({id: 'abcd1234', linkDown: true}, {auth: {role: 'owner'}})
	const spec = calls.find((c) => c.name === 'vm-define')?.args?.spec
	assert.equal(spec.linkDown, true)
})

test('remote NixOS create writes config on host and mounts via sentinel source', async () => {
	const calls = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-nixos-'))
	const arch = os.arch() === 'arm64' ? 'arm64' : 'amd64'
	const catalog = {
		version: 1,
		images: [
			{
				id: 'modc-nixos-24.11',
				familyId: 'nixos',
				nixos: true,
				name: 'NixOS',
				version: '24.11',
				arch,
				kind: 'cloud',
				url: 'https://example.test/nixos.qcow2',
				sha256: 'ab'.repeat(32),
				sizeMb: 1,
				adminGroup: 'wheel',
			},
		],
	}
	const data = join(root, 'data')
	await mkdir(data, {recursive: true})
	const EXAMPLE = `{ config, pkgs, ... }:\n{\n  system.stateVersion = "24.11";\n}\n`
	const machines = createMachines({
		dataDir: data,
		catalogUrl: 'https://example.test/catalog.json',
		fetchImpl: async () => ({ok: true, json: async () => catalog}),
		run: async (cmd, args) => {
			if (cmd === 'openssl') return '$6$salt$hash\n'
			if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
			if (cmd === 'virsh' && args?.[0] === '--version') return '10.0.0\n'
			if (cmd === 'virsh') throw new Error('local virsh')
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => {
				throw new Error('no pair')
			},
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => ({percent: 0.5, step: 'download'}),
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch, threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
				if (name === 'vm-fetch') return '/images/modc-nixos'
				if (name === 'vm-write-nixos-config') return JSON.stringify({ok: true, path: '/tmp/share'})
				return 'ok'
			},
		},
	})
	await machines.ready
	const {id} = await machines.procedures['machines.create'].run(
		{
			hostId: 'abc123abc123',
			name: 'NixBox',
			osId: 'modc-nixos-24.11',
			cores: 1,
			memoryGb: 1,
			diskSizeGb: 8,
			username: 'chris',
			password: 'hunter2',
			nixosConfig: EXAMPLE,
		},
		{auth: {role: 'owner'}},
	)
	await waitUntil(async () => {
		const state = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)?.state
		return state !== 'installing' && state !== 'downloading'
	})
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === id)
	assert.notEqual(row.state, 'error')
	assert.equal(row.nixos, true)
	const write = calls.find((c) => c.name === 'vm-write-nixos-config')
	assert.ok(write)
	assert.equal(write.args.guestId, id)
	assert.match(write.args.configuration, /stateVersion/)
	const define = calls.find((c) => c.name === 'vm-define')
	assert.equal(define.args.spec.filesystems?.[0]?.source, 'nixos-config')
	assert.equal(define.args.spec.filesystems?.[0]?.target, 'modc-nixos-config')
	assert.equal(define.args.spec.filesystems?.[0]?.readonly, true)
	const localShare = join(data, 'nixos-configs', id, 'configuration.nix')
	await assert.rejects(() => readFile(localShare), (e) => e.code === 'ENOENT')
	await rm(root, {recursive: true, force: true})
})

test('remote NixOS setNixosConfig writes on the host', async () => {
	const calls = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-nixos-set-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const nixBox = {
		...box,
		nixos: true,
		osId: 'modc-nixos-24.11',
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'}],
		},
		boot: ['disk0'],
	}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [nixBox]}))
	const machines = createMachines({
		dataDir: data,
		run: async () => {
			throw new Error('local virsh')
		},
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => {
				throw new Error('no pair')
			},
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'vm-state') return {'omarchy-abcd1234': 'running'}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
				if (name === 'vm-write-nixos-config') return JSON.stringify({ok: true, path: '/tmp/share'})
				if (name === 'vm-read-nixos-config') {
					return JSON.stringify({config: '{ config, pkgs, ... }:\n{\n  system.stateVersion = "25.05";\n}\n', present: true})
				}
				return 'ok'
			},
		},
	})
	await machines.ready
	const updated = `{ config, pkgs, ... }:\n{\n  system.stateVersion = "25.05";\n}\n`
	const auth = {auth: {role: 'owner'}}
	const got = await machines.procedures['machines.setNixosConfig'].run({id: 'abcd1234', config: updated}, auth)
	const write = calls.find((c) => c.name === 'vm-write-nixos-config')
	assert.ok(write)
	assert.equal(write.args.guestId, 'abcd1234')
	assert.match(write.args.configuration, /25\.05/)
	assert.equal(got.present, true)
	assert.match(got.config, /25\.05/)
	await assert.rejects(
		() => machines.procedures['machines.setNixosConfig'].run({id: 'abcd1234', config: updated}, {auth: {role: 'member'}}),
		(e) => e.code === 'FORBIDDEN',
	)
	await rm(root, {recursive: true, force: true})
})

test('port forwards conflict only on the same host', async () => {
	const calls = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-ports-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const same = {...box, id: 'bbbb2222', name: 'Same', mac: '52:54:00:11:22:44', portForwards: [{id: 'p1', protocol: 'tcp', hostPort: 40023, guestPort: 22}]}
	const other = {...box, id: 'cccc3333', name: 'Other', hostId: 'def456def456', mac: '52:54:00:11:22:55', portForwards: [{id: 'p2', protocol: 'tcp', hostPort: 40022, guestPort: 22}]}
	const here = {...box, id: 'dddd4444', name: 'Here', hostId: 'server', mac: '52:54:00:11:22:66', portForwards: [{id: 'p3', protocol: 'tcp', hostPort: 40022, guestPort: 22}]}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [box, same, other, here]}))
	const machines = createMachines({
		dataDir: data,
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'vm-state') return {}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
				return 'ok'
			},
		},
	})
	await machines.ready
	const auth = {auth: {role: 'owner'}}
	await machines.procedures['machines.updateSettings'].run({id: 'abcd1234', portForwards: [{protocol: 'tcp', hostPort: 40022, guestPort: 22}]}, auth)
	await assert.rejects(
		machines.procedures['machines.updateSettings'].run({id: 'abcd1234', portForwards: [{protocol: 'tcp', hostPort: 40023, guestPort: 22}]}, auth),
		(e) => e.code === 'CONFLICT' && /already forwarded/.test(e.message),
	)
	await rm(root, {recursive: true, force: true})
})

test('a host coming online starts its onBoot guests and treats already active as success', async () => {
	const calls = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-boot-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const boot = {...box, options: {...box.options, onBoot: true}}
	const quiet = {...box, id: 'bbbb2222', name: 'Quiet', mac: '52:54:00:11:22:44', options: {agent: true}}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [boot, quiet]}))
	const machines = createMachines({
		dataDir: data,
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'vm-start') throw new Error('Domain is already active')
				return 'ok'
			},
		},
	})
	await machines.ready
	await machines.bootRemote('abc123abc123')
	assert.deepEqual(calls.filter((c) => c.name === 'vm-start').map((c) => c.args.guestId), ['abcd1234'])
	await machines.bootRemote('server')
	assert.equal(calls.filter((c) => c.name === 'vm-start').length, 1)
	const text = await readFile(new URL('../omarchyd/connector.mjs', import.meta.url), 'utf8')
	assert.match(text, /onOnline\(a\.id\)/)
	const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	assert.match(server, /onOnline: \(id\) => machines\.bootRemote\(id\)/)
	await rm(root, {recursive: true, force: true})
})

test('bootRemote masks Avahi when vm-start reports the default-off guest is already active', async () => {
	const calls = []
	const execs = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-boot-mdns-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const boot = {...box, options: {...box.options, onBoot: true}}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [boot]}))
	const machines = createMachines({
		dataDir: data,
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(root, 'no-kvm'),
		connectorAgentWaitMs: 250,
		connectorEnrollTimeoutMs: 250,
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (id, name, args) => {
				calls.push({id, name, args})
				if (name === 'vm-start') throw new Error('Domain is already active')
				if (name === 'vm-ga-ping') return {return: {}}
				if (name === 'vm-ga-exec') {
					execs.push(args)
					return {pid: 7}
				}
				if (name === 'vm-ga-status') return {exited: true, exitcode: 0, out: '', err: ''}
				return 'ok'
			},
		},
	})
	await machines.ready
	await machines.bootRemote('abc123abc123')
	const end = Date.now() + 2000
	while (Date.now() < end && !execs.some((row) => row?.path === 'systemctl' && Array.isArray(row.args) && row.args.includes('mask') && row.args.includes('avahi-daemon.service'))) {
		await new Promise((r) => setTimeout(r, 20))
	}
	assert.equal(execs.some((row) => row?.path === 'systemctl' && Array.isArray(row.args) && row.args.includes('mask') && row.args.includes('avahi-daemon.service')), true, 'already-active boot must still mask guest Avahi')
	await rm(root, {recursive: true, force: true})
})

test('bootRemote leaves Avahi alone when an already-active guest has LAN identity on', async () => {
	const execs = []
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-boot-lan-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const boot = {...box, lanIdentity: true, options: {...box.options, onBoot: true}}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [boot]}))
	const machines = createMachines({
		dataDir: data,
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(root, 'no-kvm'),
		connectorAgentWaitMs: 250,
		connectorEnrollTimeoutMs: 250,
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (_id, name, args) => {
				if (name === 'vm-start') throw new Error('Domain is already active')
				if (name === 'vm-ga-ping') return {return: {}}
				if (name === 'vm-ga-exec') {
					execs.push(args)
					return {pid: 7}
				}
				if (name === 'vm-ga-status') return {exited: true, exitcode: 0, out: '', err: ''}
				return 'ok'
			},
		},
	})
	await machines.ready
	await machines.bootRemote('abc123abc123')
	await new Promise((r) => setTimeout(r, 300))
	assert.equal(execs.some((row) => row?.path === 'systemctl' && Array.isArray(row.args) && row.args.includes('mask')), false)
	await rm(root, {recursive: true, force: true})
})

const auth = {auth: {role: 'owner'}}

test('remote disks, cd, and media stay on the hosting computer', async () => {
	const calls = []
	const running = await readyWithBox(calls)
	const added = await running.machines.procedures['machines.addDisk'].run({id: 'abcd1234', sizeGb: 2}, auth)
	assert.equal(added.diskId, 'disk1')
	const created = calls.find((c) => c.name === 'vm-disk-add')
	assert.equal(created.args.guestId, 'abcd1234')
	assert.equal(created.args.file, 'disk1.qcow2')
	assert.equal(created.args.sizeGb, 2)
	assert.ok(calls.some((c) => c.name === 'vm-define'))
	calls.length = 0
	await running.machines.procedures['machines.updateDisk'].run({id: 'abcd1234', diskId: 'disk1', cache: 'writeback'}, auth)
	assert.equal(calls.some((c) => c.name === 'vm-disk-add'), false)
	assert.ok(calls.some((c) => c.name === 'vm-define'))
	calls.length = 0
	await running.machines.procedures['machines.resizeDisk'].run({id: 'abcd1234', diskId: 'disk0', sizeGb: 10}, auth)
	const resized = calls.find((c) => c.name === 'vm-disk-resize')
	assert.equal(resized.args.file, 'disk.qcow2')
	assert.equal(resized.args.sizeGb, 10)
	assert.equal(resized.args.target, 'vda')
	const stopped = []
	const off = await readyWithBox(stopped, {state: 'shut off'})
	await off.machines.procedures['machines.addCdrom'].run({id: 'abcd1234'}, auth)
	assert.equal(stopped.find((c) => c.name === 'vm-blank-file')?.args?.file, 'cd0.iso')
	const defined = stopped.filter((c) => c.name === 'vm-define').at(-1)
	assert.equal(defined.args.spec.disks.find((d) => d.id === 'cd0').file, 'cd0.iso')
	await off.machines.procedures['machines.addDisk'].run({id: 'abcd1234', sizeGb: 1}, auth)
	stopped.length = 0
	await off.machines.procedures['machines.removeDisk'].run({id: 'abcd1234', diskId: 'disk1', deleteFile: true}, auth)
	assert.equal(stopped.find((c) => c.name === 'vm-disk-delete')?.args?.file, 'disk1.qcow2')
	await assert.rejects(
		off.machines.procedures['machines.setMedia'].run({id: 'abcd1234', diskId: 'cd0', iso: '/etc/hostname'}, auth),
		(e) => e.code === 'PRECONDITION_FAILED' && /ISO is on this server/.test(e.message),
	)
	await off.machines.procedures['machines.setMedia'].run({id: 'abcd1234', diskId: 'cd0', iso: 'cachyos-desktop-amd64'}, auth)
	const media = stopped.filter((c) => c.name === 'vm-define').at(-1)
	assert.equal(media.args.spec.disks.find((d) => d.id === 'cd0').file, 'image:cachyos-desktop-amd64')
	await rm(running.root, {recursive: true, force: true})
	await rm(off.root, {recursive: true, force: true})
})

test('remote addDisk uses the host free space and skips a missing report', async () => {
	const calls = []
	const tight = await readyWithBox(calls, {freeGb: 0})
	await assert.rejects(
		tight.machines.procedures['machines.addDisk'].run({id: 'abcd1234', sizeGb: 2}, auth),
		(e) => e.code === 'PRECONDITION_FAILED' && /Not enough free space/.test(e.message),
	)
	assert.equal(calls.some((c) => c.name === 'vm-disk-add'), false)
	const open = []
	const skip = await readyWithBox(open, {answer: (name) => (name === 'vm-status' ? {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, videoModels: ['vga']} : undefined)})
	const added = await skip.machines.procedures['machines.addDisk'].run({id: 'abcd1234', sizeGb: 2}, auth)
	assert.equal(added.diskId, 'disk1')
	assert.ok(open.some((c) => c.name === 'vm-disk-add'))
	await rm(tight.root, {recursive: true, force: true})
	await rm(skip.root, {recursive: true, force: true})
})

test('remote hibernate saves on the host and lists as hibernated once stopped', async () => {
	const calls = []
	const {machines, data, root} = await readyWithBox(calls)
	await machines.procedures['machines.hibernate'].run({id: 'abcd1234'}, auth)
	assert.equal(calls.some((c) => c.name === 'vm-managedsave' && c.args.guestId === 'abcd1234'), true)
	assert.equal(calls.some((c) => c.name === 'vm-ga-exec' && /user-enroll-only|enable-linger/.test(JSON.stringify(c.args))), false)
	const saved = JSON.parse(await readFile(join(data, 'machines', 'machines.json'), 'utf8'))
	assert.equal(saved.machines[0].hibernated, true)
	await rm(root, {recursive: true, force: true})
	const stopped = []
	const off = await readyWithBox(stopped, {state: 'shut off'})
	const raw = JSON.parse(await readFile(join(off.data, 'machines', 'machines.json'), 'utf8'))
	raw.machines[0].hibernated = true
	await writeFile(join(off.data, 'machines', 'machines.json'), JSON.stringify(raw))
	const again = createMachines({
		dataDir: off.data,
		run: async () => { throw new Error('local virsh') },
		kvmDevice: join(off.root, 'no-kvm'),
		connector: {
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (id, name, args) => {
				stopped.push({id, name, args})
				if (name === 'vm-state') return {'omarchy-abcd1234': 'shut off'}
				return 'ok'
			},
		},
	})
	await again.ready
	const row = (await again.procedures['machines.list'].run()).find((m) => m.id === 'abcd1234')
	assert.equal(row.state, 'hibernated')
	const details = await again.procedures['machines.details'].run({id: 'abcd1234'})
	assert.equal(details.state, 'hibernated')
	await rm(off.root, {recursive: true, force: true})
})

test('remote snapshots stay in the guest directory and refuse a running domain', async () => {
	const calls = []
	const running = await readyWithBox(calls)
	await assert.rejects(running.machines.procedures['machines.snapshot'].run({id: 'abcd1234', name: 'before'}, auth), /Shut down Box first to take a snapshot/)
	const stopped = []
	const off = await readyWithBox(stopped, {state: 'shut off'})
	const {machines} = off
	await machines.procedures['machines.snapshot'].run({id: 'abcd1234', name: 'before'}, auth)
	const created = stopped.find((c) => c.name === 'vm-snap-create')
	assert.equal(created.args.name, 'before')
	assert.deepEqual(created.args.files, ['disk.qcow2'])
	await machines.procedures['machines.revertSnapshot'].run({id: 'abcd1234', name: 'before'}, auth)
	assert.ok(stopped.some((c) => c.name === 'vm-snap-list' && c.args.file === 'disk.qcow2'))
	assert.ok(stopped.some((c) => c.name === 'vm-snap-apply' && c.args.name === 'before'))
	assert.ok(stopped.some((c) => c.name === 'vm-managedsave-remove'))
	await machines.procedures['machines.deleteSnapshot'].run({id: 'abcd1234', name: 'before'}, auth)
	assert.ok(stopped.some((c) => c.name === 'vm-snap-delete'))
	await rm(running.root, {recursive: true, force: true})
	await rm(off.root, {recursive: true, force: true})
})

test('remote backup clone and restore keep disks on that computer', async () => {
	const calls = []
	const remoteBackups = []
	const held = await readyWithBox(calls, {
		state: 'shut off',
		answer: (name, args) => {
			if (name === 'vm-backup') {
				remoteBackups.push({id: args.backupId, sourceId: args.guestId, name: 'Box', vmid: 100, createdAt: Date.now(), notes: args.meta?.notes ?? '', live: !!args.live, sizeBytes: 1})
				return 'ok'
			}
			if (name === 'vm-backup-list') return remoteBackups
		},
	})
	const {machines} = held
	const {backupId} = await machines.procedures['machines.backup'].run({id: 'abcd1234', notes: 'nightly'}, auth)
	assert.match(backupId, /^\d+-box-\d{8}-\d{6}$/)
	await waitUntil(() => calls.some((c) => c.name === 'vm-backup'))
	const backup = calls.find((c) => c.name === 'vm-backup')
	assert.equal(backup.args.guestId, 'abcd1234')
	assert.equal(backup.args.backupId, backupId)
	assert.equal(backup.args.live, false)
	assert.equal(backup.args.disks[0].file, 'disk.qcow2')
	assert.equal(JSON.stringify(backup.args.disks).includes('/'), false)
	assert.equal(JSON.stringify(backup.args.meta).includes('secret-pass'), false)
	const listed = await machines.procedures['machines.backups'].run({id: 'abcd1234'}, auth)
	assert.ok(listed.some((row) => row.id === backupId))
	const copy = await machines.procedures['machines.clone'].run({id: 'abcd1234', name: 'Box copy'}, auth)
	await waitUntil(async () => (await machines.procedures['machines.list'].run()).some((m) => m.id === copy.id && m.state !== 'installing'))
	const row = (await machines.procedures['machines.list'].run()).find((m) => m.id === copy.id)
	assert.equal(row.hostId, 'abc123abc123')
	assert.notEqual(row.state, 'error')
	const guestCopy = calls.find((c) => c.name === 'vm-guest-copy')
	assert.equal(guestCopy.args.sourceId, 'abcd1234')
	assert.equal(guestCopy.args.destId, copy.id)
	assert.deepEqual(guestCopy.args.disks, ['disk.qcow2'])
	assert.deepEqual(guestCopy.args.files, ['seed.iso'])
	await rm(held.root, {recursive: true, force: true})
})

test('remote monitor allowlist and host usb stay on that computer', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls)
	const out = await machines.procedures['machines.monitor'].run({id: 'abcd1234', command: 'info status'}, auth)
	assert.match(out.output, /status ok/)
	const mon = calls.find((c) => c.name === 'vm-monitor')
	assert.equal(mon.args.command, 'info status')
	assert.equal(mon.args.guestId, 'abcd1234')
	await assert.rejects(
		machines.procedures['machines.monitor'].run({id: 'abcd1234', command: 'migrate exec:cat /etc/passwd'}, auth),
		/isn’t available/,
	)
	const usb = await machines.procedures['machines.hostUsb'].run({id: 'abcd1234'}, auth)
	assert.equal(usb.devices[0].id, '10c4-ea60-0001')
	assert.equal(usb.devices[0].bus, '1')
	assert.equal(usb.devices[0].device, '4')
	assert.equal(usb.devices[0].vendorId, '10c4')
	await machines.procedures['machines.attachUsb'].run({id: 'abcd1234', deviceId: '10c4-ea60-0001'}, auth)
	const defined = calls.filter((c) => c.name === 'vm-define').at(-1)
	assert.equal(defined.args.spec.usbDevices[0].vendorId, '10c4')
	assert.equal(defined.args.spec.usbDevices[0].productId, 'ea60')
	const attached = calls.find((c) => c.name === 'vm-attach-device')
	assert.equal(attached.args.vendorId, '10c4')
	assert.equal(attached.args.serial, '0001')
	assert.equal(attached.args.xml, undefined)
	await machines.procedures['machines.detachUsb'].run({id: 'abcd1234', deviceId: '10c4-ea60-0001'}, auth)
	assert.ok(calls.some((c) => c.name === 'vm-detach-device' && c.args.productId === 'ea60'))
	const bindings = await machines.usbBindings()
	assert.equal(bindings.some((b) => b.id === 'abcd1234' && b.hostId === 'abc123abc123'), true)
	const local = createUsb({
		enumerate: async () => [{id: 'local', name: 'Local', vendorId: 'aaaa', productId: 'bbbb', serial: null, path: null, node: null}],
		guests: {bindings: async () => [{kind: 'machine', id: 'abcd1234', name: 'Box', hostId: 'abc123abc123', devices: [{id: '10c4-ea60-0001', name: 'CP2102', vendorId: '10c4', productId: 'ea60', serial: '0001'}], running: false, liveIds: []}, {kind: 'machine', id: 'localbox', name: 'Here', devices: [], running: false, liveIds: []}]},
	})
	const listed = await local.procedures['usb.list'].run()
	assert.equal(listed.devices.some((d) => d.id === '10c4-ea60-0001'), false)
	assert.equal(listed.devices.some((d) => d.id === 'local'), true)
})

test('the Devices panel asks the hosting computer for its sticks', async () => {
	const src = await readFile(new URL('../web/src/usb.tsx', import.meta.url), 'utf8')
	assert.match(src, /machines\.hostUsb/)
	assert.match(src, /machines\.attachUsb/)
	assert.match(src, /machines\.detachUsb/)
	assert.match(src, /list\.error && !devices\.length/)
	assert.match(src, /Plug a serial adapter or Zigbee stick into this server/)
	const machines = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	assert.match(machines, /hostId: m\.hostId/)
})

test('a member cannot start a remote guest', async () => {
	const {machines} = await readyWithBox([])
	await assert.rejects(
		machines.procedures['machines.start'].run({id: 'abcd1234'}, {auth: {role: 'member'}}),
		(e) => e.code === 'FORBIDDEN' && /owner/.test(e.message),
	)
})

test('uninstall while the host is offline keeps the row', async () => {
	const calls = []
	const {machines} = await readyWithBox(calls, {offline: true})
	await assert.rejects(
		machines.procedures['machines.uninstall'].run({id: 'abcd1234'}, {auth: {role: 'owner'}}),
		(e) => e.code === 'PRECONDITION_FAILED' && /was not deleted/.test(e.message),
	)
	const left = await machines.procedures['machines.list'].run()
	assert.equal(left.some((m) => m.id === 'abcd1234'), true)
	assert.equal(calls.some((c) => c.name === 'vm-undefine'), false)
})

test('Shut down on a joined computer turns off a guest that ignores it, after the grace period', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-shutdown-'))
	const data = join(root, 'data')
	const host = 'abc123abc123'
	const id = 'feed1234'
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [{id, hostId: host, hostState: 'running', name: 'Far', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, portForwards: [], createdAt: 1, mac: '52:54:00:aa:bb:cc', layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []}}]}))
	const calls = []
	let state = 'running'
	const machines = createMachines({
		dataDir: data,
		run: async () => '',
		kvmDevice: join(root, 'no-kvm'),
		shutdownGraceMs: 300,
		shutdownPollMs: 30,
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: host, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (_host, name) => {
				calls.push(name)
				if (name === 'vm-state') return {[`omarchy-${id}`]: state}
				if (name === 'vm-destroy') state = 'shut off'
				return 'ok'
			},
		},
	})
	try {
		await machines.ready
		await machines.procedures['machines.stop'].run({id}, {auth: {role: 'owner'}})
		assert.ok(calls.includes('vm-shutdown'), 'asks the guest first')
		assert.ok(!calls.includes('vm-destroy'), 'not forced at once')
		await waitUntil(() => calls.includes('vm-destroy'), 3000)
		assert.equal(state, 'shut off')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

async function remoteShutdownFixture() {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-shutdown-'))
	const data = join(root, 'data')
	const host = 'abc123abc123'
	const id = 'feed5678'
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [{id, hostId: host, hostState: 'running', name: 'Far', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, portForwards: [], createdAt: 1, mac: '52:54:00:aa:bb:cd', options: {onBoot: true}, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []}}]}))
	const calls = []
	const s = {state: 'running', offline: false}
	const machines = createMachines({
		dataDir: data,
		run: async () => '',
		kvmDevice: join(root, 'no-kvm'),
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		shutdownGraceMs: 300,
		shutdownPollMs: 30,
		connector: {
			pair: async () => { throw new Error('no pair') },
			list: async () => [{id: host, name: 'PC', online: !s.offline, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (_host, name) => {
				if (s.offline) throw new Error('PC is offline')
				calls.push(name)
				if (name === 'vm-state') return {[`omarchy-${id}`]: s.state}
				if (name === 'vm-destroy') s.state = 'shut off'
				if (name === 'vm-start') s.state = 'running'
				return 'ok'
			},
		},
	})
	await machines.ready
	return {root, id, host, calls, s, machines}
}

const remoteNotes = async (f) => (await f.machines.procedures['machines.tasks'].run()).filter((t) => t.machineId === f.id && t.type === 'shutdown-wait').map((t) => t.detail)
const asOwner = {auth: {role: 'owner'}}

test('a joined computer that goes offline during the wait gets its guest back untouched', async () => {
	const f = await remoteShutdownFixture()
	try {
		await f.machines.procedures['machines.stop'].run({id: f.id}, asOwner)
		// The guest ignores Shut down, so the owner restarts that computer; its start-on-boot guest comes back.
		f.s.offline = true
		await new Promise((r) => setTimeout(r, 100))
		f.s.offline = false
		f.s.state = 'running'
		await new Promise((r) => setTimeout(r, 600))
		assert.ok(!f.calls.includes('vm-destroy'), 'a guest that booted again is not turned off')
		assert.deepEqual(await remoteNotes(f), ['Shut down wasn’t finished: its state couldn’t be checked, so it wasn’t turned off. Use Stop to turn it off'])
	} finally {
		await rm(f.root, {recursive: true, force: true})
	}
})

test('a move refused during the wait leaves the wait running', async () => {
	const f = await remoteShutdownFixture()
	try {
		await f.machines.procedures['machines.stop'].run({id: f.id}, asOwner)
		await assert.rejects(f.machines.procedures['machines.move'].run({id: f.id, mode: 'live', hostId: 'server'}, asOwner))
		await waitUntil(() => f.calls.includes('vm-destroy'), 3000)
		assert.ok(f.calls.includes('vm-destroy'), 'still turned off after the grace period')
	} finally {
		await rm(f.root, {recursive: true, force: true})
	}
})

test('Shut down on a paused guest on a joined computer is refused', async () => {
	const f = await remoteShutdownFixture()
	try {
		f.s.state = 'paused'
		await assert.rejects(f.machines.procedures['machines.stop'].run({id: f.id}, asOwner), /Far is paused\. Resume it first, or use Stop\./)
		assert.ok(!f.calls.includes('vm-shutdown'))
	} finally {
		await rm(f.root, {recursive: true, force: true})
	}
})

test('Keep it on works for a guest on a joined computer, and needs the owner', async () => {
	const f = await remoteShutdownFixture()
	try {
		await f.machines.procedures['machines.stop'].run({id: f.id}, asOwner)
		await assert.rejects(f.machines.procedures['machines.cancelShutdown'].run({id: f.id}, {auth: {role: 'member'}}))
		await f.machines.procedures['machines.cancelShutdown'].run({id: f.id}, asOwner)
		await new Promise((r) => setTimeout(r, 600))
		assert.ok(!f.calls.includes('vm-destroy'))
		assert.deepEqual(await remoteNotes(f), ['Shut down cancelled'])
	} finally {
		await rm(f.root, {recursive: true, force: true})
	}
})

test('machine readiness after restart does not wait for a slow joined vm-state', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'swarm-ready-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({
		machines: [{id: 'abcd1234', name: 'Away', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, hostId: 'abc123abc123', state: 'running'}],
	}))
	let release
	const held = new Promise((resolve) => {
		release = resolve
	})
	const machines = createMachines({
		dataDir: data,
		run: async () => {
			throw new Error('local virsh')
		},
		kvmDevice: join(root, 'no-kvm'),
		connector: {
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			call: async (_id, name) => {
				if (name === 'vm-state') {
					await held
					return {'omarchy-abcd1234': 'running'}
				}
				return 'ok'
			},
		},
	})
	try {
		const winner = await Promise.race([
			machines.ready.then(() => 'ready'),
			new Promise((resolve) => setTimeout(() => resolve('blocked'), 400)),
		])
		assert.equal(winner, 'ready')
		release()
		await machines.ready
	} finally {
		release()
		await rm(root, {recursive: true, force: true})
	}
})
