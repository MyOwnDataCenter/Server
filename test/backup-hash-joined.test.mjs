import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'

import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'

const owner = {auth: {userId: 'owner', role: 'owner'}}
const joinedId = 'abc123abc123'
const vmId = 'a1b2c3d4'
const BACKUP_FILE = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/
const exec = promisify(execFile)

async function writeGzipBackup(path, hostname = 'web') {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-joined-hash-src-'))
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

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

function linuxAgent(id, name) {
	return {
		id,
		name,
		online: true,
		allowed: {containers: true, vms: true, backup: true},
		on: {containers: true, vms: true, backup: true},
		info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
	}
}

async function bootContainers({stream = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-joined-hash-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const listed = [linuxAgent(joinedId, 'Linux box')]
	const store = new Map()
	const boxes = new Map([['web', {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}]])
	const run = async (args) => {
		if (args[0] === 'list') return JSON.stringify([])
		if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
		if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
		return ''
	}
	let chunks = 0
	let archiveChunks = 0
	let puts = 0
	let archivePuts = 0
	let pulls = 0
	let pushes = 0
	const connector = {
		list: async () => listed,
		...(stream
			? {
					pullBackup: async (agentId, input, writeChunk) => {
						if (agentId !== joinedId) throw new Error('offline')
						pulls += 1
						const buf = store.get(input.name)
						if (!buf) throw new Error('No such backup')
						await writeChunk(buf)
						return {size: buf.length}
					},
					pushBackup: async (agentId, input, size, readChunk) => {
						if (agentId !== joinedId) throw new Error('offline')
						pushes += 1
						const parts = []
						let got = 0
						while (got < size) {
							const buf = await readChunk(size - got)
							if (!buf?.length) break
							parts.push(buf)
							got += buf.length
						}
						store.set(input.name, Buffer.concat(parts))
						return {size: got}
					},
				}
			: {}),
		call: async (agentId, verb, args) => {
			if (agentId !== joinedId) throw new Error('offline')
			if (verb === 'lxc-list') return JSON.stringify([...boxes.values()])
			if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
			if (verb === 'lxc-backups') {
				const rows = []
				for (const [file, buf] of store.entries()) {
					const m = BACKUP_FILE.exec(file)
					if (!m) continue
					rows.push({file, name: m[1], createdAt: '2026-12-20T12:00:00Z', size: buf.length})
				}
				return JSON.stringify(rows)
			}
			if (verb === 'lxc-backup-put') {
				puts += 1
				if (!String(args.file ?? '').endsWith('.sha256')) archivePuts += 1
				const prev = store.get(args.file) ?? Buffer.alloc(0)
				const chunk = Buffer.from(String(args.data ?? ''), 'base64')
				const next = Buffer.alloc(Math.max(prev.length, args.offset + chunk.length))
				prev.copy(next)
				chunk.copy(next, args.offset)
				store.set(args.file, next)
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
				return JSON.stringify({file: args.file, size: buf.length})
			}
			if (verb === 'lxc-backup-chunk') {
				chunks += 1
				if (!String(args.file ?? '').endsWith('.sha256')) archiveChunks += 1
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
			}
			if (verb === 'lxc-restore-backup') {
				boxes.set(args.as, {name: args.as, type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}})
				return JSON.stringify({name: args.as})
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const containers = createContainers({run, backupsDir, dataDir, connector})
	return {
		root,
		backupsDir,
		store,
		boxes,
		containers,
		chunks: () => chunks,
		archiveChunks: () => archiveChunks,
		puts: () => puts,
		archivePuts: () => archivePuts,
		pulls: () => pulls,
		pushes: () => pushes,
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function bootMachines({stream = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-joined-hash-vm-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	await mkdir(home, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id: vmId,
			name: 'Box',
			hostId: joinedId,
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
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
		}],
	}))
	const store = new Map()
	const guests = new Set([vmId])
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
		if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
		if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
		return ''
	}
	let chunks = 0
	let puts = 0
	let pulls = 0
	let pushes = 0
	const connector = {
		list: async () => [linuxAgent(joinedId, 'Linux box')],
		...(stream
			? {
					pullBackup: async (agentId, input, writeChunk) => {
						if (agentId !== joinedId) throw new Error('offline')
						pulls += 1
						const buf = store.get(input.backupId)?.files.get(input.name)
						if (!buf) throw new Error('That backup doesn’t exist')
						await writeChunk(buf)
						return {size: buf.length}
					},
					pushBackup: async (agentId, input, size, readChunk) => {
						if (agentId !== joinedId) throw new Error('offline')
						pushes += 1
						let row = store.get(input.backupId)
						if (!row) {
							row = {files: new Map(), sourceId: vmId, meta: null}
							store.set(input.backupId, row)
						}
						const parts = []
						let got = 0
						while (got < size) {
							const buf = await readChunk(size - got)
							if (!buf?.length) break
							parts.push(buf)
							got += buf.length
						}
						const next = Buffer.concat(parts)
						row.files.set(input.name, next)
						if (input.name === 'machine.json') {
							try {
								row.meta = JSON.parse(next.toString('utf8'))
								row.sourceId = row.meta?.sourceId ?? row.sourceId
							} catch {}
						}
						return {size: got}
					},
				}
			: {}),
		call: async (agentId, name, args) => {
			if (agentId !== joinedId) throw new Error('offline')
			if (name === 'vm-state') return {[`omarchy-${vmId}`]: 'shut off'}
			if (name === 'vm-inspect') return {state: 'shut off', disks: [{file: 'disk.qcow2', virtualGb: 8, usedGb: 1}]}
			if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', threads: 4, memoryMb: 8192, freeGb: 40, videoModels: ['vga']}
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
				return {files: [...row.files.entries()].map(([file, buf]) => ({name: file, size: buf.length}))}
			}
			if (name === 'vm-backup-chunk') {
				chunks += 1
				const row = store.get(args.backupId)
				const buf = row?.files.get(args.name)
				if (!buf) throw new Error('missing file')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return {data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length}
			}
			if (name === 'vm-backup-put') {
				puts += 1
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
				store.delete(args.backupId)
				return 'ok'
			}
			if (name === 'vm-backup-read') {
				const row = store.get(args.backupId)
				return row?.files.get('machine.json')?.toString('utf8') ?? ''
			}
			if (name === 'vm-backup-import') {
				guests.add(args.guestId)
				return 'ok'
			}
			throw new Error(`unexpected ${name}`)
		},
	}
	const machines = createMachines({
		dataDir,
		run,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector,
	})
	await machines.ready
	return {
		root,
		home,
		store,
		guests,
		machines,
		chunks: () => chunks,
		puts: () => puts,
		pulls: () => pulls,
		pushes: () => pushes,
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

function plantJoinedContainer(store, file, bytes, hash, {corrupt = false} = {}) {
	store.set(file, corrupt ? Buffer.from('changed-bytes') : bytes)
	store.set(`${file}.sha256`, Buffer.from(`${hash}\n`))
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
	})
}

async function plantServerVm(home, backupId) {
	const dir = join(home, 'Backups', 'Machines', backupId)
	await mkdir(dir, {recursive: true})
	await writeFile(join(dir, 'disk0.qcow2'), 'disk-bytes')
	await writeFile(join(dir, 'machine.json'), JSON.stringify(vmMeta()))
	return dir
}

test('restore of a mismatched joined container copy keeps that copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		plantJoinedContainer(h.store, file, bytes, sha256(bytes), {corrupt: true})
		await assert.rejects(
			h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old', hostId: joinedId}, owner),
			/hash|match/i,
		)
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
		assert.equal(h.boxes.has('web-old'), false)
	} finally {
		await h.close()
	}
})

test('Fetch copy repairs a joined container with the fast backup transfer', async () => {
	const h = await bootContainers({stream: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), bytes)
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file, host: joinedId}, owner)
		assert.equal(sha256(h.store.get(file)), hash)
		assert.ok(h.pushes() > 0)
		assert.equal(h.archivePuts(), 0)
	} finally {
		await h.close()
	}
})

test('Fetch copy repairs a joined virtual machine with the fast backup transfer', async () => {
	const h = await bootMachines({stream: true})
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: joinedId}, owner)
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'disk-bytes')
		assert.ok(h.pushes() > 0)
		assert.equal(h.puts(), 0)
	} finally {
		await h.close()
	}
})

test('Fetch copy pulls a matching joined container with the fast backup transfer', async () => {
	const h = await bootContainers({stream: true})
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file, host: 'server'}, owner)
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
		assert.ok(h.pulls() > 0)
		assert.equal(h.archiveChunks(), 0)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a mismatched joined container copy from a matching server copy', async () => {
	const h = await bootContainers()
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
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old', hostId: joinedId}, owner)
		await until(() => h.boxes.has('web-old'))
	} finally {
		await h.close()
	}
})

test('Fetch copy leaves a mismatched joined container copy when the other copy is also bad', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		await writeFile(join(h.backupsDir, file), 'also-changed')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await assert.rejects(
			h.containers.procedures['containers.fetchBackupCopy'].run({file, host: joinedId}, owner),
			/hash|match|other copy/i,
		)
		assert.equal(h.store.get(file).toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Delete removes the mismatched joined container copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		plantJoinedContainer(h.store, file, bytes, sha256(bytes), {corrupt: true})
		await h.containers.procedures['containers.deleteBackupHash'].run({file, host: joinedId}, owner)
		assert.equal(h.store.has(file), false)
		assert.equal((await h.containers.hashMismatches()).some((item) => item.file === file && item.host === joinedId), false)
	} finally {
		await h.close()
	}
})

test('restore of a mismatched joined virtual machine copy keeps that copy', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await assert.rejects(
			h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner),
			/hash|match/i,
		)
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
		assert.equal(h.guests.has(vmId), true)
	} finally {
		await h.close()
	}
})

test('a hash scan repairs a mismatched joined virtual machine copy from a matching server copy', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		await plantServerVm(h.home, backupId)
		assert.deepEqual(await h.machines.hashMismatches(), [])
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'disk-bytes')
		const restored = await h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner)
		assert.ok(restored?.id || restored?.name)
	} finally {
		await h.close()
	}
})

test('Fetch copy leaves a mismatched joined virtual machine copy when the other copy is also bad', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		plantJoinedVm(h.store, backupId, {corrupt: true})
		const dir = await plantServerVm(h.home, backupId)
		await writeFile(join(dir, 'disk0.qcow2'), 'also-changed')
		await assert.rejects(
			h.machines.procedures['machines.fetchBackupCopy'].run({backupId, host: joinedId}, owner),
			/hash|match|other copy/i,
		)
		assert.equal(h.store.get(backupId).files.get('disk0.qcow2').toString('utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Retry clears a joined container mismatch after that copy matches again', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		plantJoinedContainer(h.store, file, bytes, hash, {corrupt: true})
		h.store.set(file, bytes)
		await h.containers.procedures['containers.retryBackupHash'].run({file, host: joinedId}, owner)
		assert.equal((await h.containers.hashMismatches()).some((item) => item.file === file && item.host === joinedId), false)
	} finally {
		await h.close()
	}
})
