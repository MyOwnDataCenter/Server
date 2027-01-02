import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, chmod, lstat} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createDiskPlaces, PLACE_FOLDER, placedTarget} from '../omarchyd/disk-places.mjs'

async function setup() {
	const root = await mkdtemp(join(os.tmpdir(), 'places-'))
	const systemDir = join(root, 'machines')
	const tank = join(root, 'Pools', 'tank')
	const cold = join(root, 'Pools', 'cold')
	const locked = join(root, 'Pools', 'locked')
	for (const d of [join(systemDir, 'vms'), tank, cold, locked]) await mkdir(d, {recursive: true})
	await chmod(locked, 0o500)
	const pools = async () => [
		{kind: 'btrfs', name: 'tank', dir: tank, mounted: true},
		{kind: 'btrfs', name: 'cold', dir: cold, mounted: false},
		{kind: 'zfs', name: 'locked', dir: locked, mounted: true},
		{kind: 'btrfs', name: 'bad', dir: 'relative/path', mounted: true},
	]
	return {root, systemDir, tank, cold, places: createDiskPlaces({systemDir, pools}), done: () => chmod(locked, 0o700).then(() => rm(root, {recursive: true, force: true}))}
}

test('the list is this server’s drive and each mounted pool it can write to, with no paths', async () => {
	const t = await setup()
	try {
		const list = await t.places.list()
		const ids = list.map((p) => p.id)
		assert.equal(ids[0], 'system')
		assert.ok(ids.includes('pool:btrfs:tank'))
		assert.ok(!ids.includes('pool:btrfs:cold'), 'an unmounted pool is left out')
		assert.ok(!ids.includes('pool:btrfs:bad'), 'a pool without a real folder is left out')
		if (process.getuid?.() !== 0) assert.ok(!ids.includes('pool:zfs:locked'), 'a pool this user can’t write to is left out')
		for (const p of list) {
			assert.equal(typeof p.free, 'number')
			assert.ok(!JSON.stringify(p).includes(t.root), 'no folder goes to the browser')
		}
	} finally {
		await t.done()
	}
})

test('a place is picked from the list, never from a path', async () => {
	const t = await setup()
	try {
		assert.equal((await t.places.resolve()).root, null)
		assert.equal((await t.places.resolve('system')).root, null)
		assert.equal((await t.places.resolve('pool:btrfs:tank')).root, join(t.tank, PLACE_FOLDER))
		for (const bad of ['pool:btrfs:cold', 'pool:btrfs:nope', t.tank, '/etc', '../../etc', 'pool:btrfs:tank/..']) {
			await assert.rejects(t.places.resolve(bad), /isn’t available/, bad)
		}
	} finally {
		await t.done()
	}
})

test('only a file in .modc-machines/<id>/ counts as a placed disk', () => {
	assert.deepEqual(placedTarget('/home/c/Pools/tank/.modc-machines/ab12cd34/disk.qcow2', 'ab12cd34'), {file: 'disk.qcow2', guestDir: '/home/c/Pools/tank/.modc-machines/ab12cd34', root: '/home/c/Pools/tank'})
	assert.equal(placedTarget('/home/c/Pools/tank/.modc-machines/other/disk.qcow2', 'ab12cd34'), null)
	assert.equal(placedTarget('/etc/passwd', 'ab12cd34'), null)
	assert.equal(placedTarget('relative/.modc-machines/ab12cd34/disk.qcow2', 'ab12cd34'), null)
	assert.equal(placedTarget('/x/.modc-machines/ab12cd34/../ab12cd34/disk.qcow2', 'ab12cd34'), null)
	assert.equal(placedTarget('/x/.modc-machines/ab12cd34/.hidden', 'ab12cd34'), null)
})

test('deleting a machine removes its disks on the pool, and nothing a link points to elsewhere', async () => {
	const t = await setup()
	try {
		const id = 'ab12cd34'
		const guest = join(t.systemDir, 'vms', id)
		const placed = join(t.tank, PLACE_FOLDER, id)
		await mkdir(guest, {recursive: true})
		await mkdir(placed, {recursive: true})
		await writeFile(join(placed, 'disk.qcow2'), 'disk')
		await writeFile(join(placed, 'disk.qcow2.part'), 'part')
		await symlink(join(placed, 'disk.qcow2'), join(guest, 'disk.qcow2'))
		const keep = join(t.root, 'not-ours.img')
		await writeFile(keep, 'keep')
		await symlink(keep, join(guest, 'other.img'))
		await mkdir(join(t.tank, PLACE_FOLDER, 'ffff0000'))
		const place = await t.places.placeOf(id, guest, join(guest, 'disk.qcow2'))
		assert.deepEqual(place, {name: 'tank', connected: true})
		assert.equal(await t.places.placeOf(id, guest, join(guest, 'other.img')), null)

		await t.places.removeGuest(id, guest)
		await assert.rejects(lstat(guest))
		await assert.rejects(lstat(placed))
		assert.equal(await readFile(keep, 'utf8'), 'keep', 'a link to somewhere else is not followed')
		assert.deepEqual(await readdir(join(t.tank, PLACE_FOLDER)), ['ffff0000'], 'another machine’s folder stays')
	} finally {
		await t.done()
	}
})

test('removing one disk removes its file on the pool and its link', async () => {
	const t = await setup()
	try {
		const id = 'ab12cd34'
		const guest = join(t.systemDir, 'vms', id)
		const placed = join(t.tank, PLACE_FOLDER, id)
		await mkdir(guest, {recursive: true})
		await mkdir(placed, {recursive: true})
		await writeFile(join(placed, 'disk1.qcow2'), 'one')
		await symlink(join(placed, 'disk1.qcow2'), join(guest, 'disk1.qcow2'))
		await writeFile(join(guest, 'disk.qcow2'), 'system')
		assert.equal(await t.places.removeLinked(id, guest, join(guest, 'disk.qcow2')), false, 'a disk on this server’s drive is not linked')
		assert.equal(await t.places.removeLinked(id, guest, join(guest, 'disk1.qcow2')), true)
		await assert.rejects(lstat(join(guest, 'disk1.qcow2')))
		await assert.rejects(lstat(placed), 'the empty folder on the pool goes too')
		assert.equal(await readFile(join(guest, 'disk.qcow2'), 'utf8'), 'system')
	} finally {
		await t.done()
	}
})

test('a pool with a machine’s disk on it names that machine', async () => {
	const t = await setup()
	try {
		const guestDirOf = (m) => join(t.systemDir, 'vms', m.id)
		const a = {id: 'aaaa0001', name: 'Web'}
		const b = {id: 'bbbb0002', name: 'Plain'}
		await mkdir(guestDirOf(a), {recursive: true})
		await mkdir(guestDirOf(b), {recursive: true})
		await mkdir(join(t.tank, PLACE_FOLDER, a.id), {recursive: true})
		await symlink(join(t.tank, PLACE_FOLDER, a.id, 'disk.qcow2'), join(guestDirOf(a), 'disk.qcow2'))
		assert.deepEqual(await t.places.usersOf([t.tank], [a, b], guestDirOf), ['Web'])
		assert.deepEqual(await t.places.usersOf([`${t.tank}/`], [a, b], guestDirOf), ['Web'])
		assert.deepEqual(await t.places.usersOf([join(t.root, 'Pools')], [a, b], guestDirOf), ['Web'], 'a mount above the pool counts')
		assert.deepEqual(await t.places.usersOf([t.cold], [a, b], guestDirOf), [])
		assert.deepEqual(await t.places.usersOf([], [a, b], guestDirOf), [])
	} finally {
		await t.done()
	}
})
