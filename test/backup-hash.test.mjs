import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'

import {createBackups} from '../omarchyd/backups.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'

const owner = {auth: {userId: 'owner', role: 'owner'}}
const joinedId = 'abc123abc123'
const vmId = 'a1b2c3d4'
const BACKUP_FILE = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/
const exec = promisify(execFile)

async function writeGzipBackup(path, hostname = 'web') {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-hash-src-'))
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

async function bootContainers({olderHelper = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-hash-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const listed = [linuxAgent(joinedId, 'Linux box')]
	const stores = new Map()
	const storeOf = (id) => {
		if (!stores.has(id)) stores.set(id, new Map())
		return stores.get(id)
	}
	let live = true
	const box = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const restored = []
	const run = async (args) => {
		if (args[0] === 'list') return JSON.stringify(live ? [box, ...restored.map((name) => ({...box, name, status: 'Stopped'}))] : [])
		if (args[0] === 'export') {
			await writeFile(args[2], 'archive-bytes')
			return ''
		}
		if (args[0] === 'info' || (args[0] === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
		if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
		if (args[0] === 'init') {
			restored.push(args[2])
			return ''
		}
		if (args[0] === 'import' || args[0] === 'delete') return ''
		return ''
	}
	const connector = {
		list: async () => listed,
		call: async (agentId, verb, args) => {
			const store = storeOf(agentId)
			if (verb === 'lxc-list') return JSON.stringify([])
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
				if (olderHelper && String(args.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
				store.set(args.file, Buffer.from(String(args.data ?? ''), 'base64'))
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-delete-backup') {
				store.delete(args.file)
				store.delete(`${args.file}.sha256`)
				return JSON.stringify({ok: true})
			}
			if (verb === 'lxc-backup-stat') {
				if (olderHelper && String(args.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				return JSON.stringify({file: args.file, size: buf.length})
			}
			if (verb === 'lxc-backup-chunk') {
				if (olderHelper && String(args.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
				const buf = store.get(args.file)
				if (!buf) throw new Error('No such backup')
				const slice = buf.subarray(args.offset, args.offset + args.length)
				return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const containers = createContainers({run, backupsDir, dataDir, connector})
	return {
		root,
		dataDir,
		backupsDir,
		storeOf,
		containers,
		hide: () => { live = false },
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function bootMachines() {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-hash-vm-'))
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
	const run = async (cmd, args) => {
		const a = args?.[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
		if (cmd === 'qemu-img' && args?.[0] === 'convert') {
			await copyFile(args.at(-2), args.at(-1))
			return ''
		}
		if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
		if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
		if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
		return ''
	}
	const machines = createMachines({
		dataDir,
		run,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		connector: {list: async () => [], call: async () => '[]'},
	})
	await machines.ready
	return {
		root,
		home,
		machines,
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

test('a container backup writes a SHA-256 sidecar that listing ignores', async () => {
	const h = await bootContainers()
	try {
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => stat(join(h.backupsDir, file)).then((st) => st.isFile(), () => false))
		const sidecar = await until(() => readFile(join(h.backupsDir, `${file}.sha256`), 'utf8').catch(() => ''))
		const archive = await readFile(join(h.backupsDir, file))
		assert.equal(sidecar.trim(), sha256(archive))
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
		assert.equal(listed.some((row) => String(row.file).endsWith('.sha256')), false)
	} finally {
		await h.close()
	}
})

test('a virtual machine backup writes SHA-256 hashes into machine.json', async () => {
	const h = await bootMachines()
	try {
		const {backupId} = await h.machines.procedures['machines.backup'].run({id: vmId}, owner)
		const metaPath = join(h.home, 'Backups', 'Machines', backupId, 'machine.json')
		const meta = await until(() => readFile(metaPath, 'utf8').then(JSON.parse, () => null))
		const disk = await readFile(join(h.home, 'Backups', 'Machines', backupId, 'disk0.qcow2'))
		assert.equal(meta.hashes?.['disk0.qcow2'], sha256(disk))
	} finally {
		await h.close()
	}
})

test('restore refuses a container backup whose hash does not match', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await writeGzipBackup(join(h.backupsDir, file))
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${sha256(await readFile(join(h.backupsDir, file)))}\n`)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await assert.rejects(
			h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner),
			/hash|corrupt|changed|match/i,
		)
	} finally {
		await h.close()
	}
})

test('restore still accepts an older container backup with no hash', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await writeGzipBackup(join(h.backupsDir, file))
		const restored = await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		assert.equal(restored.name, 'web-old')
	} finally {
		await h.close()
	}
})

test('restore leaves a hashed container backup matching its sidecar', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const path = join(h.backupsDir, file)
		await writeGzipBackup(path)
		const want = sha256(await readFile(path))
		await writeFile(`${path}.sha256`, `${want}\n`)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		await until(() => h.containers.procedures['containers.list'].run().then((rows) => rows.some((row) => row.name === 'web-old' && !row.pending && !row.job)))
		assert.equal(sha256(await readFile(path)), want)
		assert.equal((await readFile(`${path}.sha256`, 'utf8')).trim(), want)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-again'}, owner)
		await until(() => h.containers.procedures['containers.list'].run().then((rows) => rows.some((row) => row.name === 'web-again' && !row.pending && !row.job)))
	} finally {
		await h.close()
	}
})

test('orphaned restore uses an older container copy when the newest hash does not match', async () => {
	const h = await bootContainers()
	try {
		const older = 'web--20261220T110000Z.tar.gz'
		const newer = 'web--20261220T120000Z.tar.gz'
		await writeGzipBackup(join(h.backupsDir, older), 'older')
		await writeFile(join(h.backupsDir, `${older}.sha256`), `${sha256(await readFile(join(h.backupsDir, older)))}\n`)
		await writeGzipBackup(join(h.backupsDir, newer), 'newer')
		await writeFile(join(h.backupsDir, `${newer}.sha256`), `${sha256(await readFile(join(h.backupsDir, newer)))}\n`)
		await writeFile(join(h.backupsDir, newer), 'changed-bytes')
		h.hide()
		const restored = await h.containers.restoreOrphaned({name: 'web'}, owner)
		assert.equal(restored.name, 'web')
	} finally {
		await h.close()
	}
})

test('moving a container backup copies its hash sidecar', async () => {
	const h = await bootContainers()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.storeOf(joinedId).has(file))
		const sidecar = await until(() => h.storeOf(joinedId).get(`${file}.sha256`))
		assert.equal(Buffer.from(sidecar).toString('utf8').trim(), sha256(Buffer.from('archive-bytes')))
	} finally {
		await h.close()
	}
})

test('a hashed container backup still copies to an older connector that cannot store the sidecar', async () => {
	const h = await bootContainers({olderHelper: true})
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.storeOf(joinedId).has(file))
		assert.equal(h.storeOf(joinedId).has(`${file}.sha256`), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('restore retry refetches a container copy when the host hash does not match', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const bytes = await readFile(good)
		const hash = sha256(bytes)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.storeOf(joinedId).set(file, bytes)
		h.storeOf(joinedId).set(`${file}.sha256`, Buffer.from(`${hash}\n`))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		await until(() => h.containers.procedures['containers.list'].run().then((rows) => rows.some((row) => row.name === 'web-old' && (row.error || (!row.pending && !row.job)))))
		const first = (await h.containers.procedures['containers.list'].run()).find((row) => row.name === 'web-old')
		assert.equal(first?.error ?? null, null)
		assert.equal(h.storeOf(joinedId).has(file), true)
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-again'}, owner)
		await until(() => h.containers.procedures['containers.list'].run().then((rows) => rows.some((row) => row.name === 'web-again' && (row.error || (!row.pending && !row.job)))))
		const second = (await h.containers.procedures['containers.list'].run()).find((row) => row.name === 'web-again')
		assert.equal(second?.error ?? null, null)
	} finally {
		await h.close()
	}
})

test('restore accepts a virtual machine backup whose disk is not named diskN', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = join(h.home, 'Backups', 'Machines', backupId)
		await mkdir(dir, {recursive: true})
		await writeFile(join(dir, 'root.qcow2'), 'disk-bytes')
		await writeFile(join(dir, 'machine.json'), JSON.stringify({
			format: 1,
			sourceId: vmId,
			createdAt: Date.now(),
			notes: '',
			live: false,
			machine: {name: 'Box', vmid: 100, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'root', file: 'root.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}},
			disks: ['root'],
			hashes: {'root.qcow2': sha256(Buffer.from('disk-bytes'))},
		}))
		const restored = await h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner)
		assert.ok(restored?.id)
		const row = await until(async () => {
			const listed = await h.machines.procedures['machines.list'].run()
			const found = listed.find((item) => item.id === restored.id)
			return found && found.state !== 'installing' ? found : null
		})
		assert.equal(row.name, 'Box-old')
		assert.equal(await readFile(join(h.root, 'data', 'machines', 'vms', restored.id, 'root.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('restore refuses a virtual machine backup whose hash key leaves the folder', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = join(h.home, 'Backups', 'Machines', backupId)
		await mkdir(dir, {recursive: true})
		await writeFile(join(dir, 'disk0.qcow2'), 'disk-bytes')
		const outside = join(h.home, 'Backups', 'Machines', 'outside')
		await mkdir(join(h.home, 'Backups', 'Machines'), {recursive: true})
		await writeFile(outside, 'secret-bytes')
		await writeFile(join(dir, 'machine.json'), JSON.stringify({
			format: 1,
			sourceId: vmId,
			createdAt: Date.now(),
			notes: '',
			live: false,
			machine: {name: 'Box', vmid: 100, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk0.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}},
			disks: ['disk0'],
			hashes: {'../outside': sha256(Buffer.from('secret-bytes')), 'disk0.qcow2': sha256(Buffer.from('disk-bytes'))},
		}))
		await assert.rejects(
			h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner),
			/hash|corrupt|changed|match/i,
		)
	} finally {
		await h.close()
	}
})
