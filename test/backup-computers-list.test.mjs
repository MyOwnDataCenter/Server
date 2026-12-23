import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {
	backupComputerFilter,
	backupComputerKind,
	backupComputerListed,
	backupComputerShown,
	backupComputerSlots,
	nextBackupComputerFilter,
} from '../web/src/backupComputerList.ts'
import {OPEN_ORCHESTRATOR, openOrchestratorBackup, takePendingOrchestratorTab} from '../web/src/fleet/openOrchestrator.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

const computer = {id: 'pc1', name: 'Jules', online: true}
const guest = {id: 'vm1', name: 'Up Linux', online: true, guestOf: '4f672b90'}
const container = {id: 'ct1', name: 'demo-web', online: false, containerOf: 'demo-web'}
const offlineComputer = {id: 'pc2', name: 'Osh', online: false}

test('a Computers name search matches anywhere in the name and ignores case and extra spaces', () => {
	assert.equal(backupComputerListed(computer, 'all', '  jUl  '), true)
	assert.equal(backupComputerListed(computer, 'all', 'shop'), false)
	assert.equal(backupComputerListed(guest, 'all', 'linux'), true)
})

test('Computers chips keep computers, virtual machines, containers, Online, and Offline apart', () => {
	assert.equal(backupComputerKind(computer), 'computer')
	assert.equal(backupComputerKind(guest), 'guest')
	assert.equal(backupComputerKind(container), 'container')
	assert.equal(backupComputerListed(computer, 'computer', ''), true)
	assert.equal(backupComputerListed(guest, 'computer', ''), false)
	assert.equal(backupComputerListed(guest, 'guest', ''), true)
	assert.equal(backupComputerListed(container, 'container', ''), true)
	assert.equal(backupComputerListed(computer, 'online', ''), true)
	assert.equal(backupComputerListed(offlineComputer, 'online', ''), false)
	assert.equal(backupComputerListed(container, 'offline', ''), true)
	assert.equal(backupComputerListed(guest, 'offline', ''), false)
	assert.equal(backupComputerFilter('nope'), 'all')
})

test('Computers FilterBar toggles Computer, Virtual machine, and Container on one chip, and Online and Offline on another', () => {
	assert.deepEqual(
		backupComputerSlots('all').map((slot) => [slot.label, slot.pressed]),
		[
			['All', true],
			['Computer', false],
			['Online', false],
		],
	)
	assert.equal(nextBackupComputerFilter('all', 'kind'), 'computer')
	assert.equal(nextBackupComputerFilter('computer', 'kind'), 'guest')
	assert.equal(nextBackupComputerFilter('guest', 'kind'), 'container')
	assert.equal(nextBackupComputerFilter('container', 'kind'), 'computer')
	assert.equal(nextBackupComputerFilter('all', 'reach'), 'online')
	assert.equal(nextBackupComputerFilter('online', 'reach'), 'offline')
	assert.equal(nextBackupComputerFilter('offline', 'reach'), 'online')
	assert.equal(nextBackupComputerFilter('guest', 'all'), 'all')
	assert.deepEqual(
		backupComputerSlots('guest').map((slot) => [slot.label, slot.pressed]),
		[
			['All', false],
			['Virtual machine', true],
			['Online', false],
		],
	)
	assert.deepEqual(
		backupComputerSlots('offline').map((slot) => [slot.label, slot.pressed]),
		[
			['All', false],
			['Computer', false],
			['Offline', true],
		],
	)
})

test('a hiding Computers filter says how many are shown', () => {
	assert.equal(backupComputerShown(24, 24), null)
	assert.equal(backupComputerShown(0, 24), '0 of 24 shown')
	assert.equal(backupComputerShown(2, 24), '2 of 24 shown')
})

test('the Computers section starts collapsed, with Orchestrator Backup on the label', async () => {
	const src = await read('../web/src/backups.tsx')
	assert.match(src, /Orchestrator › Backup/)
	assert.match(src, /openOrchestratorBackup/)
	assert.match(src, /useFold\('backups-computers'\)/)
	assert.match(src, /<FilterBar/)
	assert.match(src, /backupComputerSlots/)
	assert.match(src, /nextBackupComputerFilter/)
	assert.match(src, /backup-computers-list/)
	assert.match(src, /No computers yet\. In Machines, tap \+ and choose Add a computer, with Backups switched on\./)
	assert.match(src, /Couldn’t list the computers: \{errorText\(comps\.error\)\}/)
	assert.match(src, /title="Removed computers"/)
})

test('opening Orchestrator Backup records the Backup tab for phone and desktop', async () => {
	const events = []
	const previous = globalThis.window
	globalThis.window = {
		dispatchEvent(event) {
			events.push(event)
			return true
		},
	}
	try {
		openOrchestratorBackup()
		assert.equal(takePendingOrchestratorTab(), 'backup')
		assert.equal(takePendingOrchestratorTab(), null)
		assert.equal(events[0]?.type, OPEN_ORCHESTRATOR)
	} finally {
		globalThis.window = previous
	}

	const terminals = await read('../web/src/fleet/Terminals.tsx')
	const app = await read('../web/src/App.tsx')
	const desktop = await read('../web/src/desktop/Desktop.tsx')
	assert.match(terminals, /takePendingOrchestratorTab/)
	assert.match(terminals, /OPEN_ORCHESTRATOR/)
	assert.match(app, /OPEN_ORCHESTRATOR/)
	assert.match(desktop, /OPEN_ORCHESTRATOR/)
})
