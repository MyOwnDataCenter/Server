import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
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
			} else if (cmd === 'ls') {
				const rel = relative(shareRoot, cwd).split(sep).filter(Boolean).join('\\')
				await listDir(cwd, rel)
			}
		}
		return {stdout, stderr}
	}
}

function sidecarFor(bytes) {
	return `${createHash('sha256').update(bytes).digest('hex')}\n`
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

async function withNas(fn) {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-sidecar-'))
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
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		await fn({b, dataDir, nasRoot})
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
}

function nasFile(nasRoot, name) {
	return join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', name)
}

test('a container archive without a sidecar is not copied to the NAS', async () => {
	await withNas(async ({b, dataDir, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'unfinished-export')
		const stored = await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		assert.equal(stored.uploaded, false)
		assert.equal(await stat(nasFile(nasRoot, file)).then(() => true, () => false), false)
	})
})

test('reconcile does not upload a container archive until its sidecar is present', async () => {
	await withNas(async ({b, dataDir, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(join(dataDir, 'container-backups', file), 'unfinished-export')
		await b.procedures['backups.configure'].run({localKeep: 2})
		const uploaded = await until(async () => stat(nasFile(nasRoot, file)).then(() => true, () => false), 800).then(() => true, () => false)
		assert.equal(uploaded, false)
	})
})

test('a matching smaller container archive replaces a larger remote copy', async () => {
	await withNas(async ({b, dataDir, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'container-bytes-complete')
		await writeFile(`${backupFile}.sha256`, sidecarFor('container-bytes-complete'))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		assert.equal(await readFile(nasFile(nasRoot, file), 'utf8'), 'container-bytes-complete')
		await writeFile(backupFile, 'cut')
		await writeFile(`${backupFile}.sha256`, sidecarFor('cut'))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		assert.equal(await readFile(nasFile(nasRoot, file), 'utf8'), 'cut')
		assert.equal(await readFile(`${nasFile(nasRoot, file)}.sha256`, 'utf8'), sidecarFor('cut'))
	})
})

test('a container archive that does not match its sidecar does not replace the remote copy', async () => {
	await withNas(async ({b, dataDir, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, 'good')
		await writeFile(`${backupFile}.sha256`, sidecarFor('good'))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		await writeFile(backupFile, 'good-bytes-plus-extra')
		await writeFile(`${backupFile}.sha256`, sidecarFor('good'))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		assert.equal(await readFile(nasFile(nasRoot, file), 'utf8'), 'good')
		assert.equal(await readFile(`${nasFile(nasRoot, file)}.sha256`, 'utf8'), sidecarFor('good'))
	})
})

test('a remote container archive without a sidecar is not listed', async () => {
	await withNas(async ({b, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		await mkdir(dirname(nasFile(nasRoot, file)), {recursive: true})
		await writeFile(nasFile(nasRoot, file), 'unfinished-export')
		const listed = await b.listGuestBackups({kind: 'container'})
		assert.equal(listed.some((row) => row.file === file), false)
	})
})

test('local keep does not restore a container archive that does not match its sidecar', async () => {
	await withNas(async ({b, dataDir, nasRoot}) => {
		const file = 'web--20261220T120000Z.tar.gz'
		await mkdir(dirname(nasFile(nasRoot, file)), {recursive: true})
		await writeFile(nasFile(nasRoot, file), 'container-bytes')
		await writeFile(`${nasFile(nasRoot, file)}.sha256`, sidecarFor('other-bytes'))
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await b.procedures['backups.configure'].run({localRetention: true, localKeep: 2})
		const restored = await until(async () => stat(join(dataDir, 'container-backups', file)).then(() => true, () => false), 800).then(() => true, () => false)
		assert.equal(restored, false)
	})
})
