import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {createHelper, dispatchMain} from '../helper/helper.mjs'
import {UNDO_ARGV, changeReach, keepReach, reachStatus, undoReach} from '../helper/firewallReach.mjs'

const RULES = '/etc/ufw/user.rules'
const RULES6 = '/etc/ufw/user6.rules'
const ORIGINAL = '# ssh stays\n### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 in\n'

function world() {
	const files = new Map([
		[RULES, ORIGINAL],
		[RULES6, ORIGINAL],
	])
	const log = []
	let ufwCalls = 0
	const fs = {
		files,
		readFile: async (p) => {
			if (!files.has(p)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			return files.get(p)
		},
		writeFile: async (p, t, opts) => {
			if (opts?.flag === 'wx' && files.has(p)) throw Object.assign(new Error('EEXIST'), {code: 'EEXIST'})
			files.set(p, t)
		},
		mkdir: async () => {},
		unlink: async (p) => {
			if (!files.has(p)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			files.delete(p)
		},
	}
	const run = async (cmd, args) => {
		log.push([cmd, ...args].join(' '))
		if (cmd === 'systemd-run') return ''
		if (cmd === 'systemctl') return ''
		if (cmd === 'ufw') {
			ufwCalls += 1
			if (args[0] === 'status') return '7780/tcp                   ALLOW IN    Anywhere\n22/tcp                     ALLOW IN    Anywhere\n'
			return ''
		}
		throw new Error(`unexpected ${cmd}`)
	}
	return {fs, log, run, ufwCalls: () => ufwCalls}
}

test('a reach change saves the rules and arms undo before it touches them', async () => {
	const {fs, log, run} = world()
	assert.equal(await changeReach({run, fs, mode: 'private', port: '7780', now: () => 1_000}), 'waiting 61000')
	const armed = log.findIndex((line) => line.startsWith('systemd-run '))
	const changed = log.findIndex((line) => line.startsWith('ufw '))
	assert.ok(armed >= 0 && armed < changed, 'undo is armed before any rule changes')
	assert.equal(log[armed], `systemd-run ${UNDO_ARGV.join(' ')}`)
	assert.equal(log[armed].includes('7780') || /\bprivate\b|\bpublic\b/.test(log[armed]), false)
	assert.equal(fs.files.get('/var/lib/modc/firewall-undo/user.rules'), ORIGINAL)
	assert.equal(log.some((line) => line.split(' ').includes('22')), false)
})

test('home-network rules go in before the open ones are removed', async () => {
	const {log, run, fs} = world()
	await changeReach({run, fs, mode: 'private', port: 7780, now: () => 1_000})
	const allow = log.findIndex((line) => line === 'ufw allow from 10.0.0.0/8 to any port 7780 proto tcp comment MODC')
	const close = log.findIndex((line) => line === 'ufw delete allow 7780/tcp')
	assert.ok(allow >= 0 && allow < close)
})

test('opening to any address adds the open rule before it removes the home-network ones', async () => {
	const {log, run, fs} = world()
	await changeReach({run, fs, mode: 'public', port: 7780, now: () => 1_000})
	const open = log.findIndex((line) => line === 'ufw allow 7780/tcp comment MODC')
	const close = log.findIndex((line) => line === 'ufw delete allow from 10.0.0.0/8 to any port 7780 proto tcp')
	assert.ok(open >= 0 && open < close)
})

test('two changes at once cannot both arm undo', async () => {
	const {fs, run} = world()
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let armed = 0
	const slow = async (cmd, args) => {
		if (cmd === 'systemd-run') {
			armed += 1
			await gate
		}
		return run(cmd, args)
	}
	const both = Promise.allSettled([
		changeReach({run: slow, fs, mode: 'private', port: 7780, now: () => 1_000}),
		changeReach({run: slow, fs, mode: 'public', port: 7780, now: () => 1_000}),
	])
	await new Promise((resolve) => setTimeout(resolve, 30))
	release()
	const results = await both
	assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
	const rejected = results.find((result) => result.status === 'rejected')
	assert.match(rejected.reason.message, /already waiting/)
	assert.equal(armed, 1)
})

test('a second change waits until the first one is kept or undone', async () => {
	const {log, run, fs, ufwCalls} = world()
	await changeReach({run, fs, mode: 'private', port: 7780, now: () => 1_000})
	const after = ufwCalls()
	await assert.rejects(changeReach({run, fs, mode: 'public', port: 7780, now: () => 2_000}), /already waiting/)
	assert.equal(ufwCalls(), after)
	assert.equal(log.filter((line) => line.startsWith('systemd-run ')).length, 1)
})

test('undo is refused when it cannot be armed, and the rules stay as they were', async () => {
	const {fs, log, run} = world()
	const failArm = async (cmd, args) => {
		if (cmd === 'systemd-run') throw new Error('no systemd')
		return run(cmd, args)
	}
	await assert.rejects(changeReach({run: failArm, fs, mode: 'private', port: 7780, now: () => 1_000}), /not changed/)
	assert.equal(fs.files.get(RULES), ORIGINAL)
	assert.equal(log.some((line) => line.startsWith('ufw ')), false)
})

test('a failure halfway through puts the saved rules back', async () => {
	const {fs, log, run} = world()
	let allows = 0
	const failHalfway = async (cmd, args) => {
		if (cmd === 'ufw' && args[0] === 'allow') {
			allows += 1
			if (allows === 2) {
				fs.files.set(RULES, 'half-changed\n')
				throw new Error('ufw refused')
			}
		}
		return run(cmd, args)
	}
	await assert.rejects(changeReach({run: failHalfway, fs, mode: 'private', port: 7780, now: () => 1_000}), /put back/)
	assert.equal(fs.files.get(RULES), ORIGINAL)
	assert.equal(fs.files.get(RULES6), ORIGINAL)
	assert.ok(log.some((line) => line === 'ufw reload'))
	assert.ok(log.some((line) => line.startsWith('systemctl stop modc-firewall-undo')))
	assert.equal(fs.files.has('/var/lib/modc/firewall-undo/waiting'), false)
})

test('an IPv6 rule that ufw refuses does not stop the change', async () => {
	const {fs, run} = world()
	const run6 = async (cmd, args) => {
		if (cmd === 'ufw' && args.includes('fe80::/10')) throw new Error('no ipv6')
		return run(cmd, args)
	}
	assert.equal(await changeReach({run: run6, fs, mode: 'private', port: 7780, now: () => 1_000}), 'waiting 61000')
})

test('undo puts the rules back when the waiting stamp was never written', async () => {
	const {fs, run} = world()
	await changeReach({run, fs, mode: 'private', port: 7780, now: () => 1_000})
	fs.files.delete('/var/lib/modc/firewall-undo/waiting')
	fs.files.set(RULES, 'half-changed\n')
	assert.equal(await undoReach({run, fs}), 'ok')
	assert.equal(fs.files.get(RULES), ORIGINAL)
	assert.equal(fs.files.get(RULES6), ORIGINAL)
})

test('keep stops the undo, and a later undo does not restore the old rules', async () => {
	const {fs, log, run} = world()
	await changeReach({run, fs, mode: 'public', port: 7780, now: () => 1_000})
	fs.files.set(RULES, 'new rules\n')
	assert.equal(await keepReach({run, fs, now: () => 2_000}), 'ok')
	assert.ok(log.some((line) => line.startsWith('systemctl stop modc-firewall-undo')))
	await assert.rejects(undoReach({run, fs}), /nothing waiting/)
	assert.equal(fs.files.get(RULES), 'new rules\n')
})

test('the status reading tells private from public without changing a rule', async () => {
	const {fs, log, run} = world()
	const publicStatus = await reachStatus({run, fs, port: 7780, now: () => 1_000})
	assert.equal(publicStatus.mode, 'public')
	assert.equal(publicStatus.waiting, false)
	assert.equal(log.some((line) => line.startsWith('ufw allow') || line.startsWith('ufw delete')), false)
	const privateRun = async (cmd, args) => {
		if (cmd === 'ufw' && args[0] === 'status') return '7780/tcp                   ALLOW IN    10.0.0.0/8\n22/tcp                     ALLOW IN    Anywhere\n'
		return run(cmd, args)
	}
	assert.equal((await reachStatus({run: privateRun, fs, port: 7780, now: () => 1_000})).mode, 'private')
})

test('the helper verb arms undo before it changes a rule, and the screen is owner-only', async () => {
	const {fs, run} = world()
	const helper = createHelper({user: {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}, fs, run})
	assert.match(await helper.handle('firewall-reach', ['private', '7780']), /^waiting \d+$/)
	const daemon = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.match(daemon, /system\.setFirewallReach[\s\S]{0,400}ownerOnly\(auth, 'change who can reach this server'\)/)
	assert.match(app, /'system\.setFirewallReach': 'mutation'/)
	assert.match(app, /'system\.keepFirewall': 'mutation'/)
	assert.match(app, /'system\.firewallReach': 'query'/)
	assert.match(app, /'system\.undoFirewall': 'mutation'/)
	assert.match(app, /system\.setFirewallReach'\) res\.set\('Connection', 'close'\)/)
})

test('the undo timer does not need a sudo user, and a failed close puts the rules back', async () => {
	const {fs, run} = world()
	await changeReach({run, fs, mode: 'private', port: 7780, now: () => 1_000})
	fs.files.set(RULES, 'changed\n')
	assert.equal(await dispatchMain('firewall-undo', [], {env: {}, uid: 0, run, fs}), 'ok')
	assert.equal(fs.files.get(RULES), ORIGINAL)
	await assert.rejects(dispatchMain('firewall-reach', ['public', '7780'], {env: {}, uid: 0, run, fs}), /sudo/)

	const again = world()
	const failClose = async (cmd, args) => {
		if (cmd === 'ufw' && args[0] === 'delete' && args[1] === 'allow' && args[2] === '7780/tcp') throw new Error('ufw refused')
		return again.run(cmd, args)
	}
	await assert.rejects(changeReach({run: failClose, fs: again.fs, mode: 'private', port: 7780, now: () => 1_000}), /put back/)
	assert.equal(again.fs.files.get(RULES), ORIGINAL)
	const absent = async (cmd, args) => {
		if (cmd === 'ufw' && args[0] === 'delete') throw new Error('Could not delete non-existent rule')
		return again.run(cmd, args)
	}
	assert.match(await changeReach({run: absent, fs: world().fs, mode: 'private', port: 7780, now: () => 5_000}), /^waiting /)
})

test('an expired waiting file is put back so a new change can start', async () => {
	const {fs, run} = world()
	await changeReach({run, fs, mode: 'private', port: 7780, now: () => 1_000})
	fs.files.set(RULES, 'changed\n')
	assert.equal(await changeReach({run, fs, mode: 'public', port: 7780, now: () => 61_001}), 'waiting 121001')
	assert.equal(fs.files.get(RULES), ORIGINAL)
})

test('a bad mode or a protected port is refused before anything is saved', async () => {
	const {fs, log, run} = world()
	await assert.rejects(changeReach({run, fs, mode: 'world', port: 7780, now: () => 1_000}), /home network or any address/)
	await assert.rejects(changeReach({run, fs, mode: 'public', port: 22, now: () => 1_000}), /Bad port/)
	await assert.rejects(changeReach({run, fs, mode: 'public', port: 40000, now: () => 1_000}), /Bad port/)
	assert.equal(log.length, 0)
	assert.equal(fs.files.has('/var/lib/modc/firewall-undo/user.rules'), false)
})
