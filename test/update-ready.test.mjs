import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'
import {timeoutFor} from '../server/app.mjs'
import {BOOT_FLOOR, CHECKUPDATES_MS, DISK_FLOOR, checkupdatesRunEnv, createUpdateReady, diskHoldingRoot, judgeUpdateReady, kernelWaiting, probeMirror, smartAnswer} from '../omarchyd/updateReady.mjs'

const fine = {
	diskFree: 20 * 1024 ** 3,
	bootSeparate: false,
	bootFree: null,
	failedUnits: 0,
	kernelUpdate: false,
	mirrors: 'ok',
	snapshot: 'recent',
	smart: 'ok',
}

test('a server that passes every check is ready to update', () => {
	const ready = judgeUpdateReady(fine)
	assert.equal(ready.answer, 'ready')
	assert.deepEqual(ready.reasons, [])
})

test('a full disk or a failed service means not ready, and a kernel update means check first', () => {
	assert.equal(judgeUpdateReady({...fine, diskFree: DISK_FLOOR - 1}).answer, 'not-ready')
	assert.match(judgeUpdateReady({...fine, diskFree: 400 * 1024 ** 2}).reasons[0], /main disk/)
	assert.match(judgeUpdateReady({...fine, diskFree: Math.floor(1.5 * 1024 ** 3)}).reasons[0], /1\.5 GB/)
	assert.equal(kernelWaiting('linux-firmware 1 -> 2\nlinux-headers 1 -> 2\ngrub-btrfs 1\nlimine-snapper-sync 1\n'), false)
	assert.equal(kernelWaiting('linux 6.12.1-1 -> 6.13\n'), true)
	assert.equal(judgeUpdateReady({...fine, failedUnits: 2}).answer, 'not-ready')
	assert.match(judgeUpdateReady({...fine, failedUnits: 2}).reasons[0], /failed system service/)
	assert.equal(judgeUpdateReady({...fine, bootSeparate: true, bootFree: BOOT_FLOOR - 1}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, kernelUpdate: true}).answer, 'check')
	assert.match(judgeUpdateReady({...fine, kernelUpdate: true}).reasons[0], /kernel|boot loader/i)
	assert.equal(judgeUpdateReady({...fine, mirrors: 'down'}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, smart: 'bad'}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, snapshot: 'none'}).answer, 'check')
	const blocked = judgeUpdateReady({...fine, kernelUpdate: true, mirrors: 'down', snapshot: 'old'})
	assert.equal(blocked.answer, 'not-ready')
	assert.match(blocked.reasons[0], /mirrors/)
	assert.match(blocked.reasons[1], /kernel|boot loader/i)
})

test('a check that was not run keeps the answer at check first', () => {
	const checked = judgeUpdateReady({...fine, smart: null, mirrors: null})
	assert.equal(checked.answer, 'check')
	assert.match(checked.missing.join(' '), /disk health/)
	assert.match(checked.missing.join(' '), /mirrors/)
	assert.equal(judgeUpdateReady({...fine, diskFree: null, smart: 'bad'}).answer, 'not-ready')
})

test('the disk that holds the system is the one whose health is read', () => {
	assert.equal(
		diskHoldingRoot([{name: 'nvme0n1', path: '/dev/nvme0n1', type: 'disk', mountpoints: [null], children: [{name: 'nvme0n1p2', path: '/dev/nvme0n1p2', type: 'part', mountpoints: ['/']}]}]),
		'/dev/nvme0n1',
	)
	assert.equal(smartAnswer({smart_status: {passed: true}}), 'ok')
	assert.equal(smartAnswer({smart_status: {passed: false}}), 'bad')
	assert.equal(smartAnswer({smartctl: {exit_status: 2}}), null)
})

function sources({checkupdates = {code: 2, stdout: ''}, services = {code: 0, stdout: ''}, disk = 20 * 1024 ** 3, smart = 'ok', snapshots = 'recent', clock = Date.now, stat, readFile, probe} = {}) {
	const calls = []
	const read = createUpdateReady({
		statfs: async (path) => (path === '/boot' || path === '/boot/efi' || path === '/efi' ? {bavail: 1, bsize: 1024 ** 2} : {bavail: 1, bsize: disk}),
		stat: stat ?? (async () => ({dev: 1, mtimeMs: clock()})),
		run: async (cmd) => {
			calls.push(cmd)
			if (cmd === 'systemctl') return services
			if (cmd === 'checkupdates') return checkupdates
			return null
		},
		readFile: readFile ?? (async () => 'Server = https://mirror.example/$repo/os/$arch\n'),
		probe: probe ?? (async (url) => url === 'https://mirror.example/core/os/x86_64/core.db'),
		snapshots: async () => snapshots,
		smart: async () => smart,
		now: clock,
	})
	return {read, calls}
}

test('two checks at once share one reading', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let checks = 0
	const shared = createUpdateReady({
		statfs: async () => ({bavail: 20, bsize: 1024 ** 3}),
		stat: async () => ({dev: 1, mtimeMs: Date.now()}),
		run: async (cmd) => {
			if (cmd === 'checkupdates') {
				checks += 1
				await gate
				return {code: 2, stdout: ''}
			}
			return {code: 0, stdout: ''}
		},
		readFile: async () => 'Server = https://mirror.example/$repo/os/$arch\n',
		probe: async () => true,
		snapshots: async () => 'recent',
		smart: async () => 'ok',
	})
	const both = Promise.all([shared(), shared()])
	release()
	const [a, b] = await both
	assert.equal(a.answer, 'ready')
	assert.equal(b.answer, 'ready')
	assert.equal(checks, 1)
})

test('the collector uses the readings it could take, and keeps them for five minutes', async () => {
	let t = 1_000
	const {read, calls} = sources({clock: () => t})
	const ready = await read()
	assert.equal(ready.answer, 'ready')
	assert.deepEqual(ready.missing, [])
	await read()
	assert.equal(calls.filter((cmd) => cmd === 'checkupdates').length, 1)
	t += 5 * 60 * 1000 + 1
	await read()
	assert.equal(calls.filter((cmd) => cmd === 'checkupdates').length, 2)
})

test('a separate boot disk that is full is not ready, and the next mirror can answer', async () => {
	const fullBoot = await sources({
		stat: async (path) => ({dev: path === '/boot' ? 2 : 1, mtimeMs: 1}),
	}).read()
	assert.equal(fullBoot.answer, 'not-ready')
	assert.match(fullBoot.reasons.join(' '), /boot disk/)
	const mirrored = await sources({
		readFile: async () => 'Server = https://down.example/$repo/os/$arch\nServer = https://mirror.example/$repo/os/$arch\n',
		probe: async (url) => url.startsWith('https://mirror.example'),
	}).read()
	assert.equal(mirrored.answer, 'ready')
})

test('firmware and headers are not a kernel update', async () => {
	const ready = await sources({checkupdates: {code: 0, stdout: 'linux-firmware 1 -> 2\nlinux-headers 1 -> 2\n'}}).read()
	assert.equal(ready.answer, 'ready')
})

test('a root-only snapshot directory is read by the helper, and a missing helper stays unchecked', async () => {
	const files = new Map()
	const fs = {
		readdir: async (dir) => {
			if (dir === '/.snapshots') return ['1']
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		stat: async () => ({mtimeMs: 5_000}),
		readFile: async () => {
			throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
		},
		writeFile: async () => {},
		mkdir: async () => {},
		chown: async () => {},
		realpath: async (p) => p,
		rename: async () => {},
	}
	const helper = createHelper({user: {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}, fs, run: async () => ''})
	assert.equal(await helper.handle('snapshot-age'), '5000')
	fs.readdir = async () => {
		throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
	}
	assert.equal(await helper.handle('snapshot-age'), 'none')
	fs.readdir = async () => {
		throw Object.assign(new Error('EACCES'), {code: 'EACCES'})
	}
	await assert.rejects(helper.handle('snapshot-age'), /snapshots/)
	const missed = await sources({snapshots: null}).read()
	assert.match(missed.missing.join(' '), /snapshot/)
	void files
})

test('a waiting kernel, a failed service, or a command that did not run changes the answer', async () => {
	assert.equal((await sources({checkupdates: {code: 0, stdout: 'linux 6.12\n'}}).read()).answer, 'check')
	assert.equal((await sources({services: {code: 0, stdout: 'sshd.service loaded failed failed OpenSSH\n'}}).read()).answer, 'not-ready')
	const missed = await sources({checkupdates: null, smart: null, snapshots: null}).read()
	assert.equal(missed.answer, 'check')
	assert.match(missed.missing.join(' '), /kernel/)
	assert.match(missed.missing.join(' '), /disk health/)
	assert.match(missed.missing.join(' '), /snapshot/)
	assert.equal((await sources({disk: 1024 ** 2}).read()).answer, 'not-ready')
})

test('this reading is an owner query the assistant can ask for', async () => {
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	const daemon = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	const tools = await readFile(new URL('../omarchyd/assistant/tools.mjs', import.meta.url), 'utf8')
	assert.match(app, /'system\.updateReady': 'query'/)
	assert.equal(timeoutFor('system.updateReady'), 75_000)
	assert.equal(CHECKUPDATES_MS, 60_000)
	const env = checkupdatesRunEnv({PATH: '/usr/bin', CHECKUPDATES_DB: '/tmp/checkup-db-1000/'})
	assert.match(env.CHECKUPDATES_DB, /modc-update-ready-db\/$/)
	assert.notEqual(env.CHECKUPDATES_DB, '/tmp/checkup-db-1000/')
	const settings = await readFile(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	const home = await readFile(new URL('../web/src/screens/Home.tsx', import.meta.url), 'utf8')
	const machine = await readFile(new URL('../web/src/fleet/ServerSheet.tsx', import.meta.url), 'utf8')
	const note = await readFile(new URL('../web/src/fleet/UpdateReady.tsx', import.meta.url), 'utf8')
	assert.equal(settings.includes('UpdateReady'), false)
	assert.match(home, /UpdateReadyNote/)
	assert.match(machine, /UpdateReadyCard/)
	assert.match(note, /role="alert"/)
	assert.match(note, /if \(!data \|\| data\.answer === 'ready'\) return null/)
	assert.match(note, /was not checked/)
	assert.doesNotMatch(note, /reasons\.length === 0\) return null/)
	assert.match(daemon, /'system\.updateReady': \{kind: 'query', run: \(_input, \{auth\}\) => \(ownerOnly\(auth, 'see whether this server is ready to update'\), updateReady\(\)\)\}/)
	assert.match(tools, /system_updateReady/)
})

test('a mirror that answered stays up when its body will not close', async () => {
	const prev = globalThis.fetch
	globalThis.fetch = async () => ({
		ok: true,
		body: {cancel() {return Promise.reject(new Error('cancel'))}},
	})
	try {
		assert.equal(await probeMirror('https://mirror.example/core.db'), true)
	} finally {
		globalThis.fetch = prev
	}
	globalThis.fetch = async () => {
		throw new Error('offline')
	}
	try {
		assert.equal(await probeMirror('https://mirror.example/core.db'), false)
	} finally {
		globalThis.fetch = prev
	}
})
