import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createResourceService} from '../omarchyd/resource/service.mjs'

test('restart keeps an unresolved scratch job so scratch cannot be cleared', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-recover-'))
	const dataDir = join(root, 'data')
	const scratch = join(root, 'scratch')
	await mkdir(dataDir, {recursive: true})
	await mkdir(scratch, {recursive: true})
	await writeFile(join(dataDir, 'resource-scratch.json'), JSON.stringify({kind: 'server', path: scratch}))
	await writeFile(join(dataDir, 'resource-ledger.json'), JSON.stringify({
		promises: [{jobId: 'job-hold', machineId: 'scratch', resource: 'disk', amount: 1}],
		jobs: [{
			id: 'job-hold',
			state: 'running',
			proposal: {operation: 'scratch.write', machineId: 'scratch', claims: [{resource: 'disk', amount: 1}], releases: []},
			steps: [{operation: 'scratch.write', machineId: 'scratch', claims: [{resource: 'disk', amount: 1}], releases: []}],
		}],
	}))
	try {
		const resource = await createResourceService({dataDir, home: root})
		assert.equal(resource.ledger.job('job-hold').state, 'unresolved')
		let refused = false
		try {
			await resource.procedures['resource.scratch.clear'].run()
		} catch (error) {
			refused = error.code === 'PRECONDITION_FAILED'
		}
		assert.equal(refused, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
