import assert from 'node:assert/strict'
import {test} from 'node:test'

import {appSessionCookie, browserSessionCookie, deploymentHttps} from '../omarchyd/cookies.mjs'

const env = {}
const req = (socket, headers = {}) => ({socket, headers})
const lan = (headers) => req({encrypted: false, remoteAddress: '192.168.1.20'}, headers)

test('plain HTTP on the LAN leaves both cookies without Secure', () => {
	assert.equal(deploymentHttps(lan(), {env}), false)
	const browser = browserSessionCookie('abc')
	assert.equal(browser, 'OMARCHY_BROWSER_SESSION=abc; Path=/; HttpOnly; SameSite=Strict')
	assert.match(browser, /HttpOnly/)
	assert.match(browser, /SameSite=Strict/)
	assert.doesNotMatch(browser, /Secure/)
	const app = appSessionCookie('v1.tok.mac', {maxAge: 30 * 86_400})
	assert.equal(app, 'OMARCHY_APP_SESSION=v1.tok.mac; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000')
	assert.match(app, /SameSite=Lax/)
	assert.doesNotMatch(app, /SameSite=Strict/)
	assert.doesNotMatch(app, /Secure/)
})

test('a TLS request marks both cookies Secure without weakening the other flags', () => {
	const tls = req({encrypted: true, remoteAddress: '192.168.1.20'})
	assert.equal(deploymentHttps(tls, {env}), true)
	const browser = browserSessionCookie('abc', {secure: true})
	assert.match(browser, /; HttpOnly; SameSite=Strict; Secure$/)
	const app = appSessionCookie('v1.tok.mac', {maxAge: 60, secure: true})
	assert.match(app, /; HttpOnly; SameSite=Lax; Max-Age=60; Secure$/)
})

test('Touch’s secure-cookie flag marks cookies Secure even on plain HTTP', () => {
	assert.equal(deploymentHttps(lan(), {env: {OMARCHY_SERVER_SECURE_COOKIES: '1'}}), true)
	assert.equal(deploymentHttps(lan(), {env: {OMARCHY_SERVER_SECURE_COOKIES: 'true'}}), false)
	assert.equal(deploymentHttps(lan(), {env}), false)
})

test('omarchyd’s own HTTPS setting marks cookies Secure', () => {
	assert.equal(deploymentHttps(lan(), {env, tlsOn: true}), true)
	assert.equal(deploymentHttps(lan(), {env, tlsOn: false}), false)
})

test('a proxy on this machine that terminated TLS counts; a LAN client cannot pretend', () => {
	const local = req({encrypted: false, remoteAddress: '127.0.0.1'}, {'x-forwarded-proto': 'https, http'})
	assert.equal(deploymentHttps(local, {env}), true)
	assert.equal(deploymentHttps(req({encrypted: false, remoteAddress: '::1'}, {'x-forwarded-proto': 'http'}), {env}), false)
	assert.equal(deploymentHttps(lan({'x-forwarded-proto': 'https'}), {env}), false)
	assert.equal(deploymentHttps(undefined, {env}), false)
})
