import assert from 'node:assert/strict'
import {lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createDiskPlaces, PLACE_FOLDER} from '../omarchyd/disk-places.mjs'
import {createMachines} from '../omarchyd/machines.mjs'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function setup(t) {
	const origArch = os.arch
	os.arch = () => 'x64'
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-m-places-'))
	t.after(async () => {
		os.arch = origArch
		await rm(root, {recursive: true, force: true})
	})
	const dataDir = join(root, 'data')
	const tank = join(root, 'Pools', 'tank')
	await mkdir(tank, {recursive: true})
	const pool = {kind: 'btrfs', name: 'tank', dir: tank, mounted: true}
	const catalog = join(root, 'catalog.json')
	await writeFile(catalog, JSON.stringify({version: 1, images: [{id: 'testos-amd64', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/test.qcow2', sha256: 'a'.repeat(64), sizeMb: 1, adminGroup: 'sudo'}]}))
	const kvmDevice = join(root, 'kvm')
	await writeFile(kvmDevice, '')
	const calls = []
	const run = async (cmd, args) => {
		calls.push([cmd, ...args])
		if (cmd === 'openssl') return '$6$salt$fakehash\n'
		if (cmd === 'xorriso') {
			await writeFile(args[args.indexOf('-output') + 1], 'iso')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'convert') {
			await writeFile(args.at(-1), 'disk')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'create') {
			await writeFile(args[3], 'new-disk')
			return ''
		}
		if (cmd === 'qemu-img' && args[0] === 'info') return JSON.stringify({'virtual-size': 10 * 1024 ** 3, 'actual-size': 0})
		if (cmd === 'virsh') {
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === '--version') return '10.0.0\n'
			if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
			return ''
		}
		return ''
	}
	const diskPlaces = createDiskPlaces({systemDir: join(dataDir, 'machines'), pools: async () => [pool]})
	const machines = createMachines({dataDir, catalogUrl: `file://${catalog}`, fetchImpl: async () => { throw new Error('no network') }, run, kvmDevice, watchIdleMs: 50, statsIntervalMs: 50, diskPlaces})
	await machines.ready
	await mkdir(join(dataDir, 'machines', 'images'), {recursive: true})
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2'), 'cloud-image-bytes')
	await writeFile(join(dataDir, 'machines', 'images', 'testos-amd64.qcow2.sha256'), `${'a'.repeat(64)}\n`)
	return {machines, dataDir, tank, pool, calls, p: (name) => machines.procedures[name]}
}

async function waitDone(machines, id) {
	const end = Date.now() + 5000
	while (!machines.importState(id).done) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${id}`)
		await wait(15)
	}
}

const spec = {osId: 'testos-amd64', cores: 1, memoryGb: 1, diskSizeGb: 20, username: 'chris', password: 'hunter2'}

test('the places list is this server’s drive and the mounted pool', async (t) => {
	const {p} = await setup(t)
	const list = await p('machines.diskPlaces').run()
	assert.deepEqual(list.map((x) => [x.id, x.name, x.kind]), [['system', 'This server’s drive', 'system'], ['pool:btrfs:tank', 'tank', 'btrfs']])
})

test('a machine made on a pool keeps its disk there, linked from its folder, and deleting it removes both', async (t) => {
	const {machines, dataDir, tank, p, calls} = await setup(t)
	const {id} = await p('machines.create').run({...spec, name: 'Pooled', placeId: 'pool:btrfs:tank'})
	await waitDone(machines, id)
	const link = join(dataDir, 'machines', 'vms', id, 'disk.qcow2')
	const real = join(tank, PLACE_FOLDER, id, 'disk.qcow2')
	assert.ok((await lstat(link)).isSymbolicLink(), 'the folder has a link')
	assert.equal(await readlink(link), real)
	assert.equal(await readFile(real, 'utf8'), 'disk', 'the disk was written on the pool')
	const resize = calls.find((c) => c[0] === 'qemu-img' && c[1] === 'resize')
	assert.equal(resize[2], join(tank, PLACE_FOLDER, id, 'disk.qcow2.part'), 'the install writes on the pool, not through the link')
	assert.equal(resize[3], '20G')
	const details = await p('machines.details').run({id})
	assert.deepEqual(details.hardware.disks.find((d) => d.id === 'disk0').drive, {name: 'tank', connected: true})

	await p('machines.uninstall').run({id})
	await assert.rejects(lstat(join(dataDir, 'machines', 'vms', id)))
	await assert.rejects(lstat(join(tank, PLACE_FOLDER, id)), 'the disk on the pool is deleted too')
})

test('without a place, the disk stays a plain file on this server’s drive', async (t) => {
	const {machines, dataDir, tank, p} = await setup(t)
	const {id} = await p('machines.create').run({...spec, name: 'Plain'})
	await waitDone(machines, id)
	const disk = join(dataDir, 'machines', 'vms', id, 'disk.qcow2')
	assert.ok((await lstat(disk)).isFile())
	await assert.rejects(lstat(join(tank, PLACE_FOLDER)))
	const details = await p('machines.details').run({id})
	assert.equal(details.hardware.disks.find((d) => d.id === 'disk0').drive.system, true)
})

test('a place that isn’t in the list is refused before anything is made', async (t) => {
	const {p, dataDir, tank} = await setup(t)
	for (const placeId of ['pool:btrfs:nope', tank, '/etc', 7]) {
		await assert.rejects(p('machines.create').run({...spec, name: `Bad ${String(placeId).length}`, placeId}), /isn’t (available|valid)/)
	}
	assert.deepEqual(await p('machines.list').run(), [])
	await assert.rejects(lstat(join(dataDir, 'machines', 'vms', 'x')))
})

test('a machine on another computer can’t pick a pool yet', async (t) => {
	const {p} = await setup(t)
	await assert.rejects(p('machines.create').run({...spec, name: 'Far', hostId: 'aaaaaaaaaaaa', placeId: 'pool:btrfs:tank'}), /this server only/)
})

test('an added disk can go on the pool, and removing it deletes the file there', async (t) => {
	const {machines, dataDir, tank, p} = await setup(t)
	const {id} = await p('machines.create').run({...spec, name: 'Grow'})
	await waitDone(machines, id)
	const {diskId} = await p('machines.addDisk').run({id, sizeGb: 5, placeId: 'pool:btrfs:tank'})
	const link = join(dataDir, 'machines', 'vms', id, `${diskId}.qcow2`)
	const real = join(tank, PLACE_FOLDER, id, `${diskId}.qcow2`)
	assert.equal(await readlink(link), real)
	assert.equal(await readFile(real, 'utf8'), 'new-disk')
	await assert.rejects(lstat(`${real}.part`), 'the part file was renamed into place')
	const details = await p('machines.details').run({id})
	assert.equal(details.hardware.disks.find((d) => d.id === diskId).drive.name, 'tank')
	assert.equal(details.hardware.disks.find((d) => d.id === 'disk0').drive.system, true)

	await p('machines.removeDisk').run({id, diskId, deleteFile: true})
	await assert.rejects(lstat(link))
	await assert.rejects(lstat(real))
	assert.ok((await lstat(join(dataDir, 'machines', 'vms', id, 'disk.qcow2'))).isFile(), 'the system disk is untouched')
})

test('starting a machine whose pool isn’t connected says so', async (t) => {
	const {machines, tank, p} = await setup(t)
	const {id} = await p('machines.create').run({...spec, name: 'Gone', placeId: 'pool:btrfs:tank'})
	await waitDone(machines, id)
	await rm(join(tank, PLACE_FOLDER), {recursive: true, force: true})
	await assert.rejects(p('machines.start').run({id}), /pool that isn’t connected/)
})

test('the machines with a disk on a pool are named, so it can’t be unmounted under them', async (t) => {
	const {machines, tank, p} = await setup(t)
	const {id} = await p('machines.create').run({...spec, name: 'Busy', placeId: 'pool:btrfs:tank'})
	await waitDone(machines, id)
	assert.deepEqual(await machines.diskUsers([tank]), ['Busy'])
	assert.deepEqual(await machines.diskUsers(['/somewhere/else']), [])
})
