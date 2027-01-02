import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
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
