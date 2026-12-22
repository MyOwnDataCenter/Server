import assert from 'node:assert/strict'
import {test} from 'node:test'
import {QueryClient} from '@tanstack/react-query'

const events = []
const listeners = new Set()
globalThis.window = {
	addEventListener(type, fn) {
		if (type === 'touch:signed-out') listeners.add(fn)
	},
	removeEventListener(type, fn) {
		listeners.delete(fn)
	},
	dispatchEvent(e) {
		events.push(e.type)
		if (e.type === 'touch:signed-out') for (const fn of listeners) fn()
		return true
	},
}

const {mutate} = await import('../web/src/api.ts')

function failWith(message) {
	globalThis.fetch = async () => ({
		ok: false,
		status: 401,
		json: async () => ({error: {code: 'UNAUTHORIZED', message}}),
	})
}

test('password failure stays on the form', async () => {
	for (const message of ['Incorrect password', 'Incorrect username or password', 'Incorrect 2FA code', 'Invalid password', 'Enter the 6-digit code from your authenticator app (2FA)', 'That 2FA code isn’t right. Try the current one.', 'That 2FA code was already used. Wait for the next one.']) {
		events.length = 0
		failWith(message)
		await assert.rejects(() => mutate('user.changePassword', {oldPassword: 'nope'}), {message})
		assert.equal(events.includes('touch:signed-out'), false, message)
	}
	for (const message of ['Invalid token', 'Invalid native session', 'Signed out', 'Sign in with myowndatacenter.com']) {
		events.length = 0
		failWith(message)
		await assert.rejects(() => mutate('user.changePassword', {oldPassword: 'nope'}), {message})
		assert.equal(events.includes('touch:signed-out'), true, message)
	}
})

test('a wrong password leaves the cache and Later; Signed out still clears them', async () => {
	const qc = new QueryClient({defaultOptions: {queries: {retry: false}}})
	const apps = [{id: 'files'}]
	const user = {userId: 'owner'}
	const boot = {session: {accountId: 'owner'}}
	const keys = () => qc.getQueryCache().getAll().map((q) => q.queryKey[0]).sort()
	let later = true
	let refreshed = 0
	const onOut = () => {
		qc.removeQueries({predicate: (q) => q.queryKey[0] !== 'bootstrap'})
		qc.invalidateQueries({queryKey: ['bootstrap']})
		later = false
		refreshed += 1
	}
	globalThis.window.addEventListener('touch:signed-out', onOut)
	try {
		qc.setQueryData(['apps.list'], apps)
		qc.setQueryData(['user.get'], user)
		qc.setQueryData(['bootstrap'], boot)
		events.length = 0
		failWith('Incorrect password')
		await assert.rejects(() => mutate('user.changePassword', {oldPassword: 'x', newPassword: 'y'}), {message: 'Incorrect password'})
		assert.equal(events.includes('touch:signed-out'), false)
		assert.deepEqual(keys(), ['apps.list', 'bootstrap', 'user.get'])
		assert.deepEqual(qc.getQueryData(['apps.list']), apps)
		assert.deepEqual(qc.getQueryData(['user.get']), user)
		assert.equal(qc.getQueryState(['bootstrap'])?.isInvalidated, false)
		assert.equal(later, true)
		assert.equal(refreshed, 0)

		events.length = 0
		failWith('Signed out')
		await assert.rejects(() => mutate('user.get'), {message: 'Signed out'})
		assert.equal(events.includes('touch:signed-out'), true)
		assert.deepEqual(keys(), ['bootstrap'])
		assert.deepEqual(qc.getQueryData(['bootstrap']), boot)
		assert.equal(qc.getQueryState(['bootstrap'])?.isInvalidated, true)
		assert.equal(later, false)
		assert.equal(refreshed, 1)
	} finally {
		globalThis.window.removeEventListener('touch:signed-out', onOut)
	}
})
