import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {Worker} from 'node:worker_threads'
import {promisify} from 'node:util'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

const owner = {auth: {userId: 'owner', role: 'owner'}}
const joinedId = 'abc123abc123'
const vmId = 'a1b2c3d4'
const BACKUP_FILE = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/
const exec = promisify(execFile)

async function writeGzipBackup(path, hostname = 'web') {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-heal-src-'))
	try {
		await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
		await writeFile(
			join(dir, 'backup', 'container', 'backup.yaml'),
			'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
		)
		await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'hostname'), `${hostname}\n`)
		await exec('tar', ['-czf', path, '-C', dir, 'backup'])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

function sha256(buf) {
	return createHash('sha256').update(buf).digest('hex')
}

async function restoreStamp(path, before) {
	await exec('python3', [
		'-c',
		'import os, sys; os.utime(sys.argv[1], ns=(int(sys.argv[2]), int(sys.argv[3])))',
		path,
		before.atimeNs.toString(),
		before.mtimeNs.toString(),
	])
	const after = await stat(path, {bigint: true})
	assert.equal(after.mtimeNs, before.mtimeNs)
	assert.equal(after.size, before.size)
}

function linuxAgent(id, name, {online = true} = {}) {
	return {
		id,
		name,
		online,
		allowed: {containers: true, vms: true, backup: true},
		on: {containers: true, vms: true, backup: true},
		info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
	}
}

async function bootContainers({host = 'server', system = null, failJoinedPut = false, failJoinedPutAfter = 0, failJoinedPutAfterWrite = false, alive = true, delayJoinedMs = 0, holdImport = false, omitMtime = false, refuseMismatch = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-heal-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const listed = [linuxAgent(joinedId, 'Linux box')]
	const store = new Map()
	let joinedLists = 0
	let joinedChunks = 0
	let joinedPuts = 0
	let joinedBusy = 0
	let joinedPeak = 0
	let lxcLists = 0
	let failLxcListAfter = 0
	let importHeld = false
	const mtimes = new Map()
	store.mtimes = mtimes
	const touch = (file) => { mtimes.set(file, (mtimes.get(file) ?? 1) + 1) }
	let releaseImport = null
	const importGate = holdImport ? new Promise((resolve) => { releaseImport = resolve }) : null
	const boxes = host === 'server'
		? new Map()
		: new Map([['web', {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}]])
	const serverBox = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const run = async (args) => {
		if (args[0] === 'list') return JSON.stringify(alive && host === 'server' ? [serverBox] : [])
		if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
		if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
		if (holdImport && args[0] === 'image' && args[1] === 'import') {
			importHeld = true
			await importGate
		}
		return ''
	}
	const connector = {
		list: async () => listed,
		call: async (agentId, verb, args) => {
			if (agentId !== joinedId) throw new Error('offline')
			if (!listed[0].online) throw new Error('offline')
			if (verb === 'lxc-list') {
				lxcLists += 1
				if (failLxcListAfter && lxcLists > failLxcListAfter) throw new Error('list failed')
				return JSON.stringify(!alive || host === 'server' ? [] : [...boxes.values()])
			}
			if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
			if (verb === 'lxc-backups') {
				joinedLists += 1
				joinedBusy += 1
				joinedPeak = Math.max(joinedPeak, joinedBusy)
				try {
				if (delayJoinedMs) await new Promise((resolve) => setTimeout(resolve, delayJoinedMs))
				const rows = []
				for (const [file, buf] of store.entries()) {
					const m = BACKUP_FILE.exec(file)
					if (!m) continue
					rows.push(omitMtime
						? {file, name: m[1], createdAt: '2026-12-20T12:00:00Z', size: buf.length}
						: {file, name: m[1], createdAt: '2026-12-20T12:00:00Z', size: buf.length, mtimeMs: mtimes.get(file) ?? 1})
				}
				return JSON.stringify(rows)
				} finally {
					joinedBusy -= 1
				}
			}
			if (verb === 'lxc-backup-put') {
				joinedPuts += 1
				if (failJoinedPut) throw new Error('joined write failed')
				if (failJoinedPutAfter) {
					store.puts = (store.puts ?? 0) + 1
					if (store.puts === failJoinedPutAfter + 1) throw new Error('joined write failed')
				}
				const prev = store.get(args.file) ?? Buffer.alloc(0)
				const chunk = Buffer.from(String(args.data ?? ''), 'base64')
				const next = Buffer.alloc(Math.max(prev.length, args.offset + chunk.length))
				prev.copy(next)
				chunk.copy(next, args.offset)
				store.set(args.file, next)
				touch(args.file)
				if (failJoinedPutAfterWrite) throw new Error('joined write failed')
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-delete-backup') {
				store.delete(args.file)
				store.delete(`${args.file}.sha256`)
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-backup-stat') {
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				return JSON.stringify(omitMtime ? {file: args.file, size: buf.length} : {file: args.file, size: buf.length, mtimeMs: mtimes.get(args.file) ?? 1})
			}
			if (verb === 'lxc-backup-chunk') {
				joinedChunks += 1
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const remoteDir = system ? join(root, 'remote') : null
	if (remoteDir) await mkdir(remoteDir, {recursive: true})
	const containers = createContainers({
		run,
		backupsDir,
		dataDir,
		connector,
		systemStore: system
			? {
					listGuestBackups: async ({kind} = {}) => (kind === 'container' || !kind ? system.rows : []),
					fetchGuestBackup: async ({kind, id, path}) => {
						if (kind !== 'container') return {fetched: false}
						if (system.fetchError) throw system.fetchError
						await copyFile(join(remoteDir, id), path)
						const side = join(remoteDir, `${id}.sha256`)
						if (await stat(side).catch(() => null)) await copyFile(side, `${path}.sha256`)
						if (refuseMismatch) {
							const sideText = await readFile(`${path}.sha256`, 'utf8').catch(() => null)
							const archiveBytes = await readFile(path).catch(() => null)
							if (sideText == null || archiveBytes == null) {
								await rm(path, {force: true}).catch(() => {})
								await rm(`${path}.sha256`, {force: true}).catch(() => {})
								throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
							}
							const want = sideText.trim().toLowerCase()
							const have = sha256(archiveBytes)
							if (have !== want) {
								await rm(path, {force: true}).catch(() => {})
								await rm(`${path}.sha256`, {force: true}).catch(() => {})
								throw new RpcError('PRECONDITION_FAILED', 'That backup does not match its hash')
							}
						}
						return {fetched: true}
					},
					deleteGuestBackup: async ({kind, id} = {}) => {
						if (kind !== 'container') return {deleted: false}
						if (system.offline) {
							await mkdir(join(dataDir, 'backups'), {recursive: true})
							await writeFile(join(dataDir, 'backups', 'guest-deletes.json'), `${JSON.stringify([{kind, id}])}\n`)
							return {deleted: false, pending: true}
						}
						system.rows = system.rows.filter((row) => (row.file || row.id) !== id)
						await rm(join(remoteDir, id), {force: true})
						await rm(join(remoteDir, `${id}.sha256`), {force: true})
						return {deleted: true}
					},
				}
			: null,
	})
	return {
		root,
		dataDir,
		backupsDir,
		remoteDir,
		store,
		listed,
		containers,
		joinedLists: () => joinedLists,
		joinedChunks: () => joinedChunks,
		joinedPuts: () => joinedPuts,
		joinedPeak: () => joinedPeak,
		lxcLists: () => lxcLists,
		failAfterLists: (n) => { failLxcListAfter = lxcLists + n },
		allowLists: () => { failLxcListAfter = 0 },
		importHeld: () => importHeld,
		releaseImport: () => releaseImport?.(),
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function bootMachines({host = 'server', system = null, failJoinedPut = false, failJoinedPutAfter = 0, failJoinedPutAfterWrite = false, delayJoinedMs = 0, holdConvert = false, omitMtime = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-heal-vm-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const vm = join(dataDir, 'machines', 'vms', vmId)
	await mkdir(home, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	if (host === 'server') {
		await mkdir(vm, {recursive: true})
		await writeFile(join(vm, 'disk.qcow2'), 'disk-bytes')
	}
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id: vmId,
			name: 'Box',
			hostId: host === 'server' ? 'server' : joinedId,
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
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: host === 'server' ? join(vm, 'disk.qcow2') : 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
		}],
	}))
	const listed = [linuxAgent(joinedId, 'Linux box')]
	const store = new Map()
	let joinedLists = 0
	let joinedChunks = 0
	let joinedPuts = 0
	let joinedBusy = 0
	let joinedPeak = 0
	let backupLists = 0
	let failBackupListAfter = 0
	let convertHeld = false
	const touchVm = (row, name) => {
		if (!row.mtimes) row.mtimes = new Map()
		row.mtimes.set(name, (row.mtimes.get(name) ?? 1) + 1)
	}
	let releaseConvert = null
	const convertGate = holdConvert ? new Promise((resolve) => { releaseConvert = resolve }) : null
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'qemu-img' && args?.[0] === 'convert') {
			if (holdConvert) {
				convertHeld = true
				await convertGate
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
		list: async () => listed,
		call: async (agentId, name, args) => {
			if (agentId !== joinedId) throw new Error('offline')
			if (!listed[0].online) throw new Error('offline')
			if (name === 'vm-state') return {[`omarchy-${vmId}`]: 'shut off'}
			if (name === 'vm-inspect') return {state: 'shut off', disks: [{file: 'disk.qcow2', virtualGb: 8, usedGb: 1}]}
			if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
			if (name === 'vm-backup-list') {
				backupLists += 1
				if (failBackupListAfter && backupLists > failBackupListAfter) throw new Error('list failed')
				joinedLists += 1
				joinedBusy += 1
				joinedPeak = Math.max(joinedPeak, joinedBusy)
				try {
				if (delayJoinedMs) await new Promise((resolve) => setTimeout(resolve, delayJoinedMs))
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
				} finally {
					joinedBusy -= 1
				}
			}
			if (name === 'vm-backup-files') {
				const row = store.get(args.backupId)
				if (!row) throw new Error('That backup doesn’t exist')
				return {files: [...row.files.entries()].map(([file, buf]) => omitMtime ? {name: file, size: buf.length} : {name: file, size: buf.length, mtimeMs: row.mtimes?.get(file) ?? 1})}
			}
			if (name === 'vm-backup-chunk') {
				joinedChunks += 1
				const row = store.get(args.backupId)
				const buf = row?.files.get(args.name)
				if (!buf) throw new Error('missing file')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return {data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length}
			}
			if (name === 'vm-backup-put') {
				joinedPuts += 1
				if (failJoinedPut) throw new Error('joined write failed')
				if (failJoinedPutAfter) {
					store.puts = (store.puts ?? 0) + 1
					if (store.puts === failJoinedPutAfter + 1) throw new Error('joined write failed')
				}
				let row = store.get(args.backupId)
				if (!row) {
					row = {files: new Map(), sourceId: vmId, meta: null}
					store.set(args.backupId, row)
				}
				const prev = row.files.get(args.name) ?? Buffer.alloc(0)
				const chunk = Buffer.from(String(args.data ?? ''), 'base64')
				const next = Buffer.alloc(Math.max(prev.length, args.offset + chunk.length))
				prev.copy(next)
				chunk.copy(next, args.offset)
				row.files.set(args.name, next)
				touchVm(row, args.name)
				if (failJoinedPutAfterWrite) throw new Error('joined write failed')
				if (args.name === 'machine.json') {
					try {
						row.meta = JSON.parse(next.toString('utf8'))
						row.sourceId = row.meta?.sourceId ?? row.sourceId
					} catch {}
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
			throw new Error(`unexpected ${name}`)
		},
	}
	const remoteDir = system ? join(root, 'remote') : null
	if (remoteDir) await mkdir(remoteDir, {recursive: true})
	const machines = createMachines({
		dataDir,
		run,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector,
		systemStore: system
			? {
					listGuestBackups: async ({kind} = {}) => (kind === 'vm' || !kind ? system.rows : []),
					fetchGuestBackup: async ({kind, id, path}) => {
						if (kind !== 'vm') return {fetched: false}
						await mkdir(path, {recursive: true})
						await copyFile(join(remoteDir, id, 'machine.json'), join(path, 'machine.json'))
						await copyFile(join(remoteDir, id, 'disk0.qcow2'), join(path, 'disk0.qcow2'))
						return {fetched: true}
					},
					deleteGuestBackup: async ({kind, id} = {}) => {
						if (kind !== 'vm') return {deleted: false}
						if (system.offline) {
							await mkdir(join(dataDir, 'backups'), {recursive: true})
							await writeFile(join(dataDir, 'backups', 'guest-deletes.json'), `${JSON.stringify([{kind, id}])}\n`)
							return {deleted: false, pending: true}
						}
						system.rows = system.rows.filter((row) => row.id !== id)
						await rm(join(remoteDir, id), {recursive: true, force: true})
						return {deleted: true}
					},
				}
			: null,
	})
	await machines.ready
	return {
		root,
		home,
		dataDir,
		remoteDir,
		store,
		listed,
		machines,
		joinedLists: () => joinedLists,
		joinedChunks: () => joinedChunks,
		joinedPuts: () => joinedPuts,
		joinedPeak: () => joinedPeak,
		backupLists: () => backupLists,
		failAfterBackupLists: (n) => { failBackupListAfter = backupLists + n },
		allowBackupLists: () => { failBackupListAfter = 0 },
		convertHeld: () => convertHeld,
		releaseConvert: () => releaseConvert?.(),
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

function plantJoinedContainer(store, file, bytes, hash, {corrupt = false} = {}) {
	store.set(file, corrupt ? Buffer.from('changed-bytes') : bytes)
	store.set(`${file}.sha256`, Buffer.from(`${hash}\n`))
	store.mtimes?.set(file, Date.now())
	store.mtimes?.set(`${file}.sha256`, Date.now())
}

function vmMeta() {
	return {
		format: 1,
		sourceId: vmId,
		createdAt: Date.now(),
		notes: '',
		live: false,
		machine: {name: 'Box', vmid: 100, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk0.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}},
		disks: ['disk0'],
		hashes: {'disk0.qcow2': sha256(Buffer.from('disk-bytes'))},
	}
}

function plantJoinedVm(store, backupId, {corrupt = false} = {}) {
	const meta = vmMeta()
	store.set(backupId, {
		sourceId: vmId,
		meta,
		files: new Map([
			['disk0.qcow2', Buffer.from(corrupt ? 'changed-bytes' : 'disk-bytes')],
			['machine.json', Buffer.from(JSON.stringify(meta))],
		]),
		mtimes: new Map([
			['disk0.qcow2', Date.now()],
			['machine.json', Date.now()],
		]),
	})
}

async function plantServerVm(home, backupId, {corrupt = false} = {}) {
	const dir = join(home, 'Backups', 'Machines', backupId)
	await mkdir(dir, {recursive: true})
	await writeFile(join(dir, 'disk0.qcow2'), corrupt ? 'changed-bytes' : 'disk-bytes')
	await writeFile(join(dir, 'machine.json'), JSON.stringify(vmMeta()))
	return dir
}

test('a hash scan repairs a corrupt server container copy from a matching joined copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		plantJoinedContainer(h.store, file, bytes, hash)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
		assert.equal(sha256(h.store.get(file)), hash)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt joined container copy from a matching server copy', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(sha256(h.store.get(file)), hash)
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
	} finally {
		await h.close()
	}
})

test('both container copies stay when every reachable copy fails its hash', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file && row.host === 'server'), true)
		assert.equal(listed.some((row) => row.file === file && row.host === joinedId), true)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'also-changed')
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Delete removes every mismatched container copy, including the system store', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]}
	const h = await bootContainers({host: joinedId, system})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.remoteDir, file), 'remote-changed')
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${hash}\n`)
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		await h.containers.procedures['containers.deleteBackupHash'].run({file, host: joinedId}, owner)
		assert.equal(await stat(join(h.backupsDir, file)).catch(() => null), null)
		assert.equal(h.store.has(file), false)
		assert.equal(await stat(join(h.remoteDir, file)).catch(() => null), null)
		assert.deepEqual(await h.containers.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('Delete removes a mismatched container copy when the system store fetch refuses the unmatched pair', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]}
	const h = await bootContainers({system, refuseMismatch: true})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.remoteDir, file), 'remote-changed')
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${hash}\n`)
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		await h.containers.procedures['containers.deleteBackupHash'].run({file}, owner)
		assert.equal(await stat(join(h.backupsDir, file)).catch(() => null), null)
		assert.equal(await stat(join(h.remoteDir, file)).catch(() => null), null)
		assert.deepEqual(await h.containers.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('Delete still refuses when the system store copy cannot be fetched', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}], fetchError: new Error('store offline')}
	const h = await bootContainers({system, refuseMismatch: true})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.remoteDir, file), 'remote-changed')
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${hash}\n`)
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		await assert.rejects(
			h.containers.procedures['containers.deleteBackupHash'].run({file}, owner),
			/could not be read/,
		)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'changed-bytes')
		assert.equal(await readFile(join(h.remoteDir, file), 'utf8'), 'remote-changed')
	} finally {
		await h.close()
	}
})

test('a failed joined container repair keeps the mismatched joined copy', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPut: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.hashMismatches()
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a joined container repair that stops mid-write restores the original copy', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPutAfter: 1})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		const dir = await mkdtemp(join(os.tmpdir(), 'ct-heal-big-'))
		try {
			await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
			await writeFile(
				join(dir, 'backup', 'container', 'backup.yaml'),
				'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
			)
			await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'pad'), randomBytes(300 * 1024))
			await exec('tar', ['-czf', good, '-C', dir, 'backup'])
		} finally {
			await rm(dir, {recursive: true, force: true})
		}
		const bytes = await readFile(good)
		assert.equal(bytes.length > 256 * 1024, true)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.hashMismatches()
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt server virtual machine copy from a matching joined copy', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		await h.machines.procedures['machines.setBackupPlace'].run({id: vmId, customize: true, dest: joinedId}, owner)
		plantJoinedVm(h.store, backupId)
		const dir = await plantServerVm(h.home, backupId, {corrupt: true})
		assert.deepEqual(await h.machines.hashMismatches(), [])
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt joined virtual machine copy from a matching server copy', async () => {
	const h = await bootMachines({host: joinedId})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'disk-bytes')
		assert.equal(await readFile(join(h.home, 'Backups', 'Machines', backupId, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('both virtual machine copies stay when every reachable copy fails its hash', async () => {
	const h = await bootMachines({host: joinedId})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		const dir = await plantServerVm(h.home, backupId, {corrupt: true})
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((row) => row.id === backupId && row.host === 'server'), true)
		assert.equal(listed.some((row) => row.id === backupId && row.host === joinedId), true)
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'changed-bytes')
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Delete removes every mismatched virtual machine copy, including the system store', async () => {
	const backupId = '100-box-20261220-120000'
	const system = {rows: [{id: backupId, sourceId: vmId, name: 'Box', createdAt: 1, sizeBytes: 4}]}
	const h = await bootMachines({host: joinedId, system})
	try {
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId, {corrupt: true})
		await mkdir(join(h.remoteDir, backupId), {recursive: true})
		await writeFile(join(h.remoteDir, backupId, 'disk0.qcow2'), 'remote-changed')
		await writeFile(join(h.remoteDir, backupId, 'machine.json'), JSON.stringify(vmMeta()))
		await h.machines.procedures['machines.deleteBackupHash'].run({backupId, host: joinedId}, owner)
		assert.equal(await stat(join(h.home, 'Backups', 'Machines', backupId)).catch(() => null), null)
		assert.equal(h.store.has(backupId), false)
		assert.equal(await stat(join(h.remoteDir, backupId)).catch(() => null), null)
		assert.deepEqual(await h.machines.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('a failed joined virtual machine repair keeps the mismatched joined copy', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPut: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		await h.machines.hashMismatches()
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a joined virtual machine repair that stops mid-write restores the original copy', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPutAfter: 1})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		const originalMeta = h.store.get(backupId).files.get('machine.json').toString('utf8')
		await plantServerVm(h.home, backupId)
		await h.machines.hashMismatches()
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
		assert.equal(h.store.get(backupId).files.get('machine.json').toString('utf8'), originalMeta)
	} finally {
		await h.close()
	}
})

test('Delete of mismatched container copies writes a placeholder when the system store is offline', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}], offline: true}
	const h = await bootContainers({system})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.remoteDir, file), 'remote-changed')
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.deleteBackupHash'].run({file}, owner)
		assert.equal(await stat(join(h.backupsDir, file)).catch(() => null), null)
		const pending = JSON.parse(await readFile(join(h.dataDir, 'backups', 'guest-deletes.json'), 'utf8'))
		assert.equal(pending.some((row) => row.id === file), true)
	} finally {
		await h.close()
	}
})

test('Delete refuses mismatched container copies while a joined copy is offline', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.hashMismatches()
		h.listed[0].online = false
		await assert.rejects(
			h.containers.procedures['containers.deleteBackupHash'].run({file}, owner),
			/off|not responding/i,
		)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'also-changed')
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt server container copy from a joined copy when the system store copy is also bad', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]}
	const h = await bootContainers({system})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.remoteDir, file), 'remote-changed')
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${hash}\n`)
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		plantJoinedContainer(h.store, file, bytes, hash)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt server container copy from a joined copy that is not the current destination', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		plantJoinedContainer(h.store, file, bytes, hash)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs an orphaned container copy from a remaining joined copy', async () => {
	const h = await bootContainers({alive: false})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		plantJoinedContainer(h.store, file, bytes, hash)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
	} finally {
		await h.close()
	}
})

test('an unreadable container hash sidecar is not treated as a match', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await chmod(join(h.backupsDir, `${file}.sha256`), 0o000)
		await assert.rejects(
			h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner),
		)
		await chmod(join(h.backupsDir, `${file}.sha256`), 0o600)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Delete refuses a matching virtual machine copy that has no source id', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId)
		const meta = JSON.parse(await readFile(join(dir, 'machine.json'), 'utf8'))
		delete meta.sourceId
		await writeFile(join(dir, 'machine.json'), JSON.stringify(meta))
		await assert.rejects(
			h.machines.procedures['machines.deleteBackupHash'].run({backupId}, owner),
			/hash|match|read/i,
		)
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('Delete removes a mismatched virtual machine copy that has no layout', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId, {corrupt: true})
		const meta = JSON.parse(await readFile(join(dir, 'machine.json'), 'utf8'))
		delete meta.machine.layout
		await writeFile(join(dir, 'machine.json'), JSON.stringify(meta))
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((row) => row.id === backupId), true)
		await h.machines.procedures['machines.deleteBackupHash'].run({backupId}, owner)
		assert.equal(await stat(dir).catch(() => null), null)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a corrupt server virtual machine copy from a joined copy that is not the current destination', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId, {corrupt: true})
		plantJoinedVm(h.store, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('hash mismatch notes return without waiting for the scan', async () => {
	const h = await bootContainers({delayJoinedMs: 400})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const started = Date.now()
		assert.deepEqual(await h.containers.hashMismatchNotes(), [])
		assert.ok(Date.now() - started < 200)
		let listed = []
		for (let i = 0; i < 80; i++) {
			listed = await h.containers.hashMismatchNotes()
			if (listed.length) break
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('virtual machine hash mismatch notes return without waiting for the scan', async () => {
	const h = await bootMachines({delayJoinedMs: 400})
	try {
		const backupId = '100-box-20261220-120000'
		await plantServerVm(h.home, backupId, {corrupt: true})
		const started = Date.now()
		assert.deepEqual(await h.machines.hashMismatchNotes(), [])
		assert.ok(Date.now() - started < 200)
		let listed = []
		for (let i = 0; i < 80; i++) {
			listed = await h.machines.hashMismatchNotes()
			if (listed.length) break
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(listed.some((row) => row.id === backupId), true)
	} finally {
		await h.close()
	}
})

test('hash mismatch notes do not rehash joined container backups on every poll', async () => {
	const h = await bootContainers({host: joinedId, delayJoinedMs: 40})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		plantJoinedContainer(h.store, file, bytes, sha256(bytes))
		await h.containers.hashMismatchNotes()
		for (let i = 0; i < 80 && h.joinedChunks() === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 25))
		}
		await new Promise((resolve) => setTimeout(resolve, 250))
		const afterFirst = h.joinedChunks()
		assert.ok(afterFirst > 0)
		await h.containers.hashMismatchNotes()
		await new Promise((resolve) => setTimeout(resolve, 250))
		assert.equal(h.joinedChunks(), afterFirst)
	} finally {
		await h.close()
	}
})

test('hash mismatch notes do not rehash joined virtual machine backups on every poll', async () => {
	const h = await bootMachines({host: joinedId, delayJoinedMs: 40})
	try {
		plantJoinedVm(h.store, '100-box-20261220-120000')
		await h.machines.hashMismatchNotes()
		for (let i = 0; i < 80 && h.joinedChunks() === 0; i++) {
			await new Promise((resolve) => setTimeout(resolve, 25))
		}
		await new Promise((resolve) => setTimeout(resolve, 250))
		const afterFirst = h.joinedChunks()
		assert.ok(afterFirst > 0)
		await h.machines.hashMismatchNotes()
		await new Promise((resolve) => setTimeout(resolve, 250))
		assert.equal(h.joinedChunks(), afterFirst)
	} finally {
		await h.close()
	}
})

test('an interrupted server virtual machine repair keeps the saved original', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId)
		const dir = await plantServerVm(h.home, backupId)
		const keep = `${dir}.keep`
		await rename(dir, keep)
		const parent = dirname(dir)
		const worker = new Worker(`
			import {existsSync, chmodSync} from 'node:fs'
			import {dirname} from 'node:path'
			import {workerData, parentPort} from 'node:worker_threads'
			const {keep, dir} = workerData
			if (existsSync(keep) && !existsSync(dir)) parentPort.postMessage('ready')
			const start = Date.now()
			let done = false
			while (!done && Date.now() - start < 2000) {
				if (!existsSync(keep) && !existsSync(dir)) {
					chmodSync(dirname(dir), 0o555)
					parentPort.postMessage('blocked')
					done = true
				}
			}
			if (!done) parentPort.postMessage('timeout')
		`, {eval: true, workerData: {keep, dir}})
		worker.on('error', (error) => { throw error })
		assert.equal(await new Promise((resolve) => worker.once('message', resolve)), 'ready')
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: 'server'}, owner).catch(() => {})
		await chmod(parent, 0o755).catch(() => {})
		await worker.terminate()
		const kept = await stat(keep).catch(() => null)
		const live = await stat(dir).catch(() => null)
		assert.equal(!!kept || !!live?.isDirectory(), true)
		if (live?.isDirectory()) assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
		else assert.equal(await readFile(join(keep, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await chmod(join(h.home, 'Backups', 'Machines'), 0o755).catch(() => {})
		await h.close()
	}
})

test('a later joined container repair does not overwrite the saved original', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPut: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.backupsDir, `${file}.keep`), bytes)
		await writeFile(join(h.backupsDir, `${file}.keep.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file, host: joinedId}, owner).catch(() => {})
		assert.equal(sha256(await readFile(join(h.backupsDir, `${file}.keep`))), hash)
	} finally {
		await h.close()
	}
})

test('a later joined virtual machine repair does not overwrite the saved original', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPut: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		const keep = join(h.home, 'Backups', 'Machines', `${backupId}.keep`)
		await mkdir(keep, {recursive: true})
		await writeFile(join(keep, 'disk0.qcow2'), 'disk-bytes')
		await writeFile(join(keep, 'machine.json'), JSON.stringify(vmMeta()))
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: joinedId}, owner).catch(() => {})
		assert.equal(await readFile(join(keep, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('a container hash scan does not overlap a bell hash scan', async () => {
	const h = await bootContainers({delayJoinedMs: 40})
	try {
		await h.containers.hashMismatchNotes()
		await h.containers.hashMismatches()
		assert.equal(h.joinedPeak(), 1)
	} finally {
		await h.close()
	}
})

test('a virtual machine hash scan does not overlap a bell hash scan', async () => {
	const h = await bootMachines({delayJoinedMs: 40})
	try {
		await h.machines.hashMismatchNotes()
		await h.machines.hashMismatches()
		assert.equal(h.joinedPeak(), 1)
	} finally {
		await h.close()
	}
})

test('a stale container keep does not replace a newer joined copy', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPutAfter: 1})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash)
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.backupsDir, `${file}.keep`), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.keep.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file, host: joinedId}, owner).catch(() => {})
		assert.equal(sha256(h.store.get(file)), hash)
	} finally {
		await h.close()
	}
})

test('a stale virtual machine keep does not replace a newer joined copy', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPutAfter: 1})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId)
		await plantServerVm(h.home, backupId)
		const keep = join(h.home, 'Backups', 'Machines', `${backupId}.keep`)
		await mkdir(keep, {recursive: true})
		await writeFile(join(keep, 'disk0.qcow2'), 'changed-bytes')
		await writeFile(join(keep, 'machine.json'), JSON.stringify(vmMeta()))
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: joinedId}, owner).catch(() => {})
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString(), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('deleting a mismatched container backup clears its hash note', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		assert.equal((await h.containers.hashMismatchNotes()).some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('deleting a mismatched virtual machine backup clears its hash note', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		await plantServerVm(h.home, backupId, {corrupt: true})
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal((await h.machines.hashMismatchNotes()).some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('a local container restore keeps the archive until the restore finishes reading it', async () => {
	const h = await bootContainers({holdImport: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), await readFile(good))
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const restoring = h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		for (let i = 0; i < 80 && !h.importHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.equal(h.importHeld(), true)
		let deleted = false
		const deleting = h.containers.procedures['containers.deleteBackup'].run({file}, owner).then(() => { deleted = true })
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(deleted, false)
		assert.equal(await stat(join(h.backupsDir, file)).then(() => true, () => false), true)
		h.releaseImport()
		await restoring
		await deleting
		assert.equal(deleted, true)
	} finally {
		h.releaseImport()
		await h.close()
	}
})

test('a virtual machine restore keeps the backup until the disk copy finishes', async () => {
	const h = await bootMachines({holdConvert: true})
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId)
		const restoring = h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner)
		for (let i = 0; i < 80 && !h.convertHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.equal(h.convertHeld(), true)
		let deleted = false
		const deleting = h.machines.procedures['machines.deleteBackup'].run({backupId}, owner).then(() => { deleted = true })
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(deleted, false)
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
		h.releaseConvert()
		await restoring
		await deleting
		assert.equal(deleted, true)
	} finally {
		h.releaseConvert()
		await h.close()
	}
})

async function waitForNotes(read) {
	let listed = []
	for (let i = 0; i < 80; i++) {
		listed = await read()
		if (listed.length) return listed
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
	return listed
}

test('an unchanged container backup stamp is not rehashed', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		const path = join(h.backupsDir, file)
		await writeFile(path, bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		const before = await stat(path, {bigint: true})
		await writeFile(path, Buffer.alloc(bytes.length, 0x61))
		await restoreStamp(path, before)
		assert.deepEqual(await h.containers.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('a changed container backup stamp is hashed on the next bell poll', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		const path = join(h.backupsDir, file)
		await writeFile(path, bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		await writeFile(path, Buffer.alloc(bytes.length, 0x61))
		const listed = await waitForNotes(() => h.containers.hashMismatchNotes())
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('retry rechecks a container backup whose stamp did not change', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		const path = join(h.backupsDir, file)
		await writeFile(path, bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		const before = await stat(path, {bigint: true})
		await writeFile(path, Buffer.alloc(bytes.length, 0x61))
		await restoreStamp(path, before)
		await assert.rejects(
			() => h.containers.procedures['containers.retryBackupHash'].run({file}, owner),
			/hash|match/,
		)
	} finally {
		await h.close()
	}
})

test('an unchanged virtual machine backup stamp is not rehashed', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId)
		const disk = join(dir, 'disk0.qcow2')
		assert.deepEqual(await h.machines.hashMismatches(), [])
		const before = await stat(disk, {bigint: true})
		await writeFile(disk, 'DISK-BYTES')
		await restoreStamp(disk, before)
		assert.deepEqual(await h.machines.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('a changed virtual machine backup stamp is hashed on the next bell poll', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantServerVm(h.home, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		await writeFile(join(dir, 'disk0.qcow2'), 'DISK-BYTES')
		const listed = await waitForNotes(() => h.machines.hashMismatchNotes())
		assert.equal(listed.some((row) => row.id === backupId), true)
	} finally {
		await h.close()
	}
})

test('an unchanged joined container stamp is not read again', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		plantJoinedContainer(h.store, file, bytes, sha256(bytes))
		assert.deepEqual(await h.containers.hashMismatches(), [])
		const afterFirst = h.joinedChunks()
		assert.ok(afterFirst > 0)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		assert.equal(h.joinedChunks(), afterFirst)
		h.store.set(file, Buffer.alloc(bytes.length, 0x61))
		h.store.mtimes.set(file, (h.store.mtimes.get(file) ?? 1) + 1000)
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file), true)
		assert.ok(h.joinedChunks() > afterFirst)
	} finally {
		await h.close()
	}
})

test('an unchanged joined virtual machine stamp is not read again', async () => {
	const h = await bootMachines({host: joinedId})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		const afterFirst = h.joinedChunks()
		assert.ok(afterFirst > 0)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		assert.equal(h.joinedChunks(), afterFirst)
		const row = h.store.get(backupId)
		row.files.set('disk0.qcow2', Buffer.from('DISK-BYTES'))
		row.mtimes.set('disk0.qcow2', (row.mtimes.get('disk0.qcow2') ?? 1) + 1000)
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((item) => item.id === backupId), true)
		assert.ok(h.joinedChunks() > afterFirst)
	} finally {
		await h.close()
	}
})

test('a hash scan waiting on a restore does not stall another container hash retry', async () => {
	const h = await bootContainers({holdImport: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const other = 'web--20261220T130000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await writeFile(join(h.backupsDir, other), bytes)
		await writeFile(join(h.backupsDir, `${other}.sha256`), `${hash}\n`)
		const restoring = h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		for (let i = 0; i < 80 && !h.importHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.equal(h.importHeld(), true)
		const scanning = h.containers.hashMismatches()
		await new Promise((resolve) => setTimeout(resolve, 50))
		const retried = await Promise.race([
			h.containers.procedures['containers.retryBackupHash'].run({file: other}, owner).then(() => 'ok'),
			new Promise((resolve) => setTimeout(() => resolve('slow'), 400)),
		])
		assert.equal(retried, 'ok')
		h.releaseImport()
		await restoring
		await scanning
	} finally {
		h.releaseImport()
		await h.close()
	}
})

test('a hash scan waiting on a restore does not stall another virtual machine hash retry', async () => {
	const h = await bootMachines({holdConvert: true})
	try {
		const backupId = '100-box-20261220-120000'
		const otherId = '100-box-20261220-130000'
		await plantServerVm(h.home, backupId)
		await plantServerVm(h.home, otherId)
		const restoring = h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner)
		for (let i = 0; i < 80 && !h.convertHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.equal(h.convertHeld(), true)
		const scanning = h.machines.hashMismatches()
		await new Promise((resolve) => setTimeout(resolve, 50))
		const retried = await Promise.race([
			h.machines.procedures['machines.retryBackupHash'].run({backupId: otherId}, owner).then(() => 'ok'),
			new Promise((resolve) => setTimeout(() => resolve('slow'), 400)),
		])
		assert.equal(retried, 'ok')
		h.releaseConvert()
		await restoring
		await scanning
	} finally {
		h.releaseConvert()
		await h.close()
	}
})

test('a deleted container hash note does not return after an in-flight scan', async () => {
	const h = await bootContainers({delayJoinedMs: 400})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const scanning = h.containers.hashMismatches()
		for (let i = 0; i < 80 && h.joinedLists() < 5; i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.ok(h.joinedLists() >= 5)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		await scanning
		assert.equal((await h.containers.hashMismatchNotes()).some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('a deleted virtual machine hash note does not return after an in-flight scan', async () => {
	const h = await bootMachines({delayJoinedMs: 400})
	try {
		const backupId = '100-box-20261220-120000'
		await plantServerVm(h.home, backupId, {corrupt: true})
		const scanning = h.machines.hashMismatches()
		for (let i = 0; i < 80 && h.joinedLists() < 5; i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.ok(h.joinedLists() >= 5)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		await scanning
		assert.equal((await h.machines.hashMismatchNotes()).some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('a failed container repair is retried twice more, then waits for a manual fetch', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPut: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file && row.canFetch), true)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		const afterSecond = h.joinedPuts()
		assert.ok(afterSecond > afterFirst)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		const afterThird = h.joinedPuts()
		assert.ok(afterThird > afterSecond)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file && row.canFetch), true)
		assert.equal(h.joinedPuts(), afterThird)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file, host: joinedId}, owner).catch(() => {})
		assert.ok(h.joinedPuts() > afterThird)
	} finally {
		await h.close()
	}
})

test('a failed virtual machine repair is retried twice more, then waits for a manual fetch', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPut: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId && row.canFetch), true)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		const afterSecond = h.joinedPuts()
		assert.ok(afterSecond > afterFirst)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		const afterThird = h.joinedPuts()
		assert.ok(afterThird > afterSecond)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId && row.canFetch), true)
		assert.equal(h.joinedPuts(), afterThird)
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: joinedId}, owner).catch(() => {})
		assert.ok(h.joinedPuts() > afterThird)
	} finally {
		await h.close()
	}
})

test('a joined container helper without a timestamp still rehashes a same-size change', async () => {
	const h = await bootContainers({host: joinedId, omitMtime: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		plantJoinedContainer(h.store, file, bytes, sha256(bytes))
		assert.deepEqual(await h.containers.hashMismatches(), [])
		h.store.set(file, Buffer.alloc(bytes.length, 0x61))
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('a joined virtual machine helper without a timestamp still rehashes a same-size change', async () => {
	const h = await bootMachines({host: joinedId, omitMtime: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		h.store.get(backupId).files.set('disk0.qcow2', Buffer.from('DISK-BYTES'))
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((row) => row.id === backupId), true)
	} finally {
		await h.close()
	}
})

test('deleting one container copy leaves the other host mismatch listed', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file && row.host === joinedId), true)
		assert.equal(listed.some((row) => row.file === file && row.host === 'server'), true)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		assert.equal(h.store.has(file), false)
		const left = await h.containers.hashMismatches()
		assert.equal(left.some((row) => row.file === file && row.host === 'server'), true)
	} finally {
		await h.close()
	}
})

test('deleting one virtual machine copy leaves the other host mismatch listed', async () => {
	const h = await bootMachines({host: joinedId})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId, {corrupt: true})
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((row) => row.id === backupId && row.host === joinedId), true)
		assert.equal(listed.some((row) => row.id === backupId && row.host === 'server'), true)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal(h.store.has(backupId), false)
		const left = await h.machines.hashMismatches()
		assert.equal(left.some((row) => row.id === backupId && row.host === 'server'), true)
	} finally {
		await h.close()
	}
})

test('a deleted container hash note stays gone after the bell scan finishes', async () => {
	const h = await bootContainers({delayJoinedMs: 200})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		h.containers.hashMismatchNotes()
		let seen = false
		for (let i = 0; i < 400 && !seen; i++) {
			seen = (await h.containers.hashMismatchNotes()).some((row) => row.file === file)
			if (!seen) await new Promise((resolve) => setTimeout(resolve, 5))
		}
		assert.equal(seen, true)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		assert.equal((await h.containers.hashMismatchNotes()).some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('a deleted virtual machine hash note stays gone after the bell scan finishes', async () => {
	const h = await bootMachines({delayJoinedMs: 200})
	try {
		const backupId = '100-box-20261220-120000'
		await plantServerVm(h.home, backupId, {corrupt: true})
		h.machines.hashMismatchNotes()
		let seen = false
		for (let i = 0; i < 400 && !seen; i++) {
			seen = (await h.machines.hashMismatchNotes()).some((row) => row.id === backupId)
			if (!seen) await new Promise((resolve) => setTimeout(resolve, 5))
		}
		assert.equal(seen, true)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		assert.equal((await h.machines.hashMismatchNotes()).some((row) => row.id === backupId), false)
	} finally {
		await h.close()
	}
})

test('a virtual machine restore does not block deleting a different backup', async () => {
	const h = await bootMachines({holdConvert: true})
	try {
		const backupId = '100-box-20261220-120000'
		const otherId = '100-box-20261220-130000'
		await plantServerVm(h.home, backupId)
		const other = await plantServerVm(h.home, otherId)
		const restoring = h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner)
		for (let i = 0; i < 80 && !h.convertHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
		assert.equal(h.convertHeld(), true)
		await h.machines.procedures['machines.deleteBackup'].run({backupId: otherId}, owner)
		assert.equal(await stat(other).catch(() => null), null)
		h.releaseConvert()
		await restoring
	} finally {
		h.releaseConvert()
		await h.close()
	}
})

test('a failed mid-write joined container repair is retried on the next hash scan', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPutAfter: 1})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		const dir = await mkdtemp(join(os.tmpdir(), 'ct-heal-retry-'))
		try {
			await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
			await writeFile(
				join(dir, 'backup', 'container', 'backup.yaml'),
				'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
			)
			await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'pad'), randomBytes(300 * 1024))
			await exec('tar', ['-czf', good, '-C', dir, 'backup'])
		} finally {
			await rm(dir, {recursive: true, force: true})
		}
		const bytes = await readFile(good)
		assert.equal(bytes.length > 256 * 1024, true)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), false)
		assert.ok(h.joinedPuts() > afterFirst)
		assert.equal(sha256(h.store.get(file)), hash)
	} finally {
		await h.close()
	}
})

test('a failed mid-write joined virtual machine repair is retried on the next hash scan', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPutAfter: 1})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), false)
		assert.ok(h.joinedPuts() > afterFirst)
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('a failed untimed joined container repair is tried again after a same-size change', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPut: true, omitMtime: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		h.store.set(file, Buffer.from('CHANGED-BYTES'))
		assert.equal(h.store.get(file).length, Buffer.from('changed-bytes').length)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file), true)
		assert.ok(h.joinedPuts() > afterFirst)
	} finally {
		await h.close()
	}
})

test('a failed untimed joined virtual machine repair is tried again after a same-size change', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPut: true, omitMtime: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		h.store.get(backupId).files.set('disk0.qcow2', Buffer.from('CHANGED-BYTES'))
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').length, Buffer.from('changed-bytes').length)
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId), true)
		assert.ok(h.joinedPuts() > afterFirst)
	} finally {
		await h.close()
	}
})

test('a container delete that misses the host on the second lookup still leaves the other mismatch listed', async () => {
	const h = await bootContainers({host: joinedId})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file && row.host === joinedId), true)
		assert.equal(listed.some((row) => row.file === file && row.host === 'server'), true)
		h.failAfterLists(1)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		h.allowLists()
		assert.equal(h.store.has(file), false)
		assert.equal(await stat(join(h.backupsDir, file)).catch(() => null) !== null, true)
		const left = await h.containers.hashMismatches()
		assert.equal(left.some((row) => row.file === file && row.host === 'server'), true)
	} finally {
		await h.close()
	}
})

test('a virtual machine delete that misses the owner on the second lookup still leaves the other mismatch listed', async () => {
	const h = await bootMachines({host: joinedId})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		const dir = await plantServerVm(h.home, backupId, {corrupt: true})
		const meta = JSON.parse(await readFile(join(dir, 'machine.json'), 'utf8'))
		delete meta.sourceId
		await writeFile(join(dir, 'machine.json'), JSON.stringify(meta))
		const listed = await h.machines.hashMismatches()
		assert.equal(listed.some((row) => row.id === backupId && row.host === joinedId), true)
		assert.equal(listed.some((row) => row.id === backupId && row.host === 'server'), true)
		h.failAfterBackupLists(2)
		await h.machines.procedures['machines.deleteBackup'].run({backupId}, owner)
		h.allowBackupLists()
		assert.equal(h.store.has(backupId), false)
		assert.equal(await stat(dir).catch(() => null) !== null, true)
		const left = await h.machines.hashMismatches()
		assert.equal(left.some((row) => row.id === backupId && row.host === 'server'), true)
	} finally {
		await h.close()
	}
})

test('Delete refuses a system store copy whose sidecar cannot be read', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]}
	const h = await bootContainers({system, refuseMismatch: true})
	try {
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await writeGzipBackup(join(h.remoteDir, file))
		await writeFile(join(h.remoteDir, `${file}.sha256`), `${sha256(await readFile(join(h.remoteDir, file)))}\n`)
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await rm(join(h.remoteDir, `${file}.sha256`), {force: true})
		await assert.rejects(
			h.containers.procedures['containers.deleteBackupHash'].run({file}, owner),
			/could not be read/,
		)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a joined container repair that changes the stamp still stops after three tries', async () => {
	const h = await bootContainers({host: joinedId, failJoinedPutAfterWrite: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		const dir = await mkdtemp(join(os.tmpdir(), 'ct-heal-stamp-'))
		try {
			await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
			await writeFile(
				join(dir, 'backup', 'container', 'backup.yaml'),
				'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
			)
			await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'pad'), randomBytes(300 * 1024))
			await exec('tar', ['-czf', good, '-C', dir, 'backup'])
		} finally {
			await rm(dir, {recursive: true, force: true})
		}
		const bytes = await readFile(good)
		assert.equal(bytes.length > 256 * 1024, true)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		const stamp = h.store.mtimes.get(file)
		assert.equal((await h.containers.hashMismatches()).some((row) => row.file === file && row.canFetch), true)
		assert.notEqual(h.store.mtimes.get(file), stamp)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		await h.containers.hashMismatches()
		const afterSecond = h.joinedPuts()
		assert.ok(afterSecond > afterFirst)
		await h.containers.hashMismatches()
		const afterThird = h.joinedPuts()
		assert.ok(afterThird > afterSecond)
		await h.containers.hashMismatches()
		assert.equal(h.joinedPuts(), afterThird)
	} finally {
		await h.close()
	}
})

test('a joined virtual machine repair that changes the stamp still stops after three tries', async () => {
	const h = await bootMachines({host: joinedId, failJoinedPutAfterWrite: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		const stamp = h.store.get(backupId).mtimes.get('disk0.qcow2')
		assert.equal((await h.machines.hashMismatches()).some((row) => row.id === backupId && row.canFetch), true)
		assert.notEqual(h.store.get(backupId).mtimes.get('disk0.qcow2'), stamp)
		const afterFirst = h.joinedPuts()
		assert.ok(afterFirst > 0)
		await h.machines.hashMismatches()
		const afterSecond = h.joinedPuts()
		assert.ok(afterSecond > afterFirst)
		await h.machines.hashMismatches()
		const afterThird = h.joinedPuts()
		assert.ok(afterThird > afterSecond)
		await h.machines.hashMismatches()
		assert.equal(h.joinedPuts(), afterThird)
	} finally {
		await h.close()
	}
})
