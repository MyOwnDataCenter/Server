import assert from 'node:assert/strict'
import {access, mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

test('a what-if evaluate does not write the resource ledger', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-whatif-'))
	const data = join(root, 'data')
	try {
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		const d = await startOmarchyd({port: 0, dataDir: data, home: join(root, 'home')})
		try {
			const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
			const auth = {authorization: `Bearer ${login.result.data.accessToken}`}
			const url = new URL(`${d.url}/trpc/resource.evaluate`)
			url.searchParams.set('input', JSON.stringify({operation: 'vm.create', machineId: 'server', claims: [{resource: 'disk', amount: 1}], releases: []}))
			const verdict = await (await fetch(url, {headers: auth})).json()
			assert.equal(verdict.result.data.verdict === 'approve' || verdict.result.data.verdict === 'reject' || verdict.result.data.verdict === 'queue', true)
			await assert.rejects(access(join(data, 'resource-ledger.json')), {code: 'ENOENT'})
		} finally {
			await d.close()
		}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
