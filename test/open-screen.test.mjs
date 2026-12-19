import assert from 'node:assert/strict'
import {test} from 'node:test'

import {agentIdFromScreen, agentScreenId, joinedComputerScreen, openMachineTerminal, openRemoteDesktop, remoteDesktopId} from '../web/src/desktop/openScreen.ts'

test('a joined computer’s screen has one id', () => {
	assert.equal(agentScreenId('0123456789ab'), 'agent-0123456789ab')
	assert.equal(agentIdFromScreen('agent-0123456789ab'), '0123456789ab')
	assert.equal(agentIdFromScreen('agent-0123456789abextra'), null)
	assert.equal(agentIdFromScreen('agent-xyz'), null)
	assert.equal(agentIdFromScreen('desktop'), null)
	assert.equal(agentIdFromScreen('vm-1'), null)
	assert.deepEqual(joinedComputerScreen('0123456789ab', 'Jules'), {id: 'agent-0123456789ab', name: 'Jules', state: 'running'})
})

test('this server, a joined computer, and a virtual machine open one remote desktop', () => {
	assert.equal(remoteDesktopId({kind: 'server'}), 'desktop')
	assert.equal(remoteDesktopId({kind: 'computer', id: '0123456789ab', name: 'Jules'}), 'agent-0123456789ab')
	assert.equal(remoteDesktopId({kind: 'guest', id: 'vm-1', name: 'Ubuntu'}), 'vm-1')
	const opened = []
	const pages = []
	const desk = {openConsole: (id, name) => opened.push([id, name ?? null])}
	const onPage = (id) => pages.push(id)
	openRemoteDesktop(desk, {kind: 'server'}, onPage)
	openRemoteDesktop(desk, {kind: 'computer', id: '0123456789ab', name: 'Jules'}, onPage)
	openRemoteDesktop(desk, {kind: 'guest', id: 'vm-1', name: 'Ubuntu'}, onPage)
	openRemoteDesktop(null, {kind: 'server'}, onPage)
	openRemoteDesktop(null, {kind: 'computer', id: '0123456789ab', name: 'Jules'}, onPage)
	openRemoteDesktop(null, {kind: 'guest', id: 'vm-1', name: 'Ubuntu'}, onPage)
	openRemoteDesktop(null, {kind: 'server'})
	assert.deepEqual(opened, [
		['desktop', null],
		['agent-0123456789ab', 'Jules'],
		['vm-1', 'Ubuntu'],
	])
	assert.deepEqual(pages, ['desktop', 'agent-0123456789ab', 'vm-1'])
})

test('a virtual machine with several monitors opens one window each, and one page on a phone', () => {
	const opened = []
	const pages = []
	const desk = {openConsole: (id, name) => opened.push([id, name ?? null])}
	const target = {kind: 'guest', id: 'abcd1234', name: 'Desk', monitors: 3}
	openRemoteDesktop(desk, target, (id) => pages.push(id))
	assert.deepEqual(opened, [
		['abcd1234', 'Desk · 1'],
		['abcd1234.2', 'Desk · 2'],
		['abcd1234.3', 'Desk · 3'],
	])
	assert.deepEqual(pages, [])
	openRemoteDesktop(null, target, (id) => pages.push(id))
	assert.deepEqual(pages, ['abcd1234'])
})

test('this server, a joined computer, and a virtual machine open one terminal', () => {
	const opened = []
	const pages = []
	const desk = {openTerminal: (app, input, agent) => opened.push([app ?? null, input ?? null, agent ?? null])}
	const onPage = (target) => pages.push(target.kind)
	openMachineTerminal(desk, {kind: 'server'}, onPage)
	openMachineTerminal(desk, {kind: 'computer', id: '0123456789ab', name: 'Jules', input: 'ls'}, onPage)
	openMachineTerminal(desk, {kind: 'guest', id: 'agent-vm', name: 'Ubuntu'}, onPage)
	openMachineTerminal(null, {kind: 'server'}, onPage)
	openMachineTerminal(null, {kind: 'computer', id: '0123456789ab', name: 'Jules'}, onPage)
	openMachineTerminal(null, {kind: 'guest', id: 'agent-vm', name: 'Ubuntu'}, onPage)
	openMachineTerminal(null, {kind: 'server'})
	assert.deepEqual(opened, [
		[null, null, null],
		[null, 'ls', {id: '0123456789ab', name: 'Jules'}],
		[null, null, {id: 'agent-vm', name: 'Ubuntu'}],
	])
	assert.deepEqual(pages, ['server', 'computer', 'guest'])
})
