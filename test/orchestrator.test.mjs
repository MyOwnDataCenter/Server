import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {holdRemovedJoinedRows, onOrchestratorTab, ORCHESTRATOR_TABS, orderJoinedComputers} from '../web/src/fleet/orchestratorLogic.ts'
import {completeMachine, forEachFinished, forEachShown, startForEach} from '../web/src/fleet/terminalsLogic.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

const none = {kind: 'computer'}

test('terminals are this server, a granted computer or virtual machine, or a container that can open one', () => {
	assert.equal(onOrchestratorTab('terminals', {kind: 'server', serverShell: true}), true)
	assert.equal(onOrchestratorTab('terminals', {kind: 'server', serverShell: false}), false)
	assert.equal(onOrchestratorTab('terminals', {kind: 'computer', terminal: true}), true)
	assert.equal(onOrchestratorTab('terminals', {kind: 'guest', terminal: true}), true)
	assert.equal(onOrchestratorTab('terminals', {kind: 'guest', terminal: false}), false)
	assert.equal(onOrchestratorTab('terminals', {kind: 'container', terminal: true}), true)
	assert.equal(onOrchestratorTab('terminals', {kind: 'container', terminal: false}), false)
})

test('connector updates and installs skip this server', () => {
	assert.equal(onOrchestratorTab('connector', {kind: 'server', hasConnector: true}), false)
	assert.equal(onOrchestratorTab('connector', {kind: 'computer', hasConnector: true}), true)
	assert.equal(onOrchestratorTab('connector', {kind: 'guest', canInstallConnector: true}), true)
	assert.equal(onOrchestratorTab('connector', {kind: 'container', hasConnector: true}), true)
	assert.equal(onOrchestratorTab('connector', {kind: 'container'}), false)
})

test('the other tabs follow the operation, not the machine kind alone', () => {
	assert.equal(onOrchestratorTab('os', {...none, osUpdate: true}), true)
	assert.equal(onOrchestratorTab('os', none), false)
	assert.equal(onOrchestratorTab('backup', {kind: 'server', canBackup: true}), true)
	assert.equal(onOrchestratorTab('backup', {kind: 'guest', canBackup: false}), false)
	assert.equal(onOrchestratorTab('snapshot', {kind: 'guest', canSnapshot: true}), true)
	assert.equal(onOrchestratorTab('snapshot', {kind: 'computer', canSnapshot: true}), true)
	assert.equal(onOrchestratorTab('snapshot', {kind: 'server', canSnapshot: false}), false)
	assert.equal(onOrchestratorTab('move', {kind: 'container', canMove: true}), true)
	assert.equal(onOrchestratorTab('move', {kind: 'computer', canMove: false}), false)
})

test('Joined computers lists joined computers only, oldest last seen first, online last', () => {
	assert.equal(onOrchestratorTab('joined', {kind: 'computer'}), true)
	assert.equal(onOrchestratorTab('joined', {kind: 'guest'}), false)
	assert.equal(onOrchestratorTab('joined', {kind: 'server'}), false)
	assert.equal(onOrchestratorTab('joined', {kind: 'container'}), false)
	assert.deepEqual(
		orderJoinedComputers([
			{id: 'b', online: true, lastSeen: 20},
			{id: 'a', online: false, lastSeen: 10},
			{id: 'c', online: false, lastSeen: 5},
		]).map((row) => row.id),
		['c', 'a', 'b'],
	)
	assert.ok(ORCHESTRATOR_TABS.some((tab) => tab.id === 'joined' && tab.label === 'Joined computers'))
})

test('For-Each still opens every shown row, and Joined computers embeds a Remove sheet on each computer', async () => {
	const page = await read('../web/src/fleet/Terminals.tsx')
	assert.match(page, /forEachShown/)
	assert.match(page, /!!pass \|\| openId === row\.id/)
	assert.match(page, /orderJoinedComputers/)
	assert.match(page, /completeMachine/)
	const cards = await read('../web/src/fleet/orchestratorCards.tsx')
	assert.match(cards, /tab === 'joined'/)
	assert.match(cards, /<RemoveComputer embedded a=\{subject\.agent\}/)
	assert.doesNotMatch(cards, /openRemoveComputer/)
})

test('a removed joined computer stays on the row so the uninstall command and For-Each complete remain', async () => {
	const previous = [
		{id: 'c', online: false, lastSeen: 5},
		{id: 'a', online: false, lastSeen: 10},
		{id: 'b', online: true, lastSeen: 20},
	]
	const live = previous.filter((row) => row.id !== 'a')
	assert.deepEqual(
		holdRemovedJoinedRows(live, previous, (id) => id === 'a').map((row) => row.id),
		['c', 'a', 'b'],
	)
	assert.deepEqual(
		holdRemovedJoinedRows(live, previous, () => false).map((row) => row.id),
		['c', 'b'],
	)
	const pass = startForEach(['a', 'b'])
	assert.deepEqual(forEachShown(pass, ['b']), ['b'])
	assert.deepEqual(forEachShown(pass, ['a', 'b']), ['a', 'b'])
	const done = completeMachine(pass, 'a')
	assert.deepEqual(forEachShown(done, ['a', 'b']), ['b'])
	assert.equal(forEachFinished(done), false)
	assert.equal(forEachFinished(completeMachine(done, 'b')), true)
	const page = await read('../web/src/fleet/Terminals.tsx')
	assert.match(page, /holdRemovedJoinedRows/)
	assert.match(page, /pass\.ids\.includes/)
	assert.match(page, /openId === id/)
	const cards = await read('../web/src/fleet/orchestratorCards.tsx')
	assert.match(cards, /onClose=\{onClose/)
	assert.match(cards, /<RemoveComputer embedded a=\{subject\.agent\} onClose=/)
})
