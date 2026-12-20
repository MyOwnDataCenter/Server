import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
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
		const sub = args[0]
		if (sub === 'version') return {stdout: 'restic 0.18.1 compiled with go1.25.1 on linux/amd64\n', stderr: ''}
		const repo = opts.env?.RESTIC_REPOSITORY
		if (sub === 'init') {
			await mkdir(join(repo, 'keys'), {recursive: true})
			await mkdir(join(repo, 'data', 'aa'), {recursive: true})
			await mkdir(join(repo, 'index'), {recursive: true})
			await mkdir(join(repo, 'snapshots'), {recursive: true})
			await writeFile(join(repo, 'config'), randomBytes(32).toString('hex'))
			await writeFile(join(repo, 'keys', randomBytes(8).toString('hex')), 'key-data')
			return {stdout: '', stderr: ''}
		}
		if (sub === 'cat' && args[1] === 'config') {
			const buf = await readFile(join(repo, 'config')).catch(() => null)
			if (!buf) throw Object.assign(new Error('restic: config missing'), {code: 1, stdout: '', stderr: 'config missing'})
			return {stdout: buf.toString('utf8'), stderr: ''}
		}
		if (sub === 'snapshots') {
			const dir = join(repo, 'snapshots')
			const names = await readdir(dir).catch(() => [])
			const out = []
			for (const n of names) out.push(JSON.parse(await readFile(join(dir, n), 'utf8')))
			return {stdout: JSON.stringify(out), stderr: ''}
		}
		return {stdout: '', stderr: ''}
	}
}

async function withBackups(fn) {
	const root = await mkdtemp(join(os.tmpdir(), 'sys-store-'))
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
		await fn(b)
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
}

test('Keep on this server can set up backups with no remote storage', async () => {
	await withBackups(async (b) => {
		const set = await b.procedures['backups.configure'].run({keepOnServer: true})
		assert.equal(set.configured, true)
		assert.equal(set.keepOnServer, true)
		assert.equal(set.localRetention, false)
		assert.equal(set.localKeep, 2)
		assert.equal(set.joinedKeepLocal, true)
		const st = await b.procedures['backups.status'].run()
		assert.equal(st.configured, true)
		assert.equal(st.keepOnServer, true)
		assert.equal(st.localKeep, 2)
	})
})

test('setup still needs a destination when Keep on this server is off', async () => {
	await withBackups(async (b) => {
		await assert.rejects(b.procedures['backups.configure'].run({keepOnServer: false}), /NAS|Google Drive|S3|this server/i)
		const st = await b.procedures['backups.status'].run()
		assert.equal(st.configured, false)
		assert.equal(st.keepOnServer, false)
	})
})

test('Keep on this server can stay on together with a later settings change', async () => {
	await withBackups(async (b) => {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		const next = await b.procedures['backups.configure'].run({
			keepOnServer: true,
			localRetention: true,
			localKeep: 4,
			joinedKeepLocal: false,
		})
		assert.equal(next.keepOnServer, true)
		assert.equal(next.localRetention, true)
		assert.equal(next.localKeep, 4)
		assert.equal(next.joinedKeepLocal, false)
	})
})

test('the Backups screen offers Keep on this server with the remote destinations', async () => {
	const src = await readFile(new URL('../web/src/backups.tsx', import.meta.url), 'utf8')
	assert.match(src, /Keep on this server/)
	assert.match(src, /keepOnServer/)
	assert.match(src, /localRetention/)
	assert.match(src, /localKeep/)
	assert.match(src, /joinedKeepLocal/)
})

test('the local keep count is clamped to a usable range', async () => {
	await withBackups(async (b) => {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		const low = await b.procedures['backups.configure'].run({localKeep: 0})
		assert.equal(low.localKeep, 2)
		const high = await b.procedures['backups.configure'].run({localKeep: 99})
		assert.equal(high.localKeep, 2)
		const ok = await b.procedures['backups.configure'].run({localKeep: 5})
		assert.equal(ok.localKeep, 5)
	})
})
