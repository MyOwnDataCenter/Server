import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'

const fakeFiles = (home) => ({
	async resolve(v, {mustExist = true} = {}) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		const real = join(home, v.slice('/Home'.length))
		if (mustExist) await stat(real)
		return {real, top: 'Home'}
	},
})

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
			} else if (cmd === 'rmdir') {
				const target = join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean))
				try {
					await rmdir(target)
				} catch (error) {
					if (error?.code === 'ENOENT') stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
					else if (error?.code === 'ENOTEMPTY') stderr += 'NT_STATUS_DIRECTORY_NOT_EMPTY\n'
					else throw error
				}
			} else if (cmd === 'ls') {
				const rel = relative(shareRoot, cwd).split(sep).filter(Boolean).join('\\')
				await listDir(cwd, rel)
			}
		}
		return {stdout, stderr}
	}
}

async function listFiles(root) {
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

test('a System Store guest backup is copied to the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		const stored = await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		assert.equal(stored.uploaded, true)
		const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
		assert.equal(remote.includes('guest/machines/100-box-20261220/machine.json'), true)
		assert.equal(remote.includes('guest/machines/100-box-20261220/disk0.qcow2'), true)
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest/machines/100-box-20261220/disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store container backup is copied to the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-ct-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupFile = join(dataDir, 'container-backups', 'web-20261220.tar.gz')
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
		const stored = await b.storeGuestBackup({kind: 'container', id: 'web-20261220.tar.gz', path: backupFile})
		assert.equal(stored.uploaded, true)
		const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
		assert.equal(remote.includes('guest/containers/web-20261220.tar.gz'), true)
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest/containers/web-20261220.tar.gz'), 'utf8'), 'container-bytes')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store guest backup stays listed from the NAS after the local copy is gone', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-list-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1,"sourceId":"100","machine":{"name":"Box"}}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		await rm(backupDir, {recursive: true, force: true})
		const listed = await b.listGuestBackups({kind: 'vm'})
		assert.equal(listed.some((row) => row.id === '100-box-20261220' && row.sourceId === '100'), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store container backup stays listed from the NAS after the local copy is gone', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-ct-list-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes')
		await writeFile(`${backupFile}.sha256`, `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		await rm(backupFile, {force: true})
		await rm(`${backupFile}.sha256`, {force: true})
		const listed = await b.listGuestBackups({kind: 'container'})
		assert.equal(listed.some((row) => row.file === file), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store container backup can be fetched to a repair path', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-ct-repair-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		const repairFile = `${backupFile}.repair`
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes')
		const side = `${createHash('sha256').update('container-bytes').digest('hex')}\n`
		await writeFile(`${backupFile}.sha256`, side)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		await rm(backupFile, {force: true})
		await rm(`${backupFile}.sha256`, {force: true})
		const fetched = await b.fetchGuestBackup({kind: 'container', id: file, path: repairFile})
		assert.equal(fetched.fetched, true)
		assert.equal(await readFile(repairFile, 'utf8'), 'container-bytes')
		assert.equal(await readFile(`${repairFile}.sha256`, 'utf8'), side)
		const source = await readFile(new URL('../omarchyd/backups.mjs', import.meta.url), 'utf8')
		const fetchFn = source.slice(source.indexOf('async function fetchGuestBackup'), source.indexOf('async function fetchGuestBackup') + 1800)
		assert.doesNotMatch(fetchFn, /readFile\(tmp\)/)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store guest backup can be fetched back from the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-fetch-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1,"sourceId":"100"}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		await rm(backupDir, {recursive: true, force: true})
		const fetched = await b.fetchGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		assert.equal(fetched.fetched, true)
		assert.equal(await readFile(join(backupDir, 'disk0.qcow2'), 'utf8'), 'disk-bytes')
		assert.equal(await readFile(join(backupDir, 'machine.json'), 'utf8'), '{"format":1,"sourceId":"100"}\n')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('only a remote keeps the local guest copy count, and Keep on this server keeps every copy unless retention is on', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-keep-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		assert.equal(await b.localGuestKeep(), 2)
		await b.procedures['backups.configure'].run({keepOnServer: true, localRetention: false})
		assert.equal(await b.localGuestKeep(), null)
		await b.procedures['backups.configure'].run({localRetention: true, localKeep: 3})
		assert.equal(await b.localGuestKeep(), 3)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('Keep on this server with no remote leaves a guest backup only on this server', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-local-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: fakeRestic(),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-local')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1}\n')
		const stored = await b.storeGuestBackup({kind: 'vm', id: '100-box-local', path: backupDir})
		assert.equal(stored.uploaded, false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('deleting a System Store guest backup removes the NAS copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-del-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1,"sourceId":"100","machine":{"name":"Box"}}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		await b.deleteGuestBackup({kind: 'vm', id: '100-box-20261220'})
		const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
		assert.equal(remote.some((path) => path.startsWith('guest/machines/100-box-20261220/')), false)
		const listed = await b.listGuestBackups({kind: 'vm'})
		assert.equal(listed.some((row) => row.id === '100-box-20261220'), false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('deleting a System Store guest backup removes the empty NAS folder', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-del-dir-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1,"sourceId":"100","machine":{"name":"Box"}}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		await b.deleteGuestBackup({kind: 'vm', id: '100-box-20261220'})
		const folder = join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'machines', '100-box-20261220')
		assert.equal(await stat(folder).then(() => true, () => false), false)
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'machines')).then((st) => st.isDirectory(), () => false), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('an offline NAS keeps a delete placeholder until the guest backup can be removed', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-del-off-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let nasOnline = true
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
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
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1,"sourceId":"100","machine":{"name":"Box"}}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		nasOnline = false
		await b.deleteGuestBackup({kind: 'vm', id: '100-box-20261220'})
		const remoteWhileOff = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
		assert.equal(remoteWhileOff.some((path) => path.startsWith('guest/machines/100-box-20261220/')), true)
		const placeholder = JSON.parse(await readFile(join(dataDir, 'backups', 'guest-deletes.json'), 'utf8'))
		assert.equal(placeholder.some((row) => row.kind === 'vm' && row.id === '100-box-20261220'), true)
		nasOnline = true
		const listed = await b.listGuestBackups({kind: 'vm'})
		assert.equal(listed.some((row) => row.id === '100-box-20261220'), false)
		const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
		assert.equal(remote.some((path) => path.startsWith('guest/machines/100-box-20261220/')), false)
		const after = JSON.parse(await readFile(join(dataDir, 'backups', 'guest-deletes.json'), 'utf8').catch(() => '[]'))
		assert.equal(after.some((row) => row.kind === 'vm' && row.id === '100-box-20261220'), false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a System Store guest upload is a Machines transfer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-xfer-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const jobs = []
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		transfers: {
			async begin(input) {
				const job = {id: `j${jobs.length + 1}`, ...input}
				jobs.push(job)
				return job
			},
			async progress() {},
			async finish(input) {
				const job = jobs.find((row) => row.id === input.id)
				if (job) job.state = input.ok === false ? 'failed' : 'done'
			},
		},
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const backupDir = join(home, 'Backups', 'Machines', '100-box-20261220')
		await mkdir(backupDir, {recursive: true})
		await writeFile(join(backupDir, 'machine.json'), '{"format":1}\n')
		await writeFile(join(backupDir, 'disk0.qcow2'), 'disk-bytes')
		await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
		assert.equal(jobs.some((job) => job.kind === 'backup' && job.scope !== 'files' && String(job.name).includes('100-box-20261220')), true)
		assert.equal(jobs.every((job) => job.state === 'done'), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

test('lowering the local keep count removes extra guest copies in the background', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-keep-down-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localKeep: 3,
		})
		const ids = ['100-box-20261220-1', '100-box-20261220-2', '100-box-20261220-3']
		for (const [n, id] of ids.entries()) {
			const backupDir = join(home, 'Backups', 'Machines', id)
			await mkdir(backupDir, {recursive: true})
			await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'box', createdAt: 1000 + n, machine: {name: 'box', vmid: 100}}))
			await writeFile(join(backupDir, 'disk0.qcow2'), `disk-${n}`)
			await b.storeGuestBackup({kind: 'vm', id, path: backupDir})
		}
		await b.procedures['backups.configure'].run({localKeep: 1})
		await until(async () => {
			const left = []
			for (const id of ids) if (await stat(join(home, 'Backups', 'Machines', id)).catch(() => null)) left.push(id)
			return left.length === 1
		})
		assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-20261220-3')).then(() => true, () => false), true)
		assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-20261220-1')).then(() => true, () => false), false)
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'guest/machines/100-box-20261220-1/machine.json')).then(() => true, () => false), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('raising the local keep count fetches missing guest copies in the background', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-keep-up-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localKeep: 1,
		})
		const ids = ['100-box-20261220-1', '100-box-20261220-2']
		for (const [n, id] of ids.entries()) {
			const backupDir = join(home, 'Backups', 'Machines', id)
			await mkdir(backupDir, {recursive: true})
			await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId: 'box', createdAt: 1000 + n, machine: {name: 'box', vmid: 100}}))
			await writeFile(join(backupDir, 'disk0.qcow2'), `disk-${n}`)
			await b.storeGuestBackup({kind: 'vm', id, path: backupDir})
		}
		await rm(join(home, 'Backups', 'Machines', '100-box-20261220-1'), {recursive: true, force: true})
		await b.procedures['backups.configure'].run({localKeep: 2})
		await until(async () => !!(await stat(join(home, 'Backups', 'Machines', '100-box-20261220-1', 'disk0.qcow2')).catch(() => null)))
		assert.equal(await readFile(join(home, 'Backups', 'Machines', '100-box-20261220-1', 'disk0.qcow2'), 'utf8'), 'disk-0')
		assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-20261220-2')).then(() => true, () => false), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('lowering the local keep count removes extra container copies in the background', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-guest-ct-keep-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			localKeep: 3,
		})
		const files = ['web--20261220T010000Z.tar.gz', 'web--20261220T020000Z.tar.gz', 'web--20261220T030000Z.tar.gz']
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		for (const file of files) {
			const path = join(dataDir, 'container-backups', file)
			await writeFile(path, file)
			await writeFile(`${path}.sha256`, `${createHash('sha256').update(file).digest('hex')}\n`)
			await b.storeGuestBackup({kind: 'container', id: file, path})
		}
		await b.procedures['backups.configure'].run({localKeep: 1})
		await until(async () => {
			const left = []
			for (const file of files) if (await stat(join(dataDir, 'container-backups', file)).catch(() => null)) left.push(file)
			return left.length === 1
		})
		assert.equal(await stat(join(dataDir, 'container-backups', 'web--20261220T030000Z.tar.gz')).then(() => true, () => false), true)
		assert.equal(await stat(join(dataDir, 'container-backups', 'web--20261220T010000Z.tar.gz')).then(() => true, () => false), false)
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'guest/containers/web--20261220T010000Z.tar.gz')).then(() => true, () => false), true)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})
