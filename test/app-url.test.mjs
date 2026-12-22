import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {transform} from 'esbuild'

import {appPath} from '../omarchyd/apps.mjs'

const source = await readFile(new URL('../web/src/appUrl.ts', import.meta.url), 'utf8')
const {code} = await transform(source, {loader: 'ts', format: 'esm'})
const {appUrl} = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

const behindGateway = {port: 3003, internalPort: 21000, path: ''}
const ownPort = {port: 8123, viewPort: 7942, path: ''}

test('an app behind its gateway: same port, http or https to match the page', () => {
	assert.equal(appUrl(behindGateway, '192.168.1.5', false), 'http://192.168.1.5:3003/')
	assert.equal(appUrl(behindGateway, '192.168.1.5', true), 'https://192.168.1.5:3003/')
	assert.equal(appUrl(behindGateway, 'omarchy.local', true), 'https://omarchy.local:3003/')
})

test('an app that needs a secure page gets https even from an http page', () => {
	assert.equal(appUrl({...behindGateway, requiresHttps: true}, '192.168.1.5', false), 'https://192.168.1.5:3003/')
})

test('an app holding its own port: straight there over http, through its view gateway when https is needed', () => {
	assert.equal(appUrl(ownPort, '192.168.1.5', false), 'http://192.168.1.5:8123/')
	assert.equal(appUrl(ownPort, '192.168.1.5', true), 'https://192.168.1.5:7942/')
	assert.equal(appUrl({...ownPort, requiresHttps: true}, '192.168.1.5', false), 'https://192.168.1.5:7942/')
})

test('an app on another computer opens through the view gateway on this server', () => {
	assert.equal(appUrl({port: 8123, viewPort: 7942, remote: true, path: ''}, '192.168.1.5', false), 'http://192.168.1.5:7942/')
	assert.equal(appUrl({port: 8123, viewPort: 7942, remote: true, requiresHttps: true, path: ''}, '192.168.1.5', false), 'https://192.168.1.5:7942/')
	assert.equal(appUrl({port: 8123, remote: true, path: ''}, '192.168.1.5', false), null)
})

test('paths and apps without a web page', () => {
	assert.equal(appUrl({...behindGateway, path: '/admin'}, 'h', false), 'http://h:3003/admin')
	assert.equal(appUrl({...behindGateway, path: ''}, 'h', false), 'http://h:3003/')
	assert.equal(appUrl({...behindGateway, path: '/admin?x=1#y'}, 'h', false), 'http://h:3003/admin?x=1#y')
	assert.equal(appUrl({port: null}, 'h', false), null)
	assert.equal(appUrl({}, 'h', true), null)
})

test('an absolute or scheme-relative path cannot replace the app origin', () => {
	const root = 'http://h:3003/'
	for (const path of [
		'https://evil.example/phish',
		'http://evil.example',
		'HTTP://evil.example/x',
		'//evil.example/phish',
		'///evil.example/phish',
		'/\\evil.example',
		'\\\\evil.example',
		'javascript:alert(1)',
		'data:text/html,hi',
		' https://evil.example/x',
		'http://h:3003//evil.example',
	]) {
		assert.equal(appUrl({...behindGateway, path}, 'h', false), root, path)
		assert.equal(new URL(appUrl({...behindGateway, path}, 'h', true)).origin, 'https://h:3003', path)
	}
	assert.equal(appUrl({...ownPort, path: '//evil.example/phish'}, '192.168.1.5', false), 'http://192.168.1.5:8123/')
	assert.equal(appUrl({...ownPort, path: 'https://evil.example/phish'}, '192.168.1.5', true), 'https://192.168.1.5:7942/')
})

test('a stored listing path cannot carry an origin', () => {
	assert.equal(appPath(''), '')
	assert.equal(appPath(undefined), '')
	assert.equal(appPath('/admin'), '/admin')
	assert.equal(appPath('/admin?x=1#y'), '/admin?x=1#y')
	for (const path of ['https://evil.example/phish', '//evil.example/phish', '///evil.example', '/\\evil.example', '\\\\evil.example', 'javascript:alert(1)', ' http://evil.example']) {
		assert.equal(appPath(path), '', path)
	}
	assert.equal(appPath(appPath('/admin')), '/admin')
})
