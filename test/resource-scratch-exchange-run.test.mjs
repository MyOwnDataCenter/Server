import assert from 'node:assert/strict'
import {lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

function machine(id, name) {
	return {
		id,
		name,
		osId: 'testos-amd64',
		cores: 1,
		memoryGb: 1,
		memoryMb: 1024,
		diskSizeGb: 10,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		vmid: id === 'aaaaaaaa' ? 100 : 101,
		options: {},
		tasks: [],
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'}]},
	}
}

test('a like-kind exchange keeps scratch until the final copy is verified, then clears it', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-exchange-'))
	const dataDir = join(root, 'data')
	const scratch = join(root, 'scratch')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await mkdir(scratch, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One'), machine('bbbbbbbb', 'Two')]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'first-guest')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'second-guest')
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
		resourceScratch: () => ({kind: 'server', path: scratch}),
	})
	try {
		await machines.ready
		await machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'utf8'), 'second-guest')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'utf8'), 'first-guest')
		await assert.rejects(readFile(join(scratch, 'aaaaaaaa', 'disk.qcow2')), {code: 'ENOENT'})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an exchange refuses the same machine twice and swaps every disk', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-exchange-disks-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	const one = machine('aaaaaaaa', 'One')
	const two = machine('bbbbbbbb', 'Two')
	one.layout.disks.push({id: 'disk1', file: 'disk1.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'})
	two.layout.disks.push({id: 'disk1', file: 'disk1.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2'})
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [one, two]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'first-a')
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk1.qcow2'), 'first-b')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'second-a')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk1.qcow2'), 'second-b')
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
		resourceScratch: () => ({kind: 'none'}),
	})
	try {
		await machines.ready
		await assert.rejects(machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'aaaaaaaa'}), /two different machines/)
		await machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'utf8'), 'second-a')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk1.qcow2'), 'utf8'), 'second-b')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'utf8'), 'first-a')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk1.qcow2'), 'utf8'), 'first-b')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a like-kind exchange that already fits does not need a scratch place', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-exchange-plain-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One'), machine('bbbbbbbb', 'Two')]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'first-guest')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'second-guest')
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
		resourceScratch: () => ({kind: 'none'}),
	})
	try {
		await machines.ready
		await machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'utf8'), 'second-guest')
		assert.equal(await readFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'utf8'), 'first-guest')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

function joinedScratch() {
	const stored = new Map()
	return {
		call: async (_id, verb, args) => {
			if (verb === 'scratch-write') {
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
			if (verb === 'scratch-stat') return {size: stored.get(args.name)?.length ?? 0}
			if (verb === 'scratch-delete') {
				stored.delete(args.name)
				return {ok: true}
			}
			throw new Error(`unexpected ${verb}`)
		},
	}
}

const scratchGate = {
	preview: async (proposal) => (proposal.steps ?? []).some((step) => step.machineId === 'scratch')
		? {verdict: 'approve', reasons: []}
		: {verdict: 'reject', reasons: ['scratch']},
	hold: async () => 'job-exchange',
	finish: async () => {},
}

test('a joined exchange writes through a pooled disk link', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-exchange-link-'))
	const dataDir = join(root, 'data')
	const pool = join(root, 'pool')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await mkdir(pool, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One'), machine('bbbbbbbb', 'Two')]}))
	const firstPool = join(pool, 'first.qcow2')
	const secondPool = join(pool, 'second.qcow2')
	await writeFile(firstPool, 'first-guest')
	await writeFile(secondPool, 'second-guest')
	await symlink(firstPool, join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'))
	await symlink(secondPool, join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'))
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
		connector: joinedScratch(),
		resourceScratch: () => ({kind: 'joined', computerId: 'box1', path: '/var/scratch'}),
		resourceGate: scratchGate,
	})
	try {
		await machines.ready
		await machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		assert.equal((await lstat(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'))).isSymbolicLink(), true)
		assert.equal((await lstat(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'))).isSymbolicLink(), true)
		assert.equal(await readFile(firstPool, 'utf8'), 'second-guest')
		assert.equal(await readFile(secondPool, 'utf8'), 'first-guest')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a joined exchange claims both machines on scratch', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-exchange-claim-'))
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines', 'vms', 'aaaaaaaa'), {recursive: true})
	await mkdir(join(dataDir, 'machines', 'vms', 'bbbbbbbb'), {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine('aaaaaaaa', 'One'), machine('bbbbbbbb', 'Two')]}))
	await writeFile(join(dataDir, 'machines', 'vms', 'aaaaaaaa', 'disk.qcow2'), 'aaaa')
	await writeFile(join(dataDir, 'machines', 'vms', 'bbbbbbbb', 'disk.qcow2'), 'bbbbbb')
	let claimed = 0
	const machines = createMachines({
		dataDir,
		run: async () => '',
		kvmDevice: join(root, 'kvm'),
		connector: joinedScratch(),
		resourceScratch: () => ({kind: 'joined', computerId: 'box1', path: '/var/scratch'}),
		resourceGate: {
			preview: async (proposal) => {
				const scratch = (proposal.steps ?? []).find((step) => step.machineId === 'scratch')
				if (!scratch) return {verdict: 'reject', reasons: ['scratch']}
				claimed = scratch.claims.find((claim) => claim.resource === 'disk')?.amount ?? 0
				return {verdict: 'approve', reasons: []}
			},
			hold: async (proposal) => {
				const scratch = (proposal.steps ?? []).find((step) => step.machineId === 'scratch')
				claimed = scratch?.claims.find((claim) => claim.resource === 'disk')?.amount ?? claimed
				return 'job-exchange'
			},
			finish: async () => {},
		},
	})
	try {
		await machines.ready
		await machines.procedures['machines.exchange'].run({firstId: 'aaaaaaaa', secondId: 'bbbbbbbb'})
		assert.equal(claimed, 10)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
