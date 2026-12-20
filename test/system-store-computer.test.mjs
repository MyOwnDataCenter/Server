import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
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

async function withBackups(agents, fn, {onCall} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-computer-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const restic = fakeRestic()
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
		run: restic,
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await fn(b, {home})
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
	} finally {
		connector.close?.()
		await rm(root, {recursive: true, force: true})
	}
})
