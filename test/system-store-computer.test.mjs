import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'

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

function swarmOf(agents) {
	return {
		async agents() {
			return agents
		},
		async call() {
			return {}
		},
		progress() {
			return null
		},
	}
}

async function withBackups(agents, fn) {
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
		swarm: swarmOf(agents),
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: restic,
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await fn(b)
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
