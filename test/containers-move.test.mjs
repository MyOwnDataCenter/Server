import assert from 'node:assert/strict'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createContainers} from '../omarchyd/containers.mjs'

const A = 'aaaaaaaaaaaa'
const B = 'bbbbbbbbbbbb'
const WEB = {name: 'web', type: 'container', status: 'Stopped', config: {}, devices: {}, expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}}}
const WEB_RUNNING = {...WEB, status: 'Running'}

function mod(agents, remote = {}) {
	return createContainers({
		run: async (args) => {
			if (args[0] === 'list') return '[]'
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			return ''
		},
		connector: {
			list: async () => agents,
			call: async (id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(remote[id] ?? [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				return ''
			},
		},
	})
}

const ready = (id, extra = {}) => ({id, name: id, online: true, allowed: {containers: true}, on: {containers: true}, ...extra})

test('movePreview asks which computer when the same container name exists twice', async () => {
	const containers = createContainers({
		run: async (args) => {
			if (args[0] === 'list') return JSON.stringify([WEB])
			if (args[0] === 'info') return JSON.stringify({environment: {server_version: '6.8'}})
			return ''
		},
		connector: {
			list: async () => [ready(A)],
			call: async (_id, verb) => (verb === 'lxc-list' ? JSON.stringify([WEB]) : JSON.stringify({available: true})),
		},
	})
	await assert.rejects(
		() => containers.procedures['containers.movePreview'].run({name: 'web', toHostId: B}),
		(error) => error.code === 'CONFLICT',
	)
})

test('a container move preview lists a host folder and leaves the root disk out', async () => {
	const web = {
		...WEB,
		devices: {
			root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web'},
			media: {type: 'disk', path: '/media', source: '/mnt/media/movies'},
		},
		expanded_devices: {root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web', size: '8GiB'}},
	}
	const containers = mod([ready(A), ready(B)], {[A]: [web]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.deepEqual((preview.lent ?? []).map((item) => item.id), ['folder:/mnt/media/movies'])
})

test('a container move preview is ready when the new computer has the folder', async () => {
	const web = {
		...WEB,
		devices: {
			root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web'},
			media: {type: 'disk', path: '/media', source: '/mnt/media/movies'},
		},
		expanded_devices: {root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web', size: '8GiB'}},
	}
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb, args})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [web] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'app-storage-check') return JSON.stringify({places: [{id: 'folder:/mnt/media/movies', exists: true, directory: true, refused: false, resolved: '/mnt/new/movies', freeBytes: 10}], sizes: [], devices: []})
				return ''
			},
		},
	})
	const preview = await containers.procedures['containers.movePreview'].run({
		name: 'web',
		hostId: A,
		toHostId: B,
		mode: 'offline',
		choice: 'relocate',
		destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
	})
	assert.equal(preview.storage?.ready, true)
	assert.equal(preview.storage?.attachments?.[0]?.path, '/mnt/new/movies')
	assert.equal(calls.filter((call) => call.verb === 'app-storage-check').every((call) => call.id === B), true)
})

test('movePreview blocks a computer that cannot run containers', async () => {
	const containers = mod([ready(A), {id: B, name: 'PC', online: true, allowed: {containers: false}, on: {containers: false}}], {[A]: [WEB]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.grantOk, false)
	assert.equal(preview.offline.ok, false)
})

test('movePreview allows a destination whose only stale file is the root helper', async () => {
	const containers = mod([ready(A), ready(B, {updateAvailable: false, helperUpdateAvailable: true})], {[A]: [WEB]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.connectorCurrent, true)
	assert.equal(preview.offline.ok, true)
})

test('movePreview blocks a stale connector on the destination', async () => {
	const containers = mod([ready(A), ready(B, {updateAvailable: true})], {[A]: [WEB]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.connectorCurrent, false)
	assert.equal(preview.offline.ok, false)
	assert.match(preview.live.reason, /connector/i)
})

test('movePreview pushes a stale connector before the move can start', async () => {
	let pushed = false
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B, {updateAvailable: !pushed})],
			prepareAgent: async (id) => {
				assert.equal(id, B)
				pushed = true
			},
			call: async (id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(pushed, true)
	assert.equal(preview.connectorCurrent, true)
	assert.equal(preview.offline.ok, true)
})

test('movePreview does not ask again right after a connector update fails', async () => {
	let calls = 0
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B, {updateAvailable: true})],
			prepareAgent: async () => {
				calls += 1
				throw new Error('offline')
			},
			call: async (id, verb) => {
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				return ''
			},
		},
	})
	const first = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	const second = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(first.offline.ok, false)
	assert.equal(second.offline.ok, false)
	assert.equal(calls, 1)
})

test('movePreview allows Live for a container when both computers can pause and copy', async () => {
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb) => {
				calls.push({id, verb})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'live'})
	assert.equal(preview.live.ok, true)
	assert.equal(preview.offline.ok, true)
	assert.equal(preview.live.reason, undefined)
	assert.deepEqual(calls.filter((c) => c.verb === 'lxc-migrate-probe').map((c) => c.id).sort(), [A, B])
})

test('a live container move pauses it and starts it on the destination', async () => {
	const calls = []
	const blob = Buffer.from('export-bytes')
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb, args})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB_RUNNING] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-pause' || verb === 'lxc-start') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: blob.length})
				}
				if (verb === 'lxc-backup-chunk') {
					const slice = blob.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length})
				}
				if (verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	const result = await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'live'})
	assert.deepEqual(result, {name: 'web', hostId: B})
	const pause = calls.findIndex((c) => c.verb === 'lxc-pause' && c.id === A)
	const backup = calls.findIndex((c) => c.verb === 'lxc-backup' && c.id === A)
	const start = calls.findIndex((c) => c.verb === 'lxc-start' && c.id === B)
	assert.equal(pause >= 0 && backup > pause && start > backup, true)
	assert.equal(calls.some((c) => c.verb === 'lxc-delete' && c.id === A), true)
	assert.equal(calls.some((c) => c.verb === 'lxc-stop'), false)
})

test('a failed live container move wakes it on the source computer', async () => {
	const calls = []
	const blob = Buffer.from('expo')
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB_RUNNING] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-pause' || verb === 'lxc-start' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: blob.length})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify({data: blob.toString('base64'), bytes: blob.length})
				if (verb === 'lxc-backup-put') return JSON.stringify({ok: true})
				if (verb === 'lxc-restore-backup') throw new Error('import failed')
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'live'}), /import failed/)
	assert.equal(calls.some((c) => c.verb === 'lxc-start' && c.id === A), true)
	assert.equal(calls.some((c) => c.verb === 'lxc-delete'), false)
})

test('offline move keeps the container name and removes it from the source', async () => {
	const calls = []
	const blob = Buffer.from('export-bytes')
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb, args})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: blob.length})
				}
				if (verb === 'lxc-backup-chunk') {
					const slice = blob.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length})
				}
				if (verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	const result = await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.deepEqual(result, {name: 'web', hostId: B})
	const restored = calls.find((c) => c.verb === 'lxc-restore-backup')
	assert.equal(restored.id, B)
	assert.equal(restored.args.as, 'web')
	assert.equal(calls.some((c) => c.verb === 'lxc-delete' && c.id === A), true)
	assert.equal(calls.some((c) => c.verb === 'lxc-delete' && c.id === B), false)
})

test('a container move is listed as a transfer from the start, and a failure stays failed', async () => {
	const events = []
	const blob = Buffer.from('export-bytes')
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				events.push(['call', verb])
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: blob.length})
				}
				if (verb === 'lxc-backup-chunk') {
					const slice = blob.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length})
				}
				if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-restore-backup') throw new Error('import failed')
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	containers.bindJobs({
		begin: async (_auth, name) => {
			events.push(['begin', name])
			return {id: 'job1'}
		},
		progress: async (_auth, id, done, total, step) => {
			events.push(['progress', id, done, total, step])
		},
		finish: async (_auth, id, ok, error) => {
			events.push(['finish', id, ok, error instanceof Error ? error.message : error])
		},
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}, {auth: {userId: 'owner'}}),
		/import failed/,
	)
	const beginAt = events.findIndex((event) => event[0] === 'begin' && event[1] === 'web')
	const backupAt = events.findIndex((event) => event[0] === 'call' && event[1] === 'lxc-backup')
	assert.ok(beginAt >= 0 && backupAt > beginAt)
	assert.equal(events.slice(0, beginAt).some((event) => event[1] === 'lxc-backup' || event[1] === 'lxc-stop' || event[1] === 'lxc-pause'), false)
	const sent = events.filter((event) => event[0] === 'progress' && (event[4] === 'Sending' || event[4] === 'Verifying') && event[3] === blob.length)
	assert.equal(sent.length > 0, true)
	const finished = events.find((event) => event[0] === 'finish')
	assert.equal(finished?.[1], 'job1')
	assert.equal(finished?.[2], false)
	assert.match(String(finished?.[3]), /import failed/)
	assert.equal(events.some((event) => event[0] === 'call' && event[1] === 'lxc-delete'), false)
})

test('a failed container import leaves the source in place', async () => {
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: 4})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify({data: Buffer.from('expo').toString('base64'), bytes: 4})
				if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-restore-backup') throw new Error('import failed')
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}), /import failed/)
	assert.equal(calls.some((c) => c.verb === 'lxc-delete'), false)
})

test('moving a container off this server allows backups before it stops the container', async () => {
	const order = []
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-move-allow-'))
	const blob = Buffer.from('export-bytes')
	try {
		const containers = createContainers({
			backupsDir: dir,
			allowBackups: async () => {
				order.push('allow')
			},
			run: async (args) => {
				order.push(args[0])
				if (args[0] === 'list') return JSON.stringify([WEB_RUNNING])
				if (args[0] === 'export') {
					await writeFile(args[2], blob)
					return ''
				}
				return ''
			},
			connector: {
				list: async () => [ready(B)],
				call: async (id, verb, args) => {
					order.push(verb)
					if (verb === 'lxc-list') return '[]'
					if (verb === 'lxc-status') return JSON.stringify({available: true})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-allow-backups' || verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
					if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
				},
			},
		})
		const result = await containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'})
		assert.deepEqual(result, {name: 'web', hostId: B})
		const allow = order.indexOf('allow')
		const stop = order.indexOf('stop')
		const exported = order.indexOf('export')
		assert.equal(allow >= 0 && stop > allow && exported > stop, true)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a server that already allows backups moves without the root helper', async () => {
	const order = []
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-move-already-'))
	const blob = Buffer.from('export-bytes')
	try {
		const containers = createContainers({
			backupsDir: dir,
			allowBackups: async () => {
				order.push('allow')
				throw new Error('Unknown action: incus-allow-backups')
			},
			run: async (args) => {
				order.push(args[0])
				if (args[0] === 'list') return JSON.stringify([WEB_RUNNING])
				if (args[0] === 'project' && args[1] === 'get') return 'allow\n'
				if (args[0] === 'export') {
					await writeFile(args[2], blob)
					return ''
				}
				return ''
			},
			connector: {
				list: async () => [ready(B)],
				call: async (_id, verb) => {
					order.push(verb)
					if (verb === 'lxc-list') return '[]'
					if (verb === 'lxc-status') return JSON.stringify({available: true})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-allow-backups' || verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
					throw new Error(`unexpected ${verb}`)
				},
			},
		})
		const result = await containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'})
		assert.deepEqual(result, {name: 'web', hostId: B})
		assert.equal(order.includes('allow'), false)
		assert.equal(order.includes('export'), true)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a blocked backup leaves the container running', async () => {
	const order = []
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-move-block-'))
	const containers = createContainers({
		backupsDir: dir,
		allowBackups: async () => {
			order.push('allow')
			throw new Error('Unknown action: incus-allow-backups')
		},
		run: async (args) => {
			order.push(args[0])
			if (args[0] === 'list') return JSON.stringify([WEB_RUNNING])
			if (args[0] === 'export') throw Object.assign(new Error('incus exited 1'), {stderr: 'Error: Fetch instance backup file: Project "user-1000" doesn\'t allow for backup creation'})
			return ''
		},
		connector: {
			list: async () => [ready(B)],
			call: async (_id, verb) => {
				order.push(verb)
				if (verb === 'lxc-list') return '[]'
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'offline'}),
		/machines-add-lxc/,
	)
	assert.equal(order.includes('stop'), false)
	assert.equal(order.includes('pause'), false)
	assert.equal(order.includes('export'), false)
})

test('a computer that cannot allow backups is refused before the container stops', async () => {
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb) => {
				calls.push({id, verb})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB_RUNNING] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups' && id === B) throw new Error('Run machines-add-lxc again on this computer so containers can be moved.')
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}),
		/has to allow container moves/,
	)
	assert.equal(calls.some((c) => c.verb === 'lxc-stop'), false)
	assert.equal(calls.some((c) => c.verb === 'lxc-pause'), false)
	assert.equal(calls.some((c) => c.verb === 'lxc-backup'), false)
})

test('a container move answers once its transfer exists and keeps copying', async () => {
	const events = []
	let releaseBackup
	const backupHeld = new Promise((resolve) => {
		releaseBackup = resolve
	})
	const blob = Buffer.from('export-bytes')
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				events.push(['call', verb])
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [WEB] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') {
					await backupHeld
					return JSON.stringify({file: args.file})
				}
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: blob.length})
				}
				if (verb === 'lxc-backup-chunk') {
					const slice = blob.subarray(args.offset, args.offset + args.length)
					return JSON.stringify({data: slice.toString('base64'), bytes: slice.length})
				}
				if (verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	containers.bindJobs({
		begin: async () => {
			events.push(['begin'])
			return {id: '0123456789abcdef'}
		},
		progress: async () => {},
		finish: async (_auth, id, ok) => {
			events.push(['finish', id, ok])
		},
	})
	const ctx = {req: {}, auth: {userId: 'owner'}}
	const result = await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}, ctx)
	assert.deepEqual(result, {name: 'web', hostId: B, jobId: '0123456789abcdef'})
	assert.equal(events.some((event) => event[0] === 'begin'), true)
	assert.equal(events.some((event) => event[1] === 'lxc-backup'), false)
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}, ctx),
		/already moving/,
	)
	releaseBackup()
	const start = Date.now()
	while (!events.some((event) => event[0] === 'finish')) {
		if (Date.now() - start > 5000) throw new Error('the move did not finish after the screen left')
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
	assert.deepEqual(events.find((event) => event[0] === 'finish'), ['finish', '0123456789abcdef', true])
	assert.equal(events.some((event) => event[0] === 'call' && event[1] === 'lxc-delete'), true)
})

const MEDIA = {
	name: 'web',
	type: 'container',
	status: 'Stopped',
	config: {},
	devices: {
		root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web'},
		media: {type: 'disk', path: '/media', source: '/mnt/media/movies'},
	},
	expanded_devices: {root: {type: 'disk', path: '/', source: '/var/lib/incus/containers/web', size: '8GiB'}},
}

function mediaContainers(onCall) {
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [ready(A), ready(B)],
			call: async (id, verb, args) => {
				calls.push({id, verb, args})
				const answered = onCall?.(id, verb, args)
				if (answered !== undefined) return answered
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [MEDIA] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				if (verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
				if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
				if (verb === 'lxc-backup-stat') {
					if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
					return JSON.stringify({size: 4})
				}
				if (verb === 'lxc-backup-chunk') return JSON.stringify({data: Buffer.from('data').toString('base64'), bytes: 4})
				if (verb === 'lxc-backup-put' || verb === 'lxc-restore-backup' || verb === 'lxc-delete' || verb === 'lxc-delete-backup' || verb === 'lxc-disk-add') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	return {calls, containers}
}

test('a container move preview keeps the guest folder and the device name', async () => {
	const {containers} = mediaContainers()
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.lent?.[0]?.device, 'media')
	assert.equal(preview.lent?.[0]?.guestPath, '/media')
})

test('move the disk yourself mounts the folder the new computer confirmed', async () => {
	const {calls, containers} = mediaContainers((id, verb) => {
		if (verb === 'app-storage-check' && id === B) {
			return JSON.stringify({places: [{id: 'folder:/mnt/media/movies', exists: true, directory: true, refused: false, resolved: '/mnt/new/movies', freeBytes: 10}], sizes: [], devices: []})
		}
	})
	const result = await containers.procedures['containers.move'].run({
		name: 'web',
		hostId: A,
		toHostId: B,
		mode: 'offline',
		choice: 'relocate',
		destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
	})
	assert.deepEqual(result, {name: 'web', hostId: B})
	const restore = calls.findIndex((call) => call.verb === 'lxc-restore-backup' && call.id === B)
	const added = calls.find((call) => call.verb === 'lxc-disk-add' && call.id === B)
	assert.equal(restore >= 0 && calls.indexOf(added) > restore, true)
	assert.equal(added.args.source, '/mnt/new/movies')
	assert.equal(added.args.path, '/media')
	assert.equal(added.args.device, 'media')
	assert.equal(added.args.name, 'web')
})

test('start now leaves the container host folder off the new computer', async () => {
	const {calls, containers} = mediaContainers()
	await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline', choice: 'start'})
	assert.equal(calls.some((call) => call.verb === 'lxc-disk-add'), false)
	assert.equal(calls.some((call) => call.verb === 'lxc-restore-backup'), true)
})

test('copy the files sends the container folder before the container starts', async () => {
	const {calls, containers} = mediaContainers((id, verb, args) => {
		if (verb === 'app-storage-check') {
			if (args?.sizes?.length) return JSON.stringify({places: [], sizes: args.sizes.map((item) => ({id: item.id, bytes: 4})), devices: []})
			if (args?.places?.length) return JSON.stringify({places: args.places.map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 1000})), sizes: [], devices: []})
		}
		if (verb === 'app-folder-pack' && id === A) return JSON.stringify({file: 'folder--1.tar.gz', size: 4})
		if (verb === 'app-export-chunk') return JSON.stringify({data: Buffer.from('clip').toString('base64'), bytes: 4})
		if (verb === 'app-folder-begin' && id === B) return JSON.stringify({file: 'folder--2.tar.gz'})
		if (verb === 'app-import-chunk' || verb === 'app-export-delete') return JSON.stringify({ok: true})
		if (verb === 'app-folder-unpack') return JSON.stringify({ok: true, files: ['clip.bin']})
	})
	await containers.procedures['containers.move'].run({
		name: 'web',
		hostId: A,
		toHostId: B,
		mode: 'offline',
		choice: 'copy',
		destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
	})
	const pack = calls.find((call) => call.verb === 'app-folder-pack')
	const unpack = calls.find((call) => call.verb === 'app-folder-unpack')
	const added = calls.find((call) => call.verb === 'lxc-disk-add')
	assert.equal(pack?.id, A)
	assert.equal(pack?.args?.path, '/mnt/media/movies')
	assert.equal(unpack?.id, B)
	assert.equal(unpack?.args?.path, '/mnt/new/movies')
	assert.equal(calls.indexOf(unpack) < calls.indexOf(added), true)
	assert.equal(added?.args?.source, '/mnt/new/movies')
	assert.equal(calls.some((call) => call.verb === 'lxc-start' && calls.indexOf(call) < calls.indexOf(unpack)), false)
	assert.equal(calls.some((call) => call.verb === 'lxc-delete' && call.id === A), true)
})

test('a failed folder copy removes the partial container and the files it wrote', async () => {
	const {calls, containers} = mediaContainers((id, verb, args) => {
		if (verb === 'app-storage-check') {
			if (args?.sizes?.length) return JSON.stringify({places: [], sizes: args.sizes.map((item) => ({id: item.id, bytes: 4})), devices: []})
			if (args?.places?.length) return JSON.stringify({places: args.places.map((item) => ({id: item.id, exists: true, directory: true, refused: false, resolved: item.path, freeBytes: 1000})), sizes: [], devices: []})
		}
		if (verb === 'app-folder-pack' && id === A) return JSON.stringify({file: 'folder--1.tar.gz', size: 4})
		if (verb === 'app-export-chunk') return JSON.stringify({data: Buffer.from('clip').toString('base64'), bytes: 4})
		if (verb === 'app-folder-begin' && id === B) return JSON.stringify({file: 'folder--2.tar.gz'})
		if (verb === 'app-import-chunk' || verb === 'app-export-delete' || verb === 'app-folder-clear') return JSON.stringify({ok: true})
		if (verb === 'app-folder-unpack') return JSON.stringify({ok: true, files: ['clip.bin']})
		if (verb === 'lxc-disk-add') throw new Error('mount failed')
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({
			name: 'web',
			hostId: A,
			toHostId: B,
			mode: 'offline',
			choice: 'copy',
			destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
		}),
		/mount failed/,
	)
	const cleared = calls.find((call) => call.verb === 'app-folder-clear')
	assert.equal(cleared?.id, B)
	assert.equal(cleared?.args?.path, '/mnt/new/movies')
	assert.deepEqual(cleared?.args?.files, ['clip.bin'])
	assert.equal(calls.some((call) => call.verb === 'lxc-delete' && call.id === B), true)
	assert.equal(calls.some((call) => call.verb === 'lxc-delete' && call.id === A), false)
	assert.equal(calls.some((call) => call.verb === 'lxc-start' && call.id === A), true)
})

test('cancel starts the container and checks the host folder is still attached', async () => {
	const {calls, containers} = mediaContainers((_id, verb) => {
		if (verb === 'lxc-start') return JSON.stringify({ok: true})
	})
	const back = await containers.procedures['containers.moveCancel'].run({
		name: 'web',
		hostId: A,
		expected: {hostId: A, paths: ['/mnt/media/movies'], devices: []},
	})
	assert.equal(back.ok, true)
	assert.equal(calls.some((call) => call.verb === 'lxc-start' && call.id === A), true)
	assert.equal(calls.some((call) => call.verb === 'lxc-list' && call.id === A), true)
	assert.equal(calls.some((call) => call.verb === 'lxc-delete'), false)
	const changed = await containers.procedures['containers.moveCancel'].run({
		name: 'web',
		hostId: A,
		expected: {hostId: A, paths: [], devices: []},
	})
	assert.equal(changed.ok, false)
})

test('a failed move of the disk starts the container on the old computer', async () => {
	const {calls, containers} = mediaContainers((_id, verb) => {
		if (verb === 'app-storage-check') return JSON.stringify({places: [{id: 'folder:/mnt/media/movies', exists: true, directory: true, refused: false, resolved: '/mnt/new/movies', freeBytes: 100}], sizes: [], devices: []})
		if (verb === 'lxc-restore-backup') throw new Error('import failed')
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({
			name: 'web', hostId: A, toHostId: B, mode: 'offline', choice: 'relocate',
			destinations: {'folder:/mnt/media/movies': '/mnt/new/movies'},
		}),
		/import failed/,
	)
	assert.equal(calls.some((call) => call.verb === 'lxc-start' && call.id === A), true)
	assert.equal(calls.some((call) => call.verb === 'lxc-delete' && call.id === A), false)
})

test('a container move waits until the new folder is confirmed', async () => {
	const {calls, containers} = mediaContainers()
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline', choice: 'relocate', destinations: {}}),
		/isn’t ready/,
	)
	assert.equal(calls.some((call) => call.verb === 'lxc-backup'), false)
	assert.equal(calls.some((call) => call.verb === 'lxc-disk-add'), false)
})
