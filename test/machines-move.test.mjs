import assert from 'node:assert/strict'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

const HOST = 'abc123abc123'

async function harness({agent, call, machine} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'move-vm-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	const guestDir = join(data, 'machines', 'vms', 'abcd1234')
	const row = typeof machine === 'function'
		? machine(guestDir)
		: {id: 'abcd1234', name: 'Desk', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId: 'server'}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [row]}))
	const machines = createMachines({
		dataDir: data,
		run: async (cmd) => (cmd === 'virsh' ? '10\n' : ''),
		kvmDevice: join(root, 'no-kvm'),
		connector: {
			list: async () => [agent],
			call: call ?? (async () => ({libvirt: true, freeGb: 40})),
		},
	})
	await machines.ready
	return {root, machines}
}

test('movePreview blocks a computer that cannot run virtual machines', async () => {
	const {root, machines} = await harness({agent: {id: HOST, name: 'PC', online: true, allowed: {vms: false}, on: {vms: false}}})
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline'})
		assert.equal(preview.grantOk, false)
		assert.equal(preview.offline.ok, false)
		assert.equal(preview.live.ok, false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('movePreview blocks a computer whose connector is stale', async () => {
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}, updateAvailable: true},
	})
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline'})
		assert.equal(preview.connectorCurrent, false)
		assert.equal(preview.offline.ok, false)
		assert.match(preview.live.reason, /connector/i)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a virtual machine move preview lists the usb device, shared folder, and passed-through disk', async () => {
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}},
		machine: (guestDir) => ({
			id: 'abcd1234',
			name: 'Desk',
			osId: 'debian',
			cores: 1,
			memoryGb: 1,
			diskSizeGb: 8,
			state: 'stopped',
			hostId: 'server',
			usbDevices: [{id: 'usb-1', name: 'Backup disk'}],
			filesystems: [{source: '/mnt/media/movies'}],
			layout: {
				firmware: 'bios',
				machineType: 'q35',
				nic: 'virtio',
				video: 'vga',
				disks: [
					{id: 'disk0', file: join(guestDir, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2'},
					{id: 'data', file: '/dev/sdb', device: 'disk', bus: 'virtio', format: 'raw'},
				],
			},
		}),
	})
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline'})
		assert.deepEqual((preview.lent ?? []).map((item) => item.id), ['folder:/mnt/media/movies', 'disk:/dev/sdb', 'usb:usb-1'])
		assert.equal((preview.lent ?? []).some((item) => String(item.path).endsWith('.qcow2')), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

function lentMachine(guestDir) {
	return {
		id: 'abcd1234',
		name: 'Desk',
		osId: 'debian',
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 8,
		state: 'stopped',
		hostId: 'server',
		usbDevices: [{id: 'usb-1', name: 'Backup disk'}],
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [
				{id: 'disk0', file: join(guestDir, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2'},
				{id: 'data', file: '/dev/sdb', device: 'disk', bus: 'virtio', format: 'raw'},
			],
		},
	}
}

test('start now asks the new computer nothing about the old disk', async () => {
	const calls = []
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}},
		machine: lentMachine,
		call: async (id, name, args) => {
			calls.push({id, name, args})
			return {libvirt: true, freeGb: 40}
		},
	})
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline', choice: 'start'})
		assert.equal(preview.storage?.ready, true)
		assert.deepEqual(preview.storage?.attachments ?? [], [])
		assert.equal(calls.some((call) => call.name === 'app-storage-check'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('move the disk yourself is ready only from the folder the new computer reports', async () => {
	const calls = []
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}},
		machine: lentMachine,
		call: async (id, name, args) => {
			calls.push({id, name, args})
			if (name === 'app-storage-check') {
				const places = (args?.places ?? []).map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 100}))
				const devices = (args?.devices ?? []).map((item) => ({id: item.id, present: true}))
				return {places, sizes: [], devices}
			}
			return {libvirt: true, freeGb: 40}
		},
	})
	try {
		const waiting = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline', choice: 'relocate', destinations: {}})
		assert.equal(waiting.storage?.ready, false)
		assert.equal(calls.some((call) => call.name === 'app-storage-check'), false)
		const ready = await machines.procedures['machines.movePreview'].run({
			id: 'abcd1234',
			hostId: HOST,
			mode: 'offline',
			choice: 'relocate',
			destinations: {'folder:/mnt/media/movies': '/mnt/new/movies', 'disk:/dev/sdb': '/mnt/new/disk', 'usb:usb-1': 'usb-new'},
		})
		assert.equal(ready.storage?.ready, true)
		assert.deepEqual(ready.storage?.attachments?.map((item) => item.path).filter(Boolean).sort(), ['/mnt/new/disk', '/mnt/new/movies'])
		assert.equal(ready.storage?.attachments?.find((item) => item.id === 'usb:usb-1')?.device, 'usb-new')
		const asked = calls.filter((call) => call.name === 'app-storage-check')
		const paths = asked.flatMap((call) => [...(call.args?.places ?? []), ...(call.args?.sizes ?? [])].map((item) => item.path))
		assert.deepEqual(paths.sort(), ['/mnt/new/disk', '/mnt/new/movies'])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a usb device is ready only when the typed device is present on the new computer', async () => {
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}},
		machine: lentMachine,
		call: async (_id, name, args) => {
			if (name === 'app-storage-check') {
				const device = args?.devices?.[0]?.device
				return {places: [], sizes: [], devices: [{id: 'usb:usb-1', present: device === 'usb-new'}]}
			}
			return {libvirt: true, freeGb: 40}
		},
	})
	try {
		const missing = await machines.procedures['machines.movePreview'].run({
			id: 'abcd1234',
			hostId: HOST,
			mode: 'offline',
			choice: 'relocate',
			destinations: {'usb:usb-1': 'usb-1', 'folder:/mnt/media/movies': '/mnt/new/movies', 'disk:/dev/sdb': '/mnt/new/disk'},
		})
		assert.equal(missing.storage?.attachments?.some((item) => item.device === 'usb-1'), false)
		const ready = await machines.procedures['machines.movePreview'].run({
			id: 'abcd1234',
			hostId: HOST,
			mode: 'offline',
			choice: 'relocate',
			destinations: {'usb:usb-1': 'usb-new', 'folder:/mnt/media/movies': '/mnt/new/movies', 'disk:/dev/sdb': '/mnt/new/disk'},
		})
		assert.equal(ready.storage?.attachments?.find((item) => item.id === 'usb:usb-1')?.device, 'usb-new')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('movePreview allows Offline when the destination can hold the machine', async () => {
	const {root, machines} = await harness({
		agent: {id: HOST, name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}},
	})
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: HOST, mode: 'offline'})
		assert.equal(preview.offline.ok, true)
		assert.equal(preview.live.ok, false)
		assert.equal(preview.grantOk, true)
		assert.ok(preview.bytes > 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

const A = 'abc123abc123'
const B = 'def456def456'

function agent(id, extra = {}) {
	return {id, name: id, online: true, allowed: {vms: true}, on: {vms: true}, ...extra}
}

async function moveHarness(machine, {failImport = false, running = false, holdBackup = null, storage = null, onCall, isOwner = () => true, leftoverDest = false, failDestroy = false, failUndefine = false, failUndefineOnce = false, failListAfterDestroy = false, stream = false, blobs: blobOverride = null, pushError = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'move-vm-run-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine]}))
	const calls = []
	const qemuImg = []
	const virshCalls = []
	const runCalls = []
	let domainState = running ? 'running' : 'shut off'
	let defined = machine.hostId === 'server' || leftoverDest
	let destroyFailed = false
	let undefineFailsLeft = failUndefineOnce ? 3 : 0
	const destGuests = new Set()
	const blobs = blobOverride ?? {'disk0.qcow2': Buffer.from('disk-bytes'), 'machine.json': Buffer.from('{"ok":true}')}
	const streams = []
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args = []) => {
			runCalls.push({cmd, args: [...args]})
			if (cmd === 'qemu-img') {
				qemuImg.push([...args])
				if (args[0] === 'convert') await writeFile(args[args.length - 1], 'disk-bytes')
				return ''
			}
			if (cmd === 'virsh') {
				virshCalls.push([...args])
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') {
					if (failListAfterDestroy && destroyFailed) throw new Error('list failed')
					if (!defined) return ` Id   Name   State\n------------------\n`
					return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   ${domainState}\n`
				}
				if (verb === 'suspend') domainState = 'paused'
				if (verb === 'destroy') {
					if (failDestroy) {
						destroyFailed = true
						throw new Error('destroy failed')
					}
					domainState = 'shut off'
				}
				if (verb === 'undefine') {
					if (failUndefine) throw new Error('undefine failed')
					if (undefineFailsLeft > 0) {
						undefineFailsLeft -= 1
						throw new Error('undefine failed')
					}
					defined = false
				}
				if (verb === 'define') {
					if (!defined) domainState = 'shut off'
					defined = true
				}
				if (verb === 'resume' || verb === 'start') domainState = 'running'
				return '10\n'
			}
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		isOwner,
		connector: {
			list: async () => [agent(A), agent(B)],
			...(stream
				? {
						pullBackup: async (agentId, input, writeChunk) => {
							streams.push({op: 'pull', id: agentId, input})
							const buf = blobs[input.name]
							if (!buf) throw new Error('That backup doesn’t exist')
							await writeChunk(buf)
							return {size: buf.length}
						},
						pushBackup: async (agentId, input, size, readChunk) => {
							streams.push({op: 'push', id: agentId, input, size})
							if (pushError) throw pushError
							let got = 0
							while (got < size) {
								const chunk = await readChunk(Math.min(256 * 1024, size - got))
								got += chunk.length
							}
						},
					}
				: {}),
			call: async (id, name, args, timeout) => {
				calls.push({id, name, args, timeout})
				const answered = await onCall?.(id, name, args)
				if (answered !== undefined) return answered
				if (name === 'app-storage-check') return typeof storage === 'function' ? storage(args) : {places: [], sizes: [], devices: []}
				if (name === 'vm-migrate-probe') return {ok: true}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
				if (name === 'vm-state') return {'omarchy-abcd1234': running ? 'running' : 'shut off'}
				if (name === 'vm-suspend' || name === 'vm-resume' || name === 'vm-start') return 'ok'
				if (name === 'vm-backup') {
					if (holdBackup) await holdBackup
					return 'ok'
				}
				if (name === 'vm-backup-delete' || name === 'vm-drop-domain') return 'ok'
				if (name === 'vm-undefine') {
					destGuests.delete(id)
					return 'ok'
				}
				if (name === 'vm-define') {
					if (!destGuests.has(id)) throw new Error('That disk isn’t on this computer')
					return 'ok'
				}
				if (name === 'vm-backup-files') return {files: Object.entries(blobs).map(([file, buf]) => ({name: file, size: buf.length}))}
				if (name === 'vm-backup-chunk') {
					const buf = blobs[args.name]
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return {data: slice.toString('base64'), bytes: slice.length}
				}
				if (name === 'vm-backup-put') return 'ok'
				if (name === 'vm-backup-import') {
					if (failImport) throw new Error('import failed')
					destGuests.add(id)
					return 'ok'
				}
				if (name === 'vm-read-nixos-config') return {config: '{ config, pkgs, ... }: {\n  system.stateVersion = "24.11";\n}\n', present: true}
				if (name === 'vm-write-nixos-config') return {ok: true}
				throw new Error(`unexpected ${name}`)
			},
		},
	})
	await machines.ready
	return {root, machines, calls, qemuImg, virshCalls, runCalls, streams}
}

const stopped = {id: 'abcd1234', name: 'Desk', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'stopped', hostId: A, portForwards: [{protocol: 'tcp', hostPort: 40000, guestPort: 22}]}

test('a virtual machine move between joined computers streams the disk instead of chunking it', async () => {
	const {root, machines, calls, streams} = await moveHarness(stopped, {stream: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(streams.some((row) => row.op === 'pull' && row.id === A && row.input.backupId === 'move-abcd1234' && row.input.name === 'disk0.qcow2'), true)
		assert.equal(streams.some((row) => row.op === 'push' && row.id === B && row.input.backupId === 'move-abcd1234' && row.input.name === 'disk0.qcow2'), true)
		assert.equal(calls.filter((c) => c.name === 'vm-backup-chunk').length, 0)
		assert.equal(calls.filter((c) => c.name === 'vm-backup-put').length, 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a joined-computer move ignores a backup name that is not part of the disk copy', async () => {
	const {root, machines, streams} = await moveHarness(stopped, {
		stream: true,
		onCall: async (id, name) => {
			if (name === 'vm-backup-files') return {files: [{name: '../../outside', size: 4}, {name: 'disk0.qcow2', size: 10}, {name: 'machine.json', size: 11}]}
		},
	})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(streams.some((row) => row.input?.name === '../../outside'), false)
		assert.equal(streams.some((row) => row.op === 'pull' && row.input.name === 'disk0.qcow2'), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a streamed move that falls back does not count the same bytes twice', async () => {
	const progress = []
	const disk = Buffer.alloc(300 * 1024, 7)
	const {root, machines, calls} = await moveHarness(stopped, {
		stream: true,
		blobs: {'disk0.qcow2': disk, 'machine.json': Buffer.from('{"ok":true}')},
		pushError: new Error('Unknown action'),
	})
	machines.bindJobs({
		begin: async () => ({id: 'job-1'}),
		progress: async (_auth, _id, done, total) => {
			progress.push({done, total})
		},
		finish: async () => {},
	})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'}, {auth: {userId: 'owner'}})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(calls.some((c) => c.name === 'vm-backup-put'), true)
		assert.equal(progress.length > 0, true)
		assert.equal(progress.every((row) => !row.total || row.done <= row.total), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('offline move keeps the same id and lands on the destination', async () => {
	const {root, machines, calls} = await moveHarness(stopped)
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((m) => m.id === 'abcd1234')
		assert.equal(row.hostId, B)
		assert.equal(row.layout.disks.find((d) => d.id === 'disk0').file, 'disk.qcow2')
		assert.equal(row.portForwards[0].hostPort, 40000)
		const imported = calls.find((c) => c.name === 'vm-backup-import')
		assert.equal(imported.id, B)
		assert.equal(imported.args.guestId, 'abcd1234')
		assert.equal(imported.args.backupId, 'move-abcd1234')
		assert.equal(calls.filter((c) => c.name === 'vm-backup-put' && c.id === B).length > 0, true)
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === A), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('start now leaves the usb device and the passed-through disk off the new computer', async () => {
	const machine = {
		...stopped,
		usbDevices: [{id: 'usb-1', name: 'Backup disk'}],
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [
				{id: 'disk0', file: '/var/lib/machines/abcd1234/disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'},
				{id: 'data', file: '/dev/sdb', device: 'disk', bus: 'virtio', format: 'raw'},
			],
		},
	}
	const {root, machines} = await moveHarness(machine)
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline', choice: 'start'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((item) => item.id === 'abcd1234')
		assert.deepEqual(row.usbDevices, [])
		assert.equal((row.filesystems ?? []).some((share) => share.source === '/mnt/media/movies'), false)
		assert.equal(row.layout.disks.some((disk) => disk.file === 'disk.qcow2'), true)
		assert.equal(row.layout.disks.some((disk) => disk.id === 'data' || String(disk.file).includes('sdb')), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('move the disk yourself keeps the qcow2 and records the paths the new computer confirmed', async () => {
	const machine = {
		...stopped,
		usbDevices: [{id: 'usb-1', name: 'Backup disk'}],
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [
				{id: 'disk0', file: '/var/lib/machines/abcd1234/disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'},
				{id: 'data', file: '/dev/sdb', device: 'disk', bus: 'virtio', format: 'raw'},
			],
		},
	}
	const {root, machines} = await moveHarness(machine, {
		storage: (args) => ({
			places: (args?.places ?? []).map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 100})),
			sizes: [],
			devices: (args?.devices ?? []).map((item) => ({id: item.id, present: item.device === 'usb-new', vendorId: '0781', productId: '5581', serial: 'DISK1'})),
		}),
	})
	try {
		await machines.procedures['machines.move'].run({
			id: 'abcd1234',
			hostId: B,
			mode: 'offline',
			choice: 'relocate',
			destinations: {'folder:/mnt/media/movies': '/mnt/new/movies', 'disk:/dev/sdb': '/mnt/new/disk', 'usb:usb-1': 'usb-new'},
		})
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((item) => item.id === 'abcd1234')
		assert.deepEqual(row.usbDevices, [{id: 'usb-new', vendorId: '0781', productId: '5581', serial: 'DISK1'}])
		const sources = (row.filesystems ?? []).map((share) => share.source).sort()
		assert.deepEqual(sources, ['/mnt/new/disk', '/mnt/new/movies'])
		assert.equal(row.layout.disks.some((disk) => disk.file === 'disk.qcow2'), true)
		assert.equal(row.layout.disks.some((disk) => disk.id === 'data' || String(disk.file).includes('sdb')), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('copy the files sends the shared folder before the machine starts and leaves the old folder', async () => {
	const machine = {
		...stopped,
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [{id: 'disk0', file: '/var/lib/machines/abcd1234/disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'}],
		},
	}
	const {root, machines, calls} = await moveHarness(machine, {
		storage: (args) => ({
			places: (args?.places ?? []).map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 1000})),
			sizes: (args?.sizes ?? []).map((item) => ({id: item.id, bytes: 4})),
			devices: [],
		}),
		onCall: (id, name) => {
			if (name === 'app-folder-pack' && id === A) return {file: 'folder--1.tar.gz', size: 4}
			if (name === 'app-export-chunk') return {data: Buffer.from('clip').toString('base64'), bytes: 4}
			if (name === 'app-folder-begin' && id === B) return {file: 'folder--2.tar.gz'}
			if (name === 'app-import-chunk' || name === 'app-folder-unpack' || name === 'app-export-delete') return {ok: true, files: ['clip.bin']}
		},
	})
	try {
		await machines.procedures['machines.move'].run({
			id: 'abcd1234',
			hostId: B,
			mode: 'offline',
			choice: 'copy',
			destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
		})
		const pack = calls.find((call) => call.name === 'app-folder-pack')
		const unpack = calls.find((call) => call.name === 'app-folder-unpack')
		const defined = calls.findIndex((call) => call.name === 'vm-define')
		assert.equal(pack?.id, A)
		assert.equal(pack?.args?.path, '/mnt/media/movies')
		assert.ok(pack?.timeout >= 60 * 60_000)
		assert.equal(unpack?.id, B)
		assert.equal(unpack?.args?.path, '/mnt/new/movies')
		assert.equal(calls.indexOf(unpack) < defined, true)
		assert.equal(calls.some((call) => call.name === 'vm-start' && calls.indexOf(unpack) > calls.indexOf(call)), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((item) => item.id === 'abcd1234')
		assert.deepEqual((row.filesystems ?? []).map((share) => share.source), ['/mnt/new/movies'])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed folder copy removes the partial machine and the files it wrote', async () => {
	const machine = {
		...stopped,
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [{id: 'disk0', file: '/var/lib/machines/abcd1234/disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'}],
		},
	}
	const {root, machines, calls} = await moveHarness(machine, {
		storage: (args) => ({
			places: (args?.places ?? []).map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 1000})),
			sizes: (args?.sizes ?? []).map((item) => ({id: item.id, bytes: 4})),
			devices: [],
		}),
		onCall: (id, name) => {
			if (name === 'app-folder-pack' && id === A) return {file: 'folder--1.tar.gz', size: 4}
			if (name === 'app-export-chunk') return {data: Buffer.from('clip').toString('base64'), bytes: 4}
			if (name === 'app-folder-begin' && id === B) return {file: 'folder--2.tar.gz'}
			if (name === 'app-import-chunk') return {ok: true}
			if (name === 'app-folder-unpack') return {ok: true, files: ['clip.bin']}
			if (name === 'app-export-delete' || name === 'app-folder-clear') return {ok: true}
			if (name === 'vm-define') throw new Error('define failed')
		},
	})
	try {
		await assert.rejects(
			() => machines.procedures['machines.move'].run({
				id: 'abcd1234',
				hostId: B,
				mode: 'offline',
				choice: 'copy',
				destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
			}),
			/define failed/,
		)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((item) => item.id === 'abcd1234').hostId, A)
		assert.deepEqual(saved.machines.find((item) => item.id === 'abcd1234').filesystems, [{source: '/mnt/media/movies'}])
		const cleared = calls.find((call) => call.name === 'app-folder-clear')
		assert.equal(cleared?.id, B)
		assert.equal(cleared?.args?.path, '/mnt/new/movies')
		assert.deepEqual(cleared?.args?.files, ['clip.bin'])
		assert.equal(calls.some((call) => call.name === 'vm-undefine' && call.id === B), true)
		assert.equal(calls.some((call) => call.name === 'vm-undefine' && call.id === A), false)
		assert.equal(calls.some((call) => call.name === 'vm-start' && call.id === A), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed move of the disk starts the machine on the old computer', async () => {
	const {root, machines, calls} = await moveHarness(stopped, {failImport: true})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline', choice: 'relocate'}), /import failed/)
		assert.equal(calls.some((call) => call.name === 'vm-start' && call.id === A), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((item) => item.id === 'abcd1234').hostId, A)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('cancel starts the machine for the owner', async () => {
	const machine = {
		...stopped,
		filesystems: [{source: '/mnt/media/movies'}],
	}
	const {root, machines, calls} = await moveHarness(machine, {
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		onCall: (_id, name) => {
			if (name === 'vm-start') return 'ok'
			if (name === 'vm-state') return {'omarchy-abcd1234': 'running'}
		},
	})
	try {
		const back = await machines.procedures['machines.moveCancel'].run({
			id: 'abcd1234',
			expected: {hostId: A, paths: ['/mnt/media/movies'], devices: []},
		}, {auth: {role: 'owner'}})
		assert.equal(back.ok, true)
		assert.equal(calls.some((call) => call.name === 'vm-start' && call.id === A), true)
		await assert.rejects(() => machines.procedures['machines.moveCancel'].run({
			id: 'abcd1234',
			expected: {hostId: A, paths: ['/mnt/media/movies'], devices: []},
		}, {auth: {role: 'member'}}), /owner/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('cancel starts the machine on the old computer and checks the saved attachments', async () => {
	const machine = {
		...stopped,
		usbDevices: [{id: 'usb-1', name: 'Backup disk'}],
		filesystems: [{source: '/mnt/media/movies'}],
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [
				{id: 'disk0', file: '/var/lib/machines/abcd1234/disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'},
				{id: 'data', file: '/dev/sdb', device: 'disk', bus: 'virtio', format: 'raw'},
			],
		},
	}
	let started = false
	const {root, machines, calls} = await moveHarness(machine, {
		onCall: (_id, name) => {
			if (name === 'vm-start') {
				started = true
				return 'ok'
			}
			if (name === 'vm-state') return {'omarchy-abcd1234': started ? 'running' : 'shut off'}
		},
	})
	try {
		const back = await machines.procedures['machines.moveCancel'].run({
			id: 'abcd1234',
			expected: {hostId: A, paths: ['/mnt/media/movies', '/dev/sdb'], devices: ['usb:usb-1']},
		})
		assert.equal(back.ok, true)
		assert.equal(calls.some((call) => call.name === 'vm-start' && call.id === A), true)
		assert.equal(calls.some((call) => call.name === 'vm-state' && call.id === A), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((item) => item.id === 'abcd1234')
		assert.equal(row.hostId, A)
		assert.deepEqual(row.filesystems, [{source: '/mnt/media/movies'}])
		assert.deepEqual(row.usbDevices.map((device) => device.id), ['usb-1'])
		const changed = await machines.procedures['machines.moveCancel'].run({
			id: 'abcd1234',
			expected: {hostId: A, paths: [], devices: []},
		})
		assert.equal(changed.ok, false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed import leaves the machine on the source computer', async () => {
	const {root, machines, calls} = await moveHarness(stopped, {failImport: true})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'}), /import failed/)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, A)
		assert.equal(calls.some((c) => c.name === 'vm-define'), false)
		assert.equal(calls.some((c) => c.name === 'vm-start'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('movePreview allows Live when both computers can pause and copy', async () => {
	const {root, machines, calls} = await moveHarness(stopped)
	try {
		const preview = await machines.procedures['machines.movePreview'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.equal(preview.live.ok, true)
		assert.equal(preview.offline.ok, true)
		assert.equal(preview.live.reason, undefined)
		assert.deepEqual(
			calls.filter((c) => c.name === 'vm-migrate-probe').map((c) => c.id).sort(),
			[A, B],
		)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move pauses a running machine and starts it on the destination', async () => {
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {running: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const suspend = calls.findIndex((c) => c.name === 'vm-suspend' && c.id === A)
		const backup = calls.findIndex((c) => c.name === 'vm-backup' && c.id === A)
		const start = calls.findIndex((c) => c.name === 'vm-start' && c.id === B)
		assert.equal(suspend >= 0 && backup > suspend && start > backup, true)
		assert.equal(calls.some((c) => c.name === 'vm-resume'), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, B)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed live move resumes the machine on the source computer', async () => {
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {running: true, failImport: true})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}), /import failed/)
		assert.equal(calls.some((c) => c.name === 'vm-resume' && c.id === A), true)
		const destDrop = calls.findIndex((c) => c.name === 'vm-undefine' && c.id === B)
		const resume = calls.findIndex((c) => c.name === 'vm-resume' && c.id === A)
		assert.equal(resume >= 0 && destDrop > resume, true, 'the source must be resumed even if dest cleanup fails')
		assert.equal(calls.some((c) => c.name === 'vm-start'), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, A)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

const serverRunning = {
	...stopped,
	hostId: 'server',
	state: 'running',
	layout: {
		firmware: 'bios',
		machineType: 'q35',
		nic: 'virtio',
		video: 'vga',
		disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}],
	},
}

test('a live move copies the paused disk with a shared lock', async () => {
	const {root, machines, calls, qemuImg, virshCalls, runCalls} = await moveHarness(serverRunning, {running: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const suspend = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('suspend'))
		const convertAt = runCalls.findIndex((c) => c.cmd === 'qemu-img' && c.args[0] === 'convert')
		assert.equal(suspend >= 0 && convertAt > suspend, true)
		assert.equal(runCalls[suspend].args.includes('omarchy-abcd1234'), true)
		const converts = qemuImg.filter((args) => args[0] === 'convert')
		assert.equal(converts.length, 1)
		assert.equal(converts[0].includes('-U'), true)
		assert.equal(calls.some((c) => c.name === 'vm-start' && c.id === B), true)
		assert.equal(virshCalls.some((args) => args.includes('resume')), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}

	const failed = await moveHarness(serverRunning, {running: true, failImport: true})
	try {
		await assert.rejects(() => failed.machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}), /import failed/)
		assert.equal(failed.qemuImg.some((args) => args[0] === 'convert' && args.includes('-U')), true)
		assert.equal(failed.virshCalls.some((args) => args.includes('resume') && args.includes('omarchy-abcd1234')), true)
		assert.equal(failed.calls.some((c) => c.name === 'vm-start'), false)
		const saved = JSON.parse(await readFile(join(failed.root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, 'server')
	} finally {
		await rm(failed.root, {recursive: true, force: true})
	}
})

test('an offline move of a stopped VM keeps qemu-img’s lock on its disk', async () => {
	const {root, machines, qemuImg} = await moveHarness({...serverRunning, state: 'stopped'})
	try {
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'})
		const converts = qemuImg.filter((args) => args[0] === 'convert')
		assert.equal(converts.length, 1)
		assert.equal(converts[0].includes('-U'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a NixOS machine copies its configuration onto the destination', async () => {
	const {root, machines, calls} = await moveHarness({...stopped, osId: 'nixos', nixos: true})
	try {
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'})
		const write = calls.find((c) => c.name === 'vm-write-nixos-config' && c.args?.configuration)
		assert.equal(write.id, B)
		assert.match(write.args.configuration, /stateVersion/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

const remoteLayout = {
	firmware: 'bios',
	machineType: 'q35',
	nic: 'virtio',
	video: 'vga',
	disks: [
		{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8},
		{id: 'seed', role: 'seed', file: 'seed.iso', device: 'cdrom', bus: 'sata', format: 'raw'},
	],
}

test('a move onto this server gives libvirt the disk path', async () => {
	const {root, machines} = await moveHarness({...stopped, layout: remoteLayout, boot: ['disk0']})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'offline'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: 'server'})
		const dir = join(root, 'data', 'machines', 'vms', 'abcd1234')
		const disk = join(dir, 'disk.qcow2')
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((item) => item.id === 'abcd1234')
		assert.equal(row.hostId, 'server')
		assert.equal(row.layout.disks.find((d) => d.id === 'disk0').file, disk)
		assert.equal(row.layout.disks.find((d) => d.id === 'seed').file, join(dir, 'seed.iso'))
		const xml = await readFile(join(dir, 'domain.xml'), 'utf8')
		assert.ok(xml.includes(`<source file='${disk}'/>`))
		assert.ok(xml.includes(`<source startupPolicy='optional' file='${join(dir, 'seed.iso')}'/>`))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a server machine saved with a bare disk name is pointed at the file on load', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'move-vm-anchor-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(
		join(data, 'machines', 'machines.json'),
		JSON.stringify({machines: [{...stopped, hostId: 'server', layout: {...remoteLayout, disks: [...remoteLayout.disks, {id: 'disk1', file: '..', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 1}]}, boot: ['disk0']}]}),
	)
	const calls = []
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args) => {
			calls.push([cmd, ...(args ?? [])])
			return cmd === 'virsh' ? '10\n' : ''
		},
		kvmDevice: join(root, 'no-kvm'),
		connector: {list: async () => [], call: async () => ({})},
	})
	try {
		await machines.ready
		const dir = join(data, 'machines', 'vms', 'abcd1234')
		const disk = join(dir, 'disk.qcow2')
		const saved = JSON.parse(await readFile(join(data, 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines[0].layout.disks.find((d) => d.id === 'disk0').file, disk)
		assert.equal(saved.machines[0].layout.disks.find((d) => d.id === 'disk1').file, '..')
		const xml = await readFile(join(dir, 'domain.xml'), 'utf8')
		assert.ok(xml.includes(`<source file='${disk}'/>`))
		assert.equal(calls.some((args) => args[0] === 'virsh' && args.includes('define')), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a virtual machine move answers before the copy and keeps going', async () => {
	let releaseBackup
	const held = new Promise((resolve) => {
		releaseBackup = resolve
	})
	const {root, machines, calls} = await moveHarness(stopped, {holdBackup: held})
	try {
		const result = await Promise.race([
			machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'}, {req: {}}),
			new Promise((_, reject) => setTimeout(() => reject(new Error('the move waited for the copy')), 200)),
		])
		assert.deepEqual(result, {id: 'abcd1234', hostId: B, jobId: null})
		assert.equal(calls.some((call) => call.name === 'vm-undefine' && call.id === A), false)
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'offline'}, {req: {}}), /busy/)
		releaseBackup()
		const start = Date.now()
		while (!calls.some((call) => call.name === 'vm-undefine' && call.id === A)) {
			if (Date.now() - start > 5000) throw new Error('the move did not finish after the screen left')
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((row) => row.id === 'abcd1234').hostId, B)
	} finally {
		releaseBackup()
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move from this server destroys the paused source before undefine', async () => {
	const {root, machines, runCalls} = await moveHarness(serverRunning, {running: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const destroy = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('destroy') && c.args.includes('omarchy-abcd1234'))
		const undefine = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('undefine') && c.args.includes('omarchy-abcd1234'))
		assert.equal(destroy >= 0 && undefine > destroy, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move fails when the source domain cannot be removed', async () => {
	const {root, machines, calls, virshCalls} = await moveHarness(serverRunning, {running: true, failDestroy: true})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}), /source guest could not be stopped/)
		assert.equal(calls.some((c) => c.name === 'vm-start' && c.id === B), true)
		assert.equal(virshCalls.some((args) => args.includes('resume') && args.includes('omarchy-abcd1234')), true)
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, 'server')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move onto this server drops a leftover dest domain before start', async () => {
	const {root, machines, runCalls} = await moveHarness({...serverRunning, hostId: A}, {running: true, leftoverDest: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: 'server'})
		const destroy = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('destroy') && c.args.includes('omarchy-abcd1234'))
		const undefine = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('undefine') && c.args.includes('omarchy-abcd1234'))
		const imported = runCalls.findIndex((c) => c.cmd === 'qemu-img' && c.args[0] === 'convert')
		const define = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('define'))
		const start = runCalls.findIndex((c) => c.cmd === 'virsh' && c.args.includes('start') && c.args.includes('omarchy-abcd1234'))
		assert.equal(destroy >= 0 && undefine > destroy && imported > undefine && define > imported && start > define, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move keeps the destination when the joined source cannot be undefined', async () => {
	let sourceGone = false
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {
		running: true,
		onCall: (id, name) => {
			if (name === 'vm-undefine' && id === A) {
				sourceGone = true
				throw new Error('undefine failed')
			}
			if (name === 'vm-state' && id === A && sourceGone) return {'omarchy-abcd1234': 'shut off'}
		},
	})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(calls.some((c) => c.name === 'vm-start' && c.id === B), true)
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), false, 'dest must stay up after dest start')
		assert.equal(calls.some((c) => c.name === 'vm-resume' && c.id === A), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((m) => m.id === 'abcd1234')
		assert.equal(row.hostId, B)
		assert.equal(row.moveLeftover, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a move onto a joined computer still runs when the connector does not know vm-drop-domain', async () => {
	const {root, machines, calls} = await moveHarness(serverRunning, {
		running: true,
		onCall: (id, name) => {
			if (name === 'vm-drop-domain') throw new Error('Unknown action')
		},
	})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(calls.some((c) => c.name === 'vm-backup-import' && c.id === B), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed live move still resumes the source when dest cleanup throws', async () => {
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {
		running: true,
		failImport: true,
		onCall: (id, name) => {
			if (name === 'vm-undefine' && id === B) throw new Error('dest cleanup failed')
		},
	})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}), /import failed/)
		assert.equal(calls.some((c) => c.name === 'vm-resume' && c.id === A), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, A)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move from this server starts the source again if undefine fails after destroy', async () => {
	const {root, machines, virshCalls} = await moveHarness(serverRunning, {running: true, failUndefine: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(virshCalls.some((args) => args.includes('destroy') && args.includes('omarchy-abcd1234')), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, B)
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').moveLeftover, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Cleanup does not delete the guest folder while a move is running', async () => {
	let release
	const held = new Promise((resolve) => { release = resolve })
	const {root} = await moveHarness({...serverRunning, hostId: B, state: 'running'}, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	const disk = join(guest, 'disk.qcow2')
	const calls = []
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(disk, 'keep-me')
		await chmod(guest, 0o555)
		await writeFile(join(root, 'data', 'machines', 'machines.json'), JSON.stringify({
			machines: [{...serverRunning, hostId: B, moveLeftover: true, state: 'running'}],
		}))
		const machines = createMachines({
			dataDir: join(root, 'data'),
			run: async (cmd, args = []) => {
				if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args[args.length - 1], 'disk-bytes')
				if (cmd === 'virsh') {
					const verb = args[0] === '-c' ? args[2] : args[0]
					if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   running\n`
				}
				return cmd === 'virsh' ? '10\n' : ''
			},
			kvmDevice: join(root, 'no-kvm'),
			isOwner: () => true,
			connector: {
				list: async () => [agent(A), agent(B)],
				call: async (id, name, args) => {
					calls.push({id, name, args})
					if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
					if (name === 'vm-state') return {'omarchy-abcd1234': 'running'}
					if (name === 'vm-backup') {
						await held
						return 'ok'
					}
					if (name === 'vm-backup-delete' || name === 'vm-drop-domain' || name === 'vm-undefine' || name === 'vm-suspend' || name === 'vm-resume' || name === 'vm-start') return 'ok'
					if (name === 'vm-backup-files') return {files: [{name: 'disk0.qcow2', size: 10}, {name: 'machine.json', size: 11}]}
					if (name === 'vm-backup-chunk') return {data: Buffer.from('disk-bytes').toString('base64'), bytes: 10}
					if (name === 'vm-backup-put' || name === 'vm-backup-import' || name === 'vm-define') return 'ok'
					if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
					if (name === 'vm-migrate-probe') return {ok: true}
					return 'ok'
				},
			},
		})
		await machines.ready
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), true)
		const moving = machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'live'})
		const start = Date.now()
		while (!calls.some((c) => c.name === 'vm-backup' && c.id === B)) {
			if (Date.now() - start > 2000) throw new Error('the move did not start the copy')
			await new Promise((r) => setTimeout(r, 10))
		}
		await assert.rejects(() => machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'}))
		assert.equal(await readFile(disk, 'utf8'), 'keep-me')
		release()
		await moving.catch(() => {})
	} finally {
		release?.()
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('a move onto a joined computer still defines after leftover dest cleanup', async () => {
	const {root, machines, calls} = await moveHarness(serverRunning, {running: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const drop = calls.findIndex((c) => c.name === 'vm-drop-domain' && c.id === B)
		const imported = calls.findIndex((c) => c.name === 'vm-backup-import' && c.id === B)
		const define = calls.findIndex((c) => c.name === 'vm-define' && c.id === B)
		assert.equal(drop >= 0 && imported > drop && define > imported, true)
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move succeeds when the source guest folder cannot be removed', async () => {
	const {root, machines, calls, virshCalls} = await moveHarness(serverRunning, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
		await chmod(guest, 0o555)
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		assert.equal(calls.some((c) => c.name === 'vm-start' && c.id === B), true, 'dest must stay up after dest start')
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), false, 'dest must not be undefined after the source folder delete fails')
		assert.equal(virshCalls.some((args) => args.includes('resume') && args.includes('omarchy-abcd1234')), false)
		assert.equal(virshCalls.some((args) => args.includes('start') && args.includes('omarchy-abcd1234')), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((m) => m.id === 'abcd1234')
		assert.equal(row.hostId, B)
		assert.equal(row.moveLeftover, true)
		const tasks = await machines.procedures['machines.tasks'].run()
		assert.equal(tasks.some((t) => t.machineId === 'abcd1234' && t.type === 'cleanup' && t.status === 'running'), true)
		const leftovers = await machines.procedures['machines.moveLeftovers'].run()
		assert.equal(leftovers.some((item) => item.id === 'abcd1234'), true)
	} finally {
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('Cleanup retries the leftover source folder until the delete succeeds', async () => {
	const {root, machines} = await moveHarness(serverRunning, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
		await chmod(guest, 0o555)
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		await assert.rejects(() => machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'}))
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), true)
		await chmod(guest, 0o755)
		await machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').moveLeftover, undefined)
		const tasks = await machines.procedures['machines.tasks'].run()
		assert.equal(tasks.some((t) => t.machineId === 'abcd1234' && t.type === 'cleanup' && t.status === 'ok'), true)
	} finally {
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('machines ready retries a leftover source folder delete', async () => {
	const {root, machines} = await moveHarness(serverRunning, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
		await chmod(guest, 0o555)
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		await chmod(guest, 0o755)
		const again = createMachines({
			dataDir: join(root, 'data'),
			run: async (cmd) => (cmd === 'virsh' ? '10\n' : ''),
			kvmDevice: join(root, 'no-kvm'),
			isOwner: () => true,
			connector: {
				list: async () => [agent(A), agent(B)],
				call: async () => ({libvirt: true, freeGb: 40}),
			},
		})
		await again.ready
		assert.equal((await again.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), false)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').moveLeftover, undefined)
	} finally {
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('leftover cleanup leaves the live folder after the guest moves back here', async () => {
	const {root, machines} = await moveHarness(serverRunning, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	const disk = join(guest, 'disk.qcow2')
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(disk, 'disk-bytes')
		await chmod(guest, 0o555)
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		await chmod(guest, 0o755)
		const back = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'live'})
		assert.deepEqual(back, {id: 'abcd1234', hostId: 'server'})
		assert.equal(await readFile(disk, 'utf8'), 'disk-bytes')
		await machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		assert.equal(await readFile(disk, 'utf8'), 'disk-bytes')
		const again = createMachines({
			dataDir: join(root, 'data'),
			run: async (cmd, args = []) => {
				if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args[args.length - 1], 'disk-bytes')
				if (cmd === 'virsh') {
					const verb = args[0] === '-c' ? args[2] : args[0]
					if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   running\n`
				}
				return cmd === 'virsh' ? '10\n' : ''
			},
			kvmDevice: join(root, 'no-kvm'),
			isOwner: () => true,
			connector: {
				list: async () => [agent(A), agent(B)],
				call: async () => ({libvirt: true, freeGb: 40}),
			},
		})
		await again.ready
		assert.equal(await readFile(disk, 'utf8'), 'disk-bytes')
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, 'server')
	} finally {
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move fails when the source state cannot be read after cleanup fails', async () => {
	const {root, machines, calls, virshCalls} = await moveHarness(serverRunning, {running: true, failDestroy: true, failListAfterDestroy: true})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}))
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), true)
		assert.equal(virshCalls.some((args) => args.includes('resume') && args.includes('omarchy-abcd1234')), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, 'server')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move fails when the joined source state cannot be read after undefine fails', async () => {
	let sourceUndefineTried = false
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {
		running: true,
		onCall: (id, name) => {
			if (name === 'vm-undefine' && id === A) {
				sourceUndefineTried = true
				throw new Error('undefine failed')
			}
			if (name === 'vm-state' && id === A && sourceUndefineTried) throw new Error('state failed')
		},
	})
	try {
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'}))
		assert.equal(calls.some((c) => c.name === 'vm-undefine' && c.id === B), true)
		assert.equal(calls.some((c) => c.name === 'vm-resume' && c.id === A), true)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, A)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a live move onto this server keeps a joined source leftover', async () => {
	let sourceGone = false
	let sourceUndefines = 0
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {
		running: true,
		onCall: (id, name) => {
			if (name === 'vm-undefine' && id === A) {
				sourceUndefines += 1
				if (sourceUndefines === 1) {
					sourceGone = true
					throw new Error('undefine failed')
				}
			}
			if (name === 'vm-state' && id === A && sourceGone) return {'omarchy-abcd1234': 'shut off'}
		},
	})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: 'server'})
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		const row = saved.machines.find((m) => m.id === 'abcd1234')
		assert.equal(row.hostId, 'server')
		assert.equal(row.moveLeftover, true)
		assert.equal(row.moveLeftoverFrom, A)
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), true)
		await machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		assert.equal(calls.filter((c) => c.name === 'vm-undefine' && c.id === A).length >= 2, true)
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('leftover cleanup leaves a joined guest after it moves back there', async () => {
	let sourceGone = false
	const {root, machines, calls} = await moveHarness({...stopped, state: 'running'}, {
		running: true,
		onCall: (id, name) => {
			if (name === 'vm-undefine' && id === A && !sourceGone) {
				sourceGone = true
				throw new Error('undefine failed')
			}
			if (name === 'vm-state' && id === A && sourceGone) return {'omarchy-abcd1234': sourceGone && !calls.some((c) => c.name === 'vm-backup-import' && c.id === A) ? 'shut off' : 'running'}
		},
	})
	try {
		await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		const savedAfter = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(savedAfter.machines.find((m) => m.id === 'abcd1234').moveLeftoverFrom, A)
		const back = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: A, mode: 'live'})
		assert.deepEqual(back, {id: 'abcd1234', hostId: A})
		const undefinesBefore = calls.filter((c) => c.name === 'vm-undefine' && c.id === A).length
		await machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		assert.equal(calls.filter((c) => c.name === 'vm-undefine' && c.id === A).length, undefinesBefore)
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').hostId, A)
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').moveLeftover, undefined)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Cleanup retries a leftover source domain that is still defined here', async () => {
	const {root, machines, virshCalls} = await moveHarness(serverRunning, {running: true, failUndefineOnce: true})
	try {
		const result = await machines.procedures['machines.move'].run({id: 'abcd1234', hostId: B, mode: 'live'})
		assert.deepEqual(result, {id: 'abcd1234', hostId: B})
		const saved = JSON.parse(await readFile(join(root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((m) => m.id === 'abcd1234').moveLeftover, true)
		const undefinesAfterMove = virshCalls.filter((args) => args.includes('undefine') && args.includes('omarchy-abcd1234')).length
		assert.equal(undefinesAfterMove >= 1, true)
		await machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		assert.equal(virshCalls.filter((args) => args.includes('undefine') && args.includes('omarchy-abcd1234')).length > undefinesAfterMove, true)
		assert.equal((await machines.procedures['machines.moveLeftovers'].run()).some((item) => item.id === 'abcd1234'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a move back here cannot start while leftover Cleanup is running', async () => {
	let release
	const held = new Promise((resolve) => { release = resolve })
	let holding = false
	let heldOnce = false
	let cleaning
	const {root} = await moveHarness({...serverRunning, hostId: B, state: 'running'}, {running: true})
	const guest = join(root, 'data', 'machines', 'vms', 'abcd1234')
	const disk = join(guest, 'disk.qcow2')
	try {
		await mkdir(guest, {recursive: true})
		await writeFile(disk, 'keep-me')
		await chmod(guest, 0o555)
		await writeFile(join(root, 'data', 'machines', 'machines.json'), JSON.stringify({
			machines: [{...serverRunning, hostId: B, moveLeftover: true, moveLeftoverFrom: 'server', state: 'running'}],
		}))
		const machines = createMachines({
			dataDir: join(root, 'data'),
			run: async (cmd, args = []) => {
				if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(args[args.length - 1], 'disk-bytes')
				if (cmd === 'virsh') {
					const verb = args[0] === '-c' ? args[2] : args[0]
					if (verb === 'list') {
						if (holding && !heldOnce) {
							heldOnce = true
							await held
						}
						return ` Id   Name   State\n------------------\n`
					}
				}
				return cmd === 'virsh' ? '10\n' : ''
			},
			kvmDevice: join(root, 'no-kvm'),
			isOwner: () => true,
			connector: {
				list: async () => [agent(A), agent(B)],
				call: async (id, name) => {
					if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
					if (name === 'vm-state') return {'omarchy-abcd1234': 'running'}
					if (name === 'vm-backup-delete' || name === 'vm-drop-domain' || name === 'vm-undefine' || name === 'vm-suspend' || name === 'vm-resume' || name === 'vm-start' || name === 'vm-backup') return 'ok'
					if (name === 'vm-backup-files') return {files: [{name: 'disk0.qcow2', size: 10}, {name: 'machine.json', size: 11}]}
					if (name === 'vm-backup-chunk') return {data: Buffer.from('disk-bytes').toString('base64'), bytes: 10}
					if (name === 'vm-backup-put' || name === 'vm-backup-import' || name === 'vm-define') return 'ok'
					if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
					if (name === 'vm-migrate-probe') return {ok: true}
					return 'ok'
				},
			},
		})
		await machines.ready
		await chmod(guest, 0o755)
		holding = true
		cleaning = machines.procedures['machines.cleanupMoveLeftover'].run({id: 'abcd1234'})
		const start = Date.now()
		while (!heldOnce) {
			if (Date.now() - start > 2000) throw new Error('Cleanup did not start')
			await new Promise((r) => setTimeout(r, 10))
		}
		await assert.rejects(() => machines.procedures['machines.move'].run({id: 'abcd1234', hostId: 'server', mode: 'live'}), /busy/)
		assert.equal(await readFile(disk, 'utf8'), 'keep-me')
		release()
		await cleaning
	} finally {
		release?.()
		await cleaning?.catch(() => {})
		await chmod(guest, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})
