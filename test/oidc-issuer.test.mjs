import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import http from 'node:http'
import os, {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createOidc} from '../omarchyd/oidc.mjs'

function pkcePair(verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra_chars_12345') {
	const challenge = createHash('sha256').update(verifier).digest('base64url')
	return {verifier, challenge}
}

function httpReq(baseUrl, path, {method = 'GET', headers = {}, body = null} = {}) {
	const url = new URL(path, baseUrl)
	return new Promise((resolve, reject) => {
		const req = http.request(url, {method, headers}, (res) => {
			const chunks = []
			res.on('data', (c) => chunks.push(c))
			res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}))
		})
		req.on('error', reject)
		if (body != null) req.write(body)
		req.end()
	})
}

function cookiePair(setCookie) {
	const first = Array.isArray(setCookie) ? setCookie[0] : setCookie
	return String(first ?? '').split(';')[0]
}

function fwd(host, proto = 'https') {
	return {'x-forwarded-host': host, 'x-forwarded-proto': proto}
}

function deviceDnsName() {
	const host = os.hostname().toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'omarchy'
	return host.includes('.') ? host : `${host}.local`
}

function lanAddress() {
	const v4s = []
	for (const list of Object.values(os.networkInterfaces())) {
		for (const i of list ?? []) {
			const v4 = i.family === 'IPv4' || i.family === 4
			if (!v4 || i.internal || i.address.startsWith('169.254.')) continue
			v4s.push(i.address)
		}
	}
	return v4s.find((ip) => !ip.startsWith('100.')) || v4s[0] || ''
}

async function withIssuerServer(opts, fn) {
	const dir = await mkdtemp(join(tmpdir(), 'omarchy-oidc-issuer-'))
	const accounts = await openAccounts(dir)
	await accounts.createOwner({name: 'Nate', password: 'super-secret-password'})
	const oidc = createOidc({dataDir: dir, accounts, allowedHosts: ['home.example'], ...opts})
	const srv = http.createServer(async (req, res) => {
		const u = new URL(req.url ?? '/', 'http://127.0.0.1')
		if (!(await oidc.handleHttp(req, res, u))) {
			res.writeHead(404)
			res.end()
		}
	})
	await new Promise((r) => srv.listen(0, '127.0.0.1', r))
	const base = `http://127.0.0.1:${srv.address().port}`
	const status = () => oidc.procedures['oidc.status'].run()
	try {
		await fn({base, status})
	} finally {
		await new Promise((r) => srv.close(r))
		await rm(dir, {recursive: true, force: true, maxRetries: 3})
	}
}

const MAGIC = 'garage.tailnet.ts.net'
const OTHER = 'laptop.tailnet.ts.net'
const SUFFIX = 'tailnet.ts.net'

function tailscaleStatus(dnsName = `Garage.${SUFFIX}`) {
	return {
		available: true,
		magicDnsSuffix: SUFFIX,
		self: {dnsName, ips: ['100.102.248.24']},
		peers: [{dnsName: OTHER, ips: ['100.1.2.3']}],
	}
}

test('a second unrelated Host does not change the OIDC issuer', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'omarchy-oidc-issuer-'))
	const accounts = await openAccounts(dir)
	await accounts.createOwner({name: 'Nate', password: 'super-secret-password'})
	const rawDevice = os.hostname().toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'omarchy'
	const deviceName = rawDevice.includes('.') ? rawDevice : `${rawDevice}.local`
	const oidc = createOidc({dataDir: dir, accounts, allowedHosts: ['home.example']})
	const srv = http.createServer(async (req, res) => {
		const u = new URL(req.url ?? '/', 'http://127.0.0.1')
		if (!(await oidc.handleHttp(req, res, u))) {
			res.writeHead(404)
			res.end()
		}
	})
	await new Promise((r) => srv.listen(0, '127.0.0.1', r))
	const base = `http://127.0.0.1:${srv.address().port}`
	const fwd = (host, proto = 'https') => ({'x-forwarded-host': host, 'x-forwarded-proto': proto})
	const status = () => oidc.procedures['oidc.status'].run()
	try {
		const loop = await httpReq(base, '/.well-known/openid-configuration')
		assert.equal(loop.status, 200)
		assert.equal(JSON.parse(loop.body).issuer, base)
		assert.equal((await status()).issuerUrl, '')

		const first = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example')})
		assert.equal(first.status, 200)
		const iss = JSON.parse(first.body).issuer
		assert.equal(iss, 'https://home.example')
		assert.equal((await status()).issuerUrl, iss)

		const evil = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('evil.example')})
		assert.equal(evil.status, 400)
		assert.equal(JSON.parse(evil.body).issuer, undefined)
		assert.equal(evil.body.includes('evil.example'), false)
		assert.equal((await status()).issuerUrl, iss)

		const again = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example')})
		assert.equal(JSON.parse(again.body).issuer, iss)
		const flipped = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example', 'http')})
		assert.equal(JSON.parse(flipped.body).issuer, iss)
		const byDevice = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(deviceName)})
		assert.equal(byDevice.status, 200)
		assert.equal(JSON.parse(byDevice.body).issuer, iss)
		assert.equal((await status()).issuerUrl, iss)

		const created = await oidc.procedures['oidc.createClient'].run({
			name: 'Immich',
			redirectUris: ['https://immich.example.com/auth/login'],
		})
		const badRedir = await httpReq(
			base,
			`/oidc/authorize?client_id=${created.client.id}&redirect_uri=${encodeURIComponent('https://evil.example.com/steal')}&response_type=code&scope=openid&code_challenge=${pkcePair().challenge}&code_challenge_method=S256`,
			{headers: fwd('home.example')},
		)
		assert.equal(badRedir.status, 400)
		assert.equal(badRedir.headers.location, undefined)

		const noPkce = await httpReq(
			base,
			`/oidc/authorize?${new URLSearchParams({
				client_id: created.client.id,
				redirect_uri: 'https://immich.example.com/auth/login',
				response_type: 'code',
				scope: 'openid',
			})}`,
			{headers: fwd('home.example')},
		)
		assert.equal(noPkce.status, 302)
		assert.match(noPkce.headers.location, /error=invalid_request/)

		const {verifier, challenge} = pkcePair()
		const q = new URLSearchParams({
			client_id: created.client.id,
			redirect_uri: 'https://immich.example.com/auth/login',
			response_type: 'code',
			scope: 'openid',
			state: 'st',
			code_challenge: challenge,
			code_challenge_method: 'S256',
		})
		const evilAuth = await httpReq(base, `/oidc/authorize?${q}`, {headers: fwd('evil.example')})
		assert.equal(evilAuth.status, 400)
		assert.equal(evilAuth.headers.location, undefined)

		const getAuth = await httpReq(base, `/oidc/authorize?${q}`, {headers: fwd('home.example')})
		assert.equal(getAuth.status, 200)
		const csrfCookie = cookiePair(getAuth.headers['set-cookie'])
		const csrf = /name="csrf" value="([^"]+)"/.exec(getAuth.body)?.[1]
		assert.ok(csrfCookie && csrf)
		const okAuth = await httpReq(base, '/oidc/authorize', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', cookie: csrfCookie, ...fwd('home.example')},
			body: new URLSearchParams({...Object.fromEntries(q), csrf, username: 'Nate', password: 'super-secret-password', action: 'approve'}).toString(),
		})
		assert.equal(okAuth.status, 302)
		const code = new URL(okAuth.headers.location).searchParams.get('code')
		assert.ok(code)

		const evilTok = await httpReq(base, '/oidc/token', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', ...fwd('evil.example')},
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: 'https://immich.example.com/auth/login',
				client_id: created.client.id,
				client_secret: created.clientSecret,
				code_verifier: verifier,
			}).toString(),
		})
		assert.equal(evilTok.status, 400)
		assert.equal(JSON.parse(evilTok.body).id_token, undefined)
		assert.equal((await status()).issuerUrl, iss)

		const tok = await httpReq(base, '/oidc/token', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', ...fwd('home.example')},
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: 'https://immich.example.com/auth/login',
				client_id: created.client.id,
				client_secret: created.clientSecret,
				code_verifier: verifier,
			}).toString(),
		})
		assert.equal(tok.status, 200)
		const idToken = JSON.parse(tok.body).id_token
		const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'))
		assert.equal(payload.iss, iss)

		const wrongVerifier = await httpReq(base, '/oidc/token', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', ...fwd('home.example')},
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: 'https://immich.example.com/auth/login',
				client_id: created.client.id,
				client_secret: created.clientSecret,
				code_verifier: `${verifier}nope`,
			}).toString(),
		})
		assert.equal(wrongVerifier.status, 400)
		assert.equal(JSON.parse(wrongVerifier.body).error, 'invalid_grant')

		await oidc.procedures['oidc.setConfig'].run({issuerUrl: 'https://sso.example.com'})
		const spoof = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('evil.example')})
		assert.equal(spoof.status, 400)
		assert.equal((await status()).issuerUrl, 'https://sso.example.com')
		const kept = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example')})
		assert.equal(JSON.parse(kept.body).issuer, 'https://sso.example.com')
		const named = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('sso.example.com')})
		assert.equal(JSON.parse(named.body).issuer, 'https://sso.example.com')
	} finally {
		await new Promise((r) => srv.close(r))
		await rm(dir, {recursive: true, force: true, maxRetries: 3})
	}
})

test('this machine’s Tailscale DNS name can be saved as the OIDC issuer', async () => {
	const tailscaleDns = async () => tailscaleStatus(`${MAGIC}.`)
	await withIssuerServer({tailscaleDns}, async ({base, status}) => {
		const loop = await httpReq(base, '/.well-known/openid-configuration')
		assert.equal(loop.status, 200)
		assert.equal((await status()).issuerUrl, '')

		const first = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(`Garage.${SUFFIX}`)})
		assert.equal(first.status, 200)
		const iss = JSON.parse(first.body).issuer
		assert.equal(iss, `https://${MAGIC}`)
		assert.equal((await status()).issuerUrl, iss)

		const other = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(OTHER)})
		assert.equal(other.status, 400)
		assert.equal(other.body.includes(OTHER), false)
		assert.equal((await status()).issuerUrl, iss)

		const suffix = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(SUFFIX)})
		assert.equal(suffix.status, 400)
		assert.equal((await status()).issuerUrl, iss)

		const again = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(deviceDnsName())})
		assert.equal(again.status, 200)
		assert.equal(JSON.parse(again.body).issuer, iss)
		const lan = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example')})
		assert.equal(JSON.parse(lan.body).issuer, iss)
		assert.equal((await status()).issuerUrl, iss)
	})

	await withIssuerServer({tailscaleDns}, async ({base, status}) => {
		const first = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd('home.example')})
		assert.equal(first.status, 200)
		const iss = JSON.parse(first.body).issuer
		assert.equal(iss, 'https://home.example')
		const viaTailscale = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(MAGIC)})
		assert.equal(viaTailscale.status, 200)
		assert.equal(JSON.parse(viaTailscale.body).issuer, iss)
		assert.equal((await status()).issuerUrl, iss)
	})
})

test('hostname and a LAN address still sign in when Tailscale has no DNS name', async () => {
	const device = deviceDnsName()
	const lan = lanAddress()
	assert.ok(lan, 'expected a non-loopback interface address')
	for (const tailscaleDns of [async () => null, async () => { throw new Error('ENOENT') }]) {
		await withIssuerServer({tailscaleDns}, async ({base, status}) => {
			const magic = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(MAGIC)})
			assert.equal(magic.status, 400)
			assert.equal(magic.body.includes(MAGIC), false)
			assert.equal((await status()).issuerUrl, '')

			const byName = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(device)})
			assert.equal(byName.status, 200)
			const iss = JSON.parse(byName.body).issuer
			assert.equal(iss, `https://${device}`)
			assert.equal((await status()).issuerUrl, iss)

			const byLan = await httpReq(base, '/.well-known/openid-configuration', {headers: fwd(lan)})
			assert.equal(byLan.status, 200)
			assert.equal(JSON.parse(byLan.body).issuer, iss)
			assert.equal((await status()).issuerUrl, iss)
		})
	}
})
