// Removing a joined computer can also drop its virtual machines and containers.
import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import WebSocket from 'ws'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'
import {ALLOWED, SLOW, timeoutFor} from '../server/app.mjs'

const HOST = 'aabbccddeeff'
const OTHER = '112233445566'
const OPEN_VM = 'aaaa1111'
const KEEP_VM = 'bbbb2222'
const GUEST_AGENT = '111111111111'
const CT_AGENT = '222222222222'
const sha = (value) => createHash('sha256').update(String(value)).digest('hex')

function key() {
	return randomBytes(32).toString('base64url')
}

function agent(id, name, secret, extra = {}) {
	return {
		id,
		name,
		keyHash: sha(secret),
		allowed: {terminal: true, files: true, vms: true, containers: true, manage: true},
		on: {terminal: true, files: true, vms: true, containers: true, manage: true},
		enrolledAt: 1,
		lastSeen: 1,
		info: {hostname: name, os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'},
		...extra,
	}
}

function machine(id, name, extra = {}) {
	return {
		id,
		name,
		hostId: HOST,
		osId: 'debian-12',
		cores: 1,
		memoryGb: 1,
		memoryMb: 1024,
		diskSizeGb: 8,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		boot: ['disk0'],
		state: 'stopped',
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: 'disk.qcow2', device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]},
		options: extra.protected ? {protection: true} : {},
		...extra,
	}
}

function containerRow(name, protectedFlag) {
	return {
		name,
		type: 'container',
		status: 'Stopped',
		config: protectedFlag ? {'security.protection.delete': 'true'} : {},
		devices: {},
		expanded_devices: {root: {type: 'disk', path: '/', size: '8GiB'}},
	}
}

async function until(fn, ms = 4000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 20))
	}
}

async function boot({online = false, includeGuestAgents = true, otherOffline = false, failUndefine = '', failUnnameWrite = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'destroyed-guests-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const hostKey = key()
	const guestKey = key()
	const ctKey = key()
	const otherKey = key()
	const remote = new Map([
		['web', containerRow('web', false)],
		['vault', containerRow('vault', true)],
	])
	const calls = []
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(root, 'kvm'), '')
	await writeFile(join(home, 'keep-backup.txt'), 'home backup stays\n')
	await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({
		machines: [
			machine(OPEN_VM, 'Open box'),
			machine(KEEP_VM, 'Kept box', {protected: true, options: {protection: true}}),
		],
	}))
	const agents = [agent(HOST, 'Jules', hostKey)]
	if (otherOffline) agents.push(agent(OTHER, 'Other', otherKey))
	if (includeGuestAgents) {
		agents.push(agent(GUEST_AGENT, 'Open box', guestKey, {guestOf: OPEN_VM}))
		agents.push(agent(CT_AGENT, 'web', ctKey, {containerOf: 'web', containerHost: HOST}))
	}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents}))
	await ensureTls({dir: join(dataDir, 'tls')})
	const accounts = await openAccounts(dataDir)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const d = await startOmarchyd({
		port: 0,
		dataDir,
		home,
		machineOptions: {
			kvmDevice: join(root, 'kvm'),
			run: async (cmd, args) => {
				const a = args?.[0] === '-c' ? args.slice(2) : args
				if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
				if (cmd === 'virsh' && a?.[0] === '--version') return '10.0.0\n'
				if (cmd === 'qemu-img' && args?.[0] === 'info') return JSON.stringify({format: 'qcow2', 'virtual-size': 8 * 1024 ** 3, 'actual-size': 4096})
				if (cmd === 'qemu-img' && args?.[0] === '--version') return 'qemu-img version 9\n'
				return ''
			},
		},
		containerOptions: {
			run: async (args) => {
				if (args?.[0] === 'list') return '[]'
				if (args?.[0] === 'query' && args?.[1] === '/1.0') return JSON.stringify({environment: {server_version: '6.8', project: 'default'}})
				return ''
			},
		},
		updaterOptions: {autoCheck: false},
	})
	const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {
		method: 'POST',
		headers: {'content-type': 'application/json'},
		body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}}),
	})).json()
	const auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	const call = async (path, input, kind = 'query') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const body = await (await fetch(url, init)).json()
		if (body.error) throw Object.assign(new Error(body.error.message ?? JSON.stringify(body.error)), {code: body.error.data?.code ?? body.error.code})
		return body.result.data
	}
	let ws = null
	if (online) {
		const port = new URL(d.url).port
		ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${HOST}:${hostKey}`}})
		ws.on('message', async (raw) => {
			const msg = JSON.parse(String(raw))
			if (msg.op !== 'call') return
			calls.push({name: msg.name, args: msg.args})
			let data = true
			if (msg.name === 'vm-state') data = {[`omarchy-${OPEN_VM}`]: 'shut off', [`omarchy-${KEEP_VM}`]: 'shut off'}
			else if (msg.name === 'lxc-list') data = JSON.stringify([...remote.values()])
			else if (msg.name === 'lxc-delete') {
				remote.delete(String(msg.args?.name ?? ''))
				data = JSON.stringify({ok: true})
			} else if (msg.name === 'vm-undefine') {
				if (failUndefine && String(msg.args?.guestId ?? '') === failUndefine) {
					if (failUnnameWrite) await chmod(dataDir, 0o555)
					ws.send(JSON.stringify({op: 'result', id: msg.id, ok: false, error: 'undefine failed'}))
					return
				}
				data = 'ok'
			}
			ws.send(JSON.stringify({op: 'result', id: msg.id, ok: true, data}))
		})
		await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)))
		await until(async () => (await call('swarm.list')).find((row) => row.id === HOST)?.online === true)
	}
	const close = async () => {
		ws?.terminate()
		await d.close()
		await rm(root, {recursive: true, force: true})
	}
	return {root, dataDir, home, d, call, close, calls, hostKey, guestKey, ctKey, remote}
}

test('swarm.remove is a slow mutation in the web backend and the browser client', async () => {
	assert.equal(ALLOWED['swarm.remove'], 'mutation')
	assert.equal(SLOW.has('swarm.remove'), true)
	assert.equal(timeoutFor('swarm.remove'), 30 * 60 * 1000)
	assert.equal(SLOW.has('machines.uninstall'), true)
	const api = await readFile(new URL('../web/src/api.ts', import.meta.url), 'utf8')
	const slowRpc = api.match(/const SLOW_RPC = new Set\(\[([\s\S]*?)\]\)/)
	assert.ok(slowRpc, 'SLOW_RPC set')
	assert.match(slowRpc[1], /'swarm\.remove'/)
	assert.match(slowRpc[1], /'machines\.uninstall'/)
})

test('swarm.removePreview is a web query and reports guests for that computer', async () => {
	assert.equal(ALLOWED['swarm.removePreview'], 'query')
	const online = await boot({online: true})
	try {
		const preview = await online.call('swarm.removePreview', {id: HOST})
		assert.deepEqual(preview.vms.map((row) => ({id: row.id, name: row.name, protected: row.protected === true})).sort((a, b) => a.id.localeCompare(b.id)), [
			{id: OPEN_VM, name: 'Open box', protected: false},
			{id: KEEP_VM, name: 'Kept box', protected: true},
		])
		assert.equal(preview.containersKnown, true)
		assert.deepEqual(preview.containers.map((row) => ({name: row.name, protected: row.protected === true})).sort((a, b) => a.name.localeCompare(b.name)), [
			{name: 'vault', protected: true},
			{name: 'web', protected: false},
		])
	} finally {
		await online.close()
	}
	const offline = await boot({online: false})
	try {
		const preview = await offline.call('swarm.removePreview', {id: HOST})
		assert.equal(preview.vms.some((row) => row.id === OPEN_VM && row.protected !== true), true)
		assert.equal(preview.vms.some((row) => row.id === KEEP_VM && row.protected === true), true)
		assert.equal(preview.containers, null)
		assert.equal(preview.containersKnown, false)
	} finally {
		await offline.close()
	}
})

test('remove with also-remove drops unprotected guests and keeps protected ones', async () => {
	const env = await boot({online: true})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: false}, 'mutation')
		const machines = await env.call('machines.list')
		assert.equal(machines.some((row) => row.id === OPEN_VM), false)
		assert.equal(machines.some((row) => row.id === KEEP_VM), true)
		const containers = await env.call('containers.list')
		assert.equal(containers.some((row) => row.name === 'web' && (row.hostId || 'server') === HOST), false)
		assert.equal(env.remote.has('web'), false)
		assert.equal(env.remote.has('vault'), true)
		assert.equal(env.calls.some((row) => row.name === 'vm-undefine' && row.args?.guestId === OPEN_VM), true)
		assert.equal(env.calls.some((row) => row.name === 'vm-undefine' && row.args?.guestId === KEEP_VM), false)
		assert.equal(env.calls.some((row) => row.name === 'lxc-delete' && row.args?.name === 'web'), true)
		assert.equal(env.calls.some((row) => row.name === 'lxc-delete' && row.args?.name === 'vault'), false)
		const swarm = await env.call('swarm.list')
		assert.equal(swarm.some((row) => row.id === HOST), false)
		assert.equal(swarm.some((row) => row.id === GUEST_AGENT), false)
		assert.equal(swarm.some((row) => row.id === CT_AGENT), false)
		assert.equal(await readFile(join(env.home, 'keep-backup.txt'), 'utf8'), 'home backup stays\n')
		const note = JSON.parse(await readFile(join(env.dataDir, 'destroyed-guests.json'), 'utf8'))
		assert.equal(note.hosts.some((row) => row.id === HOST && row.name === 'Jules'), true)
		assert.equal(note.vms.some((row) => row.id === OPEN_VM && row.hostId === HOST), true)
		assert.equal(note.vms.some((row) => row.id === KEEP_VM), false)
		assert.equal(note.containers.some((row) => row.name === 'web' && row.hostId === HOST), true)
		assert.equal(note.containers.some((row) => row.name === 'vault'), false)
	} finally {
		await env.close()
	}
})

test('online also-remove drops that computer’s container connector when another computer is offline', async () => {
	const env = await boot({online: true, otherOffline: true})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: false}, 'mutation')
		const swarm = await env.call('swarm.list')
		assert.equal(swarm.some((row) => row.id === HOST), false)
		assert.equal(swarm.some((row) => row.id === CT_AGENT), false)
		assert.equal(swarm.some((row) => row.id === OTHER), true)
		assert.equal(env.remote.has('web'), false)
	} finally {
		await env.close()
	}
})

test('a guest dropped before also-remove fails stays on the destroyed note', async () => {
	const env = await boot({online: true, failUndefine: KEEP_VM})
	try {
		await assert.rejects(() => env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation'), /undefine failed/)
		assert.equal((await env.call('machines.list')).some((row) => row.id === OPEN_VM), false)
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === HOST), true)
		const note = JSON.parse(await readFile(join(env.dataDir, 'destroyed-guests.json'), 'utf8'))
		assert.equal(note.vms.some((row) => row.id === OPEN_VM && row.hostId === HOST), true)
		assert.equal(note.vms.some((row) => row.id === KEEP_VM), false)
		assert.equal(note.containers.some((row) => row.name === 'web' && row.hostId === HOST), false)
		assert.equal(note.containers.some((row) => row.name === 'vault' && row.hostId === HOST), false)
		assert.equal(note.agents.includes(CT_AGENT), false)
		assert.equal(env.remote.has('web'), true)
		assert.equal(env.remote.has('vault'), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === CT_AGENT), true)
		const pair = await env.call('swarm.pair', {machineId: OPEN_VM, terminal: true}, 'mutation')
		const enrolled = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: pair.token, info: {hostname: 'guest'}, abilities: {terminal: true}}),
		})
		assert.equal(enrolled.status, 401)
		const keepPair = await env.call('swarm.pair', {machineId: KEEP_VM, terminal: true}, 'mutation')
		const keepEnroll = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: keepPair.token, info: {hostname: 'kept'}, abilities: {terminal: true}}),
		})
		assert.equal(keepEnroll.status, 200)
		const webPair = await env.call('swarm.pair', {containerOf: 'web', containerHost: HOST, terminal: true}, 'mutation')
		const webEnroll = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: webPair.token, info: {hostname: 'web'}, abilities: {terminal: true}}),
		})
		assert.equal(webEnroll.status, 200)
		const port = new URL(env.d.url).port
		const status = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${CT_AGENT}:${env.ctKey}`}})
			ws.once('unexpected-response', (_q, res) => resolve(res.statusCode))
			ws.once('open', () => {
				ws.terminate()
				resolve(101)
			})
			ws.once('error', () => resolve(0))
		})
		assert.equal(status, 101)
	} finally {
		await env.close()
	}
})

test('a failed unname after a drop failure is reported', async () => {
	const env = await boot({online: true, failUndefine: KEEP_VM, failUnnameWrite: true})
	try {
		await assert.rejects(
			() => env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation'),
			(error) => {
				assert.match(String(error.message), /EACCES|EPERM|permission denied/i)
				assert.equal(/undefine failed/.test(String(error.message)), false)
				return true
			},
		)
		assert.equal((await env.call('machines.list')).some((row) => row.id === OPEN_VM), false)
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === HOST), true)
		const note = JSON.parse(await readFile(join(env.dataDir, 'destroyed-guests.json'), 'utf8'))
		assert.equal(note.vms.some((row) => row.id === OPEN_VM && row.hostId === HOST), true)
		assert.equal(note.vms.some((row) => row.id === KEEP_VM && row.hostId === HOST), true)
	} finally {
		await chmod(env.dataDir, 0o755).catch(() => {})
		await env.close()
	}
})

test('including protected removes protected guests too', async () => {
	const env = await boot({online: true})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation')
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), false)
		assert.equal(env.remote.has('vault'), false)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === HOST), false)
	} finally {
		await env.close()
	}
})

test('missing removeGuests still only cuts the computer off', async () => {
	const env = await boot({online: false})
	try {
		await env.call('swarm.remove', {id: HOST}, 'mutation')
		assert.equal((await env.call('machines.list')).some((row) => row.id === OPEN_VM), true)
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), true)
		const swarm = await env.call('swarm.list')
		assert.equal(swarm.some((row) => row.id === HOST), false)
		assert.equal(swarm.some((row) => row.id === GUEST_AGENT), true)
		assert.equal(swarm.some((row) => row.id === CT_AGENT), true)
	} finally {
		await env.close()
	}
})

test('offline also-remove without including protected leaves containers when protection is unknown', async () => {
	const env = await boot({online: false})
	try {
		const preview = await env.call('swarm.removePreview', {id: HOST})
		assert.equal(preview.containersKnown, false)
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: false}, 'mutation')
		const machines = await env.call('machines.list')
		assert.equal(machines.some((row) => row.id === OPEN_VM), false)
		assert.equal(machines.some((row) => row.id === KEEP_VM), true)
		const swarm = await env.call('swarm.list')
		assert.equal(swarm.some((row) => row.id === HOST), false)
		assert.equal(swarm.some((row) => row.id === CT_AGENT), true)
		assert.equal(swarm.some((row) => row.containerOf === 'web'), true)
		const note = JSON.parse(await readFile(join(env.dataDir, 'destroyed-guests.json'), 'utf8'))
		assert.equal(note.vms.some((row) => row.id === OPEN_VM), true)
		assert.equal(note.vms.some((row) => row.id === KEEP_VM), false)
		assert.equal(note.containers.length, 0)
	} finally {
		await env.close()
	}
})

test('offline also-remove with including protected drops that computer’s containers', async () => {
	const env = await boot({online: false})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation')
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), false)
		const swarm = await env.call('swarm.list')
		assert.equal(swarm.some((row) => row.id === CT_AGENT), false)
		const note = JSON.parse(await readFile(join(env.dataDir, 'destroyed-guests.json'), 'utf8'))
		assert.equal(note.containers.some((row) => row.name === 'web' && row.hostId === HOST), true)
	} finally {
		await env.close()
	}
})

test('a destroyed guest connector is refused on join', async () => {
	const env = await boot({online: false})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation')
		const pair = await env.call('swarm.pair', {machineId: OPEN_VM, terminal: true}, 'mutation')
		const enrolled = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: pair.token, info: {hostname: 'guest'}, abilities: {terminal: true}}),
		})
		assert.equal(enrolled.status, 401)
		const ctPair = await env.call('swarm.pair', {containerOf: 'web', containerHost: HOST, terminal: true}, 'mutation')
		const ctEnroll = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: ctPair.token, info: {hostname: 'web'}, abilities: {terminal: true}}),
		})
		assert.equal(ctEnroll.status, 401)
		const port = new URL(env.d.url).port
		const status = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${GUEST_AGENT}:${env.guestKey}`}})
			ws.once('unexpected-response', (_q, res) => resolve(res.statusCode))
			ws.once('open', () => {
				ws.terminate()
				resolve(101)
			})
			ws.once('error', () => resolve(0))
		})
		assert.equal(status, 401)
		const hostStatus = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${HOST}:${env.hostKey}`}})
			ws.once('unexpected-response', (_q, res) => resolve(res.statusCode))
			ws.once('open', () => {
				ws.terminate()
				resolve(101)
			})
			ws.once('error', () => resolve(0))
		})
		assert.equal(hostStatus, 401)
	} finally {
		await env.close()
	}
})

test('a failed destroyed-note write leaves the guests in place', async () => {
	const env = await boot({online: false})
	try {
		await chmod(env.dataDir, 0o555)
		await assert.rejects(() => env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation'))
		assert.equal((await env.call('machines.list')).some((row) => row.id === OPEN_VM), true)
		assert.equal((await env.call('machines.list')).some((row) => row.id === KEEP_VM), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === HOST), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === GUEST_AGENT), true)
		assert.equal((await env.call('swarm.list')).some((row) => row.id === CT_AGENT), true)
	} finally {
		await chmod(env.dataDir, 0o755).catch(() => {})
		await env.close()
	}
})

test('a damaged destroyed-guest note refuses join and reconnect and is left unchanged', async () => {
	const env = await boot({online: false})
	try {
		await env.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation')
		const damaged = '{"hosts":[{"id":"aabbccddeeff"'
		const file = join(env.dataDir, 'destroyed-guests.json')
		await writeFile(file, damaged)
		const pair = await env.call('swarm.pair', {machineId: OPEN_VM, terminal: true}, 'mutation')
		const enrolled = await fetch(`${env.d.url}/connector/enroll`, {
			method: 'POST',
			headers: {'content-type': 'application/json'},
			body: JSON.stringify({token: pair.token, info: {hostname: 'guest'}, abilities: {terminal: true}}),
		})
		assert.equal(enrolled.status, 503)
		const port = new URL(env.d.url).port
		const status = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${GUEST_AGENT}:${env.guestKey}`}})
			ws.once('unexpected-response', (_q, res) => resolve(res.statusCode))
			ws.once('open', () => {
				ws.terminate()
				resolve(101)
			})
			ws.once('error', () => resolve(0))
		})
		assert.equal(status, 503)
		assert.equal(await readFile(file, 'utf8'), damaged)
	} finally {
		await env.close()
	}
	const blocked = await boot({online: false})
	try {
		const damaged = '{"vms":'
		const file = join(blocked.dataDir, 'destroyed-guests.json')
		await writeFile(file, damaged)
		await assert.rejects(() => blocked.call('swarm.remove', {id: HOST, removeGuests: true, includeProtected: true}, 'mutation'), /damaged/)
		assert.equal(await readFile(file, 'utf8'), damaged)
		assert.equal((await blocked.call('swarm.list')).some((row) => row.id === HOST), true)
	} finally {
		await blocked.close()
	}
})

test('containers.delete still refuses a protected container unless this remove path forces it', async () => {
	const env = await boot({online: true})
	try {
		await assert.rejects(() => env.call('containers.delete', {name: 'vault', hostId: HOST}, 'mutation'), /protected/)
		assert.equal(env.remote.has('vault'), true)
		await assert.rejects(() => env.call('containers.delete', {name: 'vault', hostId: HOST, force: true}, 'mutation'), /protected/)
		assert.equal(env.remote.has('vault'), true)
	} finally {
		await env.close()
	}
})
