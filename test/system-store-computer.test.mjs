import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'
import {createConnector} from '../omarchyd/connector.mjs'

const fakeFiles = (home) => ({
	async resolve(v) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		return {real: join(home, v.slice('/Home'.length)), top: 'Home'}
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
			return {stdout: 'restic-config', stderr: ''}
		}
		return {stdout: '', stderr: ''}
	}
}

function swarmOf(agents, {onCall} = {}) {
	return {
		async agents() {
			return agents
		},
		async call(id, action, args) {
			if (onCall) return onCall(id, action, args)
			return {}
		},
		progress() {
			return null
		},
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

async function withBackups(agents, fn, {onCall, nas = false, configure = {keepOnServer: true}, transfers = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-computer-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const restic = fakeRestic()
	const fakeNas = nas ? makeFakeNas(nasRoot) : null
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		swarm: swarmOf(agents, {onCall}),
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		transfers,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? fakeNas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run(nas ? {
			...configure,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		} : configure)
		await fn(b, {home, nasRoot})
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
}

const laptop = {id: 'pc1', name: 'Laptop', online: true, allowed: true, on: true, os: 'linux'}
const desk = {id: 'pc2', name: 'Desk', online: true, allowed: true, on: true, os: 'linux'}
const windows = {id: 'pc3', name: 'Windows', online: true, allowed: true, on: true, os: 'windows'}
const offline = {id: 'pc4', name: 'Attic', online: false, allowed: true, on: true, os: 'linux'}

test('a joined computer other-machine destination must be another online Linux computer', async () => {
	await withBackups([laptop, desk, windows, offline], async (b) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true})
		await assert.rejects(
			b.procedures['backups.setComputer'].run({id: 'pc1', place: 'other', dest: 'missing'}),
			/Linux computer|another computer|destination/i,
		)
		await assert.rejects(
			b.procedures['backups.setComputer'].run({id: 'pc1', place: 'other', dest: 'pc3'}),
			/Linux/i,
		)
		await assert.rejects(
			b.procedures['backups.setComputer'].run({id: 'pc1', place: 'other', dest: 'pc4'}),
			/offline|Linux computer|destination/i,
		)
		const saved = await b.procedures['backups.setComputer'].run({id: 'pc1', place: 'other', dest: 'pc2'})
		assert.equal(saved.place, 'other')
		assert.equal(saved.dest, 'pc2')
	})
})

test('an other-machine joined backup copies the encrypted store to that computer', async () => {
	const destFiles = new Map()
	await withBackups([laptop, desk], async (b, {home}) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'other', dest: 'pc2'})
		const snap = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
		await mkdir(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'snapshots'), {recursive: true})
		await writeFile(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'snapshots', snap), '{"id":"aaaaaaaa"}')
		const job = await b.runComputer('pc1', 'manual')
		await job.done
		assert.equal(destFiles.has('pc2:config'), true)
		assert.equal(destFiles.get('pc2:config').toString('utf8'), 'restic-config')
		assert.equal(destFiles.has(`pc2:snapshots/${snap}`), true)
		assert.equal(await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null), null)
	}, {
		onCall: async (id, action, args) => {
			if (action === 'backup-run') return {added: 12, files: 1}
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
			return {}
		},
	})
})

test('a later other-machine backup fetches the store back from that computer', async () => {
	const destFiles = new Map()
	let runs = 0
	let sawLocalOnSecond = false
	let homeDir = ''
	await withBackups([laptop, desk], async (b, {home}) => {
		homeDir = home
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'other', dest: 'pc2'})
		const snap = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
		await mkdir(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'snapshots'), {recursive: true})
		await writeFile(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'snapshots', snap), '{"id":"aaaaaaaa"}')
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null), null)
		await (await b.runComputer('pc1', 'manual')).done
		assert.equal(runs, 2)
		assert.equal(sawLocalOnSecond, true)
		assert.equal(destFiles.has(`pc2:snapshots/${snap}`), true)
	}, {
		onCall: async (id, action, args) => {
			if (action === 'backup-run') {
				runs += 1
				if (runs === 2) {
					sawLocalOnSecond = !!(await stat(join(homeDir, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'snapshots', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).catch(() => null))
				}
				return {added: 12, files: 1}
			}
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
				const files = [...destFiles.keys()].filter((key) => key.startsWith(`${id}:`)).map((key) => key.slice(id.length + 1))
				return {files}
			}
			if (action === 'computer-store-get') {
				const buf = destFiles.get(`${id}:${args.path}`)
				if (!buf) throw new Error('missing store file')
				const offset = Number.isInteger(args.offset) ? args.offset : 0
				const length = Number.isInteger(args.length) ? args.length : buf.length
				return {data: buf.subarray(offset, offset + length).toString('base64'), bytes: Math.min(length, Math.max(0, buf.length - offset)), size: buf.length}
			}
			return {}
		},
	})
})

test('an other-machine store copy sends a large file in chunks', async () => {
	const puts = []
	const destFiles = new Map()
	await withBackups([laptop, desk], async (b, {home}) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'other', dest: 'pc2'})
		const pack = Buffer.alloc(300 * 1024, 7)
		await mkdir(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'data', 'aa'), {recursive: true})
		await writeFile(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'data', 'aa', 'pack'), pack)
		const job = await b.runComputer('pc1', 'manual')
		await job.done
		assert.equal(puts.filter((p) => p.path === 'data/aa/pack').length > 1, true)
		assert.deepEqual(destFiles.get('pc2:data/aa/pack'), pack)
	}, {
		onCall: async (id, action, args) => {
			if (action === 'backup-run') return {added: 12, files: 1}
			if (action === 'computer-store-put') {
				puts.push({path: args.path, offset: args.offset ?? 0})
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
			return {}
		},
	})
})

test('a joined System Store backup keeps the incremental store on this server after the NAS has it', async () => {
	await withBackups([laptop], async (b, {home, nasRoot}) => {
		await b.procedures['backups.configure'].run({joinedKeepLocal: false})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		const job = await b.runComputer('pc1', 'manual')
		await job.done
		const remote = await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!remote, true)
		const local = await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!local, true)
	}, {
		nas: true,
		configure: {keepOnServer: true, joinedKeepLocal: false},
		onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {}),
	})
})

test('a later joined backup still uses the incremental store kept on this server', async () => {
	await withBackups([laptop], async (b, {home, nasRoot}) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc1', 'manual')).done
		await (await b.runComputer('pc1', 'manual')).done
		const remote = await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!remote, true)
		const local = await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!local, true)
		const computers = await b.procedures['backups.computers'].run()
		assert.equal(computers.find((c) => c.id === 'pc1')?.last?.ok, true)
	}, {
		nas: true,
		configure: {keepOnServer: true, joinedKeepLocal: false},
		onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {}),
	})
})

test('a later NAS mirror keeps a joined store that is still on this server', async () => {
	await withBackups([laptop, desk], async (b, {home, nasRoot}) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc1', 'manual')).done
		const local = await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!local, true)
		await b.procedures['backups.setComputer'].run({id: 'pc2', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc2', 'manual')).done
		const remote = await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(!!remote, true)
	}, {
		nas: true,
		configure: {keepOnServer: true, joinedKeepLocal: false},
		onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {}),
	})
})

test('deleting a joined backup removes the store kept on this server', async () => {
	const agents = [{...laptop}, {...desk}]
	await withBackups(agents, async (b, {home, nasRoot}) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc1', 'manual')).done
		const local = join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')
		assert.equal(!!(await stat(local).catch(() => null)), true)
		agents.splice(0, agents.length, {...desk})
		const listed = await b.procedures['backups.computers'].run()
		assert.equal(listed.find((c) => c.id === 'pc1')?.removed, true)
		await b.procedures['backups.setComputer'].run({id: 'pc1', remove: true})
		assert.equal(await stat(local).catch(() => null), null)
		const remoteNow = await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(remoteNow, null)
		await b.procedures['backups.setComputer'].run({id: 'pc2', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc2', 'manual')).done
		const remote = await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)
		assert.equal(remote, null)
	}, {
		nas: true,
		configure: {keepOnServer: true, joinedKeepLocal: false},
		onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {}),
	})
})

test('an offline NAS keeps a joined delete placeholder until the store can be removed', async () => {
	const agents = [{...laptop}, {...desk}]
	const root = await mkdtemp(join(os.tmpdir(), 'sys-computer-del-off-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let nasOnline = true
	const fakeNas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		swarm: swarmOf(agents, {onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {})}),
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
				return fakeNas(args, opts)
			}
			return restic(cmd, args, opts)
		},
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		await (await b.runComputer('pc1', 'manual')).done
		agents.splice(0, agents.length, {...desk})
		nasOnline = false
		await b.procedures['backups.setComputer'].run({id: 'pc1', remove: true})
		assert.equal(await stat(join(home, 'Backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null), null)
		assert.equal(!!(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null)), true)
		const placeholder = JSON.parse(await readFile(join(dataDir, 'backups', 'computer-deletes.json'), 'utf8'))
		assert.equal(placeholder.includes('pc1'), true)
		nasOnline = true
		await b.procedures['backups.computers'].run()
		assert.equal(await stat(join(nasRoot, 'backups', 'Omarchy Server', 'computers', 'pc1', 'config')).catch(() => null), null)
		const after = JSON.parse(await readFile(join(dataDir, 'backups', 'computer-deletes.json'), 'utf8').catch(() => '[]'))
		assert.equal(after.includes('pc1'), false)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a joined System Store backup is a Files transfer', async () => {
	const jobs = []
	await withBackups([laptop], async (b) => {
		await b.procedures['backups.setComputer'].run({id: 'pc1', folders: ['Documents'], enabled: true, place: 'system'})
		const job = await b.runComputer('pc1', 'manual')
		await job.done
		assert.equal(jobs.some((row) => row.kind === 'backup' && row.scope === 'files' && String(row.name).includes('Laptop')), true)
		assert.equal(jobs.every((row) => row.state === 'done'), true)
	}, {
		nas: true,
		configure: {keepOnServer: true},
		onCall: async (_id, action) => (action === 'backup-run' ? {added: 12, files: 1} : {}),
		transfers: {
			async begin(input) {
				const row = {id: `j${jobs.length + 1}`, ...input}
				jobs.push(row)
				return row
			},
			async progress() {},
			async finish(input) {
				const row = jobs.find((item) => item.id === input.id)
				if (row) row.state = input.ok === false ? 'failed' : 'done'
			},
		},
	})
})

test('backup agents include the computer OS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-computer-os-'))
	const dataDir = join(root, 'data')
	await mkdir(dataDir, {recursive: true})
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
		agents: [{
			id: 'aabbccddeeff',
			name: 'Windows',
			keyHash: 'ab',
			allowed: {backup: true},
			on: {backup: true},
			enrolledAt: 1,
			lastSeen: 1,
			info: {os: 'Windows 11', osId: 'windows', hostname: 'win'},
		}],
	}))
	const connector = createConnector({dataDir, tlsDir: dataDir})
	try {
		const [row] = await connector.backup.agents()
		assert.equal(row.osId, 'windows')
		assert.match(String(row.os ?? row.info?.os ?? ''), /Windows/i)
		await assert.rejects(
			connector.backup.call('aabbccddeeff', 'computer-store-put', {source: 'pc1', path: 'config', data: ''}),
			/offline right now/,
		)
		await assert.rejects(
			connector.backup.call('aabbccddeeff', 'computer-store-list', {source: 'pc1'}),
			/offline right now/,
		)
		await assert.rejects(
			connector.backup.call('aabbccddeeff', 'computer-store-get', {source: 'pc1', path: 'config'}),
			/offline right now/,
		)
	} finally {
		connector.close?.()
		await rm(root, {recursive: true, force: true})
	}
})
