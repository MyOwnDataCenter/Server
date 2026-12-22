import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {test} from 'node:test'

import {createTerminalSessions, terminalPlace} from '../omarchyd/terminal.mjs'

const fake = () => Object.assign(new EventEmitter(), {OPEN: 1, readyState: 1, sent: [], send(m) {this.sent.push(m)}, close() {this.readyState = 3}})

test('a tab list names one terminal', () => {
	assert.deepEqual(terminalPlace(undefined), {kind: 'server', appId: ''})
	assert.deepEqual(terminalPlace({}), {kind: 'server', appId: ''})
	assert.deepEqual(terminalPlace({agentId: '0123456789ab'}), {kind: 'agent', agentId: '0123456789ab'})
	assert.deepEqual(terminalPlace({appId: 'wiki'}), {kind: 'app', appId: 'wiki'})
	assert.deepEqual(terminalPlace({containerId: 'debian', mode: 'console'}), {kind: 'container', appId: 'container:debian:console'})
	assert.deepEqual(terminalPlace({containerId: 'debian'}), {kind: 'container', appId: 'container:debian:shell'})
	assert.equal(terminalPlace({agentId: '0123456789ab', appId: 'wiki'}).error, 'Say which terminal')
	assert.equal(terminalPlace({agentId: 'nope'}).error, 'Unknown computer')
	assert.equal(terminalPlace({appId: 'a/../b'}).error, 'Unknown app')
	assert.equal(terminalPlace({containerId: 'Bad'}).error, 'Unknown container')
	assert.equal(terminalPlace({containerId: 'debian', mode: 'root'}).error, 'Unknown container')
})

test('an app shell’s tabs are not this server’s tabs', async () => {
	const sessions = createTerminalSessions()
	const shell = {command: ['sleep', '30'], cwd: '/tmp', home: '/tmp'}
	try {
		await sessions.attach(fake(), {userId: 'owner', appId: 'wiki', tab: '2', cols: 80, rows: 24, shell})
		await sessions.attach(fake(), {userId: 'owner', tab: '2', cols: 80, rows: 24, shell})
		await sessions.attach(fake(), {userId: 'owner', appId: 'container:debian:console', tab: '3', cols: 80, rows: 24, shell})
		assert.deepEqual(await sessions.tabs('owner'), ['main', '2'])
		assert.deepEqual(await sessions.tabs('owner', 'wiki'), ['main', '2'])
		assert.deepEqual(await sessions.tabs('owner', 'container:debian:console'), ['main', '3'])
		await sessions.closeTab('owner', '2', 'wiki')
		assert.deepEqual(await sessions.tabs('owner', 'wiki'), ['main'])
		assert.deepEqual(await sessions.tabs('owner'), ['main', '2'])
		assert.deepEqual(await sessions.tabs('owner', 'container:debian:console'), ['main', '3'])
	} finally {
		sessions.close()
	}
})
