import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createScratch} from '../omarchyd/resource/scratch.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

test('a saved NAS scratch place keeps the password out of the settings file', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-scratch-'))
	const file = join(root, 'resource-scratch.json')
	const secretsFile = join(root, 'resource-scratch-secret.json')
	try {
		const scratch = createScratch({file, secretsFile})
		await scratch.load()
		const saved = await scratch.set({kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner', password: 'scratch-secret'})
		assert.equal(saved.kind, 'nas')
		assert.equal(saved.host, 'nas.local')
		assert.equal(saved.share, 'scratch')
		assert.equal(saved.folder, 'work')
		assert.equal(saved.username, 'owner')
		assert.equal(saved.password, undefined)
		assert.equal((await readFile(file, 'utf8')).includes('scratch-secret'), false)
		await assert.rejects(scratch.set({kind: 's3'}), /S3|Drive|scratch/i)
		assert.deepEqual(await scratch.clear(), {kind: 'none'})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

describe('scratch procedures', () => {
	let root, data, d, owner, member
	before(async () => {
		root = await mkdtemp(join(os.tmpdir(), 'resource-scratch-rpc-'))
		data = join(root, 'data')
		await mkdir(join(root, 'home'), {recursive: true})
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
		state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
		await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
		d = await startOmarchyd({port: 0, dataDir: data, home: join(root, 'home')})
		const login = async (userId) => {
			const body = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId, password: 'correct horse', client: {id: 't'}})})).json()
			return {authorization: `Bearer ${body.result.data.accessToken}`}
		}
		owner = await login('owner')
		member = await login('member')
	})
	after(async () => {
		await d?.close()
		await rm(root, {recursive: true, force: true})
	})
	const call = async (auth, path, input, kind = 'query') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		}
		return (await fetch(url, init)).json()
	}

	test('a member cannot read or change the scratch place', async () => {
		const denied = await call(member, 'resource.scratch.get')
		assert.match(denied.error.message, /owner|scratch/i)
		const saved = await call(owner, 'resource.scratch.set', {kind: 'server', path: join(root, 'scratch')}, 'mutation')
		assert.equal(saved.result.data.kind, 'server')
		assert.equal(saved.result.data.password, undefined)
	})

	test('clearing scratch is refused while a job still holds the only copy', async () => {
		const folder = join(root, 'held-scratch')
		await mkdir(folder, {recursive: true})
		await call(owner, 'resource.buffers.set', {disk: {fixed: 1}, memory: {fixed: 1}}, 'mutation')
		const saved = await call(owner, 'resource.scratch.set', {kind: 'server', path: folder}, 'mutation')
		assert.equal(saved.result.data.kind, 'server')
		const held = await call(owner, 'resource.commit', {operation: 'scratch.write', machineId: 'scratch', claims: [{resource: 'disk', amount: 1}], releases: []}, 'mutation')
		assert.equal(held.result.data.verdict, 'approve')
		const cleared = await call(owner, 'resource.scratch.clear', {}, 'mutation')
		assert.match(String(cleared.error?.message ?? ''), /scratch|copy|job/i)
	})
})
