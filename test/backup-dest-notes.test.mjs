import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {createRequire, syncBuiltinESMExports} from 'node:module'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'
import {createConnector} from '../omarchyd/connector.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'

const owner = {auth: {userId: 'owner', role: 'owner'}}
const joinedId = 'abc123abc123'
const otherId = 'def456def456'
const guestId = '111111111111'
const vmId = 'a1b2c3d4'
const BACKUP_FILE = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/

function linuxAgent(id, name, extra = {}) {
	return {
		id,
		name,
		online: extra.online !== false,
		allowed: {containers: true, vms: true, backup: true},
		on: {containers: true, vms: true, backup: extra.backupOn !== false},
		info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
		...extra,
	}
}

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

async function bootContainers({agents} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const listed = agents ?? [linuxAgent(joinedId, 'Linux box'), linuxAgent(otherId, 'Other Linux')]
	const stores = new Map()
	const storeOf = (id) => {
		if (!stores.has(id)) stores.set(id, new Map())
		return stores.get(id)
	}
	let failList = false
	let failStat = null
	let failDelete = false
	let failAgents = false
	let agentLists = 0
	let failAgentsAfter = null
	let pauseList = null
	const box = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const run = async (args) => {
		if (args[0] === 'list') return JSON.stringify([box])
		if (args[0] === 'export') {
			await writeFile(args[2], 'archive-bytes')
			return ''
		}
		if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
		if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
		if (args[0] === 'config' && args[1] === 'set') {
			for (const item of args.slice(3)) {
				const cut = String(item).indexOf('=')
				if (cut > 0) box.config[item.slice(0, cut)] = item.slice(cut + 1)
			}
			return ''
		}
		if (args[0] === 'delete') return ''
		return ''
	}
	const connector = {
		list: async () => {
			agentLists += 1
			if (failAgents || (failAgentsAfter != null && agentLists > failAgentsAfter)) throw new Error('list failed')
			return listed
		},
		call: async (agentId, verb, args) => {
			const store = storeOf(agentId)
			if (verb === 'lxc-list') return JSON.stringify([{name: 'web', type: 'container', status: 'Stopped', config: {}}])
			if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
			if (verb === 'lxc-backups') {
				if (pauseList) await pauseList
				if (failList) throw new Error('list failed')
				const rows = []
				for (const [file, buf] of store.entries()) {
					const m = BACKUP_FILE.exec(file)
					if (!m) continue
					rows.push({file, name: m[1], createdAt: '2026-12-20T12:00:00Z', size: buf.length})
				}
				return JSON.stringify(rows)
			}
			if (verb === 'lxc-backup-put') {
				store.set(args.file, Buffer.from(String(args.data ?? ''), 'base64'))
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-delete-backup') {
				if (failDelete) throw new Error('delete failed')
				store.delete(args.file)
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-backup-stat') {
				if (failStat && agentId === failStat) throw new Error('connector timeout')
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				return JSON.stringify({file: args.file, size: buf.length})
			}
			if (verb === 'lxc-backup-chunk') {
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const options = {run, backupsDir, dataDir, connector}
	let containers = createContainers(options)
	return {
		root,
		dataDir,
		backupsDir,
		listed,
		storeOf,
		get containers() { return containers },
		failDestList: () => { failList = true },
		allowDestList: () => { failList = false },
		failSourceStat: (id) => { failStat = id },
		failDelete: () => { failDelete = true },
		failAgentListAfter: (n) => { failAgentsAfter = n },
		pauseDestList: () => {
			let release
			pauseList = new Promise((resolve) => { release = resolve })
			return () => { pauseList = null; release() }
		},
		reopen: () => {
			containers = createContainers(options)
			return containers
		},
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function bootMachines() {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-vm-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const vm = join(dataDir, 'machines', 'vms', vmId)
	await mkdir(vm, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(vm, 'disk.qcow2'), 'disk-bytes')
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id: vmId,
			name: 'Box',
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
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(vm, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
		}],
	}))
	const listed = [linuxAgent(joinedId, 'Linux box'), linuxAgent(otherId, 'Other Linux')]
	const stores = new Map()
	const storeOf = (id) => {
		if (!stores.has(id)) stores.set(id, new Map())
		return stores.get(id)
	}
	let failList = null
	let failDelete = false
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
		if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
		if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
		return ''
	}
	const options = {
		dataDir,
		run,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {
			list: async () => listed,
			call: async (agentId, name, args) => {
				const store = storeOf(agentId)
				if (name === 'vm-backup-list') {
					if (failList && agentId === failList) throw new Error('connector timeout')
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
					return {files: [...row.files.entries()].map(([file, buf]) => ({name: file, size: buf.length}))}
				}
				if (name === 'vm-backup-chunk') {
					const row = store.get(args.backupId)
					const buf = row?.files.get(args.name)
					if (!buf) throw new Error('missing file')
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return {data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length}
				}
				if (name === 'vm-backup-put') {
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
					if (args.name === 'machine.json') {
						try {
							row.meta = JSON.parse(next.toString('utf8'))
							row.sourceId = row.meta?.sourceId ?? row.sourceId
						} catch {}
					}
					return 'ok'
				}
				if (name === 'vm-backup-delete') {
					if (failDelete) throw new Error('delete failed')
					store.delete(args.backupId)
					return 'ok'
				}
				if (name === 'vm-backup-read') {
					const row = store.get(args.backupId)
					return row?.files.get('machine.json')?.toString('utf8') ?? ''
				}
				return '[]'
			},
		},
	}
	let machines = createMachines(options)
	await machines.ready
	return {
		root,
		dataDir,
		home,
		listed,
		storeOf,
		get machines() { return machines },
		failSourceList: (id) => { failList = id },
		failDelete: () => { failDelete = true },
		reopen: async () => {
			machines = createMachines(options)
			await machines.ready
			return machines
		},
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

function fakeRestic() {
	return async (cmd, args, opts = {}) => {
		if (cmd !== '/bin/restic' && cmd !== 'restic') return {stdout: '', stderr: ''}
		if (args[0] === 'version') return {stdout: 'restic 0.18.1\n', stderr: ''}
		const repo = opts.env?.RESTIC_REPOSITORY
		if (args[0] === 'init' && repo) {
			await mkdir(join(repo, 'keys'), {recursive: true})
			await mkdir(join(repo, 'data'), {recursive: true})
			await writeFile(join(repo, 'config'), 'restic-config')
			return {stdout: '', stderr: ''}
		}
		if (args[0] === 'cat' && args[1] === 'config' && repo) return {stdout: 'restic-config', stderr: ''}
		if (args[0] === 'forget' && repo) return {stdout: '', stderr: ''}
		return {stdout: '', stderr: ''}
	}
}

function unquote(s) {
	return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s
}

function splitSmbLine(line) {
	const tokens = []
	const re = /"[^"]*"|\S+/g
	for (const m of line.matchAll(re)) tokens.push(unquote(m[0]))
	return tokens
}

function makeFakeNas(nasRoot, {shareName = 'backups', failPut = () => false, hold = () => null} = {}) {
	return async (args, opts = {}) => {
		const wait = hold()
		if (wait) await wait
		if (args[0] === '-L') return {stdout: `Disk|${shareName}|Backups\n`, stderr: ''}
		const shareRoot = join(nasRoot, shareName)
		await mkdir(shareRoot, {recursive: true})
		let cwd = shareRoot
		let recurse = false
		let stdout = ''
		let stderr = ''
		const lines = String(opts.input ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
		async function listDir(dir, prefix) {
			const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
			for (const entry of entries) {
				const st = await stat(join(dir, entry.name))
				stdout += `  ${entry.name.padEnd(36)} ${entry.isDirectory() ? 'D' : 'A'} ${String(st.size).padStart(8)}  Thu Nov 19 14:48:56 2026\n`
			}
			if (!recurse) return
			for (const entry of entries) {
				if (!entry.isDirectory()) continue
				const next = prefix ? `${prefix}\\${entry.name}` : entry.name
				stdout += `\n\\${next}\n`
				await listDir(join(dir, entry.name), next)
			}
		}
		for (const raw of lines) {
			const [cmd, ...rest] = splitSmbLine(raw)
			if (cmd === 'recurse') recurse = rest[0]?.toUpperCase() === 'ON'
			else if (cmd === 'mkdir') await mkdir(join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean)), {recursive: true})
			else if (cmd === 'cd') {
				const target = join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean))
				const st = await stat(target).catch(() => null)
				if (!st?.isDirectory()) {
					stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
					break
				}
				cwd = target
			} else if (cmd === 'put') {
				if (failPut()) {
					stderr += 'NT_STATUS_ACCESS_DENIED\n'
					break
				}
				const [localPath, remotePath] = rest
				const buf = await readFile(localPath)
				const dest = join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))
				await mkdir(dirname(dest), {recursive: true})
				await writeFile(dest, buf)
			} else if (cmd === 'get') {
				const [remotePath, localPath] = rest
				const src = join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))
				const buf = await readFile(src).catch(() => null)
				if (!buf) stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
				else {
					await mkdir(dirname(localPath), {recursive: true})
					await writeFile(localPath, buf)
				}
			} else if (cmd === 'del') {
				await rm(join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean)), {force: true})
			} else if (cmd === 'ls') {
				const rel = relative(shareRoot, cwd).split(sep).filter(Boolean).join('\\')
				await listDir(cwd, rel)
			}
		}
		return {stdout, stderr}
	}
}

const fakeFiles = (home) => ({
	async resolve(v, {mustExist = true} = {}) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		const real = join(home, v.slice('/Home'.length))
		if (mustExist) await stat(real)
		return {real, top: 'Home'}
	},
})

test('a failed destination list keeps the last container backups', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('archive-bytes'))
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
		h.failDestList()
		const again = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(again.some((row) => row.file === file), true)
		h.listed.find((row) => row.id === joinedId).online = false
		const offline = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(offline.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('a restart hides a partial container backup from an unfinished move', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await writeFile(join(h.backupsDir, file), 'archive-bytes')
		h.storeOf(joinedId).set(file, Buffer.from('partial'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: joinedId, previous: 'server', previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		const containers = h.reopen()
		const listed = await containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('a restart lets a container destination change after an interrupted move', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await writeFile(join(h.backupsDir, file), 'archive-bytes')
		h.storeOf(joinedId).set(file, Buffer.from('partial'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: joinedId, previous: 'server', previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		const containers = h.reopen()
		await containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherId}, owner)
		const status = await containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.dest, otherId)
		const listed = await containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('a restart lets a virtual machine destination change after an interrupted move', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		await mkdir(join(h.dataDir, 'machines'), {recursive: true})
		await writeFile(join(h.dataDir, 'machines', 'machines.json'), JSON.stringify({
			machines: [{
				id: vmId,
				name: 'Box',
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
				backupPlace: {customize: true, dest: joinedId, previous: 'server', previousCount: 0},
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(h.dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}))
		await writeFile(join(h.dataDir, 'machines', 'backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'vm', machineId: vmId, backupId, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		const machines = await h.reopen()
		await machines.procedures['machines.setBackupPlace'].run({id: vmId, customize: true, dest: otherId}, owner)
		const status = await machines.procedures['machines.backupStatus'].run({id: vmId}, owner)
		assert.equal(status.dest, otherId)
	} finally {
		await h.close()
	}
})

test('resuming a finished container move keeps the destination copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('archive-bytes'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: joinedId, previous: 'server', previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		const containers = h.reopen()
		const error = await containers.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(h.storeOf(joinedId).has(file), true)
		assert.equal(error, null)
		const listed = await containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('resuming a finished virtual machine move keeps the destination copy', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const meta = {format: 1, sourceId: vmId, createdAt: Date.now(), notes: '', live: false, machine: {name: 'Box', vmid: 100, layout: {disks: [{id: 'disk0', file: 'disk0.qcow2'}]}}, disks: ['disk0']}
		h.storeOf(joinedId).set(backupId, {
			files: new Map([['disk0.qcow2', Buffer.from('disk-bytes')], ['machine.json', Buffer.from(JSON.stringify(meta))]]),
			sourceId: vmId,
			meta,
		})
		await writeFile(join(h.dataDir, 'machines', 'machines.json'), JSON.stringify({
			machines: [{
				id: vmId,
				name: 'Box',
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
				backupPlace: {customize: true, dest: joinedId, previous: 'server', previousCount: 0},
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(h.dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}))
		await writeFile(join(h.dataDir, 'machines', 'backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'vm', machineId: vmId, backupId, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		const machines = await h.reopen()
		const error = await machines.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(h.storeOf(joinedId).has(backupId), true)
		assert.equal(error, null)
		const listed = await machines.procedures['machines.backups'].run({id: vmId}, owner)
		assert.equal(listed.some((row) => row.id === backupId), true)
	} finally {
		await h.close()
	}
})

test('a failed container source check does not finish the move', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('complete-archive'))
		await writeFile(join(h.backupsDir, file), 'partial')
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: 'server', previous: joinedId, previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: joinedId, dest: 'server', mode: 'move', running: true}},
		}))
		h.failSourceStat(joinedId)
		const containers = h.reopen()
		const error = await containers.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(h.storeOf(joinedId).has(file), true)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'partial')
		assert.ok(error)
	} finally {
		await h.close()
	}
})

test('a failed virtual machine source check does not finish the move', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const meta = {format: 1, sourceId: vmId, createdAt: Date.now(), notes: '', live: false, machine: {name: 'Box', vmid: 100, layout: {disks: [{id: 'disk0', file: 'disk0.qcow2'}]}}, disks: ['disk0']}
		h.storeOf(joinedId).set(backupId, {
			files: new Map([['disk0.qcow2', Buffer.from('disk-bytes')], ['machine.json', Buffer.from(JSON.stringify(meta))]]),
			sourceId: vmId,
			meta,
		})
		const destDir = join(h.home, 'Backups', 'Machines', backupId)
		await mkdir(destDir, {recursive: true})
		await writeFile(join(destDir, 'machine.json'), JSON.stringify(meta))
		await writeFile(join(destDir, 'disk0.qcow2'), 'partial')
		await writeFile(join(h.dataDir, 'machines', 'machines.json'), JSON.stringify({
			machines: [{
				id: vmId,
				name: 'Box',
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
				backupPlace: {customize: true, dest: 'server', previous: joinedId, previousCount: 0},
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(h.dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}))
		await writeFile(join(h.dataDir, 'machines', 'backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'vm', machineId: vmId, backupId, source: joinedId, dest: 'server', mode: 'move', running: true}},
		}))
		h.failSourceList(joinedId)
		const machines = await h.reopen()
		const error = await machines.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(h.storeOf(joinedId).has(backupId), true)
		assert.equal(await readFile(join(destDir, 'disk0.qcow2'), 'utf8'), 'partial')
		assert.ok(error)
	} finally {
		await h.close()
	}
})

test('a damaged container destination file is not overwritten', async () => {
	const h = await bootContainers()
	try {
		const file = join(h.dataDir, 'container-backup-places.json')
		const damaged = '{places:'
		await writeFile(file, damaged)
		await assert.rejects(
			h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner),
			/damaged|unchanged|read/i,
		)
		assert.equal(await readFile(file, 'utf8'), damaged)
	} finally {
		await h.close()
	}
})

test('a status poll does not put back an older container destination', async () => {
	const h = await bootContainers()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const release = h.pauseDestList()
		const pending = h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		await new Promise((r) => setTimeout(r, 30))
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'system'}, owner)
		release()
		await pending
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.dest, 'system')
	} finally {
		await h.close()
	}
})

test('a failed virtual machine destination save rolls back', async () => {
	const h = await bootMachines()
	try {
		await chmod(join(h.dataDir, 'machines'), 0o555)
		await assert.rejects(
			h.machines.procedures['machines.setBackupPlace'].run({id: vmId, customize: true, dest: joinedId}, owner),
		)
		await chmod(join(h.dataDir, 'machines'), 0o700)
		const status = await h.machines.procedures['machines.backupStatus'].run({id: vmId}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, 'server')
	} finally {
		await chmod(join(h.dataDir, 'machines'), 0o700).catch(() => {})
		await h.close()
	}
})

test('public container delete still refuses a protected container when force is set', async () => {
	const h = await bootContainers()
	try {
		await h.containers.procedures['containers.setOptions'].run({name: 'web', hostId: 'server', protected: true})
		await assert.rejects(
			h.containers.procedures['containers.delete'].run({name: 'web', hostId: 'server', force: true}),
			/protected/,
		)
	} finally {
		await h.close()
	}
})

test('a legacy container connector without a host is not swept as this server', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-legacy-'))
	const dataDir = join(root, 'data')
	await mkdir(dataDir, {recursive: true})
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
		agents: [
			{id: 'aabbccddeeff', name: 'Jules', keyHash: 'ab', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1},
			{id: '333333333333', name: 'Web', keyHash: 'cd', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web'},
		],
	}))
	const connector = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
	try {
		assert.equal(await connector.releaseAbsentContainers(new Set(['other']), 'server'), 0)
		const names = (await connector.procedures['swarm.list'].run()).map((row) => row.name).sort()
		assert.deepEqual(names, ['Jules', 'Web'])
	} finally {
		connector.close?.()
		await rm(root, {recursive: true, force: true})
	}
})

test('an empty other-machine destination is refused', async () => {
	const h = await bootContainers()
	try {
		await assert.rejects(
			h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: ''}, owner),
			/destination|computer|choose/i,
		)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.customize, false)
	} finally {
		await h.close()
	}
})

test('a guest cannot be a joined computer backup destination', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-guest-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	await mkdir(dataDir, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
		agents: [
			{id: 'aabbccddeeff', name: 'Laptop', keyHash: 'ab', allowed: {backup: true}, on: {backup: true}, enrolledAt: 1, lastSeen: Date.now(), info: {os: 'Ubuntu', osId: 'ubuntu'}},
			{id: guestId, name: 'Guest', keyHash: 'cd', allowed: {backup: true}, on: {backup: true}, enrolledAt: 1, lastSeen: Date.now(), guestOf: 'abcd1234', info: {os: 'Ubuntu', osId: 'ubuntu'}},
		],
	}))
	const connector = createConnector({dataDir, tlsDir: dataDir})
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: {resolve: async (v) => ({real: join(home, String(v).replace(/^\/Home/, '')), top: 'Home'})},
		apps: {backupTargets: async () => []},
		swarm: {agents: () => connector.backup.agents(), call: (...a) => connector.backup.call(...a), progress: () => null},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: restic,
	})
	try {
		const agents = await connector.backup.agents()
		const guest = agents.find((row) => row.id === guestId)
		assert.equal(guest?.guestOf, 'abcd1234')
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'aabbccddeeff', folders: ['Documents'], enabled: true})
		await assert.rejects(
			b.procedures['backups.setComputer'].run({
				id: 'aabbccddeeff',
				place: 'other',
				dest: guestId,
			}),
			/Linux computer|destination|guest|offline/i,
		)
	} finally {
		b.close()
		connector.close?.()
		await rm(root, {recursive: true, force: true})
	}
})

test('a destination with backups switched off is refused', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-off-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
	const desk = {id: 'pc2', name: 'Desk', online: true, allowed: true, on: false, os: 'linux'}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: {resolve: async (v) => ({real: join(home, String(v).replace(/^\/Home/, '')), top: 'Home'})},
		apps: {backupTargets: async () => []},
		swarm: {agents: async () => [laptop, desk], call: async () => ({}), progress: () => null},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true})
		await assert.rejects(
			b.procedures['backups.setComputer'].run({id: 'pc1', place: 'other', dest: 'pc2'}),
			/switched on|Backups/i,
		)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('an other-machine copy drops destination files that prune removed', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-prune-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const destFiles = new Map()
	const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
	const desk = {id: 'pc2', name: 'Desk', online: true, allowed: true, on: true, os: 'linux'}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: {resolve: async (v) => ({real: join(home, String(v).replace(/^\/Home/, '')), top: 'Home'})},
		apps: {backupTargets: async () => []},
		swarm: {
			agents: async () => [laptop, desk],
			progress: () => null,
			call: async (id, action, args) => {
				if (action === 'backup-run') return {added: 1, files: 1}
				if (action === 'computer-store-put') {
					const key = `${id}:${args.path}`
					const chunk = Buffer.from(String(args.data ?? ''), 'base64')
					const offset = Number.isInteger(args.offset) ? args.offset : 0
					const prev = destFiles.get(key) ?? Buffer.alloc(0)
					const next = Buffer.alloc(Math.max(prev.length, offset + chunk.length))
					prev.copy(next)
					chunk.copy(next, offset)
					destFiles.set(key, next)
					return {ok: true}
				}
				if (action === 'computer-store-list') {
					return {files: [...destFiles.keys()].filter((key) => key.startsWith(`${id}:`)).map((key) => key.slice(id.length + 1))}
				}
				if (action === 'computer-store-delete') {
					destFiles.delete(`${id}:${args.path}`)
					return {ok: true}
				}
				return {}
			},
		},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'other', dest: 'pc2'})
		const repo = join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1')
		await mkdir(join(repo, 'snapshots'), {recursive: true})
		await writeFile(join(repo, 'config'), 'restic-config')
		await writeFile(join(repo, 'snapshots', 'old'), 'old-snap')
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(destFiles.has('pc2:snapshots/old'), true)
		await mkdir(join(repo, 'snapshots'), {recursive: true})
		await writeFile(join(repo, 'config'), 'restic-config')
		await writeFile(join(repo, 'snapshots', 'new'), 'new-snap')
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(destFiles.has('pc2:snapshots/new'), true)
		assert.equal(destFiles.has('pc2:snapshots/old'), false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('an unreadable store folder does not delete destination files', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-walk-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const destFiles = new Map()
	const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
	const desk = {id: 'pc2', name: 'Desk', online: true, allowed: true, on: true, os: 'linux'}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: {resolve: async (v) => ({real: join(home, String(v).replace(/^\/Home/, '')), top: 'Home'})},
		apps: {backupTargets: async () => []},
		swarm: {
			agents: async () => [laptop, desk],
			progress: () => null,
			call: async (id, action, args) => {
				if (action === 'backup-run') return {added: 1, files: 1}
				if (action === 'computer-store-put') {
					const key = `${id}:${args.path}`
					const chunk = Buffer.from(String(args.data ?? ''), 'base64')
					const offset = Number.isInteger(args.offset) ? args.offset : 0
					const prev = destFiles.get(key) ?? Buffer.alloc(0)
					const next = Buffer.alloc(Math.max(prev.length, offset + chunk.length))
					prev.copy(next)
					chunk.copy(next, offset)
					destFiles.set(key, next)
					return {ok: true}
				}
				if (action === 'computer-store-list') {
					return {files: [...destFiles.keys()].filter((key) => key.startsWith(`${id}:`)).map((key) => key.slice(id.length + 1))}
				}
				if (action === 'computer-store-delete') {
					destFiles.delete(`${id}:${args.path}`)
					return {ok: true}
				}
				return {}
			},
		},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	const repo = join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1')
	const snapshots = join(repo, 'snapshots')
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'other', dest: 'pc2'})
		await mkdir(snapshots, {recursive: true})
		await writeFile(join(repo, 'config'), 'restic-config')
		await writeFile(join(snapshots, 'keep'), 'keep-snap')
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(destFiles.has('pc2:snapshots/keep'), true)
		await mkdir(snapshots, {recursive: true})
		await writeFile(join(repo, 'config'), 'restic-config')
		await writeFile(join(snapshots, 'keep'), 'keep-snap')
		await chmod(snapshots, 0o000)
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(destFiles.has('pc2:snapshots/keep'), true)
		await chmod(snapshots, 0o700)
		assert.equal(await stat(join(snapshots, 'keep')).then(() => true, () => false), true)
	} finally {
		await chmod(snapshots, 0o700).catch(() => {})
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a missing transfer begin does not leave a computer backup busy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-begin-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: {resolve: async (v) => ({real: join(home, String(v).replace(/^\/Home/, '')), top: 'Home'})},
		apps: {backupTargets: async () => []},
		swarm: {agents: async () => [laptop], call: async (_id, action) => (action === 'backup-run' ? {added: 1, files: 1} : {}), progress: () => null},
		transfers: {begin: () => undefined, progress: async () => {}, finish: async () => {}},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true})
		const job = await b.runComputer('pc1', 'manual')
		await job.done
		const rows = await b.procedures['backups.computers'].run()
		assert.equal(rows.find((row) => row.id === 'pc1')?.running ?? null, null)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed System Store upload can be retried', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-retry-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let failPut = false
	const nas = makeFakeNas(nasRoot, {failPut: () => failPut})
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		failPut = true
		const backupFile = join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
		await assert.rejects(b.storeGuestBackup({kind: 'container', id: 'web--20261220T120000Z.tar.gz', path: backupFile}))
		failPut = false
		assert.equal(typeof b.retryBackupTransfer, 'function')
		assert.equal(await b.retryBackupTransfer({kind: 'backup', name: 'web--20261220T120000Z.tar.gz', scope: 'machines'}), true)
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', 'web--20261220T120000Z.tar.gz'), 'utf8'), 'container-bytes')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('an incomplete local guest copy is fetched again', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-repair-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const id = '100-box-20261220'
		const backupDir = join(home, 'Backups', 'Machines', id)
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'box', createdAt: 1, machine: {name: 'box'}}))
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id, path: backupDir})
		await rm(join(backupDir, 'disk0.qcow2'), {force: true})
		await b.procedures['backups.configure'].run({localKeep: 2})
		await until(async () => stat(join(backupDir, 'disk0.qcow2')).then(() => true, () => false))
		assert.equal(await readFile(join(backupDir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('overlapping local copy matching does not drop a kept backup', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-overlap-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let hold = null
	let inflight = 0
	let max = 0
	const inner = makeFakeNas(nasRoot, {hold: () => hold})
	const nas = async (args, opts = {}) => {
		inflight++
		max = Math.max(max, inflight)
		try {
			return await inner(args, opts)
		} finally {
			inflight--
		}
	}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const ids = ['100-box-20261220-1', '100-box-20261220-2']
		for (const [n, id] of ids.entries()) {
			const backupDir = join(home, 'Backups', 'Machines', id)
			await mkdir(backupDir, {recursive: true})
			await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'box', createdAt: 1000 + n, machine: {name: 'box'}}))
			await writeFile(join(backupDir, 'disk0.qcow2'), `disk-${n}`)
			await b.storeGuestBackup({kind: 'vm', id, path: backupDir})
		}
		max = 0
		let release
		hold = new Promise((resolve) => { release = resolve })
		const first = b.procedures['backups.configure'].run({localKeep: 1})
		const second = b.procedures['backups.configure'].run({localKeep: 2})
		await new Promise((r) => setTimeout(r, 40))
		release()
		hold = null
		await Promise.all([first, second])
		await until(async () => inflight === 0)
		assert.equal(max, 1)
		assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-20261220-2')).then(() => true, () => false), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed joined-computer backup can be retried', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-pc-retry-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let failRun = true
	const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		swarm: {
			agents: async () => [laptop],
			progress: () => null,
			call: async (_id, action) => {
				if (action === 'backup-run') {
					if (failRun) throw new Error('Laptop went offline')
					return {added: 1, files: 1}
				}
				return {}
			},
		},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true})
		const first = await b.runComputer('pc1', 'manual')
		await first.done
		const afterFail = (await b.procedures['backups.computers'].run()).find((row) => row.id === 'pc1')
		assert.equal(afterFail?.last?.ok, false)
		failRun = false
		assert.equal(await b.retryBackupTransfer({kind: 'backup', name: 'Laptop', scope: 'files'}), true)
		const afterRetry = await until(async () => {
			const row = (await b.procedures['backups.computers'].run()).find((item) => item.id === 'pc1')
			return row?.last?.ok === true ? row : null
		})
		assert.equal(afterRetry.last.ok, true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a truncated local container archive is fetched again', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-repair-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes-complete')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('container-bytes-complete').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		await writeFile(backupFile, 'cut')
		await b.procedures['backups.configure'].run({localKeep: 2})
		await until(async () => (await readFile(backupFile, 'utf8').catch(() => '')) === 'container-bytes-complete')
		assert.equal(await readFile(backupFile, 'utf8'), 'container-bytes-complete')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('an older truncated container archive is not left restorable', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-old-cut-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const dir = join(dataDir, 'container-backups')
		await mkdir(dir, {recursive: true})
		const newest = 'web--20261220T140000Z.tar.gz'
		const middle = 'web--20261220T130000Z.tar.gz'
		const oldest = 'web--20261220T120000Z.tar.gz'
		await writeFile(join(dir, newest), 'newest-complete')
		await writeFile(join(dir, `${newest}.sha256`), `${createHash('sha256').update('newest-complete').digest('hex')}\n`)
		await writeFile(join(dir, middle), 'middle-complete')
		await writeFile(join(dir, `${middle}.sha256`), `${createHash('sha256').update('middle-complete').digest('hex')}\n`)
		await writeFile(join(dir, oldest), 'oldest-complete')
		await writeFile(join(dir, `${oldest}.sha256`), `${createHash('sha256').update('oldest-complete').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: newest, path: join(dir, newest)})
		await b.storeGuestBackup({kind: 'container', id: middle, path: join(dir, middle)})
		await b.storeGuestBackup({kind: 'container', id: oldest, path: join(dir, oldest)})
		await writeFile(join(dir, oldest), 'cut')
		await b.procedures['backups.configure'].run({localKeep: 2})
		const repaired = await until(async () => {
			const text = await readFile(join(dir, oldest), 'utf8').catch(() => '')
			return text !== 'cut'
		}, 2000).then(() => true, () => false)
		assert.equal(repaired, true)
		const left = await readFile(join(dir, oldest), 'utf8').catch(() => '')
		assert.notEqual(left, 'cut')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('restoring a truncated container archive fetches the complete copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-restore-cut-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const file = 'web--20261220T120000Z.tar.gz'
	await writeFile(join(backupsDir, file), 'cut')
	await writeFile(join(dataDir, 'container-backup-places.json'), JSON.stringify({
		places: {server: {web: {customize: true, dest: 'system', previous: 'server', previousCount: 0}}},
	}))
	let fetched = 0
	const box = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const containers = createContainers({
		dataDir,
		backupsDir,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([box])
			if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		systemStore: {
			listGuestBackups: async () => [{id: file, file, sizeBytes: 24, size: 24}],
			fetchGuestBackup: async ({path}) => {
				fetched += 1
				await writeFile(path, 'container-bytes-complete')
			},
		},
	})
	try {
		await containers.procedures['containers.restoreBackup'].run({file, as: 'web2'}, owner).catch(() => {})
		assert.equal(fetched > 0, true)
		assert.equal(await readFile(join(backupsDir, file), 'utf8'), 'container-bytes-complete')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('restoring a truncated container archive on this host fetches the complete copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-restore-host-cut-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const file = 'web--20261220T120000Z.tar.gz'
	await writeFile(join(backupsDir, file), 'cut')
	let fetched = 0
	const box = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const containers = createContainers({
		dataDir,
		backupsDir,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([box])
			if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		systemStore: {
			listGuestBackups: async () => [{id: file, file, sizeBytes: 24, size: 24}],
			fetchGuestBackup: async ({path}) => {
				fetched += 1
				await writeFile(path, 'container-bytes-complete')
			},
		},
	})
	try {
		await containers.procedures['containers.restoreBackup'].run({file, as: 'web2'}, owner).catch(() => {})
		assert.equal(fetched > 0, true)
		assert.equal(await readFile(join(backupsDir, file), 'utf8'), 'container-bytes-complete')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('restoring an orphaned truncated container archive fetches the complete copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-orphan-cut-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const file = 'web--20261220T120000Z.tar.gz'
	await writeFile(join(backupsDir, file), 'cut')
	let fetched = 0
	const containers = createContainers({
		dataDir,
		backupsDir,
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([])
			if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		systemStore: {
			listGuestBackups: async () => [{id: file, file, sizeBytes: 24, size: 24}],
			fetchGuestBackup: async ({path}) => {
				fetched += 1
				await writeFile(path, 'container-bytes-complete')
			},
		},
	})
	try {
		await containers.procedures['containers.restoreOrphaned'].run({name: 'web'}, owner).catch(() => {})
		assert.equal(fetched > 0, true)
		assert.equal(await readFile(join(backupsDir, file), 'utf8'), 'container-bytes-complete')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a partial remote container archive does not replace a complete local copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-keep-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes-complete')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('container-bytes-complete').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		const remote = join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', file)
		await writeFile(remote, 'cut')
		await b.procedures['backups.configure'].run({localKeep: 2})
		const overwritten = await until(async () => (await readFile(backupFile, 'utf8').catch(() => '')) !== 'container-bytes-complete', 1500).then(() => true, () => false)
		assert.equal(overwritten, false)
		assert.equal(await readFile(backupFile, 'utf8'), 'container-bytes-complete')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed virtual machine fetch keeps the previous local copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-vm-fetch-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	const require = createRequire(import.meta.url)
	const fsp = require('node:fs/promises')
	const originalRename = fsp.rename
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const id = '100-box-20261220'
		const backupDir = join(home, 'Backups', 'Machines', id)
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'box', createdAt: 1, machine: {name: 'box'}}))
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id, path: backupDir})
		await writeFile(join(backupDir, 'disk0.qcow2'), 'keep-local')
		fsp.rename = async (from, to) => {
			if (String(from).endsWith('.fetching') && String(to) === backupDir) throw new Error('rename failed')
			return originalRename(from, to)
		}
		syncBuiltinESMExports()
		await assert.rejects(b.fetchGuestBackup({kind: 'vm', id, path: backupDir}), /rename failed/)
		assert.equal(await readFile(join(backupDir, 'disk0.qcow2'), 'utf8'), 'keep-local')
	} finally {
		fsp.rename = originalRename
		syncBuiltinESMExports()
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a leftover rename finishes the System Store copy after the local move', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-rename-retry-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(join(dataDir, 'container-backups'), {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const from = 'web--20261220T120000Z.tar.gz'
		const to = 'shop--20261220T120000Z.tar.gz'
		const localFrom = join(dataDir, 'container-backups', from)
		const localTo = join(dataDir, 'container-backups', to)
		await writeFile(localFrom, 'container-bytes')
		await writeFile(`${localFrom}.sha256`, `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: from, path: localFrom})
		await writeFile(localTo, 'container-bytes')
		await writeFile(`${localTo}.sha256`, `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
		await rm(localFrom, {force: true})
		await b.renameGuestBackup({from, to})
		assert.equal(await stat(localTo).then((st) => st.isFile()), true)
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', to)).then((st) => st.isFile()), true)
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', from)).then(() => true, () => false), false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a container backup moves onto System Store when the local copy is missing', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('archive-bytes'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: 'system', previous: joinedId, previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: joinedId, dest: 'system', mode: 'move', running: true}},
		}))
		const containers = h.reopen()
		const error = await containers.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(error, null)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'archive-bytes')
	} finally {
		await h.close()
	}
})

test('a transient source list failure does not finish a container move', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('complete-archive'))
		await writeFile(join(h.backupsDir, file), 'partial')
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: 'server', previous: joinedId, previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: joinedId, dest: 'server', mode: 'move', running: false}},
		}))
		h.failAgentListAfter(1)
		const containers = h.reopen()
		const error = await containers.retryBackupTransfer({id: 'job1'}).then(() => null, (err) => err)
		assert.equal(h.storeOf(joinedId).has(file), true)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'partial')
		assert.ok(error)
	} finally {
		await h.close()
	}
})

test('a failed container cleanup keeps the partial destination copy hidden', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await writeFile(join(h.backupsDir, file), 'archive-bytes')
		h.storeOf(joinedId).set(file, Buffer.from('partial'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: joinedId, previous: 'server', previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		h.failDelete()
		const containers = h.reopen()
		const listed = await containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
		assert.equal(h.storeOf(joinedId).has(file), true)
	} finally {
		await h.close()
	}
})

test('a failed virtual machine cleanup keeps the partial destination copy hidden', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const meta = {format: 1, sourceId: vmId, createdAt: Date.now(), notes: '', live: false, machine: {name: 'Box', vmid: 100, layout: {disks: [{id: 'disk0', file: 'disk0.qcow2'}]}}, disks: ['disk0']}
		const sourceDir = join(h.home, 'Backups', 'Machines', backupId)
		await mkdir(sourceDir, {recursive: true})
		await writeFile(join(sourceDir, 'machine.json'), JSON.stringify(meta))
		await writeFile(join(sourceDir, 'disk0.qcow2'), 'disk-bytes')
		h.storeOf(joinedId).set(backupId, {
			files: new Map([['machine.json', Buffer.from(JSON.stringify(meta))], ['disk0.qcow2', Buffer.from('partial')]]),
			sourceId: vmId,
			meta,
		})
		await writeFile(join(h.dataDir, 'machines', 'machines.json'), JSON.stringify({
			machines: [{
				id: vmId,
				name: 'Box',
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
				backupPlace: {customize: true, dest: joinedId, previous: 'server', previousCount: 0},
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(h.dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}))
		await writeFile(join(h.dataDir, 'machines', 'backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'vm', machineId: vmId, backupId, source: 'server', dest: joinedId, mode: 'move', running: true}},
		}))
		h.failDelete()
		const machines = await h.reopen()
		const listed = await machines.procedures['machines.backups'].run({id: vmId}, owner)
		assert.equal(listed.some((row) => row.id === backupId), false)
		assert.equal(h.storeOf(joinedId).has(backupId), true)
	} finally {
		await h.close()
	}
})

test('an interrupted container copy is not offered as a leftover', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		h.storeOf(joinedId).set(file, Buffer.from('archive-bytes'))
		h.storeOf(otherId).set(file, Buffer.from('partial'))
		await writeFile(join(h.dataDir, 'container-backup-places.json'), JSON.stringify({
			places: {server: {web: {customize: true, dest: otherId, previous: joinedId, previousCount: 0}}},
		}))
		await writeFile(join(h.dataDir, 'container-backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'container', containerName: 'web', hostId: 'server', file, source: joinedId, dest: otherId, mode: 'move', running: true}},
		}))
		h.listed.find((row) => row.id === joinedId).online = false
		const containers = h.reopen()
		await containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'server'}, owner)
		const status = await containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.notice?.count ?? 0, 0)
	} finally {
		await h.close()
	}
})

test('an interrupted virtual machine copy is not offered as a leftover', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const meta = {format: 1, sourceId: vmId, createdAt: Date.now(), notes: '', live: false, machine: {name: 'Box', vmid: 100, layout: {disks: [{id: 'disk0', file: 'disk0.qcow2'}]}}, disks: ['disk0']}
		h.storeOf(joinedId).set(backupId, {
			files: new Map([['disk0.qcow2', Buffer.from('disk-bytes')], ['machine.json', Buffer.from(JSON.stringify(meta))]]),
			sourceId: vmId,
			meta,
		})
		h.storeOf(otherId).set(backupId, {
			files: new Map([['machine.json', Buffer.from(JSON.stringify(meta))], ['disk0.qcow2', Buffer.from('partial')]]),
			sourceId: vmId,
			meta,
		})
		await writeFile(join(h.dataDir, 'machines', 'machines.json'), JSON.stringify({
			machines: [{
				id: vmId,
				name: 'Box',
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
				backupPlace: {customize: true, dest: otherId, previous: joinedId, previousCount: 0},
				layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(h.dataDir, 'machines', 'vms', vmId, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
			}],
		}))
		await writeFile(join(h.dataDir, 'machines', 'backup-moves.json'), JSON.stringify({
			jobs: {job1: {kind: 'vm', machineId: vmId, backupId, source: joinedId, dest: otherId, mode: 'move', running: true}},
		}))
		h.listed.find((row) => row.id === joinedId).online = false
		const machines = await h.reopen()
		await machines.procedures['machines.setBackupPlace'].run({id: vmId, customize: true, dest: 'server'}, owner)
		const status = await machines.procedures['machines.backupStatus'].run({id: vmId}, owner)
		assert.equal(status.notice?.count ?? 0, 0)
	} finally {
		await h.close()
	}
})

test('a mismatched local container archive stays when the remote copy is incomplete', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-keep-mismatch-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const dir = join(dataDir, 'container-backups')
		await mkdir(dir, {recursive: true})
		const newest = 'web--20261220T140000Z.tar.gz'
		const middle = 'web--20261220T130000Z.tar.gz'
		const oldest = 'web--20261220T120000Z.tar.gz'
		for (const file of [newest, middle, oldest]) {
			await writeFile(join(dir, file), `${file}-complete`)
			await writeFile(join(dir, `${file}.sha256`), `${createHash('sha256').update(`${file}-complete`).digest('hex')}\n`)
			await b.storeGuestBackup({kind: 'container', id: file, path: join(dir, file)})
		}
		const remoteOldest = join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', oldest)
		await writeFile(remoteOldest, 'cut')
		await rm(join(dir, `${oldest}.sha256`), {force: true})
		await b.procedures['backups.configure'].run({localKeep: 2})
		await new Promise((resolve) => setTimeout(resolve, 400))
		assert.equal(await readFile(join(dir, oldest), 'utf8'), `${oldest}-complete`)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a replaced container archive uploads its sidecar after the sidecar put fails', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-notes-ct-sidecar-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let denySidecar = false
	const inner = makeFakeNas(nasRoot)
	const nas = async (args, opts = {}) => {
		if (denySidecar && /put .*sha256/.test(String(opts.input ?? ''))) return {stdout: '', stderr: 'NT_STATUS_ACCESS_DENIED\n'}
		return inner(args, opts)
	}
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : fakeRestic()(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localRetention: true,
			localKeep: 2,
		})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'first-bytes')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('first-bytes').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		await writeFile(backupFile, 'second-bytes')
		const nextHash = createHash('sha256').update('second-bytes').digest('hex')
		await writeFile(`${backupFile}.sha256`, `${nextHash}\n`)
		denySidecar = true
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile}).then(() => {}, () => {})
		denySidecar = false
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		const remoteSide = join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', `${file}.sha256`)
		assert.equal((await readFile(remoteSide, 'utf8')).trim(), nextHash)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})
