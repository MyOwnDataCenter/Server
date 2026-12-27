import assert from 'node:assert/strict'
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, describe, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const guestId = 'abcd1234'
const noteId = `move-leftover:guest:${guestId}`

describe('move leftover bell', () => {
	let root, dataDir, home, d, auth, guest

	const call = async (path, input, kind = 'query') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		const body = await r.json()
		if (body.error) throw new Error(body.error.message ?? JSON.stringify(body.error))
		return body.result.data
	}

	after(async () => {
		await d?.close()
		if (guest) await chmod(guest, 0o755).catch(() => {})
		if (root) await rm(root, {recursive: true, force: true})
	})

	test('the leftover appears in notifications.get and stays after notifications.clear', async () => {
		root = await mkdtemp(join(os.tmpdir(), 'move-leftover-bell-'))
		dataDir = join(root, 'data')
		home = join(root, 'home')
		guest = join(dataDir, 'machines', 'vms', guestId)
		await mkdir(guest, {recursive: true})
		await mkdir(home, {recursive: true})
		await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
		await chmod(guest, 0o555)
		await writeFile(join(root, 'kvm'), '')
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [{id: guestId, name: 'Desk', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, state: 'running', hostId: 'def456def456', moveLeftover: true}],
			}),
		)
		const accounts = await openAccounts(dataDir)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({
			port: 0,
			dataDir,
			home,
			machineOptions: {
				kvmDevice: join(root, 'kvm'),
				run: async (cmd, args) => {
					const a = args?.[0] === '-c' ? args.slice(2) : args
					if (cmd === 'virsh' && a?.[0] === 'list') return ' Id   Name   State\n------------------\n'
					return ''
				},
			},
			updaterOptions: {autoCheck: false},
		})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
		const notes = await call('notifications.get')
		assert.equal(notes.includes(noteId), true)
		await call('notifications.clear', noteId, 'mutation')
		assert.equal((await call('notifications.get')).includes(noteId), true)
	})

	test('Cleanup retries until the leftover folder is gone, then the notification clears', async () => {
		await assert.rejects(() => call('machines.cleanupMoveLeftover', {id: guestId}, 'mutation'))
		assert.equal((await call('notifications.get')).includes(noteId), true)
		await chmod(guest, 0o755)
		await call('machines.cleanupMoveLeftover', {id: guestId}, 'mutation')
		assert.equal((await call('notifications.get')).includes(noteId), false)
		assert.equal((await call('machines.moveLeftovers')).some((item) => item.id === guestId), false)
	})
})
