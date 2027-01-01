import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createResourceService} from '../omarchyd/resource/service.mjs'

test('a saved scratch folder scans as current, and a missing folder stays missing', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resource-scratch-facts-'))
	const data = join(root, 'data')
	const folder = join(root, 'scratch')
	await mkdir(data, {recursive: true})
	await mkdir(folder, {recursive: true})
	try {
		const resource = await createResourceService({dataDir: data, home: root, listAgents: async () => []})
		assert.equal(resource.facts.snapshot().machines.scratch, undefined)
		await resource.scratch.set({kind: 'server', path: folder})
		await resource.facts.scanAll()
		const current = resource.facts.snapshot().machines.scratch
		assert.equal(current.state, 'current')
		assert.equal(current.resources.disk.free > 0, true)
		assert.equal(current.resources.disk.capacity > 0, true)
		await resource.scratch.set({kind: 'server', path: join(root, 'missing-scratch')})
		await resource.facts.scanAll()
		assert.equal(resource.facts.snapshot().machines.scratch.state, 'missing')
		assert.equal(resource.facts.snapshot().machines.scratch.resources.disk, null)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
