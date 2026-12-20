// A backup whose hash does not match stays until the user retries, deletes, or fetches another copy.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, describe, test} from 'node:test'
import {promisify} from 'node:util'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const owner = {auth: {userId: 'owner', role: 'owner'}}
const joinedId = 'abc123abc123'
const vmId = 'a1b2c3d4'
const BACKUP_FILE = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/
const exec = promisify(execFile)

async function writeGzipBackup(path, hostname = 'web') {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-consent-src-'))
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

async function bootContainers({system = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-consent-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const listed = [linuxAgent(joinedId, 'Linux box')]
	const stores = new Map()
	const storeOf = (id) => {
		if (!stores.has(id)) stores.set(id, new Map())
		return stores.get(id)
	}
	const box = {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}
	const restored = []
	const run = async (args) => {
		if (args[0] === 'list') return JSON.stringify([box, ...restored.map((name) => ({...box, name, status: 'Stopped'}))])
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
				store.set(args.file, Buffer.from(String(args.data ?? ''), 'base64'))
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
						await copyFile(join(remoteDir, id), path)
						const side = join(remoteDir, `${id}.sha256`)
						if (await stat(side).catch(() => null)) await copyFile(side, `${path}.sha256`)
						return {fetched: true}
					},
				}
			: null,
	})
	return {
		root,
		dataDir,
		backupsDir,
		remoteDir,
		storeOf,
		containers,
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function bootMachines({system = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-consent-vm-'))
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
	const remoteDir = system ? join(root, 'remote') : null
	if (remoteDir) await mkdir(remoteDir, {recursive: true})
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
				}
			: null,
	})
	await machines.ready
	return {
		root,
		home,
		remoteDir,
		machines,
		close: async () => { await rm(root, {recursive: true, force: true}) },
	}
}

async function plantContainer(dir, file, {corrupt = false} = {}) {
	const path = join(dir, file)
	await writeGzipBackup(path)
	const hash = sha256(await readFile(path))
	await writeFile(`${path}.sha256`, `${hash}\n`)
	if (corrupt) await writeFile(path, 'changed-bytes')
	return {path, hash}
}

async function plantVm(home, backupId, {corrupt = false, sourceId = vmId} = {}) {
	const dir = join(home, 'Backups', 'Machines', backupId)
	await mkdir(dir, {recursive: true})
	await writeFile(join(dir, 'disk0.qcow2'), 'disk-bytes')
	await writeFile(join(dir, 'machine.json'), JSON.stringify({
		format: 1,
		sourceId,
		createdAt: Date.now(),
		notes: '',
		live: false,
		machine: {name: 'Box', vmid: 100, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk0.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]}},
		disks: ['disk0'],
		hashes: {'disk0.qcow2': sha256(Buffer.from('disk-bytes'))},
	}))
	if (corrupt) await writeFile(join(dir, 'disk0.qcow2'), 'changed-bytes')
	return dir
}

test('restore of a mismatched container backup keeps the copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await plantContainer(h.backupsDir, file, {corrupt: true})
		await assert.rejects(
			h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner),
			/hash|match/i,
		)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('restore of a mismatched virtual machine backup keeps the copy', async () => {
	const h = await bootMachines()
	try {
		const backupId = '100-box-20261220-120000'
		const dir = await plantVm(h.home, backupId, {corrupt: true})
		await assert.rejects(
			h.machines.procedures['machines.restoreBackup'].run({backupId, name: 'Box-old'}, owner),
			/hash|match/i,
		)
		assert.equal(await readFile(join(dir, 'disk0.qcow2'), 'utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('a mismatched backup is listed until Retry finds a match', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const {path, hash} = await plantContainer(h.backupsDir, file, {corrupt: true})
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.some((row) => row.file === file), true)
		await writeGzipBackup(path)
		await writeFile(`${path}.sha256`, `${hash}\n`)
		await writeFile(path, await readFile(path))
		const good = sha256(await readFile(path))
		await writeFile(`${path}.sha256`, `${good}\n`)
		await h.containers.procedures['containers.retryBackupHash'].run({file}, owner)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		const restored = await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		assert.equal(restored.name, 'web-old')
	} finally {
		await h.close()
	}
})

test('Delete removes the mismatched container copy', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		await plantContainer(h.backupsDir, file, {corrupt: true})
		await h.containers.procedures['containers.deleteBackupHash'].run({file}, owner)
		assert.equal(await stat(join(h.backupsDir, file)).catch(() => null), null)
		assert.deepEqual(await h.containers.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

test('Fetch copy repairs a corrupt container copy from the joined destination', async () => {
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
		const listed = await h.containers.hashMismatches()
		assert.equal(listed.find((row) => row.file === file)?.canFetch, true)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file}, owner)
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
		assert.deepEqual(await h.containers.hashMismatches(), [])
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner)
		await until(() => h.containers.procedures['containers.list'].run().then((rows) => rows.some((row) => row.name === 'web-old' && !row.pending && !row.job)))
	} finally {
		await h.close()
	}
})

test('Fetch copy leaves a corrupt container copy when the other copy is also bad', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const good = join(h.root, file)
		await writeGzipBackup(good)
		const hash = sha256(await readFile(good))
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.storeOf(joinedId).set(file, Buffer.from('also-changed'))
		h.storeOf(joinedId).set(`${file}.sha256`, Buffer.from(`${hash}\n`))
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await assert.rejects(
			h.containers.procedures['containers.fetchBackupCopy'].run({file}, owner),
			/hash|match/i,
		)
		assert.equal(await readFile(join(h.backupsDir, file), 'utf8'), 'changed-bytes')
	} finally {
		await h.close()
	}
})

test('Fetch copy repairs a corrupt container copy from the system store', async () => {
	const file = 'web--20261220T120000Z.tar.gz'
	const system = {rows: [{file, name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]}
	const h = await bootContainers({system})
	try {
		await plantContainer(h.remoteDir, file)
		const hash = sha256(await readFile(join(h.remoteDir, file)))
		system.rows[0].size = (await stat(join(h.remoteDir, file))).size
		await writeFile(join(h.backupsDir, file), 'changed-bytes')
		await writeFile(join(h.backupsDir, `${file}.sha256`), `${hash}\n`)
		await h.containers.procedures['containers.fetchBackupCopy'].run({file}, owner)
		assert.equal(sha256(await readFile(join(h.backupsDir, file))), hash)
	} finally {
		await h.close()
	}
})

test('Fetch copy repairs a corrupt virtual machine copy from the system store', async () => {
	const backupId = '100-box-20261220-120000'
	const system = {rows: [{id: backupId, sourceId: vmId, name: 'Box', createdAt: 1, sizeBytes: 4}]}
	const h = await bootMachines({system})
	try {
		await plantVm(h.remoteDir.replace(/\/remote$/, '/home'), backupId)
		await mkdir(join(h.remoteDir, backupId), {recursive: true})
		await copyFile(join(h.home, 'Backups', 'Machines', backupId, 'machine.json'), join(h.remoteDir, backupId, 'machine.json'))
		await copyFile(join(h.home, 'Backups', 'Machines', backupId, 'disk0.qcow2'), join(h.remoteDir, backupId, 'disk0.qcow2'))
		await writeFile(join(h.home, 'Backups', 'Machines', backupId, 'disk0.qcow2'), 'changed-bytes')
		await h.machines.procedures['machines.fetchBackupCopy'].run({backupId}, owner)
		assert.equal(await readFile(join(h.home, 'Backups', 'Machines', backupId, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		await h.close()
	}
})

test('a container backup that cannot be read is not treated as a hash mismatch', async () => {
	const h = await bootContainers()
	try {
		const file = 'web--20261220T120000Z.tar.gz'
		const {path} = await plantContainer(h.backupsDir, file)
		await chmod(path, 0o000)
		await assert.rejects(h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-old'}, owner))
		await chmod(path, 0o600)
		assert.equal((await stat(path)).isFile(), true)
		assert.deepEqual(await h.containers.hashMismatches(), [])
	} finally {
		await h.close()
	}
})

describe('hash mismatch bell', () => {
	let root, dataDir, home, d, auth
	const file = 'web--20261220T120000Z.tar.gz'
	const note = `backup-hash:container:${file}`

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

	after(async () => {
		await d?.close()
		if (root) await rm(root, {recursive: true, force: true})
	})

	test('the bell names a backup that does not match its hash', async () => {
		root = await mkdtemp(join(os.tmpdir(), 'hash-bell-'))
		dataDir = join(root, 'data')
		home = join(root, 'home')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(root, 'kvm'), '')
		await plantContainer(join(dataDir, 'container-backups'), file, {corrupt: true})
		const accounts = await openAccounts(dataDir)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({
			port: 0,
			dataDir,
			home,
			machineOptions: {
				kvmDevice: join(root, 'kvm'),
				run: async (cmd, args) => {
					const a = args?.[0] === '-c' ? args.slice(2) : args
					if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
					if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
					return ''
				},
			},
			containerOptions: {
				run: async (args) => {
					if (args?.[0] === 'list') return JSON.stringify([{name: 'web', type: 'container', status: 'Running', config: {}, devices: {}}])
					if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
					return ''
				},
			},
			updaterOptions: {autoCheck: false},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
		const notes = await call('notifications.get')
		assert.equal(notes.includes(note), true)
	})

	test('notifications.clear leaves a hash-mismatch note in place', async () => {
		await call('notifications.clear', note, 'mutation')
		assert.equal((await call('notifications.get')).includes(note), true)
	})
})
