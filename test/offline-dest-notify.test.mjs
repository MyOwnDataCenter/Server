// An offline Customize destination stays on the bell until it is fixed. Dismiss does not clear it.
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const vmId = 'a1b2c3d4'
const joinedId = 'abc123abc123'
const guestDestId = '111111111111'
const noteId = `backup-dest-offline:guest:${vmId}`
const containerNoteId = 'backup-dest-offline:container:server:web'

function linuxAgent(agentId, name, extra = {}) {
	return {
		id: agentId,
		name,
		online: extra.online === true,
		allowed: {vms: true, containers: true},
		on: {vms: true, containers: true},
		info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
		...extra,
	}
}

function machineRow(backupPlace) {
	return {
		id: vmId,
		name: 'Ubuntu Server',
		hostId: 'server',
		osId: 'testos-amd64',
		cores: 1,
		memoryGb: 1,
		memoryMb: 1024,
		diskSizeGb: 10,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		boot: ['disk0'],
		state: 'stopped',
		backupPlace,
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
	}
}

describe('offline destination bell', () => {
	let root, dataDir, home, d, auth
	let destOnline = false
	const listed = () => [
		linuxAgent(joinedId, 'Linux box', {online: destOnline}),
		linuxAgent(guestDestId, 'Other guest', {guestOf: vmId, online: true}),
	]
	const connector = {
		pair: async () => {
			throw new Error('no pair')
		},
		list: async () => listed(),
		call: async () => {
			throw new Error('offline')
		},
		progress: () => null,
	}
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
		if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
		if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
		return ''
	}

	before(async () => {
		root = await mkdtemp(join(os.tmpdir(), 'offline-dest-notify-'))
		dataDir = join(root, 'data')
		home = join(root, 'home')
		await mkdir(join(dataDir, 'machines', 'vms', vmId), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), 'disk-bytes')
		await writeFile(join(root, 'kvm'), '')
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machineRow({customize: true, dest: joinedId})]}))
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: listed()}))
		await writeFile(join(dataDir, 'container-backup-places.json'), JSON.stringify({places: {server: {web: {customize: true, dest: joinedId}}}}))
		const accounts = await openAccounts(dataDir)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({
			port: 0,
			dataDir,
			home,
			machineOptions: {run, kvmDevice: join(root, 'kvm'), connector},
			containerOptions: {
				connector,
				run: async (args) => {
					if (args?.[0] === 'list') return JSON.stringify([{name: 'web', type: 'container', status: 'Running'}])
					if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
					return ''
				},
			},
			updaterOptions: {autoCheck: false},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	})
	after(async () => {
		await d?.close()
		if (root) await rm(root, {recursive: true, force: true})
	})

	const call = async (path, input, kind = 'query') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		const body = await r.json()
		if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error))
		return body.result.data
	}

	test('notifications.get names a VM whose Customize destination is an offline joined computer', async () => {
		const notes = await call('notifications.get')
		assert.equal(Array.isArray(notes), true)
		assert.equal(notes.includes(noteId), true)
		assert.equal(notes.includes(containerNoteId), true)
	})

	test('notifications.clear leaves an offline-destination note in place', async () => {
		await call('notifications.clear', noteId, 'mutation')
		const notes = await call('notifications.get')
		assert.equal(notes.includes(noteId), true)
		await call('notifications.clear', containerNoteId, 'mutation')
		assert.equal((await call('notifications.get')).includes(containerNoteId), true)
	})

	test('the note leaves when the destination comes back online', async () => {
		destOnline = true
		const notes = await call('notifications.get')
		assert.equal(notes.includes(noteId), false)
		assert.equal(notes.includes(containerNoteId), false)
		destOnline = false
	})

	test('a saved guest connector destination keeps Customize on and destOffline true', async () => {
		const guestRoot = await mkdtemp(join(os.tmpdir(), 'offline-dest-guest-'))
		const guestData = join(guestRoot, 'data')
		try {
			await mkdir(join(guestData, 'machines', 'vms', vmId), {recursive: true})
			await writeFile(join(guestData, 'machines', 'vms', vmId, 'disk.qcow2'), 'disk-bytes')
			await writeFile(join(guestRoot, 'kvm'), '')
			await writeFile(join(guestData, 'machines', 'machines.json'), JSON.stringify({machines: [machineRow({customize: true, dest: guestDestId})]}))
			const machines = createMachines({
				dataDir: guestData,
				run,
				kvmDevice: join(guestRoot, 'kvm'),
				connector: {
					list: async () => listed(),
					call: async () => {
						throw new Error('offline')
					},
				},
			})
			await machines.ready
			const status = await machines.procedures['machines.backupStatus'].run({id: vmId}, {auth: {userId: 'owner', role: 'owner'}})
			assert.equal(status.customize, true)
			assert.equal(status.dest, guestDestId)
			assert.equal(status.destOffline, true)
			const notes = await machines.offlineBackupNotes()
			assert.deepEqual(notes, [{id: vmId, name: 'Ubuntu Server', kind: 'guest'}])
		} finally {
			await rm(guestRoot, {recursive: true, force: true})
		}
	})

	test('a leftover clip-1 container destination stays out of the picker, destOffline, and on the bell', async () => {
		const clipRoot = await mkdtemp(join(os.tmpdir(), 'offline-dest-clip-'))
		const clipData = join(clipRoot, 'data')
		const clipHome = join(clipRoot, 'home')
		const clipDestId = '222222222222'
		let clipServer = null
		try {
			await mkdir(join(clipData, 'machines', 'vms', vmId), {recursive: true})
			await mkdir(clipHome, {recursive: true})
			await writeFile(join(clipData, 'machines', 'vms', vmId, 'disk.qcow2'), 'disk-bytes')
			await writeFile(join(clipRoot, 'kvm'), '')
			await writeFile(join(clipData, 'machines', 'machines.json'), JSON.stringify({machines: [machineRow({customize: true, dest: clipDestId})]}))
			await writeFile(
				join(clipData, 'swarm.json'),
				JSON.stringify({
					agents: [
						linuxAgent(joinedId, 'Linux box', {online: true}),
						linuxAgent(clipDestId, 'clip-1', {containerOf: 'clip-1', containerHost: 'server', online: true}),
					],
				}),
			)
			const accounts = await openAccounts(clipData)
			await accounts.createOwner({name: 'Chris', password: 'correct horse'})
			const leftover = () => [
				linuxAgent(joinedId, 'Linux box', {online: true}),
				linuxAgent(clipDestId, 'clip-1', {containerOf: 'clip-1', containerHost: 'server', online: true}),
			]
			clipServer = await startOmarchyd({
				port: 0,
				dataDir: clipData,
				home: clipHome,
				machineOptions: {
					run,
					kvmDevice: join(clipRoot, 'kvm'),
					connector: {
						list: async () => leftover(),
						call: async () => {
							throw new Error('offline')
						},
					},
				},
				containerOptions: {
					connector: {
						list: async () => leftover(),
						call: async () => {
							throw new Error('offline')
						},
						releaseAbsentContainers: async () => 0,
					},
					run: async () => {
						throw new Error('incus down')
					},
				},
				updaterOptions: {autoCheck: false},
			})
			const login = await (await fetch(`${clipServer.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
			const clipAuth = {authorization: `Bearer ${login.result.data.accessToken}`}
			const clipCall = async (path, input) => {
				const url = new URL(`${clipServer.url}/trpc/${path}`)
				if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
				const body = await (await fetch(url, {headers: clipAuth})).json()
				if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error))
				return body.result.data
			}
			const saved = JSON.parse(await readFile(join(clipData, 'swarm.json'), 'utf8'))
			assert.equal(saved.agents.some((row) => row.id === clipDestId && row.containerOf === 'clip-1'), true)
			const status = await clipCall('machines.backupStatus', {id: vmId})
			assert.equal(status.destinations.some((row) => row.id === clipDestId), false)
			assert.equal(status.destOffline, true)
			const notes = await clipCall('notifications.get')
			assert.equal(notes.includes(noteId), true)
		} finally {
			await clipServer?.close()
			await rm(clipRoot, {recursive: true, force: true})
		}
	})

	test('a deleted server container does not notify while another joined computer is offline', async () => {
		const goneRoot = await mkdtemp(join(os.tmpdir(), 'offline-dest-gone-ct-'))
		const goneData = join(goneRoot, 'data')
		try {
			await mkdir(goneData, {recursive: true})
			await writeFile(
				join(goneData, 'container-backup-places.json'),
				JSON.stringify({
					places: {
						server: {gone: {customize: true, dest: joinedId}},
						[joinedId]: {box: {customize: true, dest: joinedId}},
					},
				}),
			)
			const containers = createContainers({
				dataDir: goneData,
				run: async (args) => {
					if (args?.[0] === 'list') return JSON.stringify([])
					if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
					return ''
				},
				connector: {
					list: async () => [linuxAgent(joinedId, 'Linux box', {online: false})],
					call: async () => {
						throw new Error('offline')
					},
				},
			})
			const notes = await containers.offlineBackupNotes()
			assert.equal(
				notes.some((row) => row.hostId === 'server' && row.name === 'gone'),
				false,
			)
			assert.deepEqual(
				notes.find((row) => row.hostId === joinedId && row.name === 'box'),
				{id: 'box', name: 'box', kind: 'container', hostId: joinedId},
			)
		} finally {
			await rm(goneRoot, {recursive: true, force: true})
		}
	})
})

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('phone and desktop bells show the offline destination note, with no Dismiss, and open Backups', async () => {
	const app = await read('../web/src/App.tsx')
	const desk = await read('../web/src/desktop/Desktop.tsx')
	const openMember = await read('../web/src/fleet/openMember.ts')
	const machines = await read('../web/src/screens/Machines.tsx')
	const vmPage = await read('../web/src/machines/page/VmMachinePage.tsx')
	const container = await read('../web/src/containers/ContainerDetail.tsx')
	assert.match(openMember, /tab\?: 'backups'/)
	assert.match(openMember, /’s backup destination is offline/)
	assert.match(openMember, /openFleetMember\(\{kind: note\.kind, id: note\.id, tab: 'backups', nonce: \+\+openNonce\}\)/)
	assert.match(openMember, /nonce: member\.nonce \?\? \+\+openNonce/)
	assert.match(app, /backupDestOfflineText/)
	assert.match(desk, /backupDestOfflineText/)
	assert.match(app, /openBackupDestNote\(/)
	assert.match(desk, /openBackupDestNote\(/)
	assert.match(machines, /openTab/)
	assert.match(machines, /openNonce/)
	assert.match(machines, /member\.nonce/)
	assert.match(vmPage, /openTab/)
	assert.match(vmPage, /openNonce/)
	assert.match(container, /openTab/)
	assert.match(container, /openNonce/)
	assert.match(desk, /payload\.machine\.nonce !== existing\.payload\?\.machine\?\.nonce/)
	const windowSrc = await read('../web/src/screens/MachineWindow.tsx')
	assert.match(windowSrc, /openNonce=\{nonce\}/)
	const phoneSheet = app.slice(app.indexOf('function NotificationsSheet'), app.indexOf('function NotificationsSheet') + 1800)
	assert.match(phoneSheet, /backupDestOfflineNote/)
	assert.match(phoneSheet, /dest \|\| orphan \|\| hash \? null/)
	assert.match(phoneSheet, /aria-label="Dismiss"/)
	const clock = desk.slice(desk.indexOf('clock-pop'), desk.indexOf('clock-pop') + 2200)
	assert.match(clock, /backupDestOfflineNote/)
	assert.match(clock, /dest \|\| orphan \|\| hash \? null/)
	assert.match(clock, /openBackupDestNote/)
})
