import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {bufferFor, createBuffers} from '../omarchyd/resource/buffers.mjs'

test('a missing buffer is 10 percent of capacity, rounded up', () => {
	assert.equal(bufferFor(null, 1000), 100)
	assert.equal(bufferFor(null, 1001), 101)
})

test('a fixed buffer, a percent buffer, and both together keep the larger amount', () => {
	assert.equal(bufferFor({fixed: 50}, 1000), 50)
	assert.equal(bufferFor({percent: 20}, 1000), 200)
	assert.equal(bufferFor({fixed: 50, percent: 20}, 1000), 200)
	assert.equal(bufferFor({fixed: 300, percent: 20}, 1000), 300)
})

test('a saved buffer of zero is refused', async () => {
	const root = await mkdtemp(join(tmpdir(), 'resource-buffers-'))
	try {
		const buffers = createBuffers({file: join(root, 'resource-buffers.json')})
		await buffers.load()
		await assert.rejects(() => buffers.set({disk: {fixed: 0}}), /zero/)
		await assert.rejects(() => buffers.set({memory: {percent: 0}}), /zero/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('saved buffers reload from the data directory', async () => {
	const root = await mkdtemp(join(tmpdir(), 'resource-buffers-'))
	const file = join(root, 'resource-buffers.json')
	try {
		const buffers = createBuffers({file})
		await buffers.load()
		await buffers.set({disk: {fixed: 4096, percent: 15}, memory: {percent: 12}})
		const again = createBuffers({file})
		await again.load()
		assert.deepEqual(again.get(), {disk: {fixed: 4096, percent: 15}, memory: {percent: 12}})
		const saved = JSON.parse(await readFile(file, 'utf8'))
		assert.equal(saved.disk.percent, 15)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
