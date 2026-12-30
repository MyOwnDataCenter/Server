import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {after, describe, test} from 'node:test'
import {promisify} from 'node:util'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createBackups} from '../omarchyd/backups.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const exec = promisify(execFile)
const owner = {auth: {userId: 'owner', role: 'owner'}}
const goneVm = 'gonevm01'
const joinedId = 'abc123abc123'

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

async function writeGzipBackup(path, marker = 'web') {
	const dir = await mkdtemp(join(os.tmpdir(), 'orphan-ct-src-'))
	try {
		await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
		await writeFile(
			join(dir, 'backup', 'container', 'backup.yaml'),
			'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
		)
		await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'hostname'), `${marker}\n`)
		await exec('tar', ['-czf', path, '-C', dir, 'backup'])
		const hash = createHash('sha256').update(await readFile(path)).digest('hex')
		await writeFile(`${path}.sha256`, `${hash}\n`)
	} finally {
		await rm(dir, {recursive: true, force: true})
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

function makeFakeNas(nasRoot, {shareName = 'backups'} = {}) {
	return async (args, opts = {}) => {
		if (args[0] === '-L') return {stdout: `Disk|${shareName}|Backups\n`, stderr: ''}
		const shareRoot = join(nasRoot, shareName)
		await mkdir(shareRoot, {recursive: true})
		let cwd = shareRoot
		let recurse = false
		let stdout = ''
		let stderr = ''
		const lines = String(opts.input ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
		async function listDir(dir, prefix = '') {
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

async function listNasFiles(root) {
	const out = []
	async function walk(dir) {
		for (const name of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
			const path = join(dir, name.name)
			if (name.isDirectory()) await walk(path)
			else if (name.isFile()) out.push(relative(root, path).split(sep).join('/'))
		}
	}
	await walk(root)
	return out.sort()
}

function fakeRestic() {
	return async (cmd, args, opts = {}) => {
		if (cmd !== '/bin/restic' && cmd !== 'restic') return {stdout: '', stderr: ''}
		if (args[0] === 'version') return {stdout: 'restic 0.18.1 compiled with go1.25.1 on linux/amd64\n', stderr: ''}
		const repo = opts.env?.RESTIC_REPOSITORY
		if (args[0] === 'init' && repo) {
			await mkdir(join(repo, 'keys'), {recursive: true})
			await mkdir(join(repo, 'data'), {recursive: true})
			await writeFile(join(repo, 'config'), 'restic-config')
			return {stdout: '', stderr: ''}
		}
		if (args[0] === 'cat' && args[1] === 'config' && repo) {
			return {stdout: await readFile(join(repo, 'config'), 'utf8'), stderr: ''}
		}
		return {stdout: '', stderr: ''}
	}
}

function linuxAgent(agentId, name) {
	return {
		id: agentId,
		name,
		online: true,
		allowed: {vms: true, containers: true},
		on: {vms: true, containers: true},
		info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
	}
}

function machineRow(id, name) {
	return {
		id,
		name,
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
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
	}
}

async function plantVmBackup(home, backupId, {sourceId, name, createdAt, disk = 'disk'}) {
	const dir = join(home, 'Backups', 'Machines', backupId)
	await mkdir(dir, {recursive: true})
	await writeFile(join(dir, 'machine.json'), JSON.stringify({
		format: 1,
		sourceId,
		createdAt,
		notes: '',
		live: false,
		machine: {
			id: sourceId,
			name,
			vmid: 100,
			osId: 'testos-amd64',
			cores: 1,
			memoryGb: 1,
			memoryMb: 1024,
			diskSizeGb: 10,
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk0.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
		},
		disks: ['disk0'],
	}))
	await writeFile(join(dir, 'disk0.qcow2'), disk)
}

async function bootMachines({live = [], remoteVm = [], systemVm = [], joinedOnline = true, systemDown = false, root: existing, holdConvert = null} = {}) {
	const root = existing ?? await mkdtemp(join(os.tmpdir(), 'orphan-vm-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	if (live.length) {
		for (const row of live) {
			await mkdir(join(dataDir, 'machines', 'vms', row.id), {recursive: true})
			await writeFile(join(dataDir, 'machines', 'vms', row.id, 'disk.qcow2'), 'disk-bytes')
		}
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: live}))
	}
	const joined = {online: joinedOnline}
	const store = {down: systemDown, rows: systemVm}
	const machines = createMachines({
		dataDir,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		isOwner: (ctx) => ctx?.auth?.role === 'owner',
		run: async (cmd, args) => {
			const a = args?.[0] === '-c' ? args.slice(2) : args
			if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
			if (cmd === 'qemu-img' && args?.[0] === 'convert') {
				if (holdConvert) await holdConvert()
				await copyFile(args.at(-2), args.at(-1))
				return ''
			}
			if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
			return ''
		},
		connector: {
			list: async () => [{...linuxAgent(joinedId, 'Linux box'), online: joined.online}],
			call: async (_agentId, verb, args = {}) => {
				if (!joined.online) throw Object.assign(new Error('offline'), {code: 'BAD_GATEWAY'})
				if (verb === 'vm-backup-list') return JSON.stringify(remoteVm)
				if (verb === 'vm-backup-delete') {
					const id = args?.backupId
					const at = remoteVm.findIndex((row) => row.id === id)
					if (at >= 0) remoteVm.splice(at, 1)
					return JSON.stringify({deleted: true})
				}
				throw Object.assign(new Error(`unexpected ${verb}`), {code: 'BAD_GATEWAY'})
			},
		},
		systemStore: {
			listGuestBackups: async ({kind} = {}) => {
				if (store.down) throw new Error('NAS offline')
				return kind === 'vm' || !kind ? store.rows : []
			},
		},
	})
	await machines.ready
	return {root, dataDir, home, machines, joined, store}
}

async function bootContainers({live = [], remote = [], system = [], joinedOnline = true, systemDown = false, root: existing, holdImport = null} = {}) {
	const root = existing ?? await mkdtemp(join(os.tmpdir(), 'orphan-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	const joined = {online: joinedOnline}
	const store = {down: systemDown, rows: system}
	const imported = []
	const fetched = []
	const containers = createContainers({
		dataDir,
		backupsDir,
		run: async (args) => {
			const [cmd, ...rest] = args
			if (cmd === 'list') return JSON.stringify(live.map((name) => ({name, type: 'container', status: 'Stopped', config: {}})))
			if (cmd === 'image' && rest[0] === 'import') {
				if (holdImport) await holdImport()
				imported.push(rest[1])
				return ''
			}
			if (cmd === 'image' && rest[0] === 'delete') return ''
			if (cmd === 'init') {
				live.push(rest[1])
				return ''
			}
			if (cmd === 'info' || (cmd === 'query' && args[1] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
			if (cmd === 'project' && args[1] === 'get') return 'allow\n'
			return ''
		},
		connector: {
			list: async () => [{...linuxAgent(joinedId, 'Linux box'), online: joined.online}],
			call: async (_agentId, verb, args = {}) => {
				if (!joined.online) throw Object.assign(new Error('offline'), {code: 'BAD_GATEWAY'})
				if (verb === 'lxc-list') return JSON.stringify([])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
				if (verb === 'lxc-backups') {
					const only = args?.name
					return JSON.stringify(only ? remote.filter((row) => row.name === only) : remote)
				}
				if (verb === 'lxc-delete-backup') {
					const file = args?.file
					const at = remote.findIndex((row) => row.file === file)
					if (at >= 0) remote.splice(at, 1)
					return JSON.stringify({deleted: true})
				}
				throw Object.assign(new Error(`unexpected ${verb}`), {code: 'BAD_GATEWAY'})
			},
		},
		systemStore: {
			listGuestBackups: async ({kind} = {}) => {
				if (store.down) throw new Error('NAS offline')
				return kind === 'container' || !kind ? store.rows : []
			},
			fetchGuestBackup: async ({id, path} = {}) => {
				fetched.push(id)
				await writeGzipBackup(path, id?.includes('110000') ? 'old' : 'remote')
				return {fetched: true}
			},
		},
	})
	return {root, dataDir, backupsDir, containers, joined, store, imported, fetched}
}

describe('orphaned backup groups', () => {
	const roots = []
	after(async () => {
		for (const root of roots) await rm(root, {recursive: true, force: true})
	})

	test('two leftover copies of a deleted virtual machine are one group', async () => {
		const boot = await bootMachines()
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-old', {sourceId: goneVm, name: 'Alpine', createdAt: 1000})
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		const groups = await boot.machines.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].kind, 'guest')
		assert.equal(groups[0].id, goneVm)
		assert.equal(groups[0].name, 'Alpine')
		assert.equal(groups[0].count, 2)
		assert.equal(groups[0].newestId, 'alpine-new')
		assert.deepEqual(await boot.machines.orphanedBackupNotes(), groups)
	})

	test('a living virtual machine keeps its backups off the orphaned list', async () => {
		const boot = await bootMachines({live: [machineRow(goneVm, 'Alpine')]})
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		assert.deepEqual(await boot.machines.orphanedBackups(), [])
	})

	test('a System Store copy of a deleted virtual machine is counted', async () => {
		const boot = await bootMachines({
			systemVm: [{id: 'alpine-remote', sourceId: goneVm, name: 'Alpine', createdAt: 3000, sizeBytes: 4}],
		})
		roots.push(boot.root)
		const groups = await boot.machines.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].id, goneVm)
		assert.equal(groups[0].count, 1)
		assert.equal(groups[0].newestId, 'alpine-remote')
	})

	test('a joined-computer copy of a deleted virtual machine is counted', async () => {
		const boot = await bootMachines({
			remoteVm: [{id: 'alpine-joined', sourceId: goneVm, name: 'Alpine', createdAt: 4000, sizeBytes: 4}],
		})
		roots.push(boot.root)
		const groups = await boot.machines.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].id, goneVm)
		assert.equal(groups[0].newestId, 'alpine-joined')
	})

	test('a leftover container backup is one group', async () => {
		const boot = await bootContainers()
		roots.push(boot.root)
		await writeFile(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'tar')
		const groups = await boot.containers.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].kind, 'container')
		assert.equal(groups[0].name, 'web')
		assert.equal(groups[0].count, 1)
		assert.equal(groups[0].newestFile, 'web--20261220T120000Z.tar.gz')
		assert.deepEqual(await boot.containers.orphanedBackupNotes(), groups)
	})

	test('a living container keeps its backups off the orphaned list', async () => {
		const boot = await bootContainers({live: ['web']})
		roots.push(boot.root)
		await writeFile(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'tar')
		assert.deepEqual(await boot.containers.orphanedBackups(), [])
	})
})

describe('orphaned backup restore', () => {
	const roots = []
	after(async () => {
		for (const root of roots) await rm(root, {recursive: true, force: true})
	})

	test('restore of a deleted virtual machine uses the newest copy and retags leftovers', async () => {
		const boot = await bootMachines()
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-old', {sourceId: goneVm, name: 'Alpine', createdAt: 1000, disk: 'old-disk'})
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'new-disk'})
		const restored = await boot.machines.restoreOrphaned({id: goneVm})
		assert.ok(restored?.id)
		assert.notEqual(restored.id, goneVm)
		const row = await until(async () => {
			const listed = await boot.machines.procedures['machines.list'].run()
			const found = listed.find((item) => item.id === restored.id)
			return found && found.state !== 'installing' ? found : null
		})
		assert.equal(row.name, 'Alpine')
		assert.equal(await readFile(join(boot.root, 'data', 'machines', 'vms', restored.id, 'disk.qcow2'), 'utf8'), 'new-disk')
		const oldMeta = JSON.parse(await readFile(join(boot.home, 'Backups', 'Machines', 'alpine-old', 'machine.json'), 'utf8'))
		const newMeta = JSON.parse(await readFile(join(boot.home, 'Backups', 'Machines', 'alpine-new', 'machine.json'), 'utf8'))
		assert.equal(oldMeta.sourceId, restored.id)
		assert.equal(newMeta.sourceId, restored.id)
		assert.deepEqual(await boot.machines.orphanedBackups(), [])
	})

	test('restore of a deleted virtual machine skips a newest copy whose disk is missing', async () => {
		const boot = await bootMachines()
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-old', {sourceId: goneVm, name: 'Alpine', createdAt: 1000, disk: 'old-disk'})
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'new-disk'})
		await rm(join(boot.home, 'Backups', 'Machines', 'alpine-new', 'disk0.qcow2'))
		const restored = await boot.machines.restoreOrphaned({id: goneVm})
		assert.ok(restored?.id)
		assert.notEqual(restored.id, goneVm)
		const row = await until(async () => {
			const listed = await boot.machines.procedures['machines.list'].run()
			const found = listed.find((item) => item.id === restored.id)
			return found && found.state !== 'installing' ? found : null
		})
		assert.equal(row.name, 'Alpine')
		assert.equal(await readFile(join(boot.root, 'data', 'machines', 'vms', restored.id, 'disk.qcow2'), 'utf8'), 'old-disk')
	})

	test('restore of a deleted cloud virtual machine ignores the seed cdrom in the backup layout', async () => {
		const boot = await bootMachines()
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-cloud', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'cloud-disk'})
		const metaPath = join(boot.home, 'Backups', 'Machines', 'alpine-cloud', 'machine.json')
		const meta = JSON.parse(await readFile(metaPath, 'utf8'))
		meta.machine.layout.disks.push({id: 'seed', role: 'seed', file: 'seed.iso', device: 'cdrom', bus: 'sata', format: 'raw'})
		await writeFile(metaPath, JSON.stringify(meta))
		const restored = await boot.machines.restoreOrphaned({id: goneVm})
		assert.ok(restored?.id)
		assert.notEqual(restored.id, goneVm)
		const row = await until(async () => {
			const listed = await boot.machines.procedures['machines.list'].run()
			const found = listed.find((item) => item.id === restored.id)
			return found && found.state !== 'installing' ? found : null
		})
		assert.equal(row.name, 'Alpine')
		assert.equal(await readFile(join(boot.root, 'data', 'machines', 'vms', restored.id, 'disk.qcow2'), 'utf8'), 'cloud-disk')
	})

	test('restore of a deleted container uses the newest copy and keeps leftovers on the new container', async () => {
		const boot = await bootContainers()
		roots.push(boot.root)
		await writeGzipBackup(join(boot.backupsDir, 'web--20261220T110000Z.tar.gz'), 'old')
		await writeGzipBackup(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'new')
		const restored = await boot.containers.restoreOrphaned({name: 'web'})
		assert.equal(restored?.name, 'web')
		await until(async () => {
			const listed = await boot.containers.procedures['containers.list'].run()
			return listed.some((row) => row.name === 'web' && !row.job)
		})
		const files = await readdir(boot.backupsDir)
		assert.equal(files.includes('web--20261220T110000Z.tar.gz'), true)
		assert.equal(files.includes('web--20261220T120000Z.tar.gz'), true)
		assert.equal((await boot.containers.orphanedBackups()).some((row) => row.name === 'web'), false)
	})

	test('restore of a deleted virtual machine uses a free name when the old name is taken', async () => {
		const boot = await bootMachines({live: [machineRow('livevm01', 'Alpine')]})
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'new-disk'})
		const restored = await boot.machines.restoreOrphaned({id: goneVm})
		const row = await until(async () => {
			const listed = await boot.machines.procedures['machines.list'].run()
			const found = listed.find((item) => item.id === restored.id)
			return found && found.state !== 'installing' ? found : null
		})
		assert.equal(row.name, 'Alpine (2)')
	})

	test('listing one leftover container does not hide the others after the computer goes offline', async () => {
		const boot = await bootContainers({
			remote: [
				{file: 'web--20261220T120000Z.tar.gz', name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4},
				{file: 'shop--20261220T120000Z.tar.gz', name: 'shop', createdAt: '2026-12-20T12:00:00Z', size: 4},
			],
		})
		roots.push(boot.root)
		assert.equal((await boot.containers.orphanedBackups()).map((row) => row.name).sort().join(','), 'shop,web')
		await boot.containers.deleteOrphaned({name: 'web'})
		boot.joined.online = false
		const groups = await boot.containers.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].name, 'shop')
	})
})

describe('orphaned backup delete', () => {
	const roots = []
	after(async () => {
		for (const root of roots) await rm(root, {recursive: true, force: true})
	})

	async function bootNas({kind}) {
		const root = await mkdtemp(join(os.tmpdir(), 'orphan-del-'))
		roots.push(root)
		const dataDir = join(root, 'data')
		const home = join(root, 'home')
		const nasRoot = join(root, 'nas')
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(root, 'kvm'), '')
		let nasOnline = true
		const nas = makeFakeNas(nasRoot)
		const restic = fakeRestic()
		const backups = createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: {
				async resolve(v, {mustExist = true} = {}) {
					if (!v.startsWith('/Home')) throw new Error('outside')
					const real = join(home, v.slice('/Home'.length))
					if (mustExist) await stat(real)
					return {real, top: 'Home'}
				},
			},
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: false,
			run: async (cmd, args, opts) => {
				if (cmd === 'smbclient') {
					if (!nasOnline) {
						const error = new Error('smbclient: NT_STATUS_HOST_UNREACHABLE')
						error.stderr = 'NT_STATUS_HOST_UNREACHABLE\n'
						throw error
					}
					return nas(args, opts)
				}
				return restic(cmd, args, opts)
			},
		})
		await backups.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const machines = kind === 'vm' ? createMachines({
			dataDir,
			kvmDevice: join(root, 'kvm'),
			files: {resolve: async () => ({real: home})},
			isOwner: (ctx) => ctx?.auth?.role === 'owner',
			run: async (cmd, args) => {
				const a = args?.[0] === '-c' ? args.slice(2) : args
				if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
				if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 10 * 1024 ** 3, 'actual-size': 4096})
				return ''
			},
			systemStore: backups,
		}) : null
		if (machines) await machines.ready
		const containers = kind === 'container' ? createContainers({
			dataDir,
			backupsDir: join(dataDir, 'container-backups'),
			run: async (args) => {
				if (args?.[0] === 'list') return JSON.stringify([])
				if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
				return ''
			},
			systemStore: backups,
		}) : null
		return {
			root,
			dataDir,
			home,
			nasRoot,
			backups,
			machines,
			containers,
			setNasOnline(value) { nasOnline = value },
			async close() { backups.close() },
		}
	}

	test('delete of a deleted virtual machine removes the local copy and the System Store copy', async () => {
		const boot = await bootNas({kind: 'vm'})
		try {
			await plantVmBackup(boot.home, 'alpine-local', {sourceId: goneVm, name: 'Alpine', createdAt: 1000})
			await plantVmBackup(boot.home, 'alpine-remote', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
			await boot.backups.storeGuestBackup({kind: 'vm', id: 'alpine-remote', path: join(boot.home, 'Backups', 'Machines', 'alpine-remote')})
			await rm(join(boot.home, 'Backups', 'Machines', 'alpine-remote'), {recursive: true, force: true})
			await boot.machines.deleteOrphaned({id: goneVm})
			assert.equal(await stat(join(boot.home, 'Backups', 'Machines', 'alpine-local')).catch(() => null), null)
			const remote = await listNasFiles(join(boot.nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.some((path) => path.startsWith('guest/machines/alpine-remote/')), false)
			assert.deepEqual(await boot.machines.orphanedBackups(), [])
		} finally {
			await boot.close()
		}
	})

	test('delete of a deleted virtual machine writes a placeholder when the NAS is offline', async () => {
		const boot = await bootNas({kind: 'vm'})
		try {
			await plantVmBackup(boot.home, 'alpine-local', {sourceId: goneVm, name: 'Alpine', createdAt: 1000})
			await plantVmBackup(boot.home, 'alpine-remote', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
			await boot.backups.storeGuestBackup({kind: 'vm', id: 'alpine-remote', path: join(boot.home, 'Backups', 'Machines', 'alpine-remote')})
			await rm(join(boot.home, 'Backups', 'Machines', 'alpine-remote'), {recursive: true, force: true})
			assert.equal((await boot.machines.orphanedBackups())[0]?.count, 2)
			boot.setNasOnline(false)
			await boot.machines.deleteOrphaned({id: goneVm})
			assert.equal(await stat(join(boot.home, 'Backups', 'Machines', 'alpine-local')).catch(() => null), null)
			const placeholder = JSON.parse(await readFile(join(boot.dataDir, 'backups', 'guest-deletes.json'), 'utf8'))
			assert.equal(placeholder.some((row) => row.kind === 'vm' && row.id === 'alpine-remote'), true)
		} finally {
			await boot.close()
		}
	})

	test('delete of a deleted container removes the local copy and the System Store copy', async () => {
		const boot = await bootNas({kind: 'container'})
		try {
			await writeGzipBackup(join(boot.dataDir, 'container-backups', 'web--20261220T110000Z.tar.gz'), 'local')
			await writeGzipBackup(join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'remote')
			await boot.backups.storeGuestBackup({kind: 'container', id: 'web--20261220T120000Z.tar.gz', path: join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz')})
			await rm(join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), {force: true})
			await boot.containers.deleteOrphaned({name: 'web'})
			assert.equal(await stat(join(boot.dataDir, 'container-backups', 'web--20261220T110000Z.tar.gz')).catch(() => null), null)
			const remote = await listNasFiles(join(boot.nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('guest/containers/web--20261220T120000Z.tar.gz'), false)
			assert.deepEqual(await boot.containers.orphanedBackups(), [])
		} finally {
			await boot.close()
		}
	})

	test('delete of a deleted container writes a placeholder when the NAS is offline', async () => {
		const boot = await bootNas({kind: 'container'})
		try {
			await writeGzipBackup(join(boot.dataDir, 'container-backups', 'web--20261220T110000Z.tar.gz'), 'local')
			await writeGzipBackup(join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'remote')
			await boot.backups.storeGuestBackup({kind: 'container', id: 'web--20261220T120000Z.tar.gz', path: join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz')})
			await rm(join(boot.dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), {force: true})
			assert.equal((await boot.containers.orphanedBackups())[0]?.count, 2)
			boot.setNasOnline(false)
			await boot.containers.deleteOrphaned({name: 'web'})
			assert.equal(await stat(join(boot.dataDir, 'container-backups', 'web--20261220T110000Z.tar.gz')).catch(() => null), null)
			const placeholder = JSON.parse(await readFile(join(boot.dataDir, 'backups', 'guest-deletes.json'), 'utf8'))
			assert.equal(placeholder.some((row) => row.kind === 'container' && row.id === 'web--20261220T120000Z.tar.gz'), true)
		} finally {
			await boot.close()
		}
	})

	test('delete of a deleted virtual machine removes the same copy from this server and a joined computer', async () => {
		const remoteVm = [{id: 'alpine-dup', sourceId: goneVm, name: 'Alpine', createdAt: 2000, sizeBytes: 4}]
		const boot = await bootMachines({remoteVm})
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-dup', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		assert.equal((await boot.machines.orphanedBackups())[0]?.count, 1)
		await boot.machines.deleteOrphaned({id: goneVm})
		assert.equal(await stat(join(boot.home, 'Backups', 'Machines', 'alpine-dup')).catch(() => null), null)
		assert.equal(remoteVm.length, 0)
		assert.deepEqual(await boot.machines.orphanedBackups(), [])
	})

	test('delete of a deleted container removes the same copy from this server and a joined computer', async () => {
		const remote = [{file: 'web--20261220T120000Z.tar.gz', name: 'web', createdAt: '2026-12-20T12:00:00Z', size: 4}]
		const boot = await bootContainers({remote})
		roots.push(boot.root)
		await writeGzipBackup(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'local')
		assert.equal((await boot.containers.orphanedBackups())[0]?.count, 1)
		await boot.containers.deleteOrphaned({name: 'web'})
		assert.equal(await stat(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz')).catch(() => null), null)
		assert.equal(remote.length, 0)
		assert.deepEqual(await boot.containers.orphanedBackups(), [])
	})
})

describe('orphaned backup bell', () => {
	let root, dataDir, home, d, auth
	const guestNote = `orphaned-backup:guest:${goneVm}`
	const containerNote = 'orphaned-backup:container:web'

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

	test('the bell names a deleted virtual machine and a deleted container that still have backups', async () => {
		root = await mkdtemp(join(os.tmpdir(), 'orphan-bell-'))
		dataDir = join(root, 'data')
		home = join(root, 'home')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(root, 'kvm'), '')
		await plantVmBackup(home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		await writeFile(join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'tar')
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
					if (args?.[0] === 'list') return JSON.stringify([])
					if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
					return ''
				},
			},
			updaterOptions: {autoCheck: false},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
		const notes = await call('notifications.get')
		assert.equal(notes.includes(guestNote), true)
		assert.equal(notes.includes(containerNote), true)
	})

	test('notifications.clear leaves an orphaned-backup note in place', async () => {
		await call('notifications.clear', guestNote, 'mutation')
		assert.equal((await call('notifications.get')).includes(guestNote), true)
		await call('notifications.clear', containerNote, 'mutation')
		assert.equal((await call('notifications.get')).includes(containerNote), true)
	})

	test('a living virtual machine and container do not put an orphaned-backup note on the bell', async () => {
		await d.close()
		d = null
		await rm(root, {recursive: true, force: true})
		root = await mkdtemp(join(os.tmpdir(), 'orphan-bell-live-'))
		dataDir = join(root, 'data')
		home = join(root, 'home')
		await mkdir(join(dataDir, 'machines', 'vms', goneVm), {recursive: true})
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(dataDir, 'machines', 'vms', goneVm, 'disk.qcow2'), 'disk-bytes')
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machineRow(goneVm, 'Alpine')]}))
		await writeFile(join(root, 'kvm'), '')
		await plantVmBackup(home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		await writeFile(join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'tar')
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
					if (args?.[0] === 'list') return JSON.stringify([{name: 'web', type: 'container', status: 'Stopped'}])
					if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
					return ''
				},
			},
			updaterOptions: {autoCheck: false},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
		const notes = await call('notifications.get')
		assert.equal(notes.includes(guestNote), false)
		assert.equal(notes.includes(containerNote), false)
	})
})

describe('orphaned backup review fixes', () => {
	const roots = []
	after(async () => {
		for (const root of roots) await rm(root, {recursive: true, force: true})
	})

	test('restore of a deleted container picks the newer local copy over an older System Store copy', async () => {
		const boot = await bootContainers({
			system: [{id: 'web--20261220T110000Z.tar.gz', file: 'web--20261220T110000Z.tar.gz', sizeBytes: 4}],
		})
		roots.push(boot.root)
		await writeGzipBackup(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'new')
		const restored = await boot.containers.restoreOrphaned({name: 'web'})
		assert.equal(restored?.name, 'web')
		await until(async () => {
			const listed = await boot.containers.procedures['containers.list'].run()
			return listed.some((row) => row.name === 'web' && !row.job)
		})
		assert.deepEqual(boot.fetched, [])
	})

	test('restore and delete refuse a living virtual machine and a living container', async () => {
		const vm = await bootMachines({live: [machineRow(goneVm, 'Alpine')]})
		roots.push(vm.root)
		await plantVmBackup(vm.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000})
		await assert.rejects(() => vm.machines.restoreOrphaned({id: goneVm}), /living|exist|orphan|backup/)
		await assert.rejects(() => vm.machines.deleteOrphaned({id: goneVm}), /living|exist|orphan|backup/)
		assert.equal(await stat(join(vm.home, 'Backups', 'Machines', 'alpine-new', 'machine.json')).then(() => true, () => false), true)
		const box = await bootContainers({live: ['web']})
		roots.push(box.root)
		await writeGzipBackup(join(box.backupsDir, 'web--20261220T120000Z.tar.gz'), 'web')
		await assert.rejects(() => box.containers.restoreOrphaned({name: 'web'}), /living|exist|orphan|backup/)
		await assert.rejects(() => box.containers.deleteOrphaned({name: 'web'}), /living|exist|orphan|backup/)
		assert.equal(await stat(join(box.backupsDir, 'web--20261220T120000Z.tar.gz')).then(() => true, () => false), true)
	})

	test('restore and delete refuse a living container when a joined computer has never answered', async () => {
		const box = await bootContainers({live: ['web'], joinedOnline: false})
		roots.push(box.root)
		await writeGzipBackup(join(box.backupsDir, 'web--20261220T120000Z.tar.gz'), 'web')
		await assert.rejects(() => box.containers.deleteOrphaned({name: 'web'}), /living|exist|orphan|backup|still/)
		await assert.rejects(() => box.containers.restoreOrphaned({name: 'web'}), /living|exist|orphan|backup|still/)
		assert.equal(await stat(join(box.backupsDir, 'web--20261220T120000Z.tar.gz')).then(() => true, () => false), true)
	})

	test('a joined-only copy stays on the bell while that computer is offline', async () => {
		const vm = await bootMachines({
			remoteVm: [{id: 'alpine-joined', sourceId: goneVm, name: 'Alpine', createdAt: 4000, sizeBytes: 4}],
		})
		roots.push(vm.root)
		assert.equal((await vm.machines.orphanedBackups())[0]?.id, goneVm)
		vm.joined.online = false
		assert.equal((await vm.machines.orphanedBackups())[0]?.id, goneVm)
		await assert.rejects(() => vm.machines.restoreOrphaned({id: goneVm}), /off|respond/)
		await assert.rejects(() => vm.machines.deleteOrphaned({id: goneVm}), /off|respond/)
		const box = await bootContainers({
			remote: [{file: 'web--20261220T120000Z.tar.gz', name: 'web', createdAt: '2026-12-20T12:00:00Z'}],
		})
		roots.push(box.root)
		assert.equal((await box.containers.orphanedBackups())[0]?.name, 'web')
		box.joined.online = false
		assert.equal((await box.containers.orphanedBackups())[0]?.name, 'web')
		await assert.rejects(() => box.containers.restoreOrphaned({name: 'web'}), /off|respond/)
		await assert.rejects(() => box.containers.deleteOrphaned({name: 'web'}), /off|respond/)
	})

	test('an offline joined computer does not hide a leftover container backup on this server', async () => {
		const boot = await bootContainers()
		roots.push(boot.root)
		await boot.containers.procedures['containers.list'].run()
		await writeFile(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'tar')
		boot.joined.online = false
		const groups = await boot.containers.orphanedBackups()
		assert.equal(groups.length, 1)
		assert.equal(groups[0].name, 'web')
	})

	test('a System Store copy stays listed after a restart while the remote is offline', async () => {
		const vm = await bootMachines({
			systemVm: [{id: 'alpine-remote', sourceId: goneVm, name: 'Alpine', createdAt: 3000, sizeBytes: 4}],
		})
		roots.push(vm.root)
		assert.equal((await vm.machines.orphanedBackups())[0]?.newestId, 'alpine-remote')
		const again = await bootMachines({root: vm.root, systemDown: true})
		assert.equal((await again.machines.orphanedBackups())[0]?.newestId, 'alpine-remote')
		const box = await bootContainers({
			system: [{id: 'web--20261220T120000Z.tar.gz', file: 'web--20261220T120000Z.tar.gz', sizeBytes: 4}],
		})
		roots.push(box.root)
		assert.equal((await box.containers.orphanedBackups())[0]?.name, 'web')
		const boxAgain = await bootContainers({root: box.root, systemDown: true})
		assert.equal((await boxAgain.containers.orphanedBackups())[0]?.name, 'web')
	})

	test('a failed remote delete after a container rename is kept as a pending guest delete', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'orphan-rename-'))
		roots.push(root)
		const dataDir = join(root, 'data')
		const home = join(root, 'home')
		const nasRoot = join(root, 'nas')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		let failDel = false
		const nas = makeFakeNas(nasRoot)
		const restic = fakeRestic()
		const backups = createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: {
				async resolve(v, {mustExist = true} = {}) {
					if (!v.startsWith('/Home')) throw new Error('outside')
					const real = join(home, v.slice('/Home'.length))
					if (mustExist) await stat(real)
					return {real, top: 'Home'}
				},
			},
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: false,
			run: async (cmd, args, opts) => {
				if (cmd === 'smbclient') {
					if (failDel && String(opts.input ?? '').includes('\ndel ')) {
						const error = new Error('smbclient: NT_STATUS_ACCESS_DENIED')
						error.stderr = 'NT_STATUS_ACCESS_DENIED\n'
						throw error
					}
					return nas(args, opts)
				}
				return restic(cmd, args, opts)
			},
		})
		try {
			await backups.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await writeGzipBackup(join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'web')
			await backups.storeGuestBackup({kind: 'container', id: 'web--20261220T120000Z.tar.gz', path: join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz')})
			failDel = true
			await backups.renameGuestBackup({from: 'web--20261220T120000Z.tar.gz', to: 'shop--20261220T120000Z.tar.gz'})
			const placeholder = JSON.parse(await readFile(join(dataDir, 'backups', 'guest-deletes.json'), 'utf8'))
			assert.equal(placeholder.some((row) => row.kind === 'container' && row.id === 'web--20261220T120000Z.tar.gz'), true)
		} finally {
			backups.close()
		}
	})

	test('rename of a leftover container backup refuses to overwrite an existing copy', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'orphan-rename-keep-'))
		roots.push(root)
		const dataDir = join(root, 'data')
		const home = join(root, 'home')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await mkdir(home, {recursive: true})
		const backups = createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: {resolve: async () => ({real: home})},
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: false,
		})
		try {
			await writeGzipBackup(join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz'), 'old')
			await writeGzipBackup(join(dataDir, 'container-backups', 'shop--20261220T120000Z.tar.gz'), 'keep')
			await assert.rejects(() => backups.renameGuestBackup({from: 'web--20261220T120000Z.tar.gz', to: 'shop--20261220T120000Z.tar.gz'}), /already exists/)
			assert.equal(await stat(join(dataDir, 'container-backups', 'web--20261220T120000Z.tar.gz')).then((st) => st.isFile()), true)
			assert.equal(await stat(join(dataDir, 'container-backups', 'shop--20261220T120000Z.tar.gz')).then((st) => st.isFile()), true)
		} finally {
			backups.close()
		}
	})

	test('restore and delete refuse a damaged machines.json and leave the backup', async () => {
		const boot = await bootMachines()
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'new-disk'})
		await writeFile(join(boot.dataDir, 'machines', 'machines.json'), '{not json')
		const damaged = await bootMachines({root: boot.root})
		await assert.rejects(() => damaged.machines.restoreOrphaned({id: goneVm}), /damaged|unchanged/)
		await assert.rejects(() => damaged.machines.deleteOrphaned({id: goneVm}), /damaged|unchanged/)
		assert.equal(await readFile(join(boot.home, 'Backups', 'Machines', 'alpine-new', 'disk0.qcow2'), 'utf8'), 'new-disk')
		assert.equal(await readFile(join(boot.dataDir, 'machines', 'machines.json'), 'utf8'), '{not json')
	})

	test('a second orphaned virtual machine restore is refused while the first is running', async () => {
		let release
		const held = new Promise((resolve) => { release = resolve })
		const boot = await bootMachines({holdConvert: () => held})
		roots.push(boot.root)
		await plantVmBackup(boot.home, 'alpine-new', {sourceId: goneVm, name: 'Alpine', createdAt: 2000, disk: 'new-disk'})
		const first = boot.machines.restoreOrphaned({id: goneVm})
		first.catch(() => {})
		await until(async () => {
			const listed = await boot.machines.procedures['machines.list'].run().catch(() => [])
			return listed.some((row) => row.name === 'Alpine')
		})
		try {
			await assert.rejects(
				() => Promise.race([
					boot.machines.restoreOrphaned({id: goneVm}),
					new Promise((_, reject) => setTimeout(() => reject(new Error('second restore was not refused')), 400)),
				]),
				/already being restored/,
			)
		} finally {
			release()
		}
		const restored = await first
		assert.ok(restored?.id)
		const listed = await until(async () => {
			const rows = await boot.machines.procedures['machines.list'].run()
			const ready = rows.filter((row) => row.name === 'Alpine' && row.state !== 'installing')
			return ready.length ? ready : null
		})
		assert.equal(listed.length, 1)
	})

	test('a second orphaned container restore is refused while the first is running', async () => {
		let release
		let entered
		const held = new Promise((resolve) => { release = resolve })
		const importing = new Promise((resolve) => { entered = resolve })
		const boot = await bootContainers({holdImport: async () => {
			entered()
			await held
		}})
		roots.push(boot.root)
		await writeGzipBackup(join(boot.backupsDir, 'web--20261220T120000Z.tar.gz'), 'web')
		const first = boot.containers.restoreOrphaned({name: 'web'})
		first.catch(() => {})
		await importing
		try {
			await assert.rejects(
				() => Promise.race([
					boot.containers.restoreOrphaned({name: 'web'}),
					new Promise((_, reject) => setTimeout(() => reject(new Error('second restore was not refused')), 400)),
				]),
				/already being restored/,
			)
		} finally {
			release()
		}
		const restored = await first
		assert.equal(restored?.name, 'web')
		await until(async () => {
			const listed = await boot.containers.procedures['containers.list'].run()
			return listed.filter((row) => row.name === 'web' && !row.job).length === 1
		})
	})
})

