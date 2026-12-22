import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'
import {startFakeserverd} from './fake-omarchyd.mjs'

async function startTouch({backendUrl, fetchImpl} = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'setup-fail-closed-'))
	const store = await createStore(dir)
	if (backendUrl) await store.setConfig({backendUrl})
	const app = createApp({store, relayPortBase: 0, relayHost: '127.0.0.1', ...(fetchImpl ? {fetchImpl} : {})})
	const server = await new Promise((resolve) => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s))
	})
	const base = `http://127.0.0.1:${server.address().port}`
	let cookie = ''
	const req = async (method, path, body) => {
		const res = await fetch(base + path, {
			method,
			headers: {
				...(body !== undefined ? {'content-type': 'application/json'} : {}),
				...(method !== 'GET' ? {'x-omarchy-server': '1'} : {}),
				...(cookie ? {cookie} : {}),
			},
			body: body !== undefined ? JSON.stringify(body) : undefined,
		})
		const set = res.headers.getSetCookie().find((c) => c.startsWith('omarchy_server_sid=')) ?? null
		if (set) cookie = set.split(';')[0]
		return {status: res.status, body: await res.json().catch(() => null)}
	}
	return {
		store,
		req,
		close: async () => {
			app.closeRelays()
			await new Promise((resolve) => server.close(resolve))
			await rm(dir, {recursive: true, force: true})
		},
	}
}

function fetchImplFor(mode) {
	return async (url, init) => {
		const path = new URL(url).pathname
		if (path === '/trpc/user.get' && mode === 'throw') throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNREFUSED'}})
		if (path === '/trpc/user.get' && mode === 'blank') {
			return new Response(JSON.stringify({result: {data: {userId: 'owner', name: 'Chris'}}}), {status: 200, headers: {'content-type': 'application/json'}})
		}
		return fetch(url, init)
	}
}

describe('setup fails closed once a backend URL is stored', {concurrency: 1}, () => {
	let current
	let other
	before(async () => {
		current = await startFakeserverd({accessTtlMs: 60 * 60 * 1000})
		other = await startFakeserverd({accessTtlMs: 60 * 60 * 1000})
	})
	after(async () => {
		await current?.close()
		await other?.close()
	})

	test('anonymous first-run setup works until a backend URL is stored', async () => {
		const touch = await startTouch()
		try {
			const first = await touch.req('POST', '/api/setup', {url: current.url})
			assert.equal(first.status, 200)
			assert.equal(first.body.version, '2.0.0')
			assert.equal(touch.store.getConfig().backendUrl, current.url)
			const anon = await touch.req('POST', '/api/setup', {url: other.url})
			assert.equal(anon.status, 403)
			assert.equal(anon.body.error.code, 'FORBIDDEN')
			assert.equal(touch.store.getConfig().backendUrl, current.url)
			assert.equal(touch.store.sessionCount(), 0)
		} finally {
			await touch.close()
		}
	})

	test('a member cannot retarget the server', async () => {
		const touch = await startTouch({backendUrl: current.url})
		try {
			assert.equal((await touch.req('POST', '/api/auth/login', {username: 'Sam', password: 'correct horse'})).status, 200)
			assert.equal(touch.store.sessionCount(), 1)
			const before = other.calls.filter((c) => c.path === 'system.version').length
			const change = await touch.req('POST', '/api/setup', {url: other.url})
			assert.equal(change.status, 403)
			assert.equal(change.body.error.code, 'FORBIDDEN')
			assert.match(change.body.error.message, /owner/)
			assert.equal(touch.store.getConfig().backendUrl, current.url)
			assert.equal(touch.store.sessionCount(), 1)
			assert.equal(other.calls.filter((c) => c.path === 'system.version').length, before)
		} finally {
			await touch.close()
		}
	})

	test('a failed role lookup cannot retarget the server', async () => {
		const touch = await startTouch({backendUrl: current.url, fetchImpl: fetchImplFor('throw')})
		try {
			assert.equal((await touch.req('POST', '/api/auth/login', {username: 'Chris', password: 'correct horse'})).status, 200)
			const before = other.calls.filter((c) => c.path === 'system.version').length
			const change = await touch.req('POST', '/api/setup', {url: other.url})
			assert.equal(change.status, 403)
			assert.equal(change.body.error.code, 'FORBIDDEN')
			assert.equal(touch.store.getConfig().backendUrl, current.url)
			assert.equal(touch.store.sessionCount(), 1)
			assert.equal(other.calls.filter((c) => c.path === 'system.version').length, before)
		} finally {
			await touch.close()
		}
	})

	test('a role that is not shown to be owner cannot retarget the server', async () => {
		const touch = await startTouch({backendUrl: current.url, fetchImpl: fetchImplFor('blank')})
		try {
			assert.equal((await touch.req('POST', '/api/auth/login', {username: 'Chris', password: 'correct horse'})).status, 200)
			const change = await touch.req('POST', '/api/setup', {url: other.url})
			assert.equal(change.status, 403)
			assert.equal(change.body.error.code, 'FORBIDDEN')
			assert.equal(touch.store.getConfig().backendUrl, current.url)
			assert.equal(touch.store.sessionCount(), 1)
		} finally {
			await touch.close()
		}
	})

	test('the owner can retarget the server, and that clears Touch sessions', async () => {
		const touch = await startTouch({backendUrl: current.url})
		try {
			assert.equal((await touch.req('POST', '/api/auth/login', {username: 'Chris', password: 'correct horse'})).status, 200)
			const change = await touch.req('POST', '/api/setup', {url: other.url})
			assert.equal(change.status, 200)
			assert.equal(change.body.url, other.url)
			assert.equal(touch.store.getConfig().backendUrl, other.url)
			assert.equal(touch.store.sessionCount(), 0)
		} finally {
			await touch.close()
		}
	})
})
