import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'

import {readFileSync} from 'node:fs'

import {writeAtomic} from '../omarchyd/atomic.mjs'
import {openAccounts} from '../omarchyd/accounts.mjs'
import {createMachineTabs, TAB_IDS} from '../omarchyd/machineTabs.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {ALLOWED} from '../server/app.mjs'
import {FEATURE_ORDER} from '../web/src/machines/page/features.ts'

const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})

async function tabsFile() {
	const dir = await mkdtemp(join(os.tmpdir(), 'machine-tabs-'))
	tempDirs.push(dir)
	const file = join(dir, 'machine-tabs.json')
	const tabs = createMachineTabs({file})
	await tabs.load()
	return {file, tabs}
}

test('the system tab list is the same order the machine page starts from', () => {
	assert.deepEqual(TAB_IDS, [...FEATURE_ORDER])
	assert.equal(ALLOWED['system.machineTabs'], 'query')
	assert.equal(ALLOWED['system.setMachineTabs'], 'mutation')
})

test('a saved tab order belongs to the system, and the default is stored as nothing', async () => {
	const {file, tabs} = await tabsFile()
	assert.equal(tabs.snapshot().order, null)
	assert.equal(tabs.snapshot().damaged, false)
	const flipped = [...TAB_IDS].reverse()
	await tabs.set(flipped)
	assert.deepEqual(tabs.snapshot().order, flipped)
	const again = createMachineTabs({file})
	await again.load()
	assert.deepEqual(again.snapshot().order, flipped)
	await tabs.set([...TAB_IDS])
	assert.equal(tabs.snapshot().order, null)
	assert.equal(JSON.parse(await readFile(file, 'utf8')).order, null)
	await assert.rejects(tabs.set(['summary']), /each machine tab/)
	assert.equal(tabs.snapshot().order, null)
	const older = [...TAB_IDS].reverse().filter((id) => id !== 'summary')
	await writeFile(file, `${JSON.stringify({order: older})}\n`)
	const upgraded = createMachineTabs({file})
	await upgraded.load()
	assert.deepEqual(upgraded.snapshot().order, ['summary', ...older])
	assert.equal(upgraded.snapshot().damaged, false)
	await writeFile(file, `${JSON.stringify({order: [...TAB_IDS.slice(0, -1), 'nope']})}\n`)
	const broken = createMachineTabs({file})
	await broken.load()
	assert.equal(broken.snapshot().damaged, true)
	assert.equal(broken.snapshot().order, null)
})

test('a failed save leaves a newer order in place', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'machine-tabs-race-'))
	tempDirs.push(dir)
	const file = join(dir, 'machine-tabs.json')
	let first = true
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const tabs = createMachineTabs({
		file,
		write: async (body) => {
			if (first) {
				first = false
				await gate
				throw new Error('disk')
			}
			await writeAtomic(file, body)
		},
	})
	await tabs.load()
	const older = [...TAB_IDS].reverse()
	const newer = [...TAB_IDS.slice(1), TAB_IDS[0]]
	const failed = tabs.set(older)
	await new Promise((resolve) => setImmediate(resolve))
	const saved = tabs.set(newer)
	release()
	await assert.rejects(failed, /disk/)
	await saved
	assert.deepEqual(tabs.snapshot().order, newer)
	assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).order, newer)
})

test('a move keeps the order just chosen until the saved list catches up', () => {
	const src = readFileSync(new URL('../web/src/machines/page/MachineTabOrder.tsx', import.meta.url), 'utf8')
	assert.match(src, /const order = draft \?\? serverOrder/)
	assert.match(src, /setDraft\(next\)/)
	assert.match(src, /\.catch\(\(\) => setDraft\(null\)\)/)
})

test('a member can read the tab order, and only the owner can change it', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'machine-tabs-auth-'))
	tempDirs.push(root)
	const home = join(root, 'home')
	const data = join(root, 'data')
	await mkdir(join(home, 'Documents'), {recursive: true})
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	const d = await startOmarchyd({port: 0, dataDir: data, home, updaterOptions: {autoCheck: false, installerCheck: true}})
	const call = async (kind, path, input, headers) => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...headers}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		return {status: r.status, body: await r.json()}
	}
	const login = async (userId) => {
		const r = await call('mutation', 'user.loginNative', {userId, password: 'correct horse', client: {id: 't'}})
		assert.equal(r.status, 200)
		return {authorization: `Bearer ${r.body.result.data.accessToken}`}
	}
	try {
		const member = await login('member')
		const owner = await login('owner')
		const flipped = [...TAB_IDS].reverse()
		const refused = await call('mutation', 'system.setMachineTabs', {order: flipped}, member)
		assert.equal(refused.status, 403)
		const seen = await call('query', 'system.machineTabs', undefined, member)
		assert.equal(seen.status, 200)
		assert.equal(seen.body.result.data.order, null)
		const saved = await call('mutation', 'system.setMachineTabs', {order: flipped}, owner)
		assert.equal(saved.status, 200)
		assert.deepEqual(saved.body.result.data.order, flipped)
		const followed = await call('query', 'system.machineTabs', undefined, member)
		assert.deepEqual(followed.body.result.data.order, flipped)
	} finally {
		await d.close()
	}
})
