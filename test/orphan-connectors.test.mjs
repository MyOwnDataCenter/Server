// A deleted virtual machine or container must not leave its connector behind as a computer.
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConnector} from '../omarchyd/connector.mjs'
import {createContainers} from '../omarchyd/containers.mjs'
import {createFiles} from '../omarchyd/files.mjs'
import {createMachines} from '../omarchyd/machines.mjs'

const NOW = 10_000_000

function agent(id, name, extra = {}) {
	return {id, name, keyHash: 'ab', allowed: {terminal: true, files: true}, on: {terminal: true, files: true}, enrolledAt: 1, lastSeen: NOW - 180_000, ...extra}
}

test('releasing a guest or container keeps the joined computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-orphan-'))
	const dataDir = join(root, 'data')
	const forgotten = []
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				agent('aabbccddeeff', 'Jules'),
				agent('111111111111', 'Alpine', {guestOf: 'abcd1234'}),
				agent('222222222222', 'Alpine again', {guestOf: 'abcd1234'}),
				agent('333333333333', 'Debian', {containerOf: 'sweep-debian'}),
				agent('444444444444', 'Kept', {guestOf: 'ffff0000'}),
			],
		}))
		const connector = createConnector({
			dataDir,
			tlsDir: dataDir,
			now: () => NOW,
			files: {forgetComputer: async (id) => forgotten.push(id)},
		})
		const names = async () => (await connector.procedures['swarm.list'].run()).map((row) => row.name).sort()
		const alerts = async () => (await connector.procedures['swarm.alerts'].run()).map((row) => row.name).sort()
		assert.deepEqual(await alerts(), ['Jules'])
		assert.equal(await connector.releaseGuests('abcd1234'), 2)
		assert.deepEqual(await names(), ['Debian', 'Jules', 'Kept'])
		assert.deepEqual(forgotten, ['111111111111', '222222222222'])
		assert.equal(await connector.releaseContainers('sweep-debian'), 1)
		assert.deepEqual(await names(), ['Jules', 'Kept'])
		assert.equal(await connector.releaseAbsentGuests(new Set(['ffff0000'])), 0)
		assert.equal(await connector.releaseAbsentContainers(new Set(['nope'])), 0)
		assert.equal(await connector.releaseAbsentGuests(new Set()), 1)
		assert.deepEqual(await names(), ['Jules'])
		const saved = JSON.parse(await readFile(join(dataDir, 'swarm.json'), 'utf8'))
		assert.deepEqual(saved.agents.map((row) => row.name), ['Jules'])
		connector.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a favorite inside a removed computer is dropped and a backup list is not', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-fav-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	try {
		await mkdir(home, {recursive: true})
		await mkdir(dataDir, {recursive: true})
		const favorites = join(dataDir, 'favorites.json')
		await writeFile(favorites, JSON.stringify([
			'/Home/keep.txt',
			'::computer/aabbccddeeff/docs/a.txt',
			'::computer/112233445566/docs/b.txt',
		]))
		const files = createFiles({home, dataDir})
		await files.forgetComputer('aabbccddeeff')
		assert.deepEqual(JSON.parse(await readFile(favorites, 'utf8')), [
			'/Home/keep.txt',
			'::computer/112233445566/docs/b.txt',
		])
		const listed = createFiles({
			home,
			dataDir,
			enrolledIds: async () => new Set(['112233445566']),
		})
		await writeFile(favorites, JSON.stringify([
			'::computer/aabbccddeeff/docs/a.txt',
			'::computer/112233445566/docs/b.txt',
		]))
		const shown = await listed.procedures['files.favorites'].run()
		assert.deepEqual(shown.map((row) => row.path), ['::computer/112233445566/docs/b.txt'])
		assert.deepEqual(JSON.parse(await readFile(favorites, 'utf8')), ['::computer/112233445566/docs/b.txt'])
		const kept = createFiles({home, dataDir, enrolledIds: async () => { throw new Error('swarm unread') }})
		await writeFile(favorites, JSON.stringify(['::computer/aabbccddeeff/docs/a.txt']))
		const still = await kept.procedures['files.favorites'].run()
		assert.deepEqual(still.map((row) => row.path), ['::computer/aabbccddeeff/docs/a.txt'])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('deleting a virtual machine releases its connector, and a damaged registry does not', async (t) => {
	t.mock.method(console, 'error', () => {})
	const root = await mkdtemp(join(os.tmpdir(), 'om-guest-'))
	const dataDir = join(root, 'data')
	const catalogUrl = join(root, 'catalog.json')
	try {
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		await writeFile(catalogUrl, JSON.stringify({version: 1, images: []}))
		const released = []
		const absent = []
		const machine = {
			id: 'abcd1234',
			name: 'Alpine',
			osId: 'alpine',
			cores: 1,
			memoryGb: 1,
			diskSizeGb: 4,
			portForwards: [],
			createdAt: 1,
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []},
		}
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine]}))
		const api = createMachines({
			dataDir,
			catalogUrl,
			fetchImpl: async () => { throw new Error('no network') },
			run: async () => ' Id   Name   State\n',
			kvmDevice: join(root, 'no-kvm'),
			statsIntervalMs: 60_000,
			watchIdleMs: 1,
			connector: {
				list: async () => [],
				releaseGuests: async (id) => { released.push(id); return 1 },
				releaseAbsentGuests: async (ids) => { absent.push([...ids]); return 0 },
			},
		})
		await api.ready
		await api.procedures['machines.list'].run()
		assert.deepEqual(absent.at(-1), ['abcd1234'])
		await api.procedures['machines.uninstall'].run({id: 'abcd1234'})
		assert.deepEqual(released, ['abcd1234'])
		await api.procedures['machines.list'].run()
		assert.deepEqual(absent.at(-1), [])

		const damaged = '{"machines":'
		const damagedDir = join(root, 'damaged')
		await mkdir(join(damagedDir, 'machines'), {recursive: true})
		await writeFile(join(damagedDir, 'machines', 'machines.json'), damaged)
		const swept = []
		const broken = createMachines({
			dataDir: damagedDir,
			catalogUrl,
			fetchImpl: async () => { throw new Error('no network') },
			run: async () => '',
			kvmDevice: join(root, 'no-kvm'),
			statsIntervalMs: 60_000,
			watchIdleMs: 1,
			connector: {releaseAbsentGuests: async (ids) => { swept.push([...ids]); return 0 }},
		})
		await broken.ready
		await broken.procedures['machines.list'].run()
		assert.deepEqual(swept, [])
		assert.equal(await readFile(join(damagedDir, 'machines', 'machines.json'), 'utf8'), damaged)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('deleting a container releases its connector unless that name still exists somewhere', async () => {
	const released = []
	const swept = []
	const rows = [{name: 'web', type: 'container', status: 'Running'}]
	const run = async (args) => {
		if (args[0] === 'delete') {
			const index = rows.findIndex((row) => row.name === args[1])
			if (index >= 0) rows.splice(index, 1)
			return ''
		}
		if (args[0] === 'list') return JSON.stringify(rows)
		return ''
	}
	const alone = createContainers({
		run,
		connector: {
			list: async () => [],
			call: async () => '[]',
			releaseContainers: async (name) => { released.push(name); return 1 },
			releaseAbsentContainers: async (names) => { swept.push([...names]); return 0 },
		},
	})
	await alone.procedures['containers.delete'].run({name: 'web'})
	assert.deepEqual(released, ['web'])
	assert.ok(swept.some((names) => names.includes('web')))

	rows.push({name: 'web', type: 'container', status: 'Running'})
	released.length = 0
	const shared = createContainers({
		run,
		connector: {
			list: async () => [{id: 'aabbccddeeff', name: 'Jules', online: true}],
			call: async () => JSON.stringify([{name: 'web', type: 'container', status: 'Running'}]),
			releaseContainers: async (name) => { released.push(`shared:${name}`); return 1 },
			releaseAbsentContainers: async () => 0,
		},
	})
	await shared.procedures['containers.delete'].run({name: 'web', hostId: 'server'})
	assert.deepEqual(released, [])

	rows.push({name: 'web', type: 'container', status: 'Running'})
	const offline = createContainers({
		run,
		connector: {
			list: async () => [{id: 'aabbccddeeff', name: 'Jules', online: false}],
			call: async () => { throw new Error('offline') },
			releaseContainers: async (name) => { released.push(`offline:${name}`); return 1 },
			releaseAbsentContainers: async () => { released.push('swept'); return 0 },
		},
	})
	await offline.procedures['containers.delete'].run({name: 'web'})
	assert.equal(released.includes('offline:web'), false)
	assert.ok(released.includes('swept'))
})

function fakeIncusList(rows) {
	return async (args) => {
		if (args[0] === 'list') return JSON.stringify(rows)
		return ''
	}
}

test('a deleted container on this server is forgotten while another computer is offline', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-orphan-ct-'))
	const dataDir = join(root, 'data')
	const jules = 'aabbccddeeff'
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				agent(jules, 'jules'),
				agent('111111111111', 'clip-1', {containerOf: 'clip-1', containerHost: 'server'}),
				agent('222222222222', 'jules-box', {containerOf: 'jules-box', containerHost: jules}),
				agent('333333333333', 'web', {containerOf: 'web', containerHost: 'server'}),
			],
		}))
		const connector = createConnector({dataDir, tlsDir: dataDir, now: () => NOW})
		const names = async () => (await connector.procedures['swarm.list'].run()).map((row) => row.name).sort()
		const containers = createContainers({
			run: fakeIncusList([{name: 'web', type: 'container', status: 'Running'}]),
			connector: {
				list: () => connector.procedures['swarm.list'].run(),
				call: async () => { throw new Error('offline') },
				releaseAbsentContainers: (kept, hostId) => connector.releaseAbsentContainers(kept, hostId),
			},
		})
		await containers.procedures['containers.list'].run()
		assert.deepEqual(await names(), ['jules', 'jules-box', 'web'])
		connector.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a living container keeps its connector', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'om-live-ct-'))
	const dataDir = join(root, 'data')
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				agent('aabbccddeeff', 'jules'),
				agent('333333333333', 'web', {containerOf: 'web', containerHost: 'server'}),
			],
		}))
		const connector = createConnector({dataDir, tlsDir: dataDir, now: () => NOW})
		const names = async () => (await connector.procedures['swarm.list'].run()).map((row) => row.name).sort()
		const containers = createContainers({
			run: fakeIncusList([{name: 'web', type: 'container', status: 'Running'}]),
			connector: {
				list: () => connector.procedures['swarm.list'].run(),
				call: async () => { throw new Error('offline') },
				releaseAbsentContainers: (kept, hostId) => connector.releaseAbsentContainers(kept, hostId),
			},
		})
		await containers.procedures['containers.list'].run()
		assert.deepEqual(await names(), ['jules', 'web'])
		connector.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('startup forgets a deleted virtual machine and a deleted container whose host answered', async () => {
	const {startOmarchyd} = await import('../omarchyd/server.mjs')
	const root = await mkdtemp(join(os.tmpdir(), 'om-start-orphan-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const jules = 'aabbccddeeff'
	try {
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: []}))
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				agent(jules, 'jules'),
				agent('111111111111', 'Alpine', {guestOf: 'abcd1234'}),
				agent('222222222222', 'clip-1', {containerOf: 'clip-1', containerHost: 'server'}),
				agent('333333333333', 'jules-box', {containerOf: 'jules-box', containerHost: jules}),
			],
		}))
		const d = await startOmarchyd({
			port: 0,
			dataDir,
			home,
			machineOptions: {
				run: async () => ' Id   Name   State\n',
				kvmDevice: join(root, 'no-kvm'),
				fetchImpl: async () => { throw new Error('no network') },
			},
			containerOptions: {run: fakeIncusList([])},
			updaterOptions: {autoCheck: false},
		})
		try {
			const saved = JSON.parse(await readFile(join(dataDir, 'swarm.json'), 'utf8'))
			assert.deepEqual(saved.agents.map((row) => row.name).sort(), ['jules', 'jules-box'])
		} finally {
			await d.close()
		}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
