import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConnector, shortServerId} from '../omarchyd/connector.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'
import {addPageUrls, allowList, claimServer, detectOs, generateJoinPassword, minutesLeft} from '../web/src/swarm/addMode.ts'

async function setup() {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-addmode-'))
	await ensureTls({dir: root})
	let t = 1_000_000
	const swarm = createConnector({dataDir: root, tlsDir: root, now: () => t})
	const run = (name, input) => swarm.procedures[name].run(input)
	return {root, swarm, run, tick: (ms) => (t += ms), done: () => rm(root, {recursive: true, force: true})}
}

test('off by default; the public status shows only whether it is open, the server ID and name', async () => {
	const s = await setup()
	try {
		const pub = await s.swarm.addPublicStatus()
		assert.equal(pub.status, 200)
		assert.deepEqual(Object.keys(pub.body).sort(), ['name', 'open', 'serverId'])
		assert.equal(pub.body.open, false)
		assert.match(pub.body.serverId, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/)
		const r = await s.swarm.addClaim({password: 'anything-at-all', client: '10.0.0.5'})
		assert.equal(r.status, 403)
	} finally {
		await s.done()
	}
})

test('the right password gets a one-time install code with the chosen permissions, and joining counts', async () => {
	const s = await setup()
	try {
		const st = await s.run('swarm.addMode.start', {password: 'K7F2-29QX-ABCD', minutes: 60, max: 2, terminal: true, files: true})
		assert.equal(st.open, true)
		assert.equal(st.joined, 0)
		assert.equal(st.max, 2)
		assert.deepEqual(Object.keys(st.abilities).filter((k) => st.abilities[k]).sort(), ['files', 'terminal'])
		assert.ok(Array.isArray(st.addresses) && typeof st.port === 'number')
		assert.doesNotMatch(JSON.stringify(st), /K7F2|salt|key/i)
		const pub = (await s.swarm.addPublicStatus()).body
		assert.equal(pub.open, true)
		assert.equal(pub.serverId, st.serverId)

		assert.equal((await s.swarm.addClaim({password: 'wrong-password', client: '10.0.0.5'})).status, 401)
		const ok = await s.swarm.addClaim({password: 'K7F2-29QX-ABCD', client: '10.0.0.5'})
		assert.equal(ok.status, 200)
		assert.match(ok.body.token, /^[A-Za-z0-9_-]{32}$/)
		assert.equal(ok.body.ca.length, 64)
		assert.equal(shortServerId(ok.body.ca), st.serverId)
		assert.deepEqual(ok.body.abilities, st.abilities)

		const joined = await s.swarm.enroll({token: ok.body.token, info: {hostname: 'front-01'}, abilities: {terminal: true, files: true, desktop: true}})
		assert.equal(joined.status, 200)
		assert.deepEqual(Object.keys(joined.body.abilities).filter((k) => joined.body.abilities[k]).sort(), ['files', 'terminal'])
		assert.equal((await s.swarm.enroll({token: ok.body.token, info: {hostname: 'again'}, abilities: {}})).status, 401, 'works once')
		assert.equal((await s.run('swarm.addMode.status')).joined, 1)

		const two = await s.swarm.addClaim({password: 'K7F2-29QX-ABCD', client: '10.0.0.6'})
		assert.equal((await s.swarm.enroll({token: two.body.token, info: {hostname: 'front-02'}, abilities: {terminal: true}})).status, 200)
		const full = await s.run('swarm.addMode.status')
		assert.deepEqual([full.open, full.joined, full.why], [false, 2, 'full'])
		assert.equal((await s.swarm.addClaim({password: 'K7F2-29QX-ABCD', client: '10.0.0.7'})).status, 403)
	} finally {
		await s.done()
	}
})

test('wrong passwords are limited per address; a password check happens even when the limit is near', async () => {
	const s = await setup()
	try {
		await s.run('swarm.addMode.start', {password: 'correct-horse-battery'})
		for (let i = 0; i < 5; i++) assert.equal((await s.swarm.addClaim({password: `guess-${i}`, client: '10.0.0.9'})).status, 401)
		assert.equal((await s.swarm.addClaim({password: 'correct-horse-battery', client: '10.0.0.9'})).status, 429, 'blocked after 5 wrong tries, even with the right one')
		assert.equal((await s.swarm.addClaim({password: 'correct-horse-battery', client: '10.0.0.10'})).status, 200)
		s.tick(61_000)
		assert.equal((await s.swarm.addClaim({password: 'correct-horse-battery', client: '10.0.0.9'})).status, 200)
	} finally {
		await s.done()
	}
})

test('it closes when the time is up, and Stop also cancels codes handed out but not used', async () => {
	const s = await setup()
	try {
		await s.run('swarm.addMode.start', {password: 'correct-horse-battery', minutes: 15})
		const handed = await s.swarm.addClaim({password: 'correct-horse-battery', client: '10.0.0.5'})
		assert.equal(handed.status, 200)
		await s.run('swarm.addMode.stop')
		assert.equal((await s.run('swarm.addMode.status')).open, false)
		assert.equal((await s.swarm.enroll({token: handed.body.token, info: {hostname: 'late'}, abilities: {}})).status, 401, 'a code from before Stop no longer works')

		await s.run('swarm.addMode.start', {password: 'correct-horse-battery', minutes: 15})
		s.tick(15 * 60_000 + 1)
		const st = await s.run('swarm.addMode.status')
		assert.deepEqual([st.open, st.why], [false, 'expired'])
		assert.equal((await s.swarm.addClaim({password: 'correct-horse-battery', client: '10.0.0.5'})).status, 403)
	} finally {
		await s.done()
	}
})

test('starting checks the password, time and count', async () => {
	const s = await setup()
	try {
		await assert.rejects(s.run('swarm.addMode.start', {password: 'short'}), /at least 8/)
		await assert.rejects(s.run('swarm.addMode.start', {password: 'x'.repeat(129)}), /too long/)
		await assert.rejects(s.run('swarm.addMode.start', {password: 'long-enough-pw', minutes: 2}), /between 5 and 1440/)
		await assert.rejects(s.run('swarm.addMode.start', {password: 'long-enough-pw', max: 0}), /between 1 and 1000/)
		await assert.rejects(s.run('swarm.addMode.start', {password: 'long-enough-pw', max: 1001}), /between 1 and 1000/)
		const st = await s.run('swarm.addMode.start', {password: 'long-enough-pw'})
		assert.deepEqual([st.max, st.expiresAt - st.startedAt], [25, 60 * 60_000], 'defaults: 25 computers, 1 hour')
		await s.run('swarm.addMode.start', {password: 'a-new-password'})
		assert.equal((await s.swarm.addClaim({password: 'long-enough-pw', client: '10.0.0.5'})).status, 401)
		assert.equal((await s.swarm.addClaim({password: 'a-new-password', client: '10.0.0.5'})).status, 200)
	} finally {
		await s.done()
	}
})

test('many computers joining at once are not held to the per-minute join limit', async () => {
	const s = await setup()
	try {
		await s.run('swarm.addMode.start', {password: 'room-full-of-pcs', max: 40})
		for (let i = 0; i < 30; i++) {
			const c = await s.swarm.addClaim({password: 'room-full-of-pcs', client: `10.0.1.${i}`})
			assert.equal(c.status, 200, `claim ${i}`)
			assert.equal((await s.swarm.enroll({token: c.body.token, info: {hostname: `pc-${i}`}, abilities: {}})).status, 200, `join ${i}`)
		}
		assert.equal((await s.run('swarm.addMode.status')).joined, 30)
	} finally {
		await s.done()
	}
})

test('the add page helpers', () => {
	const pw = generateJoinPassword()
	assert.match(pw, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
	assert.notEqual(generateJoinPassword(), pw)
	assert.deepEqual(addPageUrls('192.168.25.80', 7780, [{address: '192.168.25.80'}, {address: '100.64.1.2', tailscale: true}, {address: 'fd7a::1'}]), ['https://192.168.25.80:7780/add', 'https://100.64.1.2:7780/add', 'https://[fd7a::1]:7780/add'])
	assert.deepEqual(addPageUrls('localhost', 7780, [{address: '192.168.1.5'}]), ['https://192.168.1.5:7780/add'])
	assert.deepEqual(addPageUrls('mini.example.com', 7780, [{address: '192.168.1.5'}], 'mini.example.com'), ['https://192.168.1.5:7780/add'])
	assert.equal(detectOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows')
	assert.equal(detectOs('Mozilla/5.0 (X11; Linux x86_64)'), 'unix')
	assert.equal(claimServer('192.168.25.80', 7780), 'https://192.168.25.80:7780')
	assert.equal(claimServer('fd7a::1', 7780), 'https://[fd7a::1]:7780')
	assert.equal(allowList({terminal: true, desktop: false, files: true}), 'terminal,files')
	assert.equal(minutesLeft(10 * 60_000 + 1, 0), 11)
	assert.equal(minutesLeft(undefined, 0), 0)
})
