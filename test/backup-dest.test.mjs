import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {currentDest, destinationOffline, joinedLinuxDestination, linuxDestination, listedBackups, normalizePlace, previousNotice, refuseDestChange, refuseRestore, sameBackupSpot} from '../omarchyd/backupDest.mjs'
import {createToasts} from '../omarchyd/toasts.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const owner = {userId: 'owner', role: 'owner'}

async function bootTransfers() {
	const root = await mkdtemp(join(tmpdir(), 'backup-dest-'))
	const toasts = createToasts({dataDir: root})
	const transfers = createTransfers({
		dataDir: root,
		toasts,
		paste: async () => {
			throw new Error('backup transfers do not paste')
		},
	})
	return {root, transfers, ctx: {auth: owner}}
}

test('a Windows computer is not a Linux destination', () => {
	assert.equal(linuxDestination({os: 'windows'}), false)
	assert.equal(linuxDestination({os: 'linux'}), true)
})

test('a joined computer with nested OS info is judged the same way', () => {
	assert.equal(linuxDestination({info: {os: 'Microsoft Windows 11 Pro', osId: 'windows'}}), false)
	assert.equal(linuxDestination({info: {os: 'macOS Sequoia', osId: 'darwin'}}), false)
	assert.equal(linuxDestination({osId: 'macos'}), false)
	assert.equal(linuxDestination({os: 'Mac'}), false)
	assert.equal(linuxDestination({info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'}}), true)
})

test('a missing OS counts as Linux unless the computer is marked Windows or Mac', () => {
	assert.equal(linuxDestination({}), true)
	assert.equal(linuxDestination({info: {}}), true)
	assert.equal(linuxDestination({osId: 'windows'}), false)
	assert.equal(linuxDestination({info: {osId: 'darwin'}}), false)
})

test('only an online joined Linux computer is a destination', () => {
	assert.equal(joinedLinuxDestination({online: true, info: {osId: 'ubuntu'}}), true)
	assert.equal(joinedLinuxDestination({online: false, info: {osId: 'ubuntu'}}), false)
	assert.equal(joinedLinuxDestination({online: true, guestOf: 'a1b2c3d4', info: {osId: 'ubuntu'}}), false)
	assert.equal(joinedLinuxDestination({online: true, containerOf: 'web', info: {osId: 'ubuntu'}}), false)
})

test('System Store is online the same way this server is', () => {
	assert.equal(destinationOffline('system', null), false)
	assert.equal(currentDest({customize: true, dest: 'system'}, 'linux-1'), 'system')
	assert.equal(sameBackupSpot('system', 'server'), true)
	assert.equal(sameBackupSpot('system', 'linux-1'), false)
	assert.equal(sameBackupSpot('linux-1', 'linux-1'), true)
})

test('a saved destination is offline unless it is this server or an online joined Linux computer', () => {
	assert.equal(destinationOffline('server', null), false)
	assert.equal(destinationOffline('abc123abc123', {online: true, info: {osId: 'ubuntu'}}), false)
	assert.equal(destinationOffline('abc123abc123', null), true)
	assert.equal(destinationOffline('abc123abc123', {online: false, info: {osId: 'ubuntu'}}), true)
	assert.equal(destinationOffline('abc123abc123', {online: true, guestOf: 'a1b2c3d4', info: {osId: 'ubuntu'}}), true)
	assert.equal(destinationOffline('abc123abc123', {online: true, containerOf: 'web', info: {osId: 'ubuntu'}}), true)
})

test('a joined Windows or Mac computer is left out of the destination list', () => {
	const swarm = [
		{id: 'server', name: 'This server'},
		{id: 'win', name: 'Windows PC', info: {os: 'Windows 11', osId: 'windows'}},
		{id: 'mac', name: 'Mac', info: {os: 'macOS Sequoia', osId: 'darwin'}},
		{id: 'linux', name: 'Linux box', info: {os: 'Ubuntu 24.04.1 LTS', osId: 'ubuntu'}},
	]
	const destinations = swarm.filter((row) => row.id === 'server' || linuxDestination(row))
	assert.equal(destinations.some((row) => row.id === 'win'), false)
	assert.equal(destinations.some((row) => row.id === 'mac'), false)
	assert.equal(destinations.some((row) => row.id === 'linux'), true)
	assert.equal(destinations.some((row) => row.id === 'server'), true)
})

test('Customize off lists the host', () => {
	assert.equal(currentDest({customize: false, dest: 'abcabcabcabc'}, 'server'), 'server')
})

test('Customize on lists the chosen destination', () => {
	assert.equal(currentDest({customize: true, dest: 'abcabcabcabc'}, 'server'), 'abcabcabcabc')
})

test('normalizePlace fills the saved destination fields', () => {
	assert.deepEqual(normalizePlace(null, 'server'), {customize: false, dest: 'server', previous: null, previousCount: 0})
	assert.deepEqual(
		normalizePlace({customize: true, dest: 'abcabcabcabc', previous: 'server', previousCount: 2}, 'server'),
		{customize: true, dest: 'abcabcabcabc', previous: 'server', previousCount: 2},
	)
})

test('listedBackups keeps only rows present on the current destination', () => {
	const rows = [{id: 'a', name: 'one'}, {id: 'b', name: 'two'}, {id: 'c', name: 'three'}]
	const destRows = [{id: 'c'}, {id: 'a'}]
	assert.deepEqual(listedBackups(rows, destRows), [{id: 'a', name: 'one'}, {id: 'c', name: 'three'}])
	assert.deepEqual(listedBackups(rows, []), [])
})

test('listedBackups keeps container rows whose file is on the current destination', () => {
	const kept = {file: 'edge--20261219T010203Z.tar.gz', name: 'edge'}
	const gone = {file: 'edge--20261218T010203Z.tar.gz', name: 'edge'}
	const destRows = [{file: 'edge--20261219T010203Z.tar.gz'}]
	assert.deepEqual(listedBackups([kept, gone], destRows), [kept])
})

test('previous leftovers use the required notice', () => {
	assert.equal(previousNotice({previousRows: [{id: 'a'}, {id: 'b'}], previousOnline: true, previousCount: 2}).text, '2 previous backups not moved')
})

test('an offline previous computer keeps the last count', () => {
	assert.equal(previousNotice({previousRows: null, previousOnline: false, previousCount: 3}).count, 3)
})

test('an online previous computer uses the live leftover count', () => {
	const notice = previousNotice({previousRows: [{id: 'a'}], previousOnline: true, previousCount: 9})
	assert.equal(notice.count, 1)
	assert.equal(notice.offline, false)
	assert.equal(notice.text, '1 previous backups not moved')
})

test('a running backup transfer blocks a destination change', () => {
	assert.throws(() => refuseDestChange(1), /transfer/)
})

test('a destination change is allowed when no backup transfer is running', () => {
	assert.doesNotThrow(() => refuseDestChange(0))
})

test('restore is refused when the host is gone', () => {
	assert.throws(() => refuseRestore({hostGone: true, destOffline: false}), /host/)
})

test('restore is refused when the destination is off or not responding', () => {
	assert.throws(() => refuseRestore({hostGone: false, destOffline: true}), /off|respond/)
})

test('restore is allowed when the host and destination are available', () => {
	assert.doesNotThrow(() => refuseRestore({hostGone: false, destOffline: false}))
})

test('a failed backup transfer can be resumed and a guest transfer still cannot', async () => {
	const b = await bootTransfers()
	try {
		const backup = await b.transfers.procedures['transfers.begin'].run({kind: 'backup', name: 'web backup'}, b.ctx)
		assert.equal(backup.kind, 'backup')
		assert.equal(backup.mode, 'move')
		await b.transfers.procedures['transfers.finish'].run({id: backup.id, ok: false, error: 'That computer is off'}, b.ctx)
		const guest = await b.transfers.procedures['transfers.begin'].run({kind: 'guest', name: 'Windows'}, b.ctx)
		await b.transfers.procedures['transfers.finish'].run({id: guest.id, ok: false, error: 'The other computer refused it'}, b.ctx)
		const listed = await b.transfers.procedures['transfers.list'].run({}, b.ctx)
		assert.equal(listed.find((job) => job.id === backup.id).canResume, true)
		assert.equal(listed.find((job) => job.id === guest.id).canResume, false)
		await assert.rejects(() => b.transfers.procedures['transfers.resume'].run({id: guest.id}, b.ctx), (error) => error.code === 'PRECONDITION_FAILED')
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('transfers.resume on a failed backup job calls the registered retry driver', async () => {
	const b = await bootTransfers()
	try {
		const retried = []
		b.transfers.useBackupRetry(async (job) => {
			retried.push(job.id)
		})
		const backup = await b.transfers.procedures['transfers.begin'].run({kind: 'backup', name: 'web backup', mode: 'copy'}, b.ctx)
		assert.equal(backup.mode, 'copy')
		await b.transfers.procedures['transfers.finish'].run({id: backup.id, ok: false, error: 'That computer is off'}, b.ctx)
		const resumed = await b.transfers.procedures['transfers.resume'].run({id: backup.id}, b.ctx)
		assert.deepEqual(retried, [backup.id])
		assert.equal(resumed.id, backup.id)
		assert.equal(resumed.kind, 'backup')
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('transfers.resume returns before a backup retry finishes', async () => {
	const b = await bootTransfers()
	let release
	try {
		const held = new Promise((resolve) => {
			release = resolve
		})
		b.transfers.useBackupRetry(async () => {
			await held
		})
		const backup = await b.transfers.procedures['transfers.begin'].run({kind: 'backup', name: 'web backup'}, b.ctx)
		await b.transfers.procedures['transfers.finish'].run({id: backup.id, ok: false, error: 'That computer is off'}, b.ctx)
		let returned = false
		const pending = b.transfers.procedures['transfers.resume'].run({id: backup.id}, b.ctx).then((value) => {
			returned = true
			return value
		})
		await Promise.race([
			pending,
			new Promise((_, reject) => setTimeout(() => reject(new Error('resume held the RPC')), 500)),
		])
		assert.equal(returned, true)
		const listed = await b.transfers.procedures['transfers.list'].run({}, b.ctx)
		assert.equal(listed.find((job) => job.id === backup.id).state, 'running')
		release()
		release = null
		await pending
	} finally {
		release?.()
		await rm(b.root, {recursive: true, force: true})
	}
})
