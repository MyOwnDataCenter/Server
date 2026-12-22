import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts, secretFromUri, totpCode} from '../omarchyd/accounts.mjs'

async function owner() {
	const root = await mkdtemp(join(os.tmpdir(), 'acct-2fa-'))
	const accounts = await openAccounts(root)
	await accounts.createOwner({name: 'Ada', password: 'correct horse'})
	return {root, accounts}
}

async function storedTotp(root) {
	const saved = JSON.parse(await readFile(join(root, 'accounts.json'), 'utf8'))
	return saved.users[0].totp ?? null
}

test('a wrong password cannot turn two-factor on', async () => {
	const {root, accounts} = await owner()
	try {
		const totpUri = accounts.totpUri('owner')
		const secret = secretFromUri(totpUri)
		const attempt = {totpUri, totpToken: totpCode(secret)}
		await assert.rejects(accounts.enable2fa('owner', {...attempt, password: 'not-the-password'}), (err) => {
			assert.equal(err.code, 'UNAUTHORIZED')
			assert.match(err.message, /Incorrect password/)
			return true
		})
		await assert.rejects(accounts.enable2fa('owner', attempt), /Incorrect password/)
		assert.equal(accounts.is2faEnabled('owner'), false)
		assert.equal(await storedTotp(root), null)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('turning two-factor on the first time still works with the current password', async () => {
	const {root, accounts} = await owner()
	try {
		const totpUri = accounts.totpUri('owner')
		const secret = secretFromUri(totpUri)
		await accounts.enable2fa('owner', {totpUri, totpToken: totpCode(secret), password: 'correct horse'})
		assert.equal(accounts.is2faEnabled('owner'), true)
		assert.equal(await storedTotp(root), secret.toString('base64'))
		await assert.rejects(accounts.loginNative({userId: 'owner', password: 'correct horse', client: {id: 'phone'}}), /6-digit/)
		assert.equal((await accounts.loginNative({userId: 'owner', password: 'correct horse', totpToken: totpCode(secret), client: {id: 'phone'}})).accountId, 'owner')
		await assert.rejects(accounts.disable2fa('owner', {}), /isn’t right/)
		await accounts.disable2fa('owner', {totpToken: totpCode(secret)})
		assert.equal(accounts.is2faEnabled('owner'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('replacing two-factor requires the current password and a code from the secret already stored', async () => {
	const {root, accounts} = await owner()
	try {
		const firstUri = accounts.totpUri('owner')
		const firstSecret = secretFromUri(firstUri)
		await accounts.enable2fa('owner', {totpUri: firstUri, totpToken: totpCode(firstSecret), password: 'correct horse'})
		const before = await storedTotp(root)
		let nextUri = accounts.totpUri('owner')
		let nextSecret = secretFromUri(nextUri)
		for (let i = 0; i < 5 && totpCode(nextSecret) === totpCode(firstSecret); i++) {
			nextUri = accounts.totpUri('owner')
			nextSecret = secretFromUri(nextUri)
		}
		assert.notEqual(totpCode(nextSecret), totpCode(firstSecret))
		const nextCode = totpCode(nextSecret)
		const oldCode = totpCode(firstSecret)
		await assert.rejects(
			accounts.enable2fa('owner', {totpUri: nextUri, totpToken: nextCode, currentTotpToken: oldCode, password: 'not-the-password'}),
			/Incorrect password/,
		)
		await assert.rejects(accounts.enable2fa('owner', {totpUri: nextUri, totpToken: nextCode, password: 'correct horse'}), /isn’t right/)
		await assert.rejects(
			accounts.enable2fa('owner', {totpUri: nextUri, totpToken: nextCode, currentTotpToken: nextCode, password: 'correct horse'}),
			/isn’t right/,
		)
		assert.equal(await storedTotp(root), before)
		await accounts.enable2fa('owner', {totpUri: nextUri, totpToken: nextCode, currentTotpToken: oldCode, password: 'correct horse'})
		assert.equal(await storedTotp(root), nextSecret.toString('base64'))
		assert.notEqual(await storedTotp(root), before)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
