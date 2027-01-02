import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

describe('resource procedures', () => {
	let root, data, d, auth
	before(async () => {
		root = await mkdtemp(join(os.tmpdir(), 'resource-proc-'))
		data = join(root, 'data')
		await mkdir(join(root, 'home'), {recursive: true})
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({port: 0, dataDir: data, home: join(root, 'home')})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	})
	after(async () => {
		await d?.close()
		await rm(root, {recursive: true, force: true})
	})
	const call = async (path, input, kind = 'query') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		return r.json()
	}

	test('owner can read facts and buffers, and a what-if writes nothing', async () => {
		const facts = await call('resource.facts')
		assert.equal(facts.result.data.machines.server.state, 'current')
		const buffers = await call('resource.buffers.get')
		assert.deepEqual(buffers.result.data, {})
		const verdict = await call('resource.evaluate', {operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 1}], releases: []})
		assert.equal(verdict.result.data.verdict, 'approve')
		const again = await call('resource.facts')
		assert.equal(again.result.data.machines.server.state, 'current')
	})

	test('saving a zero buffer is refused', async () => {
		const saved = await call('resource.buffers.set', {disk: {percent: 0}}, 'mutation')
		assert.match(saved.error.message, /zero/)
	})
})
