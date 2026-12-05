// Sandbox and allow for an installed-app iframe (web/src/appFrame.ts). Origins follow appUrl.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {appFramePolicy} from '../web/src/appFrame.ts'
import {appUrl} from '../web/src/appUrl.ts'

const cross = 'allow-scripts allow-forms allow-popups allow-downloads allow-same-origin'
const same = 'allow-scripts allow-forms allow-popups allow-downloads'
const allow = 'clipboard-read; clipboard-write; fullscreen; camera; microphone; display-capture'

test('an app port from appUrl is cross-origin, so the frame keeps its own cookies', () => {
	const frame = appUrl({port: 3003, internalPort: 21000, path: ''}, '192.168.1.5', false)
	assert.equal(frame, 'http://192.168.1.5:3003/')
	const policy = appFramePolicy(frame, 'http://192.168.1.5:7777/')
	assert.equal(policy.sandbox, cross)
	assert.equal(policy.allow, allow)
	assert.equal(appFramePolicy(frame, 'https://192.168.1.5/').sandbox, cross)
})

test('a view gateway and a relay host or port stay cross-origin to the page', () => {
	const own = {port: 8123, viewPort: 7942, path: ''}
	const httpsFrame = appUrl(own, '192.168.1.5', true)
	assert.equal(httpsFrame, 'https://192.168.1.5:7942/')
	assert.equal(appFramePolicy(httpsFrame, 'https://192.168.1.5/').sandbox, cross)
	// The desktop swaps an own-port app to its view gateway on a plain http page.
	const direct = appUrl(own, '192.168.1.5', false).replace(':8123', ':7942')
	assert.equal(direct, 'http://192.168.1.5:7942/')
	assert.equal(appFramePolicy(direct, 'http://192.168.1.5/').sandbox, cross)
	assert.equal(appFramePolicy('https://nextcloud.example.com/__touch/enter?t=1&r=%2F', 'https://touch.example.com/').sandbox, cross)
	assert.equal(appFramePolicy('http://192.168.1.5:7810/', 'http://192.168.1.5:7777/').sandbox, cross)
})

test('a same-origin frame does not combine allow-scripts with allow-same-origin', () => {
	const onPagePort = appUrl({port: 7777, internalPort: 1, path: '/admin'}, '192.168.1.5', false)
	assert.equal(onPagePort, 'http://192.168.1.5:7777/admin')
	const policy = appFramePolicy(onPagePort, 'http://192.168.1.5:7777/desk')
	assert.equal(policy.sandbox, same)
	assert.equal(policy.allow, allow)
	assert.equal(policy.sandbox.includes('allow-scripts') && policy.sandbox.includes('allow-same-origin'), false)
	// appUrl writes the default port explicitly; that is still the page's origin.
	assert.equal(appFramePolicy(appUrl({port: 443, internalPort: 1}, 'h', true), 'https://h/desk').sandbox, same)
	assert.equal(appFramePolicy(appUrl({port: 80, internalPort: 1}, 'h', false), 'http://h/').sandbox, same)
	assert.equal(appFramePolicy('/api/app-enter?app=x', 'https://touch.example.com/desk').sandbox, same)
	assert.equal(appFramePolicy('http://[bad', 'https://touch.example.com/').sandbox, same)
})

test('top navigation stays blocked and allow restores clipboard, camera, microphone, and screen capture', () => {
	for (const policy of [appFramePolicy('http://h:3003/', 'http://h:7777/'), appFramePolicy('http://h:7777/app', 'http://h:7777/')]) {
		assert.equal(policy.allow, allow)
		assert.equal(policy.sandbox.includes('allow-top-navigation'), false)
		assert.equal(policy.sandbox.includes('allow-top-navigation-by-user-activation'), false)
		for (const feature of ['clipboard-read', 'clipboard-write', 'camera', 'microphone', 'display-capture', 'fullscreen']) {
			assert.equal(policy.allow.includes(feature), true)
			assert.equal(policy.sandbox.includes(feature), false)
		}
	}
})

test('desktop app iframes use the policy; pdf previews stay empty-sandboxed', () => {
	const desk = readFileSync(new URL('../web/src/desktop/AppFrame.tsx', import.meta.url), 'utf8')
	const files = readFileSync(new URL('../web/src/screens/Files.tsx', import.meta.url), 'utf8')
	assert.equal(desk.match(/<InstalledAppFrame\b/g)?.length, 3)
	assert.match(desk, /sandbox=\{sandbox\}/)
	assert.match(desk, /allow=\{allow\}/)
	assert.equal(desk.includes('allow-top-navigation'), false)
	assert.match(files, /<iframe[\s\S]*?sandbox=""/)
})
