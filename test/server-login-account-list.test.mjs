import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'
import {startFakeserverd} from './fake-omarchyd.mjs'

async function startTouch(backendUrl) {
	const dir = await mkdtemp(join(tmpdir(), 'login-accounts-'))
	const store = await createStore(dir)
	await store.setConfig({backendUrl})
	const app = createApp({store, relayPortBase: 0, relayHost: '127.0.0.1'})
	const server = await new Promise((resolve) => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s))
	})
	const base = `http://127.0.0.1:${server.address().port}`
	return {
		base,
		req: async (body) => {
			const res = await fetch(`${base}/api/auth/login`, {
				method: 'POST',
				headers: {'content-type': 'application/json', 'x-omarchy-server': '1'},
				body: JSON.stringify(body),
			})
			return {status: res.status, body: await res.json(), setCookie: res.headers.getSetCookie()}
		},
		close: async () => {
			app.closeRelays()
			await new Promise((resolve) => server.close(resolve))
			await rm(dir, {recursive: true, force: true})
		},
	}
}

function startBackend(handler) {
	const calls = []
	const server = http.createServer(async (req, res) => {
		const path = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\/trpc\//, '')
		let raw = ''
		for await (const chunk of req) raw += chunk
		const input = raw ? JSON.parse(raw) : undefined
		calls.push({path, input})
		handler(path, res)
	})
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				url: `http://127.0.0.1:${server.address().port}`,
				calls,
				close: () => new Promise((r) => server.close(r)),
			})
		})
	})
}

const send = (res, status, body) => {
	res.writeHead(status, {'content-type': 'application/json'})
	res.end(JSON.stringify(body))
}

const loginIfAsked = (path, res) => {
	if (path === 'user.login') {
		send(res, 200, {result: {data: 'legacy-token'}})
		return true
	}
	if (path !== 'user.loginNative') return false
	send(res, 200, {result: {data: {accountId: 'owner', accessToken: 'at', accessExpiresAt: Date.now() + 3_600_000, deviceToken: 'dt'}}})
	return true
}

test('sign-in is refused when the account list cannot be loaded', async () => {
	const backend = await startBackend((path, res) => {
		if (path === 'user.listAccounts') {
			return send(res, 500, {error: {message: 'accounts.json is damaged or unreadable', code: -32000, data: {code: 'INTERNAL_SERVER_ERROR', httpStatus: 500}}})
		}
		if (!loginIfAsked(path, res)) send(res, 404, {error: {message: 'missing', code: -32000, data: {code: 'NOT_FOUND', httpStatus: 404}}})
	})
	const touch = await startTouch(backend.url)
	try {
		const r = await touch.req({username: 'Chris', password: 'correct horse'})
		assert.equal(r.status, 502)
		assert.equal(r.body.error.code, 'UNAVAILABLE')
		assert.equal(r.body.error.message, 'Couldn’t sign you in. Try again.')
		assert.equal(r.setCookie.some((c) => c.startsWith('omarchy_server_sid=')), false)
		assert.equal(backend.calls.some((c) => c.path === 'user.loginNative' || c.path === 'user.login'), false)
	} finally {
		await touch.close()
		await backend.close()
	}
})

test('an unusable account list does not sign in as the first account', async () => {
	for (const data of [null, {users: [{userId: 'owner', name: 'Chris'}]}]) {
		const backend = await startBackend((path, res) => {
			if (path === 'user.listAccounts') return send(res, 200, {result: {data}})
			if (!loginIfAsked(path, res)) send(res, 404, {error: {message: 'missing', code: -32000, data: {code: 'NOT_FOUND', httpStatus: 404}}})
		})
		const touch = await startTouch(backend.url)
		try {
			const r = await touch.req({username: 'Chris', password: 'correct horse'})
			assert.equal(r.status, 502)
			assert.equal(backend.calls.some((c) => c.path === 'user.loginNative' || c.path === 'user.login'), false)
		} finally {
			await touch.close()
			await backend.close()
		}
	}
})

test('an empty account list and a name that is not listed do not call login', async () => {
	const backend = await startBackend((path, res) => {
		if (path === 'user.listAccounts') return send(res, 200, {result: {data: []}})
		if (!loginIfAsked(path, res)) send(res, 404, {error: {message: 'missing', code: -32000, data: {code: 'NOT_FOUND', httpStatus: 404}}})
	})
	const touch = await startTouch(backend.url)
	try {
		const r = await touch.req({username: 'Chris', password: 'correct horse'})
		assert.equal(r.status, 401)
		assert.equal(r.body.error.message, 'Incorrect username or password')
		assert.equal(backend.calls.some((c) => c.path === 'user.loginNative' || c.path === 'user.login'), false)
	} finally {
		await touch.close()
		await backend.close()
	}
})

test('an unknown username and a bad password stay the same message, and login carries the user id', async () => {
	const fake = await startFakeserverd()
	const touch = await startTouch(fake.url)
	try {
		const before = fake.calls.filter((c) => c.path === 'user.loginNative' || c.path === 'user.login').length
		const unknown = await touch.req({username: 'admin', password: 'correct horse'})
		assert.equal(unknown.status, 401)
		assert.equal(unknown.body.error.message, 'Incorrect username or password')
		assert.equal(fake.calls.filter((c) => c.path === 'user.loginNative' || c.path === 'user.login').length, before)
		const bad = await touch.req({username: 'Chris', password: 'nope'})
		assert.equal(bad.status, 401)
		assert.equal(bad.body.error.message, unknown.body.error.message)
		const sam = await touch.req({username: 'Sam', password: 'correct horse'})
		assert.equal(sam.status, 200)
		assert.equal(sam.body.accountId, 'sam')
		const native = fake.calls.filter((c) => c.path === 'user.loginNative')
		assert.equal(native.at(-1).input.userId, 'sam')
		assert.equal(native.every((c) => typeof c.input.userId === 'string' && c.input.userId), true)
	} finally {
		await touch.close()
		await fake.close()
	}
})

test('login without a user id does not fall back to the first account', async () => {
	const root = await mkdtemp(join(tmpdir(), 'acct-no-fallback-'))
	try {
		const accounts = await openAccounts(root)
		await accounts.createOwner({name: 'Ada', password: 'longenough'})
		const messageOf = async (input) => {
			try {
				await accounts.loginNative({...input, client: {id: 'phone'}})
			} catch (error) {
				return error.message
			}
			throw new Error('signed in')
		}
		const missing = await messageOf({password: 'longenough'})
		const unknown = await messageOf({userId: 'nope', password: 'longenough'})
		const bad = await messageOf({userId: 'owner', password: 'wrong-password'})
		assert.equal(missing, 'Incorrect password')
		assert.equal(unknown, bad)
		assert.equal(missing, bad)
		assert.equal((await accounts.loginNative({userId: 'owner', password: 'longenough', client: {id: 'phone'}})).accountId, 'owner')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
