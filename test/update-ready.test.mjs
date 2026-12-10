import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {BOOT_FLOOR, DISK_FLOOR, createUpdateReady, diskHoldingRoot, judgeUpdateReady, smartAnswer} from '../omarchyd/updateReady.mjs'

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
	assert.equal(judgeUpdateReady({...fine, failedUnits: 2}).answer, 'not-ready')
	assert.match(judgeUpdateReady({...fine, failedUnits: 2}).reasons[0], /failed system service/)
	assert.equal(judgeUpdateReady({...fine, bootSeparate: true, bootFree: BOOT_FLOOR - 1}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, kernelUpdate: true}).answer, 'check')
	assert.match(judgeUpdateReady({...fine, kernelUpdate: true}).reasons[0], /kernel|boot loader/i)
	assert.equal(judgeUpdateReady({...fine, mirrors: 'down'}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, smart: 'bad'}).answer, 'not-ready')
	assert.equal(judgeUpdateReady({...fine, snapshot: 'none'}).answer, 'check')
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

function sources({checkupdates = {code: 2, stdout: ''}, services = {code: 0, stdout: ''}, disk = 20 * 1024 ** 3, smart = 'ok', snapshots = ['1'], clock = Date.now} = {}) {
	const calls = []
	const read = createUpdateReady({
		statfs: async () => ({bavail: 1, bsize: disk}),
		stat: async () => ({dev: 1, mtimeMs: clock()}),
		run: async (cmd) => {
			calls.push(cmd)
			if (cmd === 'systemctl') return services
			if (cmd === 'checkupdates') return checkupdates
			return null
		},
		readFile: async () => 'Server = https://mirror.example/$repo/os/$arch\n',
		probe: async (url) => url === 'https://mirror.example/core/os/x86_64/core.db',
		readdir: async (dir) => {
			if (dir === '/.snapshots' && snapshots) return snapshots
			throw new Error('missing')
		},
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
		readdir: async (dir) => (dir === '/.snapshots' ? ['1'] : Promise.reject(new Error('missing'))),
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
	assert.match(daemon, /'system\.updateReady': \{kind: 'query', run: \(_input, \{auth\}\) => \(ownerOnly\(auth, 'see whether this server is ready to update'\), updateReady\(\)\)\}/)
	assert.match(tools, /system_updateReady/)
})
