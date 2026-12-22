import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {existsSync} from 'node:fs'
import {chmod, copyFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'
import {promisify} from 'node:util'

import {createContainers} from '../omarchyd/containers.mjs'
import {bindAccountNotice, createToasts} from '../omarchyd/toasts.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const exec = promisify(execFile)
const ownerAuth = {userId: 'owner', role: 'owner'}
const owner = {auth: ownerAuth}
const member = {auth: {userId: 'member', role: 'member'}}
const joinedId = 'abc123abc123'
const otherId = 'def456def456'
const windowsId = 'aaaaaaaaaaaa'
const macId = 'cccccccccccc'
const BACKUP_FILE = /^([a-z]([a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/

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
		allowed: {containers: true},
		on: {containers: true},
		info: {os: extra.os ?? 'Ubuntu 24.04.1 LTS', osId: extra.osId ?? 'ubuntu'},
	}
}

async function writeGzipBackup(path) {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-backup-src-'))
	try {
		await mkdir(join(dir, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
		await writeFile(
			join(dir, 'backup', 'container', 'backup.yaml'),
			'container:\n  architecture: x86_64\n  config:\n    limits.cpu: "1"\n  devices:\n    root:\n      size: 8GiB\n      type: disk\n',
		)
		await writeFile(join(dir, 'backup', 'container', 'rootfs', 'etc', 'hostname'), 'web\n')
		await exec('tar', ['-czf', path, '-C', dir, 'backup'])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

async function boot({hostId = 'server', agents, backupPlace, localKeep = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-dest-ct-'))
	const dataDir = join(root, 'data')
	const backupsDir = join(dataDir, 'container-backups')
	await mkdir(backupsDir, {recursive: true, mode: 0o700})
	if (backupPlace) {
		await writeFile(join(dataDir, 'container-backup-places.json'), JSON.stringify({places: {server: {web: backupPlace}}}))
	}
	let clock = Date.UTC(2026, 10, 26, 18, 0, 0)
	const serverCts = new Map([['web', {name: 'web', type: 'container', status: 'Running', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}]])
	const remoteCts = new Map()
	const ctsOf = (agentId) => {
		if (!remoteCts.has(agentId)) remoteCts.set(agentId, new Map())
		return remoteCts.get(agentId)
	}
	if (hostId !== 'server') {
		serverCts.delete('web')
		ctsOf(hostId).set('web', {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}})
	}
	const stores = new Map()
	const storeOf = (agentId) => {
		if (!stores.has(agentId)) stores.set(agentId, new Map())
		return stores.get(agentId)
	}
	let failPut = false
	let failPuts = false
	let failHostPut = false
	let failRestore = false
	let pausePut = null
	let pauseChunk = null
	const listedAgents = agents ?? [
		linuxAgent(joinedId, 'Linux box'),
		linuxAgent(otherId, 'Other Linux'),
		{id: windowsId, name: 'Windows PC', online: true, allowed: {containers: true}, on: {containers: true}, info: {os: 'Windows 11', osId: 'windows'}},
		{id: macId, name: 'Mac', online: true, allowed: {containers: true}, on: {containers: true}, info: {os: 'macOS Sequoia', osId: 'darwin'}},
	]

	const run = async (args) => {
		const [cmd, ...rest] = args
		if (cmd === 'list') return JSON.stringify([...serverCts.values()])
		if (cmd === 'export') {
			await writeGzipBackup(rest[1])
			return ''
		}
		if (cmd === 'import') {
			serverCts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped', config: {}})
			return ''
		}
		if (cmd === 'image' && rest[0] === 'import') return ''
		if (cmd === 'image' && rest[0] === 'delete') return ''
		if (cmd === 'init') {
			if (failRestore) {
				failRestore = false
				throw new Error('restore failed')
			}
			serverCts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped', config: {}})
			return ''
		}
		if (cmd === 'info' || (cmd === 'query' && rest[0] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
		if (cmd === 'project' && rest[0] === 'get') return 'allow\n'
		return ''
	}

	const connector = {
			list: async () => listedAgents,
			call: async (agentId, verb, args) => {
				const agent = listedAgents.find((row) => row.id === agentId)
				if (!agent?.online) throw new Error('offline')
				const store = storeOf(agentId)
				if (verb === 'lxc-list') return JSON.stringify([...ctsOf(agentId).values()])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8', project: 'default'})
				if (verb === 'lxc-backup') {
					const path = join(root, `tmp-${agentId}-${args.file}`)
					await writeGzipBackup(path)
					const {readFile} = await import('node:fs/promises')
					store.set(args.file, await readFile(path))
					await rm(path, {force: true})
					return JSON.stringify({file: args.file})
				}
				if (verb === 'lxc-backups') {
					const only = args?.name
					const rows = []
					for (const [file, buf] of store.entries()) {
						const m = BACKUP_FILE.exec(file)
						if (!m || (only && m[1] !== only)) continue
						const iso = m[3].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
						rows.push({file, name: m[1], createdAt: iso, size: buf.length})
					}
					return JSON.stringify(rows)
				}
				if (verb === 'lxc-backup-stat') {
					const buf = store.get(args.file)
					if (!buf) throw new Error('No such backup')
					return JSON.stringify({file: args.file, size: buf.length})
				}
				if (verb === 'lxc-backup-chunk') {
					if (pauseChunk) await pauseChunk
					const buf = store.get(args.file)
					if (!buf) throw new Error('No such backup')
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length, eof: args.offset + slice.length >= buf.length})
				}
				if (verb === 'lxc-backup-put') {
					if (failPut || failPuts) {
						failPut = false
						throw new Error('put failed')
					}
					if (failHostPut && agentId === hostId) throw new Error('host write failed')
					const prev = store.get(args.file) ?? Buffer.alloc(0)
					const chunk = Buffer.from(String(args.data ?? ''), 'base64')
					const next = Buffer.alloc(Math.max(prev.length, args.offset + chunk.length))
					prev.copy(next)
					chunk.copy(next, args.offset)
					store.set(args.file, next)
					if (pausePut) await pausePut
					return JSON.stringify({ok: true})
				}
				if (verb === 'lxc-delete-backup') {
					store.delete(args.file)
					return JSON.stringify({ok: true})
				}
				if (verb === 'lxc-restore-backup') {
					if (failRestore) {
						failRestore = false
						throw new Error('restore failed')
					}
					ctsOf(agentId).set(args.as, {name: args.as, type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {size: '8GiB'}}})
					return JSON.stringify({name: args.as})
				}
				throw Object.assign(new Error(`unexpected ${verb}`), {code: 'BAD_GATEWAY'})
			},
	}
	const systemStored = []
	const systemRemote = join(root, 'system-remote')
	const containerOptions = {
		run,
		backupsDir,
		dataDir,
		now: () => clock,
		connector,
		systemStore: {
			storeGuestBackup: async (input) => {
				systemStored.push(input)
				await mkdir(systemRemote, {recursive: true})
				await copyFile(input.path, join(systemRemote, input.id))
				return {uploaded: false}
			},
			listGuestBackups: async () => systemStored.filter((row) => row.kind === 'container').map((row) => ({id: row.id, file: row.id, size: 1, sizeBytes: 1})),
			fetchGuestBackup: async ({id: file, path}) => {
				await copyFile(join(systemRemote, file), path)
				return {fetched: true}
			},
			deleteGuestBackup: async ({kind, id: file}) => {
				const at = systemStored.findIndex((row) => row.kind === kind && row.id === file)
				if (at >= 0) systemStored.splice(at, 1)
				await rm(join(systemRemote, file), {force: true})
				return {deleted: true}
			},
			localGuestKeep: async () => localKeep,
			// A row marked partial stands for an upload that stopped halfway: listed, not whole.
			guestCopyWhole: async ({kind, id: copyId}) => systemStored.some((row) => row.kind === kind && row.id === copyId && !row.partial),
		},
	}
	let containers = createContainers(containerOptions)

	const toasts = createToasts({dataDir})
	const transfers = createTransfers({
		dataDir,
		toasts,
		paste: async () => {
			throw new Error('backup transfers do not paste')
		},
	})
	const bindContainerJobs = (target) => {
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
	bindContainerJobs(containers)

	return {
		root,
		dataDir,
		backupsDir,
		get containers() {
			return containers
		},
		transfers,
		reopen: async () => {
			containers = createContainers(containerOptions)
			bindContainerJobs(containers)
			return containers
		},
		listedAgents,
		bumpNow: () => {
			clock += 1000
		},
		serverContainerHas: (file) => existsSync(join(backupsDir, file)),
		systemStored,
		remoteContainerHas: (agentId, file) => storeOf(agentId).has(file),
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
				await chmod(backupsDir, 0o555)
				return
			}
			failHostPut = true
		},
		allowHostWrite: async () => {
			failHostPut = false
			await chmod(backupsDir, 0o700).catch(() => {})
		},
		failNextRestore: () => {
			failRestore = true
		},
		pauseDestPut: () => {
			let release
			pausePut = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pausePut = null
				release()
			}
		},
		pauseDestChunk: () => {
			let release
			pauseChunk = new Promise((resolve) => {
				release = resolve
			})
			return () => {
				pauseChunk = null
				release()
			}
		},
		transferFailed: async (file) => {
			const jobs = await transfers.procedures['transfers.list'].run({}, owner)
			return jobs.some((job) => job.kind === 'backup' && job.state === 'failed' && String(job.name).includes(file))
		},
		transferJobs: async () => transfers.procedures['transfers.list'].run({}, owner),
		close: async () => {
			await chmod(backupsDir, 0o700).catch(() => {})
			await rm(root, {recursive: true, force: true})
		},
	}
}

describe('container backup destination', () => {
	let harness
	let containers
	let file

	before(async () => {
		harness = await boot()
		containers = harness.containers
	})
	after(async () => {
		await harness?.close()
	})

	const remoteContainerHas = (...args) => harness.remoteContainerHas(...args)
	const serverContainerHas = (...args) => harness.serverContainerHas(...args)
	const failHostWrite = () => harness.failHostWrite()

	test('a customized container backup moves to the destination and lists only there', async () => {
		await containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const made = await containers.procedures['containers.backup'].run({name: 'web'}, owner)
		file = made.file
		await until(() => remoteContainerHas(joinedId, file) && serverContainerHas(file) === false)
		assert.equal(serverContainerHas(file), false)
	})

	test('container restore reports a host write failure and keeps the destination file', async () => {
		failHostWrite()
		await containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner)
		await until(() => harness.transferFailed(file))
		const failed = (await harness.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.match(String(failed?.error ?? ''), /host|space|write/i)
		assert.equal(remoteContainerHas(joinedId, file), true)
		await harness.allowHostWrite()
	})
})

async function containerIdle(h) {
	await until(async () => {
		const rows = await h.containers.procedures['containers.list'].run()
		const row = rows.find((item) => item.name === 'web')
		return !!row && !row.job
	})
}

async function storedOnDest(h, destId) {
	await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: destId}, owner)
	const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
	if (destId === 'server') await until(() => h.serverContainerHas(file) && (h.remoteContainerHas(joinedId, file) === false))
	else await until(() => h.remoteContainerHas(destId, file) && h.serverContainerHas(file) === false)
	await containerIdle(h)
	return file
}

test('a System Store container backup stays on this server and a member can list it', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'system'}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.dest, 'system')
		assert.equal(status.destName, 'System Store')
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.serverContainerHas(file))
		await containerIdle(h)
		assert.equal(h.serverContainerHas(file), true)
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		assert.equal(h.systemStored.some((row) => row.kind === 'container' && row.id === file), true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, member)
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('a System Store container backup stays listed after the local copy is gone', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'system'}, owner)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.systemStored.some((row) => row.kind === 'container' && row.id === file))
		await rm(join(h.backupsDir, file), {force: true})
		assert.equal(h.serverContainerHas(file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner)
		await until(() => h.serverContainerHas(file))
	} finally {
		await h.close()
	}
})

test('deleting a System Store container backup removes the local and remote copies', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'system'}, owner)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.systemStored.some((row) => row.kind === 'container' && row.id === file))
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		assert.equal(h.serverContainerHas(file), false)
		assert.equal(h.systemStored.some((row) => row.kind === 'container' && row.id === file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('System Store keeps only the local container copy count when a remote is the store', async () => {
	const h = await boot({localKeep: 2})
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: 'system'}, owner)
		const files = []
		for (let n = 0; n < 3; n++) {
			h.bumpNow()
			const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
			await until(() => h.systemStored.some((row) => row.kind === 'container' && row.id === file))
			await containerIdle(h)
			files.push(file)
		}
		await until(() => files.filter((file) => h.serverContainerHas(file)).length === 2)
		assert.equal(h.serverContainerHas(files[0]), false)
		assert.equal(h.serverContainerHas(files[1]), true)
		assert.equal(h.serverContainerHas(files[2]), true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(files.every((file) => listed.some((row) => row.file === file)), true)
	} finally {
		await h.close()
	}
})

test('a failed container move leaves the backup on the host and off the restore list', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		assert.equal(h.serverContainerHas(file), true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.file === file), false)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.match(status.notice.text, /previous backups not moved/)
	} finally {
		await h.close()
	}
})

test('retrying a failed container backup move finishes the same transfer and removes the host copy', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.state === 'failed')
		assert.ok(failed)
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.remoteContainerHas(joinedId, file))
		assert.equal(h.serverContainerHas(file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
		const again = (await h.transferJobs()).find((job) => job.id === failed.id)
		assert.equal(again.state, 'done')
	} finally {
		await h.close()
	}
})

test('Windows and Mac computers are refused as container destinations and left out of the picker', async () => {
	const h = await boot()
	try {
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: windowsId}, owner), /Linux|Windows|Mac|destination/)
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: macId}, owner), /Linux|Windows|Mac|destination/)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destinations.some((row) => row.id === windowsId), false)
		assert.equal(status.destinations.some((row) => row.id === macId), false)
		assert.equal(status.destinations.some((row) => row.id === 'server'), true)
		assert.equal(status.destinations.some((row) => row.id === joinedId), true)
	} finally {
		await h.close()
	}
})

test('turning Customize off keeps the host as dest and the place just left as previous', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: false}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, 'server')
		assert.equal(status.previous, joinedId)
		assert.match(status.notice.text, /previous backups not moved/)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('movePreviousBackups starts one backup transfer per leftover container backup', async () => {
	const h = await boot()
	try {
		await storedOnDest(h, joinedId)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: false}, owner)
		const before = (await h.transferJobs()).filter((job) => job.kind === 'backup').length
		const leftovers = (await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)).notice
		assert.ok(leftovers.count >= 1)
		await h.containers.procedures['containers.movePreviousBackups'].run({name: 'web'}, owner)
		await until(async () => (await h.transferJobs()).filter((job) => job.kind === 'backup').length >= before + leftovers.count)
		await until(async () => (await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)).notice.count === 0)
	} finally {
		await h.close()
	}
})

test('deleteBackup removes the container backup from the current destination only', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		await h.containers.procedures['containers.deleteBackup'].run({file}, owner)
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		assert.equal(h.serverContainerHas(file), false)
		const after = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(after.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('with Customize off a container backup stays on the host', async () => {
	const h = await boot()
	try {
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.serverContainerHas(file))
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('an offline destination keeps the finished container backup on the host and in Transfers', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.markDestOffline(joinedId)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		assert.equal(h.serverContainerHas(file), true)
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destOffline, true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
	} finally {
		await h.close()
	}
})

test('a destination change waits until that container’s backup transfers finish', async () => {
	const h = await boot()
	let release
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		release = h.pauseDestPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(file)))
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherId}, owner), /transfer/)
		release()
		release = null
		await until(() => h.remoteContainerHas(joinedId, file) && h.serverContainerHas(file) === false)
		await containerIdle(h)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherId}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.dest, otherId)
		assert.equal(status.previous, joinedId)
		assert.match(status.notice.text, /previous backups not moved/)
	} finally {
		release?.()
		await h.close()
	}
})

test('a container on a joined computer is backed up there first, then moved to the chosen destination', async () => {
	const h = await boot({hostId: joinedId})
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', hostId: joinedId, customize: true, dest: 'server'}, owner)
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web', hostId: joinedId}, owner)
		await until(() => h.serverContainerHas(file))
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		await h.close()
	}
})

test('movePreviousBackups returns before the leftover container copy finishes', async () => {
	const h = await boot()
	let release
	try {
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.serverContainerHas(file))
		await containerIdle(h)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		release = h.pauseDestPut()
		let returned = false
		const move = h.containers.procedures['containers.movePreviousBackups'].run({name: 'web'}, owner).then((value) => {
			returned = true
			return value
		})
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(file)))
		await until(() => returned)
		assert.equal(returned, true)
		assert.equal(h.serverContainerHas(file), true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), false)
		release()
		release = null
		await move
		await until(async () => (await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)).notice.count === 0)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		assert.equal(h.serverContainerHas(file), false)
	} finally {
		release?.()
		await h.close()
	}
})

test('two backups of the same container make two transfer rows', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		const first = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.remoteContainerHas(joinedId, first.file))
		await containerIdle(h)
		h.bumpNow()
		const second = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.remoteContainerHas(joinedId, second.file))
		const jobs = (await h.transferJobs()).filter((job) => job.kind === 'backup')
		assert.equal(jobs.length, 2)
		assert.notEqual(jobs[0].id, jobs[1].id)
	} finally {
		await h.close()
	}
})

test('a dest copy is listed only after the container move finishes', async () => {
	const h = await boot()
	let release
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		release = h.pauseDestPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.remoteContainerHas(joinedId, file))
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(file)))
		const during = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(during), true)
		assert.equal(during.some((row) => row.file === file), false)
		release()
		release = null
		await until(async () => (await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)).some((row) => row.file === file))
		assert.equal(h.serverContainerHas(file), false)
	} finally {
		release?.()
		await h.close()
	}
})

test('an offline previous computer keeps the last leftover container count', async () => {
	const h = await boot()
	try {
		await storedOnDest(h, joinedId)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherId}, owner)
		h.failNextPut()
		h.bumpNow()
		const second = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(second.file))
		assert.equal(h.serverContainerHas(second.file), true)
		const before = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(before.notice.count, 2)
		assert.match(before.notice.text, /2 previous backups not moved/)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const after = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(after.notice.count, 2)
		assert.match(after.notice.text, /2 previous backups not moved/)
	} finally {
		await h.close()
	}
})

test('an offline joined host returns the last container backup list', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web', hostId: joinedId}, owner)
		await until(async () => (await h.containers.procedures['containers.backups'].run({name: 'web', hostId: joinedId}, owner)).some((row) => row.file === file))
		const before = await h.containers.procedures['containers.backups'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(Array.isArray(before), true)
		assert.equal(before.some((row) => row.file === file), true)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.file === file), true)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(status.destOffline, true)
	} finally {
		await h.close()
	}
})

test('container restore copies from the destination, restores, and removes only the host copy', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner)
		await until(async () => h.remoteContainerHas(joinedId, file) && h.serverContainerHas(file) === false && (await h.transferJobs()).filter((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'done').length === 2)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		assert.equal(h.serverContainerHas(file), false)
		const jobs = (await h.transferJobs()).filter((job) => job.kind === 'backup' && job.mode === 'copy')
		assert.equal(jobs.length, 2)
		assert.equal(jobs.every((job) => job.state === 'done'), true)
		await until(async () => (await h.containers.procedures['containers.list'].run()).some((row) => row.name === 'web-restored'))
		assert.ok((await h.containers.procedures['containers.list'].run()).some((row) => row.name === 'web-restored'))
	} finally {
		await h.close()
	}
})

test('restore is refused when the destination is off, and a leftover host copy is not restored', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner), /off|respond|destination/)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		h.listedAgents.find((row) => row.id === joinedId).online = true
		h.failNextPut()
		h.bumpNow()
		const leftover = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(leftover.file))
		assert.equal(h.serverContainerHas(leftover.file), true)
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file: leftover.file, as: 'web-left'}, owner), /exist|found|destination/)
		assert.equal(h.serverContainerHas(leftover.file), true)
	} finally {
		await h.close()
	}
})

test('restore is refused when the host is gone', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web', hostId: joinedId}, owner)
		await until(() => h.remoteContainerHas(joinedId, file))
		await h.containers.procedures['containers.backups'].run({name: 'web', hostId: joinedId}, owner)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored', hostId: joinedId}, owner), /host|gone|offline/)
	} finally {
		await h.close()
	}
})

test('a failed container restore keeps the host copy and the destination copy', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner)
		await until(() => h.transferFailed(file))
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		assert.equal(h.serverContainerHas(file), true)
	} finally {
		await h.close()
	}
})

test('retry after a failed container restore uses the kept host copy and does not recopy', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		h.failNextRestore()
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner).catch(() => {})
		await until(() => h.transferFailed(file))
		assert.equal(h.serverContainerHas(file), true)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.mode === 'copy' && job.state === 'failed')
		assert.ok(failed)
		await h.transfers.procedures['transfers.resume'].run({id: failed.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === failed.id)?.state === 'done')
		await until(() => h.serverContainerHas(file) === false)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		const again = (await h.transferJobs()).find((job) => job.id === failed.id)
		assert.equal(again.state, 'done')
	} finally {
		await h.close()
	}
})

test('restore says the destination is off even when that container’s list was never read', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		h.listedAgents.find((row) => row.id === joinedId).online = false
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner), /off|respond/)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
	} finally {
		await h.close()
	}
})

test('a joined-computer container restores by copying a server destination onto that computer', async () => {
	const h = await boot({hostId: joinedId})
	try {
		const file = await storedOnDest(h, 'server')
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		assert.equal(h.serverContainerHas(file), true)
		await h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored', hostId: joinedId}, owner)
		await until(() => h.serverContainerHas(file) && h.remoteContainerHas(joinedId, file) === false)
		assert.equal(h.serverContainerHas(file), true)
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		await until(async () => (await h.containers.procedures['containers.list'].run()).some((row) => row.name === 'web-restored' && row.hostId === joinedId))
		assert.ok((await h.containers.procedures['containers.list'].run()).some((row) => row.name === 'web-restored' && row.hostId === joinedId))
	} finally {
		await h.close()
	}
})

test('restore from a joined destination requires the owner', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, member), /owner|manage|destination/)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
	} finally {
		await h.close()
	}
})

test('a destination change while a transfer is running rejects with the transfer-busy message', async () => {
	const h = await boot()
	let release
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		release = h.pauseDestPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.remoteContainerHas(joinedId, file))
		await until(async () => (await h.transferJobs()).some((job) => job.kind === 'backup' && job.state === 'running' && String(job.name).includes(file)))
		await assert.rejects(
			() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherId}, owner),
			(error) => error?.code === 'PRECONDITION_FAILED' && error.message === 'A backup transfer is still running',
		)
		release()
		release = null
		await until(() => h.serverContainerHas(file) === false)
	} finally {
		release?.()
		await h.close()
	}
})

test('a failed place-file save is reported and Customize is not claimed saved', async () => {
	const h = await boot()
	try {
		await chmod(h.dataDir, 0o555)
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner))
		await chmod(h.dataDir, 0o700)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, 'server')
	} finally {
		await chmod(h.dataDir, 0o700).catch(() => {})
		await h.close()
	}
})

test('unnamed container backups list current-destination rows for each container', async () => {
	const h = await boot()
	try {
		const {file: hostFile} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.serverContainerHas(hostFile))
		const hostList = await h.containers.procedures['containers.backups'].run({}, owner)
		assert.equal(Array.isArray(hostList), true)
		assert.equal(hostList.some((row) => row.file === hostFile), true)
		h.bumpNow()
		const moved = await storedOnDest(h, joinedId)
		const unnamed = await h.containers.procedures['containers.backups'].run({}, owner)
		const named = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(unnamed.some((row) => row.file === moved), true)
		assert.equal(unnamed.some((row) => row.file === hostFile), false)
		assert.deepEqual(unnamed.filter((row) => row.name === 'web').map((row) => row.file).sort(), named.map((row) => row.file).sort())
		h.failNextPut()
		h.bumpNow()
		const leftover = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(leftover.file))
		assert.equal(h.serverContainerHas(leftover.file), true)
		const afterFail = await h.containers.procedures['containers.backups'].run({}, owner)
		assert.equal(afterFail.some((row) => row.file === leftover.file), false)
		assert.equal(afterFail.some((row) => row.file === moved), true)
	} finally {
		await h.close()
	}
})

test('guest, container, and offline computers are left out of the container destination list', async () => {
	const guestId = '111111111111'
	const containerAgentId = '222222222222'
	const offlineId = '333333333333'
	const h = await boot({
		agents: [
			linuxAgent(joinedId, 'Linux box'),
			{...linuxAgent(guestId, 'Ubuntu Server'), guestOf: 'a1b2c3d4'},
			{...linuxAgent(containerAgentId, 'clip-1'), containerOf: 'clip-1'},
			linuxAgent(offlineId, 'Shop PC', {online: false}),
		],
	})
	try {
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destinations.some((row) => row.id === 'server'), true)
		assert.equal(status.destinations.some((row) => row.id === joinedId), true)
		assert.equal(status.destinations.some((row) => row.id === guestId), false)
		assert.equal(status.destinations.some((row) => row.id === containerAgentId), false)
		assert.equal(status.destinations.some((row) => row.id === offlineId), false)
		await assert.rejects(
			() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: offlineId}, owner),
			/Choose an online Linux computer as the destination/,
		)
		await assert.rejects(
			() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: guestId}, owner),
			/Choose an online Linux computer as the destination/,
		)
		await assert.rejects(
			() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: containerAgentId}, owner),
			/Choose an online Linux computer as the destination/,
		)
	} finally {
		await h.close()
	}
})

test('a saved guest or container destination keeps container Customize on and destOffline true', async () => {
	const guestId = '111111111111'
	const containerAgentId = '222222222222'
	for (const dest of [guestId, containerAgentId, '444444444444']) {
		const h = await boot({
			agents: [
				linuxAgent(joinedId, 'Linux box'),
				{...linuxAgent(guestId, 'Ubuntu Server'), guestOf: 'a1b2c3d4'},
				{...linuxAgent(containerAgentId, 'clip-1'), containerOf: 'clip-1'},
			],
			backupPlace: {customize: true, dest},
		})
		try {
			const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
			assert.equal(status.customize, true)
			assert.equal(status.dest, dest)
			assert.equal(status.destOffline, true)
			assert.equal(status.destinations.some((row) => row.id === dest), false)
		} finally {
			await h.close()
		}
	}
})

test('an offline current container destination stays customized and destOffline after it leaves the picker', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.markDestOffline(joinedId)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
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

test('Customize can be turned off on a container when the joined host is offline', async () => {
	const h = await boot({hostId: joinedId})
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', hostId: joinedId, customize: true, dest: 'server'}, owner)
		h.markDestOffline(joinedId)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', hostId: joinedId, customize: false}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(status.customize, false)
		assert.equal(status.dest, joinedId)
	} finally {
		await h.close()
	}
})

test('Customize can be turned on for a container with this server when the joined host is offline', async () => {
	const h = await boot({hostId: joinedId})
	try {
		h.markDestOffline(joinedId)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', hostId: joinedId, customize: true, dest: 'server'}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web', hostId: joinedId}, owner)
		assert.equal(status.customize, true)
		assert.equal(status.dest, 'server')
		assert.equal(status.destOffline, false)
	} finally {
		await h.close()
	}
})

test('saving an offline computer as the container destination is still refused', async () => {
	const h = await boot()
	try {
		h.markDestOffline(joinedId)
		await assert.rejects(
			() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner),
			/Choose an online Linux computer as the destination/,
		)
	} finally {
		await h.close()
	}
})

test('saving a Windows computer as the container destination is refused', async () => {
	const h = await boot()
	try {
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: windowsId}, owner), /Linux|computer/)
		await assert.rejects(() => h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: macId}, owner), /Linux|computer/)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destinations.some((row) => row.id === windowsId), false)
		assert.equal(status.destinations.some((row) => row.id === macId), false)
	} finally {
		await h.close()
	}
})

test('an offline container destination keeps the last list and refuses restore', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		const before = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(before), true)
		assert.equal(before.some((row) => row.file === file), true)
		const markDestOffline = () => h.markDestOffline(joinedId)
		markDestOffline()
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destOffline, true)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.file === file), true)
		await assert.rejects(() => h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner), /off|respond/)
		await assert.rejects(() => h.containers.procedures['containers.deleteBackup'].run({file}, owner), /off|respond/)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
	} finally {
		await h.close()
	}
})

test('a host leftover after a failed container move stays in the notice after the destination changes', async () => {
	const h = await boot()
	try {
		const otherJoinedId = otherId
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		assert.equal(h.serverContainerHas(file), true)
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: otherJoinedId}, owner)
		const status = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.match(status.notice.text, /previous backups not moved/)
		assert.equal(status.dest, otherJoinedId)
		await h.containers.procedures['containers.movePreviousBackups'].run({name: 'web'}, owner)
		await until(() => h.remoteContainerHas(otherJoinedId, file) && h.serverContainerHas(file) === false)
		assert.equal(h.remoteContainerHas(joinedId, file), false)
		const listed = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(listed.some((row) => row.file === file), true)
		const after = await h.containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(after.notice.count, 0)
	} finally {
		await h.close()
	}
})

test('two container backup moves are two transfer rows', async () => {
	const h = await boot()
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failPuts()
		const first = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(first.file))
		await containerIdle(h)
		h.bumpNow()
		const second = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(second.file))
		const jobs = (await h.transfers.procedures['transfers.list'].run({}, owner)).filter((job) => job.kind === 'backup')
		assert.equal(jobs.length, 2)
		assert.notEqual(jobs[0].id, jobs[1].id)
		const firstJob = jobs.find((job) => job.name === first.file)
		const secondJob = jobs.find((job) => job.name === second.file)
		assert.ok(firstJob)
		assert.ok(secondJob)
		assert.equal(firstJob.state, 'failed')
		assert.equal(secondJob.state, 'failed')
		h.allowPuts()
		await h.transfers.procedures['transfers.resume'].run({id: firstJob.id}, owner)
		await until(async () => (await h.transferJobs()).find((job) => job.id === firstJob.id)?.state === 'done')
		await until(() => h.remoteContainerHas(joinedId, first.file) && h.serverContainerHas(first.file) === false)
		const again = (await h.transferJobs()).filter((job) => job.kind === 'backup')
		assert.equal(again.find((job) => job.id === firstJob.id).state, 'done')
		assert.equal(again.find((job) => job.id === secondJob.id).state, 'failed')
		assert.equal(h.serverContainerHas(second.file), true)
		assert.equal(h.remoteContainerHas(joinedId, second.file), false)
	} finally {
		await h.close()
	}
})

test('transfers.resume returns before a container backup retry finishes', async () => {
	const h = await boot()
	let release
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		const failed = (await h.transferJobs()).find((job) => job.kind === 'backup' && job.state === 'failed')
		assert.ok(failed)
		release = h.pauseDestPut()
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
		assert.equal(h.serverContainerHas(file), true)
		release()
		release = null
		await pending
		await until(() => h.remoteContainerHas(joinedId, file) && h.serverContainerHas(file) === false)
	} finally {
		release?.()
		await h.close()
	}
})

test('container destination restore returns before the copy and restore finish', async () => {
	const h = await boot()
	let release
	try {
		const file = await storedOnDest(h, joinedId)
		release = h.pauseDestChunk()
		let returned = false
		const pending = h.containers.procedures['containers.restoreBackup'].run({file, as: 'web-restored'}, owner).then((value) => {
			returned = true
			return value
		})
		await Promise.race([
			pending,
			new Promise((_, reject) => setTimeout(() => reject(new Error('restore held the RPC')), 500)),
		])
		assert.equal(returned, true)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		release()
		release = null
		await pending
		await until(() => h.serverContainerHas(file) === false)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
		await until(async () => (await h.containers.procedures['containers.list'].run()).some((row) => row.name === 'web-restored'))
	} finally {
		release?.()
		await h.close()
	}
})

test('a restart while the destination is off still shows the last container backup list', async () => {
	const h = await boot()
	try {
		const file = await storedOnDest(h, joinedId)
		const before = await h.containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(before.some((row) => row.file === file), true)
		h.markDestOffline(joinedId)
		const containers = await h.reopen()
		const listed = await containers.procedures['containers.backups'].run({name: 'web'}, owner)
		assert.equal(Array.isArray(listed), true)
		assert.equal(listed.some((row) => row.file === file), true)
		const status = await containers.procedures['containers.backupStatus'].run({name: 'web'}, owner)
		assert.equal(status.destOffline, true)
		await assert.rejects(() => containers.procedures['containers.deleteBackup'].run({file}, owner), /off|respond/)
		assert.equal(h.remoteContainerHas(joinedId, file), true)
	} finally {
		await h.close()
	}
})

test('a failed container destination move does not toast that the backup is ready', async () => {
	const h = await boot()
	const notices = []
	bindAccountNotice((_auth, input) => {
		notices.push(input)
	})
	try {
		await h.containers.procedures['containers.setBackupPlace'].run({name: 'web', customize: true, dest: joinedId}, owner)
		h.failNextPut()
		const {file} = await h.containers.procedures['containers.backup'].run({name: 'web'}, owner)
		await until(() => h.transferFailed(file))
		await until(() => notices.some((row) => /waiting to move|ready/.test(String(row?.text ?? ''))))
		assert.equal(notices.some((row) => row.text === 'Backup of web is ready'), false)
		assert.equal(notices.some((row) => /waiting to move/.test(String(row?.text ?? ''))), true)
		assert.equal(h.serverContainerHas(file), true)
	} finally {
		bindAccountNotice(null)
		await h.close()
	}
})
