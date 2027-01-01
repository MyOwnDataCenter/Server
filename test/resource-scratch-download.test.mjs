import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

async function boot({scratchNeeded}) {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-dl-'))
	const dataDir = join(root, 'data')
	const scratch = join(root, 'scratch')
	const catalog = join(root, 'catalog.json')
	const image = Buffer.from('scratch-image')
	const sum = createHash('sha256').update(image).digest('hex')
	await mkdir(dataDir, {recursive: true})
	await mkdir(scratch, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({
		version: 1,
		images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sum, sizeMb: 1, adminGroup: 'sudo'}],
	}))
	const fixture = http.createServer((req, res) => {
		if (req.url === '/test.qcow2') return res.writeHead(200, {'content-length': image.length}).end(image)
		res.writeHead(404).end()
	})
	await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve))
	const url = `http://127.0.0.1:${fixture.address().port}`
	const converts = []
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: (input) => fetch(String(input).replace('https://example.test', url)),
		run: async (cmd, args, opts) => {
			if (cmd === 'openssl') return execFileSync('openssl', args, {input: opts?.input}).toString()
			if (cmd === 'qemu-img' && args?.[0] === 'convert') converts.push(String(args.at(-1)))
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		catalogTtlMs: 0,
		resourceScratch: () => ({kind: 'server', path: scratch}),
		resourceGate: scratchNeeded ? {
			preview: async () => ({verdict: 'approve', reasons: []}),
			hold: async () => 'job-scratch',
			finish: async () => {},
			usesScratch: () => true,
		} : {
			preview: async () => ({verdict: 'approve', reasons: []}),
			hold: async () => 'job-plain',
			finish: async () => {},
			usesScratch: () => false,
		},
	})
	return {root, dataDir, scratch, fixture, converts, machines}
}

test('a saved scratch place stays unused when the create does not need it', async () => {
	const env = await boot({scratchNeeded: false})
	try {
		await env.machines.ready
		await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false})
		const end = Date.now() + 4000
		while (Date.now() < end && !env.converts.length) await new Promise((resolve) => setTimeout(resolve, 40))
		assert.equal(env.converts.length > 0, true)
		assert.equal((await readdir(env.scratch)).some((name) => name.startsWith('testos-amd64')), false)
		assert.equal(env.converts.some((path) => path.startsWith(env.scratch)), false)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})

test('an uncached image download lands in scratch only when the create needs it', async () => {
	const env = await boot({scratchNeeded: true})
	try {
		await env.machines.ready
		await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false})
		const end = Date.now() + 4000
		let names = []
		while (Date.now() < end) {
			names = await readdir(env.scratch)
			if (names.some((name) => name.startsWith('testos-amd64'))) break
			await new Promise((resolve) => setTimeout(resolve, 40))
		}
		assert.equal(names.some((name) => name.startsWith('testos-amd64')), true)
		const convertEnd = Date.now() + 4000
		while (Date.now() < convertEnd && !env.converts.length) await new Promise((resolve) => setTimeout(resolve, 40))
		assert.equal(env.converts.some((path) => path.startsWith(env.scratch)), true)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})
