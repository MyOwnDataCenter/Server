import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

function machine(id, name) {
	return {
		id,
		name,
		osId: 'debian',
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 10,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		vmid: id === 'aaaaaaaa' ? 100 : 101,
		options: {},
		tasks: [],
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10}]},
	}
}

function delayedGate() {
	let release
	const held = new Promise((resolve) => {
		release = resolve
	})
	let entered
	const started = new Promise((resolve) => {
		entered = resolve
	})
	let waits = 0
	const pause = async () => {
		waits += 1
		if (waits > 1) return
		entered()
		await held
	}
	return {
		started,
		release: () => release(),
		gate: {
			preview: async () => {
				await pause()
				return {verdict: 'approve', reasons: []}
			},
			hold: async () => {
				await pause()
				return 'job-wait'
			},
			finish: async () => {},
			usesScratch: () => false,
		},
	}
}

test('a queued resize does not shrink a disk that grew while it waited', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'resize-queue-'))
	const dataDir = join(root, 'data')
	const disk = join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One')]}))
	await writeFile(disk, 'disk')
	let virtualGb = 10
	const resized = []
	const wait = delayedGate()
	const machines = createMachines({
		dataDir,
		kvmDevice: join(root, 'kvm'),
		resourceGate: wait.gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({'virtual-size': virtualGb * 1024 ** 3, 'actual-size': 1024})
			if (cmd === 'qemu-img' && args[0] === 'resize') resized.push(args.at(-1))
			if (cmd === 'virsh') return '10\n'
			return ''
		},
	})
	try {
		await machines.ready
		const pending = machines.procedures['machines.resizeDisk'].run({id: 'aaaaaaaa', diskId: 'disk0', sizeGb: 15})
		await wait.started
		virtualGb = 20
		wait.release()
		await assert.rejects(pending, /only grow/)
		assert.deepEqual(resized, [])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a queued backup uses the power state after the wait', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'backup-queue-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'Home')
	await mkdir(home, {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One')]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'disk')
	let state = 'shut off'
	const virsh = []
	const wait = delayedGate()
	const machines = createMachines({
		dataDir,
		kvmDevice: join(root, 'kvm'),
		files: {resolve: async () => ({real: home})},
		resourceGate: wait.gate,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({'virtual-size': 10 * 1024 ** 3, 'actual-size': 1024 ** 3})
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(String(args.at(-1)), 'backup')
			if (cmd === 'virsh') {
				virsh.push(args[0] === '-c' ? args[2] : args[0])
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-aaaaaaaa   ${state}\n`
				return ''
			}
			return ''
		},
	})
	try {
		await machines.ready
		const pending = machines.procedures['machines.backup'].run({id: 'aaaaaaaa'})
		await wait.started
		state = 'running'
		wait.release()
		await pending
		const end = Date.now() + 2000
		while (Date.now() < end && !virsh.includes('backup-begin') && !virsh.includes('convert')) {
			await new Promise((resolve) => setTimeout(resolve, 20))
		}
		assert.equal(virsh.includes('backup-begin'), true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('two exchanges cannot copy the same machines at once', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'exchange-busy-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One'), machine('bbbbbbbb', 'Two')]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'first')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'second')
	const wait = delayedGate()
	const machines = createMachines({
		dataDir,
		kvmDevice: join(root, 'kvm'),
		resourceGate: wait.gate,
		run: async (cmd) => (cmd === 'virsh' ? ' Id   Name   State\n------------------\n' : ''),
	})
	try {
		await machines.ready
		const first = machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		await wait.started
		await assert.rejects(machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'}), /busy/)
		wait.release()
		await first
	} finally {
		wait.release()
		await rm(root, {recursive: true, force: true})
	}
})

async function createHarness({resolve, free, usesScratch}) {
	const root = await mkdtemp(join(os.tmpdir(), 'create-place-'))
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	const image = Buffer.from('create-image')
	const sum = createHash('sha256').update(image).digest('hex')
	await mkdir(dataDir, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(catalog, JSON.stringify({
		version: 1,
		images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: sum, sizeMb: 4000, adminGroup: 'sudo'}],
	}))
	const fixture = http.createServer((req, res) => {
		if (req.url === '/test.qcow2') return res.writeHead(200, {'content-length': image.length}).end(image)
		res.writeHead(404).end()
	})
	await new Promise((resolveListen) => fixture.listen(0, '127.0.0.1', resolveListen))
	const url = `http://127.0.0.1:${fixture.address().port}`
	let finished = 0
	const machines = createMachines({
		dataDir,
		catalogUrl: `file://${catalog}`,
		fetchImpl: (input) => fetch(String(input).replace('https://example.test', url)),
		catalogTtlMs: 0,
		kvmDevice: join(root, 'kvm'),
		diskPlaces: {
			resolve: async () => {
				if (resolve) return resolve()
				return {id: 'pool', name: 'Pool', root: join(root, 'pool'), free}
			},
			list: async () => [],
		},
		resourceScratch: () => ({kind: 'server', path: join(root, 'scratch')}),
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: []}),
			hold: async () => 'job-create',
			finish: async () => {
				finished += 1
			},
			usesScratch: () => usesScratch,
		},
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'convert') await writeFile(String(args.at(-1)), 'converted')
			if (cmd === 'virsh' || cmd === 'qemu-img') return 'ok\n'
			return ''
		},
	})
	return {root, fixture, machines, finished: () => finished}
}

test('a create releases its resource job when the drive lookup fails', async () => {
	const env = await createHarness({
		usesScratch: false,
		resolve: async () => {
			throw new Error('drive lookup failed')
		},
	})
	try {
		await env.machines.ready
		await assert.rejects(env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false, placeId: 'pool'}), /drive lookup failed/)
		assert.equal(env.finished() > 0, true)
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})

test('an approved scratch create checks the drive for the final disk', async () => {
	const env = await createHarness({usesScratch: true, free: 11 * 1024 ** 3})
	try {
		await env.machines.ready
		await mkdir(join(env.root, 'pool'), {recursive: true})
		await mkdir(join(env.root, 'scratch'), {recursive: true})
		const result = await env.machines.procedures['machines.create'].run({name: 'Box', osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, username: 'chris', password: 'hunter2', connector: false, placeId: 'pool'})
		assert.equal(typeof result.id, 'string')
	} finally {
		env.fixture.close()
		await rm(env.root, {recursive: true, force: true})
	}
})
