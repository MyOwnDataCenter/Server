// What's running on this server, by program, and closing one of yours.
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {endProcesses, readProcesses} from '../omarchyd/processes.mjs'

// A /proc with: two Firefox processes, the server itself, Hyprland, and a kernel thread.
async function fakeProc() {
	const dir = await mkdtemp(join(os.tmpdir(), 'proc-'))
	const add = async (pid, ppid, comm, args, rssPages, ticks = 0) => {
		await mkdir(join(dir, String(pid)))
		// pid (comm) state ppid ... field 14 utime, 15 stime, 24 rss.
		const rest = ['S', ppid, ...Array(9).fill(0), ticks, 0, ...Array(8).fill(0), rssPages]
		await writeFile(join(dir, String(pid), 'stat'), `${pid} (${comm}) ${rest.join(' ')}\n`)
		await writeFile(join(dir, String(pid), 'cmdline'), args.length ? `${args.join('\0')}\0` : '')
	}
	await add(1, 0, 'systemd', ['/sbin/init'], 100)
	await add(500, 1, 'Hyprland', ['Hyprland'], 50_000)
	await add(600, 500, 'firefox', ['/usr/lib/firefox/firefox'], 200_000)
	await add(601, 600, 'Isolated Web Co', ['/usr/lib/firefox/firefox', '-contentproc'], 100_000)
	await add(700, 1, 'node', ['node', '/opt/modc/omarchyd/cli.mjs'], 30_000)
	await add(800, 1, 'kworker/0:1', [], 0)
	await add(900, 1, 'my server', ['node', 'dev-server.js'], 10_000)
	// Chrome's helpers rewrite their command line into one string.
	await add(950, 1, 'chrome', ['/opt/google/chrome/chrome --type=renderer --user-data-dir=/tmp/profile-x'], 5_000)
	return dir
}

test('programs are grouped and sorted by memory, and the ones that can’t close say why', async () => {
	const dir = await fakeProc()
	try {
		const uid = process.getuid()
		const r = await readProcesses({procDir: dir, sampleMs: 5, uid, self: 999_999})
		const by = Object.fromEntries(r.groups.map((g) => [g.name, g]))
		assert.deepEqual(r.groups.map((g) => g.name), ['firefox', 'Hyprland', 'My Own Data Center', 'node', 'chrome', 'init'])
		assert.equal(by.firefox.count, 2)
		assert.equal(by.firefox.mem, 300_000 * 4096)
		assert.deepEqual(by.firefox.pids.sort(), [600, 601])
		assert.equal(by.firefox.keep, '')
		assert.equal(by.Hyprland.keep, 'Your sign-in session')
		assert.equal(by['My Own Data Center'].keep, 'My Own Data Center')
		// pid 1 is never closed.
		assert.equal(by.init.keep, 'The system')
		assert.equal(by.node.keep, '')
		assert.equal(r.groups.some((g) => g.name.startsWith('kworker')), false)

		const other = await readProcesses({procDir: dir, sampleMs: 5, uid: uid + 1, self: 999_999})
		assert.match(other.groups.find((g) => g.name === 'firefox').keep, /^Runs as /)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('closing a program signals only its own processes that are still that program', async () => {
	const dir = await fakeProc()
	try {
		const uid = process.getuid()
		const sent = []
		const kill = (pid, sig) => sent.push([pid, sig])
		// 902 isn't there; 900 is another program now.
		assert.deepEqual(await endProcesses({name: 'firefox', pids: [600, 601, 900, 902]}, {procDir: dir, uid, self: 999_999, kill}), {ended: 2})
		assert.deepEqual(sent, [[600, 'SIGTERM'], [601, 'SIGTERM']])
		sent.length = 0
		await endProcesses({name: 'firefox', pids: [600], force: true}, {procDir: dir, uid, self: 999_999, kill})
		assert.deepEqual(sent, [[600, 'SIGKILL']])
		sent.length = 0
		await assert.rejects(endProcesses({name: 'Hyprland', pids: [500]}, {procDir: dir, uid, self: 999_999, kill}), /sign-in session/)
		await assert.rejects(endProcesses({name: 'node', pids: [700]}, {procDir: dir, uid, self: 999_999, kill}), /my own data center/)
		await assert.rejects(endProcesses({name: 'firefox', pids: [600]}, {procDir: dir, uid: uid + 1, self: 999_999, kill}), /runs as/)
		await assert.rejects(endProcesses({name: 'init', pids: [1]}, {procDir: dir, uid, self: 999_999, kill}), /Nothing to close/)
		assert.deepEqual(sent, [])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
