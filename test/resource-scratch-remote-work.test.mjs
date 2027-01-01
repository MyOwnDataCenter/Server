import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

async function boot({place, mountScratchNas, connector}) {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-remote-'))
	const dataDir = join(root, 'data')
	const mounted = join(root, 'nas-mount')
	const catalog = join(root, 'catalog.json')
	const image = Buffer.from('remote-scratch-image')
	const sum = createHash('sha256').update(image).digest('hex')
	await mkdir(dataDir, {recursive: true})
	await mkdir(mounted, {recursive: true})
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
			if (cmd === 'qemu-img' && args?.[0] === 'convert') {
				converts.push(String(args.at(-1) ?? ''))
				await writeFile(String(args.at(-1)), 'converted')
			}
			return ''
		},
		kvmDevice: join(root, 'kvm'),
		catalogTtlMs: 0,
		resourceScratch: () => place,
		resourceScratchSecret: () => 'scratch-secret',
		mountScratchNas: mountScratchNas ?? (async () => mounted),
		connector,
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: []}),
			hold: async () => 'job-scratch',
			finish: async () => {},
			usesScratch: () => true,
		},
	})
	return {root, dataDir, mounted, fixture, converts, machines, image}
}

async function waitFor(check, ms = 4000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (await check()) return
		await new Promise((resolve) => setTimeout(resolve, 40))
	}
}

test('a NAS scratch create writes the download on the NAS, not under the server data directory', async () => {
	const env = await boot({
		place: {kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner'},
	})
	try {
		await env.machines.ready
		await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false})
		await waitFor(async () => env.converts.length > 0)
		const localScratch = await readdir(join(env.dataDir, 'scratch-work')).catch(() => [])
		assert.equal(env.converts.some((path) => path.startsWith(env.mounted)), true)
		assert.equal(env.converts.some((path) => path.startsWith(env.dataDir)), false)
		assert.equal(localScratch.length, 0)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})

test('a joined scratch create writes the download on the joined computer, not under the server data directory', async () => {
	const stored = new Map()
	const writes = []
	const connector = {
		call: async (_id, verb, args) => {
			if (verb === 'scratch-write') {
				writes.push(args.name)
				const prev = stored.get(args.name) ?? Buffer.alloc(0)
				const chunk = Buffer.from(String(args.data ?? ''), 'base64')
				const next = Buffer.alloc(Math.max(prev.length, Number(args.offset) + chunk.length))
				prev.copy(next)
				chunk.copy(next, Number(args.offset) || 0)
				stored.set(args.name, next)
				return {ok: true}
			}
			if (verb === 'scratch-read') {
				const data = stored.get(args.name) ?? Buffer.alloc(0)
				const offset = Number(args.offset) || 0
				const slice = data.subarray(offset, offset + (Number(args.length) || 0))
				return {data: slice.toString('base64'), bytes: slice.length}
			}
			if (verb === 'scratch-stat') {
				const data = stored.get(args.name)
				return data ? {size: data.length} : {size: 0}
			}
			if (verb === 'scratch-convert') {
				stored.set(args.dest, Buffer.from('converted'))
				return {ok: true}
			}
			if (verb === 'scratch-delete') {
				stored.delete(args.name)
				return {ok: true}
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const env = await boot({
		place: {kind: 'joined', computerId: 'box1', path: '/var/scratch'},
		connector,
	})
	try {
		await env.machines.ready
		await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false})
		await waitFor(async () => writes.some((name) => name.startsWith('testos-amd64')))
		const localScratch = await readdir(join(env.dataDir, 'scratch-work')).catch(() => [])
		assert.equal(writes.some((name) => name.startsWith('testos-amd64')), true)
		assert.equal(localScratch.length, 0)
		assert.equal(env.converts.some((path) => path.startsWith(env.dataDir)), false)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})

test('a failed joined scratch create keeps the scratch download', async () => {
	const writes = []
	const deletes = []
	const connector = {
		call: async (_id, verb, args) => {
			if (verb === 'scratch-write') {
				writes.push(args.name)
				return {ok: true}
			}
			if (verb === 'scratch-convert') throw new Error('convert failed')
			if (verb === 'scratch-delete') {
				deletes.push(args.name)
				return {ok: true}
			}
			if (verb === 'scratch-stat') return {size: 1}
			if (verb === 'scratch-read') return {data: '', bytes: 0}
			throw new Error(`unexpected ${verb}`)
		},
	}
	const env = await boot({
		place: {kind: 'joined', computerId: 'box1', path: '/var/scratch'},
		connector,
	})
	try {
		await env.machines.ready
		await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false})
		await waitFor(async () => writes.some((name) => name.startsWith('testos-amd64')))
		await new Promise((resolve) => setTimeout(resolve, 200))
		assert.equal(writes.some((name) => name.startsWith('testos-amd64')), true)
		assert.equal(deletes.length, 0)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})

