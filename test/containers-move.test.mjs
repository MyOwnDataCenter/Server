import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConnector} from '../omarchyd/connector.mjs'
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

const OPENSUSE_16 = {...WEB, config: {'image.os': 'opensuse', 'image.release': '16.1'}}
const GRANT_FLAGS = ['cx16', 'lahf_lm', 'pni', 'ssse3', 'sse4_1']
const V2_FLAGS = [...GRANT_FLAGS, 'popcnt', 'sse4_2']

test('movePreview blocks OpenSUSE 16 when the destination processor lacks x86-64-v2', async () => {
	const containers = mod([
		ready(A, {info: {cpuFlags: V2_FLAGS}}),
		ready(B, {info: {cpuFlags: GRANT_FLAGS}}),
	], {[A]: [OPENSUSE_16]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, false)
	assert.equal(preview.live.ok, false)
	assert.match(preview.offline.warnings.join(' '), /processor/i)
	assert.match(preview.live.reason, /processor/i)
})

test('movePreview allows OpenSUSE 16 when the destination processor has x86-64-v2', async () => {
	const containers = mod([
		ready(A, {info: {cpuFlags: V2_FLAGS}}),
		ready(B, {info: {cpuFlags: V2_FLAGS}}),
	], {[A]: [OPENSUSE_16]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, true)
	assert.equal(preview.live.ok, true)
})

test('movePreview allows OpenSUSE 16 onto an ARM computer', async () => {
	const containers = mod([
		ready(A, {info: {arch: 'aarch64', cpuFlags: ['fp', 'asimd']}}),
		ready(B, {info: {arch: 'aarch64', cpuFlags: ['fp', 'asimd', 'aes']}}),
	], {[A]: [OPENSUSE_16]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, true)
	assert.equal(preview.live.ok, true)
})

test('movePreview allows a 32-bit container on a matching 64-bit computer', async () => {
	const guest = {...WEB, architecture: 'i686', config: {'image.os': 'debian', 'image.release': 'bookworm'}}
	const containers = mod([
		ready(A, {info: {arch: 'x86_64', cpuFlags: GRANT_FLAGS}}),
		ready(B, {info: {arch: 'x86_64', cpuFlags: GRANT_FLAGS}}),
	], {[A]: [guest]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, true)
	assert.equal(preview.live.ok, true)
})

test('movePreview refuses an x86 container on an ARM computer', async () => {
	const containers = mod([
		ready(A, {info: {arch: 'x86_64', cpuFlags: V2_FLAGS}}),
		ready(B, {info: {arch: 'aarch64', cpuFlags: ['fp', 'asimd']}}),
	], {[A]: [OPENSUSE_16]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, false)
	assert.equal(preview.live.ok, false)
	assert.match(preview.offline.warnings.join(' '), /processor/i)
})

test('movePreview keeps the offline reason when the destination processor also cannot run the container', async () => {
	const containers = mod([
		ready(A, {info: {arch: 'x86_64', cpuFlags: V2_FLAGS}}),
		ready(B, {online: false, info: {arch: 'x86_64', cpuFlags: GRANT_FLAGS}}),
	], {[A]: [OPENSUSE_16]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, false)
	assert.match(preview.offline.warnings.join(' '), /offline/i)
	assert.match(preview.offline.warnings.join(' '), /processor/i)
	assert.equal(preview.live.ok, false)
	assert.match(preview.live.reason, /offline/i)
	assert.doesNotMatch(preview.live.reason, /processor/i)
})

test('movePreview still allows Debian onto a processor that lacks x86-64-v2', async () => {
	const debian = {...WEB, config: {'image.os': 'debian', 'image.release': 'bookworm'}}
	const containers = mod([
		ready(A, {info: {cpuFlags: V2_FLAGS}}),
		ready(B, {info: {cpuFlags: GRANT_FLAGS}}),
	], {[A]: [debian]})
	const preview = await containers.procedures['containers.movePreview'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
	assert.equal(preview.offline.ok, true)
})

test('a container move refuses OpenSUSE 16 before copying when the destination processor cannot run it', async () => {
	const calls = []
	const containers = createContainers({
		run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
		connector: {
			list: async () => [
				ready(A, {info: {cpuFlags: V2_FLAGS}}),
				ready(B, {info: {cpuFlags: GRANT_FLAGS}}),
			],
			call: async (id, verb) => {
				calls.push({id, verb})
				if (verb === 'lxc-list') return JSON.stringify(id === A ? [OPENSUSE_16] : [])
				if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
				if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
				throw new Error(`unexpected ${verb}`)
			},
		},
	})
	await assert.rejects(
		() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}),
		(error) => error.code === 'PRECONDITION_FAILED' && /processor/i.test(error.message),
	)
	assert.equal(calls.some((call) => call.verb === 'lxc-backup' || call.verb === 'lxc-stop'), false)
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

const mdnsMask = (args) => args?.[0] === 'exec' && args.includes('systemctl') && args.includes('mask') && args.includes('avahi-daemon.service')

function localMoveIncus({list = []} = {}) {
	const calls = []
	const cts = new Map(list.map((row) => [row.name, {...row, config: {...(row.config ?? {})}, devices: {...(row.devices ?? {})}}]))
	const run = async (args) => {
		calls.push(args)
		const [cmd, ...rest] = args
		if (cmd === 'list') return JSON.stringify([...cts.values()])
		if (cmd === 'info' || (cmd === 'query' && rest[0] === '/1.0')) return JSON.stringify({environment: {server_version: '6.8', project: 'user-1000'}})
		if (cmd === 'project' && rest[0] === 'get') return 'allow\n'
		if (cmd === 'pause') {
			const row = cts.get(rest[0])
			if (row) row.status = 'Frozen'
			return ''
		}
		if (cmd === 'start' || cmd === 'restart') {
			const row = cts.get(rest[0])
			if (row) row.status = 'Running'
			return ''
		}
		if (cmd === 'stop') {
			const row = cts.get(rest[0])
			if (row) row.status = 'Stopped'
			return ''
		}
		if (cmd === 'delete') {
			cts.delete(rest[0])
			return ''
		}
		if (cmd === 'init') {
			const config = {}
			for (let i = 2; i < rest.length; i++) {
				if (rest[i] === '--config') {
					const [k, ...v] = String(rest[++i] ?? '').split('=')
					config[k] = v.join('=')
				}
			}
			cts.set(rest[1], {name: rest[1], type: 'container', status: 'Stopped', config: {...config, 'image.os': config['image.os'] || 'Debian'}, devices: {}, expanded_devices: {root: {size: '8GiB'}}})
			return ''
		}
		if (cmd === 'config' && rest[0] === 'set') {
			const row = cts.get(rest[1])
			if (row) for (const kv of rest.slice(2)) row.config[kv.split('=')[0]] = kv.slice(kv.indexOf('=') + 1)
			return ''
		}
		if (cmd === 'exec') return ''
		return ''
	}
	return {run, calls, cts}
}

async function writePlainBackup(dir, file) {
	const work = await mkdtemp(join(os.tmpdir(), 'ct-move-bak-'))
	try {
		await mkdir(join(work, 'backup', 'container', 'rootfs', 'etc'), {recursive: true})
		await writeFile(join(work, 'backup', 'container', 'backup.yaml'), `container:
  architecture: x86_64
  config:
    image.os: Debian
  devices:
    root:
      size: 8GiB
      type: disk
`)
		await writeFile(join(work, 'backup', 'container', 'rootfs', 'etc', 'hostname'), 'web\n')
		execFileSync('tar', ['-czf', join(dir, file), '-C', work, 'backup'])
	} finally {
		await rm(work, {recursive: true, force: true})
	}
}

test('cancel on this server starts a switch-off container and masks Avahi', async () => {
	const incus = localMoveIncus({list: [{name: 'web', type: 'container', status: 'Stopped', config: {'image.os': 'Debian'}, devices: {}, expanded_devices: {root: {size: '8GiB'}}}]})
	const containers = createContainers({serverHostname: () => 'web', run: incus.run})
	const back = await containers.procedures['containers.moveCancel'].run({name: 'web', expected: {hostId: 'server', paths: [], devices: []}})
	assert.equal(back.ok, true)
	assert.equal(incus.calls.some((args) => args[0] === 'start' && args[1] === 'web'), true)
	assert.equal(incus.calls.some(mdnsMask), true, 'move cancel must apply start-time mDNS protection')
})

test('a failed live move wakes a switch-off container on this server and masks Avahi', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-move-wake-'))
	const blob = Buffer.from('export-bytes')
	try {
		const incus = localMoveIncus({list: [{...WEB_RUNNING, config: {'image.os': 'Debian'}}]})
		const run = async (args) => {
			if (args[0] === 'export') {
				await writeFile(args[2], blob)
				return ''
			}
			return incus.run(args)
		}
		const containers = createContainers({serverHostname: () => 'web', 
			backupsDir: dir,
			run,
			connector: {
				list: async () => [ready(B)],
				call: async (_id, verb, args) => {
					if (verb === 'lxc-list') return '[]'
					if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-allow-backups' || verb === 'lxc-backup-put' || verb === 'lxc-delete-backup') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') throw new Error('import failed')
					throw new Error(`unexpected ${verb}`)
				},
			},
		})
		await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', toHostId: B, mode: 'live'}), /import failed/)
		assert.equal(incus.calls.some((args) => args[0] === 'start' && args[1] === 'web'), true)
		assert.equal(incus.calls.some(mdnsMask), true, 'failed-move wake must apply start-time mDNS protection')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a live move onto this server starts the destination and masks Avahi', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'ct-move-dest-'))
	const backupDir = await mkdtemp(join(os.tmpdir(), 'ct-move-src-'))
	try {
		const file = 'web--src.tar.gz'
		await writePlainBackup(backupDir, file)
		const blob = await (await import('node:fs/promises')).readFile(join(backupDir, file))
		const incus = localMoveIncus()
		const containers = createContainers({serverHostname: () => 'web', 
			backupsDir: dir,
			run: incus.run,
			connector: {
				list: async () => [ready(A)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(id === A ? [{...WEB_RUNNING, config: {'image.os': 'Debian'}}] : [])
					if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-pause' || verb === 'lxc-start' || verb === 'lxc-delete' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-backup') return JSON.stringify({file: args.file})
					if (verb === 'lxc-backup-stat') {
						if (String(args?.file ?? '').endsWith('.sha256')) throw new Error('No such backup')
						return JSON.stringify({size: blob.length})
					}
					if (verb === 'lxc-backup-chunk') {
						const slice = blob.subarray(args.offset, args.offset + args.length)
						return JSON.stringify({data: slice.toString('base64'), bytes: slice.length})
					}
					throw new Error(`unexpected ${verb}`)
				},
			},
		})
		const result = await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: 'server', mode: 'live'})
		assert.deepEqual(result, {name: 'web', hostId: 'server'})
		assert.equal(incus.calls.some((args) => args[0] === 'start' && args[1] === 'web'), true)
		assert.equal(incus.calls.some(mdnsMask), true, 'live move dest start must apply start-time mDNS protection')
	} finally {
		await rm(dir, {recursive: true, force: true})
		await rm(backupDir, {recursive: true, force: true})
	}
})

test('a moved container keeps its connector on the new computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {
		[A]: [WEB],
		[B]: [],
	}
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(hosts[id] ?? [])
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		const result = await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		assert.deepEqual(result, {name: 'web', hostId: B})
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, B)
		swarm.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed container move leaves its connector on the source computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-fail-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {
		[A]: [WEB],
		[B]: [],
	}
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(hosts[id] ?? [])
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete' && id === A) throw new Error('source delete failed')
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}), /source delete failed/)
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, A)
		swarm.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a list that started before the container arrived keeps its connector on the new computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-stale-list-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {
		[A]: [WEB],
		[B]: [],
	}
	let restored = false
	let takeStaleDestList = false
	const staleDestListStarted = Promise.withResolvers()
	const releaseStaleDestList = Promise.withResolvers()
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') {
						if (id === B && takeStaleDestList) {
							takeStaleDestList = false
							staleDestListStarted.resolve()
							await releaseStaleDestList.promise
							return JSON.stringify([])
						}
						return JSON.stringify(hosts[id] ?? [])
					}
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						restored = true
						takeStaleDestList = true
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: async (name, fromHostId, toHostId) => {
					await staleDestListStarted.promise
					const changed = await swarm.retargetContainerHost(name, fromHostId, toHostId)
					releaseStaleDestList.resolve()
					return changed
				},
			},
		})
		const moving = containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		const started = Date.now()
		while (!restored) {
			if (Date.now() - started > 5_000) throw new Error('restore did not start')
			await new Promise((resolve) => setTimeout(resolve, 5))
		}
		const listing = containers.procedures['containers.list'].run()
		const result = await moving
		assert.deepEqual(result, {name: 'web', hostId: B})
		await listing
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, B)
		swarm.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed connector host save leaves the connector on the source computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-save-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {
		[A]: [WEB],
		[B]: [],
	}
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		await swarm.procedures['swarm.list'].run()
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(hosts[id] ?? [])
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						await chmod(dataDir, 0o555)
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}))
		await chmod(dataDir, 0o755)
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, A)
		swarm.close?.()
	} finally {
		await chmod(dataDir, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('a later failed move does not drop a connector still waiting on the new computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-hold-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {[A]: [WEB], [B]: []}
	let hideDest = false
	let refuseDest = false
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(id === B && hideDest ? [] : (hosts[id] ?? []))
					if (verb === 'lxc-status' && id === B && refuseDest) return JSON.stringify({available: false, version: '6.8'})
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						hideDest = true
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		hosts[A] = [WEB]
		refuseDest = true
		await assert.rejects(() => containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'}))
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, B)
		swarm.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('releasing one finished move keeps another container connector still held on that computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-other-hold-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const API = {...WEB, name: 'api'}
	const hosts = {[A]: [WEB, API], [B]: []}
	const hidden = new Set()
	let blockApi = false
	const apiBackupStarted = Promise.withResolvers()
	const releaseApiBackup = Promise.withResolvers()
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
				{id: 'dddddddddddd', name: 'api', keyHash: 'aa', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'api', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') {
						const rows = hosts[id] ?? []
						return JSON.stringify(rows.filter((row) => !hidden.has(row.name)))
					}
					if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-backup') {
						if (blockApi && args?.name === 'api') {
							apiBackupStarted.resolve()
							await releaseApiBackup.promise
						}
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						const row = args?.name === 'api' || String(args?.file ?? '').startsWith('api--') ? API : WEB
						hosts[id] = [...(hosts[id] ?? []).filter((item) => item.name !== row.name), row]
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		blockApi = true
		const moving = containers.procedures['containers.move'].run({name: 'api', hostId: A, toHostId: B, mode: 'offline'})
		await apiBackupStarted.promise
		await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		hidden.add('web')
		hidden.add('api')
		await swarm.retargetContainerHost('api', A, B)
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'api')
		assert.equal(kept?.id, 'dddddddddddd')
		assert.equal(kept?.containerHost, B)
		hidden.delete('web')
		hidden.delete('api')
		releaseApiBackup.resolve()
		await moving
		swarm.close?.()
	} finally {
		releaseApiBackup.resolve()
		await rm(root, {recursive: true, force: true})
	}
})

test('a failed move does not clear a connector hold another move still needs', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-shared-hold-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const C = 'ffffffffffff'
	const hosts = {[A]: [WEB], [C]: [WEB], [B]: []}
	let blockFirst = false
	const firstBackupStarted = Promise.withResolvers()
	const releaseFirstBackup = Promise.withResolvers()
	let reverseFails = false
	let failSourceDelete = false
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: C, name: 'gamma', keyHash: 'ce', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: C},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B), ready(C)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(hosts[id] ?? [])
					if (verb === 'lxc-status') return JSON.stringify({available: true, version: '6.8'})
					if (verb === 'lxc-migrate-probe') return JSON.stringify({ok: true})
					if (verb === 'lxc-backup') {
						if (id === A && blockFirst) {
							firstBackupStarted.resolve()
							await releaseFirstBackup.promise
							throw new Error('backup stopped')
						}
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						if (failSourceDelete && id === C) throw new Error('could not remove the source')
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: async (name, fromHostId, toHostId) => {
					if (reverseFails && fromHostId === B) throw new Error('could not save the connector host')
					return swarm.retargetContainerHost(name, fromHostId, toHostId)
				},
			},
		})
		blockFirst = true
		const first = containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		const firstFailed = assert.rejects(() => first)
		await firstBackupStarted.promise
		reverseFails = true
		failSourceDelete = true
		const second = containers.procedures['containers.move'].run({name: 'web', hostId: C, toHostId: B, mode: 'offline'})
		await assert.rejects(() => second)
		releaseFirstBackup.resolve()
		await firstFailed
		hosts[A] = []
		hosts[B] = []
		hosts[C] = []
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept?.id, 'cccccccccccc')
		assert.equal(kept?.containerHost, B)
		swarm.close?.()
	} finally {
		releaseFirstBackup.resolve()
		await rm(root, {recursive: true, force: true})
	}
})

test('a moved container connector is released after the container is gone', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'ct-move-connector-gone-'))
	const dataDir = join(root, 'data')
	const blob = Buffer.from('export-bytes')
	const hosts = {[A]: [WEB], [B]: []}
	let hideDest = false
	try {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({
			agents: [
				{id: A, name: 'alpha', keyHash: 'ab', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: B, name: 'beta', keyHash: 'cd', allowed: {containers: true}, on: {containers: true}, enrolledAt: 1, lastSeen: 1},
				{id: 'cccccccccccc', name: 'web', keyHash: 'ef', allowed: {terminal: true}, on: {terminal: true}, enrolledAt: 1, lastSeen: 1, containerOf: 'web', containerHost: A},
			],
		}))
		const swarm = createConnector({dataDir, tlsDir: dataDir, now: () => 10_000})
		const containers = createContainers({
			run: async (args) => (args[0] === 'list' ? '[]' : args[0] === 'info' ? JSON.stringify({environment: {server_version: '6.8'}}) : ''),
			connector: {
				list: async () => [ready(A), ready(B)],
				call: async (id, verb, args) => {
					if (verb === 'lxc-list') return JSON.stringify(id === B && hideDest ? [] : (hosts[id] ?? []))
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
					if (verb === 'lxc-backup-put' || verb === 'lxc-delete-backup' || verb === 'lxc-allow-backups') return JSON.stringify({ok: true})
					if (verb === 'lxc-restore-backup') {
						hosts[id] = [WEB]
						hideDest = true
						return JSON.stringify({ok: true})
					}
					if (verb === 'lxc-delete') {
						hosts[id] = (hosts[id] ?? []).filter((row) => row.name !== args.name)
						return JSON.stringify({ok: true})
					}
					throw new Error(`unexpected ${verb}`)
				},
				releaseAbsentContainers: (names, hostId) => swarm.releaseAbsentContainers(names, hostId),
				retargetContainerHost: (name, fromHostId, toHostId) => swarm.retargetContainerHost(name, fromHostId, toHostId),
			},
		})
		await containers.procedures['containers.move'].run({name: 'web', hostId: A, toHostId: B, mode: 'offline'})
		hosts[B] = []
		await containers.procedures['containers.list'].run()
		await containers.procedures['containers.list'].run()
		const kept = (await swarm.procedures['swarm.list'].run()).find((row) => row.containerOf === 'web')
		assert.equal(kept, undefined)
		swarm.close?.()
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
