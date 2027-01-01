import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'

const B = 'bbbbbbbbbbbb'
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const ready = (id) => ({id, name: id, online: true, allowed: {containers: true}, on: {containers: true}})

async function moveOnce({scratchNeeded}) {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-scratch-move-'))
	const backups = join(root, 'backups')
	const scratch = join(root, 'scratch')
	await mkdir(backups, {recursive: true})
	await mkdir(scratch, {recursive: true})
	const exported = []
	const blob = Buffer.from('export-bytes')
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => ({kind: 'server', path: scratch}),
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: [], usesScratch: scratchNeeded}),
			hold: async () => (scratchNeeded ? 'job-scratch' : 'job-plain'),
			finish: async () => {},
			usesScratch: () => scratchNeeded,
		},
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') {
				exported.push(args[2])
				await writeFile(args[2], blob)
				return ''
			}
			return ''
		},
		connector: {
			list: async () => [ready(B)],
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups' || verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	try {
		const result = await containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'})
		assert.deepEqual(result, {name: 'web', hostId: B})
		return {exported, backups, scratch, leftoverScratch: await readdir(scratch), leftoverBackups: await readdir(backups)}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
}

test('a container move leaves a saved scratch place unused when the copy already fits', async () => {
	const moved = await moveOnce({scratchNeeded: false})
	assert.equal(moved.exported.some((path) => path.startsWith(moved.scratch)), false)
	assert.equal(moved.exported.some((path) => path.startsWith(moved.backups)), true)
})

test('a container move writes its copy on scratch only when that step needs it', async () => {
	const moved = await moveOnce({scratchNeeded: true})
	assert.equal(moved.exported.some((path) => path.startsWith(moved.scratch)), true)
	assert.equal(moved.leftoverScratch.length, 0)
})

test('a failed container move keeps the scratch copy', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-scratch-fail-'))
	const backups = join(root, 'backups')
	const scratch = join(root, 'scratch')
	await mkdir(backups, {recursive: true})
	await mkdir(scratch, {recursive: true})
	const containers = createContainers({
		backupsDir: backups,
		allowBackups: async () => {},
		resourceScratch: () => ({kind: 'server', path: scratch}),
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: [], usesScratch: true}),
			hold: async () => 'job-scratch',
			finish: async () => {},
			usesScratch: () => true,
		},
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') {
				await writeFile(args[2], 'export-bytes')
				return ''
			}
			return ''
		},
		connector: {
			list: async () => [ready(B)],
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup-put') throw new Error('destination refused the copy')
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	try {
		await assert.rejects(containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'}))
		assert.equal((await readdir(scratch)).length > 0, true)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a NAS container move writes its copy on the mounted scratch place', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-scratch-nas-'))
	const backups = join(root, 'backups')
	const mounted = join(root, 'nas-mount')
	await mkdir(backups, {recursive: true})
	await mkdir(mounted, {recursive: true})
	const exported = []
	const containers = createContainers({
		backupsDir: backups,
		dataDir: join(root, 'data'),
		allowBackups: async () => {},
		resourceScratch: () => ({kind: 'nas', host: 'nas.local', share: 'scratch', folder: '', username: 'owner'}),
		mountScratchNas: async () => mounted,
		resourceGate: {
			preview: async () => ({verdict: 'approve', reasons: [], usesScratch: true}),
			hold: async () => 'job-scratch',
			finish: async () => {},
			usesScratch: () => true,
		},
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
			if (args[0] === 'export') {
				exported.push(args[2])
				await writeFile(args[2], 'export-bytes')
				return ''
			}
			return ''
		},
		connector: {
			list: async () => [ready(B)],
			call: async (_id, verb) => {
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups' || verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	try {
		await containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'})
		assert.equal(exported.some((path) => path.startsWith(mounted)), true)
		assert.equal(exported.some((path) => path.startsWith(backups)), false)
		assert.equal((await readdir(join(root, 'data', 'scratch-work')).catch(() => [])).length, 0)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
