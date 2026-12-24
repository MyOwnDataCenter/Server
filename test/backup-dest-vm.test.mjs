import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {chmod, copyFile, cp, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'
import {bindAccountNotice, createToasts} from '../omarchyd/toasts.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const ownerAuth = {userId: 'owner', role: 'owner'}
const owner = {auth: ownerAuth}
const member = {auth: {userId: 'member', role: 'member'}}
const id = 'a1b2c3d4'
const joinedId = 'abc123abc123'
const otherId = 'def456def456'
const windowsId = 'aaaaaaaaaaaa'
const macId = 'cccccccccccc'

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

function linuxAgent(agentId, name, extra = {}) {
	return {
		id: agentId,
		name,
		online: extra.online !== false,
		allowed: {vms: true},
		on: {vms: true},
		info: {os: extra.os ?? 'Ubuntu 24.04.1 LTS', osId: extra.osId ?? 'ubuntu'},
	}
}

async function boot({hostId = 'server', agents, others = [], backupPlace, localKeep = null, stream = false, diskBytes = 'disk-bytes'} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-dest-vm-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const vm = join(dataDir, 'machines', 'vms', id)
	const disk0 = join(vm, 'disk.qcow2')
	await mkdir(vm, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(disk0, diskBytes)
	await writeFile(join(root, 'kvm'), '')
	const layoutDisk = hostId === 'server' ? disk0 : 'disk.qcow2'
	const machineRow = (rowId, name, rowHost, diskFile) => ({
		id: rowId,
		name,
		hostId: rowHost,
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
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: diskFile, device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
	})
	const extraRows = []
	for (const extra of others) {
		const extraVm = join(dataDir, 'machines', 'vms', extra.id)
		const extraDisk = join(extraVm, 'disk.qcow2')
		await mkdir(extraVm, {recursive: true})
		await writeFile(extraDisk, 'disk-bytes')
		extraRows.push(machineRow(extra.id, extra.name, extra.hostId ?? 'server', extra.hostId && extra.hostId !== 'server' ? 'disk.qcow2' : extraDisk))
	}
	const primary = machineRow(id, 'Box', hostId, layoutDisk)
	if (backupPlace) primary.backupPlace = backupPlace
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [primary, ...extraRows],
		}),
	)

	const stores = new Map()
	const storeOf = (agentId) => {
		if (!stores.has(agentId)) stores.set(agentId, new Map())
		return stores.get(agentId)
	}
	let failPut = false
	let failPuts = false
	let failHostPut = false
	let failRestore = false
	let pauseRestore = null
	let pauseAfterMeta = null
	let pauseStream = null
	let pauseConvert = null
	const hostGuests = new Map()
	const guestsOf = (agentId) => {
		if (!hostGuests.has(agentId)) hostGuests.set(agentId, new Set())
		return hostGuests.get(agentId)
	}
	const undefinedGuests = []
	const listedAgents = agents ?? [
		linuxAgent(joinedId, 'Linux box'),
		linuxAgent(otherId, 'Other Linux'),
		{id: windowsId, name: 'Windows PC', online: true, allowed: {vms: true}, on: {vms: true}, info: {os: 'Windows 11', osId: 'windows'}},
		{id: macId, name: 'Mac', online: true, allowed: {vms: true}, on: {vms: true}, info: {os: 'macOS Sequoia', osId: 'darwin'}},
	]

	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'qemu-img' && args?.[0] === 'convert') {
			if (pauseConvert) await pauseConvert
			if (pauseRestore) await pauseRestore
			if (failRestore) {
				failRestore = false
				throw new Error('restore failed')
			}
			await copyFile(args.at(-2), args.at(-1))
			return ''
		}
		if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
		if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
		if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
		return ''
	}

	const connector = {
			pair: async () => {
				throw new Error('no pair')
			},
			list: async () => listedAgents,
			progress: () => null,
			...(stream
				? {
						pullBackup: async (agentId, input, writeChunk) => {
							const agent = listedAgents.find((row) => row.id === agentId)
							if (!agent?.online) throw new Error('offline')
							const buf = storeOf(agentId).get(input.backupId)?.files.get(input.name)
							if (!buf) throw new Error('That backup doesn’t exist')
							const chunk = 256 * 1024
							for (let offset = 0; offset < buf.length || (buf.length === 0 && offset === 0); offset += chunk) {
								if (buf.length === 0) {
									await writeChunk(Buffer.alloc(0))
									break
								}
								await writeChunk(buf.subarray(offset, Math.min(buf.length, offset + chunk)))
								if (pauseStream) await pauseStream
							}
							return {size: buf.length}
						},
						pushBackup: async (agentId, input, size, readChunk) => {
							const agent = listedAgents.find((row) => row.id === agentId)
							if (!agent?.online) throw new Error('offline')
							if (failPut || failPuts) {
								failPut = false
								throw new Error('put failed')
							}
							let row = storeOf(agentId).get(input.backupId)
							if (!row) {
								row = {files: new Map(), sourceId: id, meta: null}
								storeOf(agentId).set(input.backupId, row)
							}
							const parts = []
							let got = 0
							while (got < size) {
								const piece = await readChunk(Math.min(256 * 1024, size - got))
								const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece)
								parts.push(buf)
								got += buf.length
								if (pauseStream) await pauseStream
							}
							const next = Buffer.concat(parts)
							row.files.set(input.name, next)
							if (input.name === 'machine.json') {
								try {
									row.meta = JSON.parse(next.toString('utf8'))
									row.sourceId = row.meta?.sourceId ?? row.sourceId
								} catch {}
								if (pauseAfterMeta) await pauseAfterMeta
							}
							return {size}
						},
					}
				: {}),
			call: async (agentId, name, args) => {
				const agent = listedAgents.find((row) => row.id === agentId)
				if (!agent?.online) throw new Error('offline')
				const store = storeOf(agentId)
				if (name === 'vm-state') return {[`omarchy-${id}`]: 'shut off'}
				if (name === 'vm-inspect') return {state: 'shut off', disks: [{file: 'disk.qcow2', virtualGb: 8, usedGb: 1}]}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
				if (name === 'vm-backup') {
					const files = new Map()
					files.set('disk0.qcow2', Buffer.from('remote-disk'))
					files.set('machine.json', Buffer.from(JSON.stringify(args.meta ?? {format: 1, sourceId: args.guestId, createdAt: Date.now(), notes: '', live: false, machine: {name: 'Box', vmid: 100, layout: {disks: []}}, disks: ['disk0']})))
					store.set(args.backupId, {files, sourceId: args.guestId, meta: args.meta})
					return 'ok'
				}
				if (name === 'vm-backup-list') {
					return [...store.entries()].filter(([, row]) => row.files.has('machine.json')).map(([backupId, row]) => ({
						id: backupId,
						name: row.meta?.machine?.name ?? 'Box',
						vmid: row.meta?.machine?.vmid ?? 100,
						sourceId: row.sourceId,
						createdAt: row.meta?.createdAt ?? Date.now(),
						notes: row.meta?.notes ?? '',
						live: !!row.meta?.live,
						sizeBytes: [...row.files.values()].reduce((n, buf) => n + buf.length, 0),
					}))
				}
				if (name === 'vm-backup-files') {
					const row = store.get(args.backupId)
					if (!row) throw new Error('That backup doesn’t exist')
					const files = [...row.files.entries()].map(([file, buf]) => ({name: file, size: buf.length}))
					files.sort((a, b) => (a.name === 'machine.json' ? -1 : b.name === 'machine.json' ? 1 : 0))
					return {files}
				}
				if (name === 'vm-backup-chunk') {
					const row = store.get(args.backupId)
					const buf = row?.files.get(args.name)
					if (!buf) throw new Error('missing file')
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return {data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length}
				}
				if (name === 'vm-backup-put') {
					if (failPut || failPuts) {
						failPut = false
						throw new Error('put failed')
					}
					if (failHostPut && agentId === hostId) {
						throw new Error('host write failed')
					}
					let row = store.get(args.backupId)
					if (!row) {
						row = {files: new Map(), sourceId: id, meta: null}
						store.set(args.backupId, row)
					}
					const prev = row.files.get(args.name) ?? Buffer.alloc(0)
					const chunk = Buffer.from(String(args.data ?? ''), 'base64')
					const next = Buffer.alloc(Math.max(prev.length, args.offset + chunk.length))
					prev.copy(next)
					chunk.copy(next, args.offset)
					row.files.set(args.name, next)
					if (args.name === 'machine.json') {
						try {
							row.meta = JSON.parse(next.toString('utf8'))
							row.sourceId = row.meta?.sourceId ?? row.sourceId
						} catch {}
						if (pauseAfterMeta) await pauseAfterMeta
					}
					return 'ok'
				}
				if (name === 'vm-backup-delete') {
					store.delete(args.backupId)
					return 'ok'
				}
				if (name === 'vm-backup-read') {
					const row = store.get(args.backupId)
					return row?.files.get('machine.json')?.toString('utf8') ?? ''
				}
				if (name === 'vm-backup-import') {
					guestsOf(agentId).add(args.guestId)
					if (failRestore) {
						failRestore = false
						throw new Error('restore failed')
					}
					return 'ok'
				}
				if (name === 'vm-undefine') {
					undefinedGuests.push({agentId, guestId: args.guestId})
					guestsOf(agentId).delete(args.guestId)
					return 'ok'
				}
				return 'ok'
			},
	}
	const systemStored = []
	const systemRemote = join(root, 'system-remote')
	const machineOptions = {
		dataDir,
		run,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector,
		systemStore: {
			storeGuestBackup: async (input) => {
				systemStored.push(input)
				await mkdir(systemRemote, {recursive: true})
				await cp(input.path, join(systemRemote, input.id), {recursive: true})
				return {uploaded: false}
			},
			listGuestBackups: async () => systemStored.filter((row) => row.kind === 'vm').map((row) => ({id: row.id, sourceId: id, name: 'Box', createdAt: 1, sizeBytes: 1})),
			fetchGuestBackup: async ({id: backupId, path}) => {
				await cp(join(systemRemote, backupId), path, {recursive: true})
				return {fetched: true}
			},
			deleteGuestBackup: async ({kind, id: backupId}) => {
				const at = systemStored.findIndex((row) => row.kind === kind && row.id === backupId)
				if (at >= 0) systemStored.splice(at, 1)
				await rm(join(systemRemote, backupId), {recursive: true, force: true})
				return {deleted: true}
			},
			localGuestKeep: async () => localKeep,
			// A row marked partial stands for an upload that stopped halfway: listed, not whole.
			guestCopyWhole: async ({kind, id: copyId}) => systemStored.some((row) => row.kind === kind && row.id === copyId && !row.partial),
		},
	}
	let machines = createMachines(machineOptions)
	await machines.ready

	const toasts = createToasts({dataDir})
	const transfers = createTransfers({
		dataDir,
		toasts,
		paste: async () => {
			throw new Error('backup transfers do not paste')
		},
	})
	const bindMachineJobs = (target) => {
		target.bindJobs({
			begin: (auth, name) => transfers.procedures['transfers.begin'].run({kind: 'guest', name}, {auth}),
			beginBackup: (auth, name, mode) => transfers.procedures['transfers.begin'].run({kind: 'backup', name, mode}, {auth}),
			progress: (auth, jobId, done, total, step) => transfers.procedures['transfers.progress'].run({id: jobId, done, total, step}, {auth}),
			finish: (auth, jobId, ok, error) => transfers.procedures['transfers.finish'].run({id: jobId, ok, error}, {auth}),
		})
		transfers.useBackupRetry(async (job) => {
			const handled = await target.retryBackupTransfer(job)
			if (handled === false) throw new Error('That backup transfer can’t be retried yet')
		})
	}
	bindMachineJobs(machines)

	const hostDir = (backupId) => join(home, 'Backups', 'Machines', backupId)
	const hostFolder = () => join(home, 'Backups', 'Machines')
	return {
		root,
		home,
		dataDir,
		get machines() {
			return machines
		},
		transfers,
		reopen: async () => {
			machines = createMachines(machineOptions)
			await machines.ready
			bindMachineJobs(machines)
			return machines
		},
		listedAgents,
		hostHas: (backupId) => existsSync(hostDir(backupId)),
		systemStored,
		destHas: (backupId, destId) => (destId === 'server' ? existsSync(hostDir(backupId)) : storeOf(destId).has(backupId)),
		remoteHas: (agentId, backupId) => storeOf(agentId).has(backupId),
		remoteHasMeta: (agentId, backupId) => storeOf(agentId).get(backupId)?.files.has('machine.json') === true,
		hostGuestHas: (agentId, guestId) => guestsOf(agentId).has(guestId),
		undefinedGuests: () => undefinedGuests.slice(),
		failNextPut: () => {
			failPut = true
		},
		failPuts: () => {
			failPuts = true
		},
		allowPuts: () => {
			failPuts = false
			failPut = false
		},
		markDestOffline: (destId = joinedId) => {
			const row = listedAgents.find((agent) => agent.id === destId)
			if (row) row.online = false
		},
		failHostWrite: async () => {
			if (hostId === 'server') {
				await mkdir(hostFolder(), {recursive: true})
				await chmod(hostFolder(), 0o555)
				return
			}
			failHostPut = true
		},
		allowHostWrite: async () => {
			failHostPut = false
			if (hostId === 'server') await chmod(hostFolder(), 0o700).catch(() => {})
		},
		failNextRestore: () => {
			failRestore = true
		},
		pauseRestore: () => {
			let release
			pauseRestore = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pauseRestore = null
				release()
			}
		},
		pauseAfterDestMeta: () => {
			let release
			pauseAfterMeta = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pauseAfterMeta = null
				release()
			}
		},
		pauseStream: () => {
			let release
			pauseStream = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pauseStream = null
				release()
			}
		},
		pauseConvert: () => {
			let release
			pauseConvert = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pauseConvert = null
				release()
			}
		},
		transferFailed: async (backupId) => {
			const jobs = await transfers.procedures['transfers.list'].run({}, owner)
			return jobs.some((job) => job.kind === 'backup' && job.state === 'failed' && String(job.name).includes(backupId))
		},
		transferJobs: async () => transfers.procedures['transfers.list'].run({}, owner),
		close: async () => {
			await chmod(hostFolder(), 0o700).catch(() => {})
			await rm(root, {recursive: true, force: true})
		},
	}
}

describe('virtual machine backup destination', () => {
	let harness
	let machines

	before(async () => {
		harness = await boot()
		machines = harness.machines
	})
	after(async () => {
		await harness?.close()
	})

	const remoteHas = (...args) => harness.remoteHas(...args)
	const hostHas = (...args) => harness.hostHas(...args)
	const failNextPut = () => harness.failNextPut()
	const transferFailed = (...args) => harness.transferFailed(...args)

	test('a customized VM backup is written on the host, then moved, and the host copy is removed', async () => {
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		const {backupId} = await machines.procedures['machines.backup'].run({id}, owner)
		await until(() => remoteHas(joinedId, backupId) && hostHas(backupId) === false)
		assert.equal(hostHas(backupId), false)
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
	})

	test('a failed move leaves the backup on the host and off the restore list', async () => {
		failNextPut()
		const {backupId} = await machines.procedures['machines.backup'].run({id}, owner)
		await until(() => transferFailed(backupId))
		assert.equal(hostHas(backupId), true)
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), false)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.match(status.notice.text, /previous backups not moved/)
	})

	test('retrying a failed backup move finishes the same transfer and removes the host copy', async () => {
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		const jobs = await harness.transferJobs()
		const failed = jobs.find((job) => job.kind === 'backup' && job.state === 'failed')
		assert.ok(failed)
		const backupId = failed.name
		await harness.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await harness.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => remoteHas(joinedId, backupId))
		assert.equal(hostHas(backupId), false)
		const after = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(after.some((row) => row.id === backupId), true)
		assert.equal(listed.some((row) => row.id === backupId), false)
		const again = (await harness.transferJobs()).find((job) => job.id === failed.id)
		assert.equal(again.state, 'done')
	})

	test('Windows and Mac computers are refused as destinations and left out of the picker', async () => {
		await assert.rejects(() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: windowsId}, owner), /Linux|Windows|Mac|destination/)
		await assert.rejects(() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: macId}, owner), /Linux|Windows|Mac|destination/)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destinations.some((row) => row.id === windowsId), false)
		assert.equal(status.destinations.some((row) => row.id === macId), false)
		assert.equal(status.destinations.some((row) => row.id === 'server'), true)
		assert.equal(status.destinations.some((row) => row.id === joinedId), true)
	})

	test('turning Customize off keeps the host as dest and the place just left as previous', async () => {
		await machines.procedures['machines.setBackupPlace'].run({id, customize: false}, owner)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, 'server')
		assert.equal(status.previous, joinedId)
		assert.match(status.notice.text, /previous backups not moved/)
	})

	test('movePreviousBackups starts one backup transfer per leftover', async () => {
		const before = (await harness.transferJobs()).filter((job) => job.kind === 'backup').length
		const leftovers = (await machines.procedures['machines.backupStatus'].run({id}, owner)).notice
		assert.ok(leftovers.count >= 1)
		await machines.procedures['machines.movePreviousBackups'].run({id}, owner)
		await until(async () => (await harness.transferJobs()).filter((job) => job.kind === 'backup').length >= before + leftovers.count)
		await until(async () => {
			const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
			return status.notice.count === 0
		})
	})

	test('deleteBackup removes the backup from the current destination only', async () => {
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		await machines.procedures['machines.movePreviousBackups'].run({id}, owner)
		await until(async () => (await machines.procedures['machines.backupStatus'].run({id}, owner)).notice.count === 0)
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.ok(listed.length >= 1)
		const backupId = listed[0].id
		assert.equal(remoteHas(joinedId, backupId), true)
		await machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal(remoteHas(joinedId, backupId), false)
		assert.equal(hostHas(backupId), false)
		const after = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(after.some((row) => row.id === backupId), false)
	})
})

test('a System Store VM backup stays on this server and a member can list it', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.dest, 'system')
		assert.equal(status.destName, 'System Store')
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => (await h.machines.procedures['machines.backups'].run({id}, owner)).some((row) => row.id === backupId))
		assert.equal(h.hostHas(backupId), true)
		assert.equal(h.remoteHas(joinedId, backupId), false)
		assert.equal(h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId), true)
		const listed = await h.machines.procedures['machines.backups'].run({id}, member)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const {id: restored} = await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		assert.ok(restored)
		assert.equal(h.hostHas(backupId), true)
	} finally {
		await h.close()
	}
})

test('deleting a System Store VM backup removes the local and remote copies', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId))
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal(h.hostHas(backupId), false)
		assert.equal(h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId), false)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('a System Store VM backup stays listed after the local copy is gone', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId))
		await rm(join(h.home, 'Backups', 'Machines', backupId), {recursive: true, force: true})
		assert.equal(h.hostHas(backupId), false)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const {id: restored} = await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		assert.ok(restored)
		assert.equal(h.hostHas(backupId), true)
	} finally {
		await h.close()
	}
})

test('deleting a System Store VM backup still listed after the local copy is gone removes the remote copy', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId))
		await rm(join(h.home, 'Backups', 'Machines', backupId), {recursive: true, force: true})
		assert.equal(h.hostHas(backupId), false)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal(h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId), false)
		const after = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(after.some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('System Store keeps only the local guest copy count when a remote is the store', async () => {
	const h = await boot({localKeep: 2})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const ids = []
		for (let n = 0; n < 3; n++) {
			const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
			await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === backupId))
			ids.push(backupId)
		}
		await until(() => ids.filter((backupId) => h.hostHas(backupId)).length === 2)
		assert.equal(h.hostHas(ids[0]), false)
		assert.equal(h.hostHas(ids[1]), true)
		assert.equal(h.hostHas(ids[2]), true)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(ids.every((backupId) => listed.some((row) => row.id === backupId)), true)
	} finally {
		await h.close()
	}
})

test('System Store keeps a local copy whose remote copy is only part there', async () => {
	const h = await boot({localKeep: 1})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'system'}, owner)
		const {backupId: first} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === first))
		// The first one's upload stopped halfway: its name is listed, but not all of it is there.
		h.systemStored.find((row) => row.kind === 'vm' && row.id === first).partial = true
		const {backupId: second} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => h.systemStored.some((row) => row.kind === 'vm' && row.id === second))
		await until(async () => !(await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running'))
		assert.equal(h.hostHas(first), true, 'kept here: it is the only whole copy')
		assert.equal(h.hostHas(second), true)
	} finally {
		await h.close()
	}
})

test('with Customize off a VM backup stays on the host and machines.backups without id stays server-wide', async () => {
	const h = await boot()
	try {
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => (await h.machines.procedures['machines.backups'].run({id}, owner)).some((row) => row.id === backupId))
		assert.equal(h.hostHas(backupId), true)
		assert.equal(h.remoteHas(joinedId, backupId), false)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const all = await h.machines.procedures['machines.backups'].run({}, owner)
		assert.equal(Array.isArray(all), true)
		assert.equal(all.some((row) => row.id === backupId), true)
		const {id: restored} = await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		assert.ok(restored)
	} finally {
		await h.close()
	}
})

test('an offline destination keeps the finished backup on the host and in Transfers', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.markDestOffline(joinedId)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(backupId))
		assert.equal(h.hostHas(backupId), true)
		assert.equal(h.remoteHas(joinedId, backupId), false)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destOffline, true)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('a destination change waits until that guest’s backup transfers finish', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.hostHas(backupId))
		const jobs = await h.transferJobs()
		const running = jobs.find((job) => job.kind === 'backup' && job.state === 'running')
		if (running) {
			await assert.rejects(() => h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: otherId}, owner), /transfer/)
		}
		await until(() => h.transferFailed(backupId))
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: otherId}, owner)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.dest, otherId)
		assert.equal(status.previous, joinedId)
		assert.match(status.notice.text, /previous backups not moved/)
	} finally {
		await h.close()
	}
})

test('a VM on a joined computer is backed up there first, then moved to the chosen destination', async () => {
	const h = await boot({hostId: joinedId})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'server'}, owner)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.hostHas(backupId))
		assert.equal(h.remoteHas(joinedId, backupId), false)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
	} finally {
		await h.close()
	}
})

test('movePreviousBackups returns before the leftover copy finishes', async () => {
	const h = await boot()
	let release
	try {
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.hostHas(backupId))
		await until(async () => (await h.machines.procedures['machines.backups'].run({id}, owner)).some((row) => row.id === backupId))
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		release = h.pauseAfterDestMeta()
		let returned = false
		const move = h.machines.procedures['machines.movePreviousBackups'].run({id}, owner).then((value) => {
			returned = true
			return value
		})
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(backupId)))
		await until(() => returned)
		assert.equal(returned, true)
		assert.equal(h.hostHas(backupId), true)
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), false)
		release()
		release = null
		await move
		await until(async () => (await h.machines.procedures['machines.backupStatus'].run({id}, owner)).notice.count === 0)
		assert.equal(h.remoteHas(joinedId, backupId), true)
		assert.equal(h.hostHas(backupId), false)
	} finally {
		release?.()
		await h.close()
	}
})

test('two backups of the same guest make two transfer rows', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		const first = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.remoteHas(joinedId, first.backupId))
		const second = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.remoteHas(joinedId, second.backupId))
		const jobs = (await h.transferJobs()).filter((job) => job.kind === 'backup')
		assert.equal(jobs.length, 2)
		assert.notEqual(jobs[0].id, jobs[1].id)
	} finally {
		await h.close()
	}
})

test('a dest copy is listed only after the move finishes', async () => {
	const h = await boot()
	let release
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		release = h.pauseAfterDestMeta()
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.remoteHasMeta(joinedId, backupId))
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(backupId)))
		const during = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(during), true)
		assert.equal(during.some((row) => row.id === backupId), false)
		release()
		release = null
		await until(async () => (await h.machines.procedures['machines.backups'].run({id}, owner)).some((row) => row.id === backupId))
		assert.equal(h.hostHas(backupId), false)
	} finally {
		release?.()
		await h.close()
	}
})

test('an offline previous computer keeps the last leftover count', async () => {
	const h = await boot()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		const first = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.remoteHas(joinedId, first.backupId))
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: otherId}, owner)
		h.failNextPut()
		const second = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(second.backupId))
		assert.equal(h.hostHas(second.backupId), true)
		const before = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(before.notice.count, 2)
		assert.match(before.notice.text, /2 previous backups not moved/)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const after = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(after.notice.count, 2)
		assert.match(after.notice.text, /2 previous backups not moved/)
	} finally {
		await h.close()
	}
})

test('an offline joined host returns the last backup list', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(async () => (await h.machines.procedures['machines.backups'].run({id}, owner)).some((row) => row.id === backupId))
		const before = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(before), true)
		assert.equal(before.some((row) => row.id === backupId), true)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const listed = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destOffline, true)
	} finally {
		await h.close()
	}
})

async function storedOnDest(h, destId) {
	await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: destId}, owner)
	const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
	await until(() => h.destHas(backupId, destId))
	if (destId !== 'server') await until(() => h.hostHas(backupId) === false)
	else await until(() => h.remoteHas(joinedId, backupId) === false)
	return backupId
}

test('restore copies from the destination, restores, and removes only the host copy', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		const destHas = (id) => h.destHas(id, joinedId)
		const hostHas = (id) => h.hostHas(id)
		const machines = h.machines
		await machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		await until(async () => destHas(backupId) && hostHas(backupId) === false && (await h.transferJobs()).filter((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'done').length === 2)
		assert.equal(destHas(backupId), true)
		assert.equal(hostHas(backupId), false)
		const jobs = (await h.transferJobs()).filter((job) => job.kind === 'backup' && job.mode === 'copy')
		assert.equal(jobs.length, 2)
		assert.equal(jobs.every((job) => job.state === 'done'), true)
		await until(async () => (await machines.procedures['machines.list'].run({}, owner)).some((row) => row.id !== id && row.state !== 'installing'))
	} finally {
		await h.close()
	}
})

test('a host write failure during restore is reported and the destination copy stays', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		const destHas = (id) => h.destHas(id, joinedId)
		const machines = h.machines
		await h.failHostWrite()
		await machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.match(String(failed?.error ?? ''), /host|space|write/i)
		assert.equal(destHas(backupId), true)
	} finally {
		await h.allowHostWrite()
		await h.close()
	}
})

test('restore is refused when the destination is off, and a leftover host copy is not restored', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		await h.machines.procedures['machines.backups'].run({id}, owner)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId}, owner), /off|respond|destination/)
		assert.equal(h.destHas(backupId, joinedId), true)
		h.listedAgents.find((row) => row.id === joinedId).online = true
		h.failNextPut()
		const leftover = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(leftover.backupId))
		assert.equal(h.hostHas(leftover.backupId), true)
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId: leftover.backupId}, owner), /exist|found|destination/)
		assert.equal(h.hostHas(leftover.backupId), true)
	} finally {
		await h.close()
	}
})

test('restore is refused when the host is gone', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.remoteHas(joinedId, backupId))
		await h.machines.procedures['machines.backups'].run({id}, owner)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId}, owner), /host|gone|offline/)
	} finally {
		await h.close()
	}
})

test('a failed restore keeps the host copy and the destination copy', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		assert.equal(h.destHas(backupId, joinedId), true)
		assert.equal(h.hostHas(backupId), true)
	} finally {
		await h.close()
	}
})

test('retrying a failed restore copy recopies the same backup and restores', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		await h.failHostWrite()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.ok(failed)
		await h.allowHostWrite()
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.hostHas(backupId) === false)
		assert.equal(h.destHas(backupId, joinedId), true)
		const again = (await h.transferJobs()).find((job) => job.id === failed.id)
		assert.equal(again.state, 'done')
		await until(async () => (await h.machines.procedures['machines.list'].run({}, owner)).filter((row) => row.id !== id).length >= 1)
	} finally {
		await h.allowHostWrite()
		await h.close()
	}
})

test('restore says the destination is off even when that guest’s list was never read', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId}, owner), /off|respond/)
		assert.equal(h.destHas(backupId, joinedId), true)
	} finally {
		await h.close()
	}
})

test('a joined-computer VM restores by copying a server destination into vms/backups', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const backupId = await storedOnDest(h, 'server')
		assert.equal(h.remoteHas(joinedId, backupId), false)
		assert.equal(h.destHas(backupId, 'server'), true)
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		await until(() => h.destHas(backupId, 'server') && h.remoteHas(joinedId, backupId) === false)
		assert.equal(h.destHas(backupId, 'server'), true)
		assert.equal(h.remoteHas(joinedId, backupId), false)
		const row = await until(async () => (await h.machines.procedures['machines.list'].run({}, owner)).find((item) => item.id !== id && item.state !== 'installing'))
		assert.equal(row.hostId, joinedId)
	} finally {
		await h.close()
	}
})

test('destination restore returns before the copy and disk restore finish', async () => {
	const h = await boot()
	let release
	try {
		const backupId = await storedOnDest(h, joinedId)
		release = h.pauseRestore()
		let returned = false
		const pending = h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).then((value) => {
			returned = true
			return value
		})
		await until(() => h.hostHas(backupId))
		await Promise.race([
			pending,
			new Promise((_, reject) => setTimeout(() => reject(new Error('restore held the RPC')), 500)),
		])
		assert.equal(returned, true)
		assert.equal(h.hostHas(backupId), true)
		release()
		release = null
		await until(() => h.hostHas(backupId) === false)
		assert.equal(h.destHas(backupId, joinedId), true)
	} finally {
		release?.()
		await h.close()
	}
})

test('retry after a failed restore uses the kept host copy and does not recopy', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		assert.equal(h.hostHas(backupId), true)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.ok(failed)
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.hostHas(backupId) === false)
		assert.equal(h.destHas(backupId, joinedId), true)
		const again = (await h.transferJobs()).find((job) => job.id === failed.id)
		assert.equal(again.state, 'done')
	} finally {
		await h.close()
	}
})

test('retry after a failed restore does not leave a second machine', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.ok(failed)
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.hostHas(backupId) === false)
		const extras = (await h.machines.procedures['machines.list'].run({}, owner)).filter((row) => row.id !== id)
		assert.equal(extras.length, 1)
		assert.notEqual(extras[0].state, 'error')
	} finally {
		await h.close()
	}
})

test('an offline empty last list does not take over another guest’s restore', async () => {
	const otherMachine = 'b2c3d4e5'
	const h = await boot({others: [{id: otherMachine, name: 'Other'}]})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		await h.machines.procedures['machines.setBackupPlace'].run({id: otherMachine, customize: true, dest: otherId}, owner)
		const made = await h.machines.procedures['machines.backup'].run({id: otherMachine}, owner)
		const backupId = made.backupId
		await until(() => h.destHas(backupId, otherId))
		await until(() => h.hostHas(backupId) === false)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		await until(() => h.hostHas(backupId) === false)
		assert.equal(h.destHas(backupId, otherId), true)
	} finally {
		await h.close()
	}
})

test('restore from a joined destination requires the owner', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId}, member), /owner|FORBIDDEN|another computer/)
		assert.equal(h.destHas(backupId, joinedId), true)
		assert.equal(h.hostHas(backupId), false)
	} finally {
		await h.close()
	}
})

test('retry after a failed joined-host restore undefines the error guest and does not leave a second guest', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const backupId = await storedOnDest(h, 'server')
		h.failNextRestore()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner).catch(() => {})
		await until(() => h.transferFailed(backupId))
		const failedGuest = (await h.machines.procedures['machines.list'].run({}, owner)).find((row) => row.id !== id)
		assert.ok(failedGuest)
		assert.equal(failedGuest.state, 'error')
		assert.equal(h.hostGuestHas(joinedId, failedGuest.id), true)
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.ok(failed)
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.remoteHas(joinedId, backupId) === false)
		const extras = (await h.machines.procedures['machines.list'].run({}, owner)).filter((row) => row.id !== id)
		assert.equal(extras.length, 1)
		assert.notEqual(extras[0].state, 'error')
		assert.equal(h.hostGuestHas(joinedId, failedGuest.id), false)
		assert.equal(h.undefinedGuests().some((row) => row.agentId === joinedId && row.guestId === failedGuest.id), true)
		assert.equal(h.hostGuestHas(joinedId, extras[0].id), true)
	} finally {
		await h.close()
	}
})

test('dest-off restore of a renamed guest still says the destination is off', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		await h.machines.procedures['machines.updateOptions'].run({id, name: 'Renamed'}, owner)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.machines.procedures['machines.restoreBackup'].run({backupId}, owner), /off|respond/)
		assert.equal(h.destHas(backupId, joinedId), true)
	} finally {
		await h.close()
	}
})

test('guest, container, and offline computers are left out of the destination list', async () => {
	const guestId = '111111111111'
	const containerAgentId = '222222222222'
	const offlineId = '333333333333'
	const h = await boot({
		agents: [
			linuxAgent(joinedId, 'Linux box'),
			{...linuxAgent(guestId, 'Ubuntu Server'), guestOf: id},
			{...linuxAgent(containerAgentId, 'clip-1'), containerOf: 'clip-1'},
			linuxAgent(offlineId, 'Shop PC', {online: false}),
		],
	})
	try {
		const machines = h.machines
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destinations.some((row) => row.id === 'server'), true)
		assert.equal(status.destinations.some((row) => row.id === joinedId), true)
		assert.equal(status.destinations.some((row) => row.id === guestId), false)
		assert.equal(status.destinations.some((row) => row.id === containerAgentId), false)
		assert.equal(status.destinations.some((row) => row.id === offlineId), false)
		await assert.rejects(
			() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: offlineId}, owner),
			/Choose an online Linux computer as the destination/,
		)
		await assert.rejects(
			() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: guestId}, owner),
			/Choose an online Linux computer as the destination/,
		)
		await assert.rejects(
			() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: containerAgentId}, owner),
			/Choose an online Linux computer as the destination/,
		)
	} finally {
		await h.close()
	}
})

test('offlineBackupNotes names a VM whose Customize destination is a guest connector', async () => {
	const guestId = '111111111111'
	const h = await boot({
		agents: [
			linuxAgent(joinedId, 'Linux box'),
			{...linuxAgent(guestId, 'Ubuntu Server'), guestOf: id},
		],
		backupPlace: {customize: true, dest: guestId},
	})
	try {
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.destOffline, true)
		assert.deepEqual(await h.machines.offlineBackupNotes(), [{id, name: 'Box', kind: 'guest'}])
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: false}, owner)
		assert.deepEqual(await h.machines.offlineBackupNotes(), [])
	} finally {
		await h.close()
	}
})

test('a saved guest or container destination keeps Customize on and destOffline true', async () => {
	const guestId = '111111111111'
	const containerAgentId = '222222222222'
	for (const dest of [guestId, containerAgentId, '444444444444']) {
		const h = await boot({
			agents: [
				linuxAgent(joinedId, 'Linux box'),
				{...linuxAgent(guestId, 'Ubuntu Server'), guestOf: id},
				{...linuxAgent(containerAgentId, 'clip-1'), containerOf: 'clip-1'},
			],
			backupPlace: {customize: true, dest},
		})
		try {
			const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
			assert.equal(status.customize, true)
			assert.equal(status.dest, dest)
			assert.equal(status.destOffline, true)
			assert.equal(status.destinations.some((row) => row.id === dest), false)
		} finally {
			await h.close()
		}
	}
})

test('an offline current destination stays customized and destOffline after it leaves the picker', async () => {
	const h = await boot()
	try {
		const machines = h.machines
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.markDestOffline(joinedId)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.dest, joinedId)
		assert.equal(status.destOffline, true)
		assert.equal(status.destinations.some((row) => row.id === joinedId), false)
		assert.equal(status.destinations.some((row) => row.id === 'server'), true)
		assert.equal(status.destName, 'Linux box')
	} finally {
		await h.close()
	}
})

test('Customize can be turned off when the joined host is offline', async () => {
	const h = await boot({hostId: joinedId})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'server'}, owner)
		h.markDestOffline(joinedId)
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: false}, owner)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, joinedId)
	} finally {
		await h.close()
	}
})

test('Customize can be turned on with this server when the joined host is offline', async () => {
	const h = await boot({hostId: joinedId})
	try {
		h.markDestOffline(joinedId)
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: 'server'}, owner)
		const status = await h.machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.dest, 'server')
		assert.equal(status.destOffline, false)
	} finally {
		await h.close()
	}
})

test('saving an offline computer as the destination is still refused', async () => {
	const h = await boot()
	try {
		h.markDestOffline(joinedId)
		await assert.rejects(
			() => h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner),
			/Choose an online Linux computer as the destination/,
		)
	} finally {
		await h.close()
	}
})

test('saving a Windows computer as the destination is refused', async () => {
	const h = await boot()
	try {
		const machines = h.machines
		await assert.rejects(() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: windowsId}, owner), /Linux|computer/)
		await assert.rejects(() => machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: macId}, owner), /Linux|computer/)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destinations.some((row) => row.id === windowsId), false)
		assert.equal(status.destinations.some((row) => row.id === macId), false)
	} finally {
		await h.close()
	}
})

test('an offline destination keeps the last list and refuses restore', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		const machines = h.machines
		const before = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(before), true)
		assert.equal(before.some((row) => row.id === backupId), true)
		const markDestOffline = () => h.markDestOffline(joinedId)
		markDestOffline()
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destOffline, true)
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.id === backupId), true)
		await assert.rejects(() => machines.procedures['machines.restoreBackup'].run({backupId}, owner), /off|respond/)
		await assert.rejects(() => machines.procedures['machines.deleteBackup'].run({backupId}, owner), /off|respond/)
		assert.equal(h.destHas(backupId, joinedId), true)
	} finally {
		await h.close()
	}
})

test('a host leftover after a failed move stays in the notice after the destination changes', async () => {
	const h = await boot()
	try {
		const machines = h.machines
		const otherJoinedId = otherId
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {backupId} = await machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(backupId))
		assert.equal(h.hostHas(backupId), true)
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: otherJoinedId}, owner)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.match(status.notice.text, /previous backups not moved/)
		assert.equal(status.dest, otherJoinedId)
		await machines.procedures['machines.movePreviousBackups'].run({id}, owner)
		await until(() => h.destHas(backupId, otherJoinedId) && h.hostHas(backupId) === false)
		assert.equal(h.remoteHas(joinedId, backupId), false)
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const after = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(after.notice.count, 0)
	} finally {
		await h.close()
	}
})

test('two backup moves are two transfer rows', async () => {
	const h = await boot()
	try {
		const machines = h.machines
		const transfers = h.transfers
		await machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.failPuts()
		const first = await machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(first.backupId))
		const second = await machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(second.backupId))
		const jobs = (await transfers.procedures['transfers.list'].run({}, owner)).filter((job) => job.kind === 'backup')
		assert.equal(jobs.length, 2)
		assert.notEqual(jobs[0].id, jobs[1].id)
		const firstJob = jobs.find((job) => job.name === first.backupId)
		const secondJob = jobs.find((job) => job.name === second.backupId)
		assert.ok(firstJob)
		assert.ok(secondJob)
		assert.equal(firstJob.state, 'failed')
		assert.equal(secondJob.state, 'failed')
		h.allowPuts()
		await transfers.procedures['transfers.resume'].run({id: firstJob.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === firstJob.id)?.state === 'done')
		await until(() => h.remoteHas(joinedId, first.backupId) && h.hostHas(first.backupId) === false)
		const again = (await h.transferJobs()).filter((job) => job.kind === 'backup')
		assert.equal(again.find((job) => job.id === firstJob.id).state, 'done')
		assert.equal(again.find((job) => job.id === secondJob.id).state, 'failed')
		assert.equal(h.hostHas(second.backupId), true)
		assert.equal(h.remoteHas(joinedId, second.backupId), false)
	} finally {
		await h.close()
	}
})

test('transfers.resume returns before a VM backup retry finishes', async () => {
	const h = await boot()
	let release
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(backupId))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.state === 'failed')
		assert.ok(failed)
		release = h.pauseAfterDestMeta()
		let returned = false
		const pending = h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner).then((value) => {
			returned = true
			return value
		})
		await Promise.race([
			pending,
			new Promise((_, reject) => setTimeout(() => reject(new Error('resume held the RPC')), 500)),
		])
		assert.equal(returned, true)
		assert.equal(h.hostHas(backupId), true)
		release()
		release = null
		await pending
		await until(() => h.remoteHas(joinedId, backupId) && h.hostHas(backupId) === false)
	} finally {
		release?.()
		await h.close()
	}
})

test('clicking Restore again after a failed VM destination restore leaves one machine', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		await until(() => h.transferFailed(backupId))
		const failedGuest = (await h.machines.procedures['machines.list'].run({}, owner)).find((row) => row.id !== id)
		assert.ok(failedGuest)
		assert.equal(failedGuest.state, 'error')
		await h.machines.procedures['machines.restoreBackup'].run({backupId}, owner)
		await until(() => h.hostHas(backupId) === false)
		const extras = (await h.machines.procedures['machines.list'].run({}, owner)).filter((row) => row.id !== id)
		assert.equal(extras.length, 1)
		assert.notEqual(extras[0].state, 'error')
		assert.equal(extras.some((row) => row.id === failedGuest.id), false)
	} finally {
		await h.close()
	}
})

test('a restart while the destination is off still shows the last VM backup list', async () => {
	const h = await boot()
	try {
		const backupId = await storedOnDest(h, joinedId)
		const before = await h.machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(before.some((row) => row.id === backupId), true)
		h.markDestOffline(joinedId)
		const machines = await h.reopen()
		const listed = await machines.procedures['machines.backups'].run({id}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.id === backupId), true)
		const status = await machines.procedures['machines.backupStatus'].run({id}, owner)
		assert.equal(status.destOffline, true)
		await assert.rejects(() => machines.procedures['machines.deleteBackup'].run({backupId}, owner), /off|respond/)
		assert.equal(h.destHas(backupId, joinedId), true)
	} finally {
		await h.close()
	}
})

test('a failed VM destination move does not toast that the backup is ready', async () => {
	const h = await boot()
	const notices = []
	bindAccountNotice((_auth, input) => {
		notices.push(input)
	})
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		await until(() => h.transferFailed(backupId))
		await until(() => notices.some((row) => /waiting to move|ready/.test(String(row?.text ?? ''))))
		assert.equal(notices.some((row) => row.text === 'Backup of Box is ready'), false)
		assert.equal(notices.some((row) => /waiting to move/.test(String(row?.text ?? ''))), true)
		assert.equal(h.hostHas(backupId), true)
	} finally {
		bindAccountNotice(null)
		await h.close()
	}
})

test('a streamed VM backup copy updates the percent before the file finishes', async () => {
	const h = await boot({stream: true, diskBytes: Buffer.alloc(600 * 1024, 7)})
	const release = h.pauseStream()
	try {
		await h.machines.procedures['machines.setBackupPlace'].run({id, customize: true, dest: joinedId}, owner)
		const {backupId} = await h.machines.procedures['machines.backup'].run({id}, owner)
		const mid = await until(async () => {
			const job = (await h.transferJobs()).find((row) => row.kind === 'backup' && row.name === backupId)
			if (job?.state === 'running' && job.progress.done > 0 && job.progress.done < job.progress.total) return job
			return null
		})
		assert.equal(mid.progress.current, 'Sending')
		assert.equal(mid.progress.done > 0, true)
		release()
		await until(async () => (await h.transferJobs()).find((job) => job.name === backupId)?.state === 'done')
		const done = (await h.transferJobs()).find((job) => job.name === backupId)
		assert.equal(done.progress.current, 'Complete')
		assert.equal(done.progress.done, done.progress.total)
	} finally {
		release()
		await h.close()
	}
})

test('creating a VM backup shows Creating, then Hashing, on the transfer', async () => {
	const h = await boot()
	const release = h.pauseConvert()
	try {
		const pending = h.machines.procedures['machines.backup'].run({id}, owner)
		const {backupId} = await pending
		const creating = await until(async () => {
			const job = (await h.transferJobs()).find((row) => row.kind === 'backup' && row.name === backupId && row.state === 'running')
			return job?.progress.current === 'Creating' ? job : null
		})
		assert.equal(creating.progress.current, 'Creating')
		release()
		await until(async () => (await h.transferJobs()).find((job) => job.name === backupId)?.state === 'done')
		const done = (await h.transferJobs()).find((job) => job.name === backupId)
		assert.equal(done.progress.current, 'Complete')
	} finally {
		release()
		await h.close()
	}
})
