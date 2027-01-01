import assert from 'node:assert/strict'
import {mkdtemp, writeFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {publishScratchFile} from '../omarchyd/resource/scratch-files.mjs'

test('a NAS scratch place receives the working file', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-nas-'))
	const local = join(root, 'guest.qcow2')
	await writeFile(local, 'disk')
	const calls = []
	try {
		const remote = await publishScratchFile({
			place: {kind: 'nas', host: 'nas.local', share: 'scratch', folder: 'work', username: 'owner'},
			password: 'secret',
			localPath: local,
			name: 'guest.qcow2',
			dataDir: root,
			putJoined: async () => {},
			run: async (cmd, args) => {
				calls.push([cmd, ...args])
				return ''
			},
		})
		assert.equal(remote, 'work/guest.qcow2')
		assert.equal(calls.some((call) => call[0] === 'smbclient' && call.some((part) => String(part).includes('put') && String(part).includes('guest.qcow2'))), true)
		assert.equal(calls.flat().join(' ').includes('secret'), false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a joined-computer scratch place receives the working file', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-joined-'))
	const local = join(root, 'guest.qcow2')
	await writeFile(local, 'disk')
	const puts = []
	try {
		const remote = await publishScratchFile({
			place: {kind: 'joined', computerId: 'box1', path: '/scratch'},
			localPath: local,
			name: 'guest.qcow2',
			dataDir: root,
			putJoined: async (computerId, path, data) => {
				puts.push({computerId, path, size: data.length})
			},
		})
		assert.equal(remote, '/scratch/guest.qcow2')
		assert.deepEqual(puts, [{computerId: 'box1', path: '/scratch/guest.qcow2', size: 4}])
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
