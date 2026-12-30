import assert from 'node:assert/strict'
import {access, chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, test} from 'node:test'

import {createOmarchyPlugins} from '../omarchyd/omarchy-plugins.mjs'
import {createOmarchyTiny} from '../omarchyd/omarchy-tiny.mjs'
import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {sendPower} from '../web/src/sendPower.ts'

const there = (p) => access(p).then(() => true, () => false)

// Says what Omarchy's own `omarchy-system-tiny status` says, from the same two files.
const SCRIPT = `#!/bin/bash
[[ $1 == status ]] || { echo "ran $1" >>"$HOME/ran"; exit 1; }
if [[ -f $HOME/running ]]; then echo "This session is Tiny"; else echo "This session is the desktop"; fi
if [[ -f \${XDG_STATE_HOME:-$HOME/.local/state}/omarchy/tiny ]]; then echo "Every login is Tiny until: omarchy system tiny off"; fi
`

async function machine({script = SCRIPT, running = false, next = false} = {}) {
	const home = await mkdtemp(join(os.tmpdir(), 'modc-tiny-'))
	const command = join(home, 'omarchy-system-tiny')
	const choice = join(home, '.local/state/omarchy/tiny')
	if (script) {
		await writeFile(command, script)
		await chmod(command, 0o755)
	}
	await mkdir(join(home, '.local/state/omarchy'), {recursive: true})
	if (running) await writeFile(join(home, 'running'), '')
	if (next) await writeFile(choice, '')
	const tiny = createOmarchyTiny({home, env: {PATH: process.env.PATH}, findCommand: async () => (script ? command : null)})
	return {home, choice, tiny, done: () => rm(home, {recursive: true, force: true})}
}

test('Tiny: reads which desktop runs now and which one is next', async () => {
	for (const [running, next] of [[false, false], [false, true], [true, true], [true, false]]) {
		const m = await machine({running, next})
		assert.deepEqual(await m.tiny.status(), {available: true, running, next})
		await m.done()
	}
})

test('Tiny: an Omarchy without it, or one that answers something else, has no switch', async () => {
	for (const script of [null, '#!/bin/bash\necho hello\n', '#!/bin/bash\nexit 1\n']) {
		const m = await machine({script})
		assert.deepEqual(await m.tiny.status(), {available: false, running: false, next: false})
		await assert.rejects(m.tiny.set(true), /doesn’t have Tiny yet/)
		assert.equal(await there(m.choice), false)
		await m.done()
	}
})

test('Tiny: turning it on and off needs a restart, and never runs the command that restarts by itself', async () => {
	const on = await machine()
	assert.deepEqual(await on.tiny.set(true), {restart: true})
	assert.equal(await there(on.choice), true)
	assert.equal(await there(join(on.home, 'ran')), false)
	await on.done()
	const off = await machine({running: true, next: true})
	assert.deepEqual(await off.tiny.set(false), {restart: true})
	assert.equal(await there(off.choice), false)
	await off.done()
})

test('Tiny: taking back a choice that hasn’t started, or keeping a one-time Tiny, needs no restart', async () => {
	const guard = async () => assert.fail('no restart, so no restart check')
	const back = await machine({next: true})
	assert.deepEqual(await back.tiny.set(false, guard), {restart: false})
	assert.equal(await there(back.choice), false)
	await back.done()
	const keep = await machine({running: true})
	assert.deepEqual(await keep.tiny.set(true, guard), {restart: false})
	assert.equal(await there(keep.choice), true)
	await keep.done()
})

test('Tiny: a refused restart changes nothing', async () => {
	const m = await machine()
	await assert.rejects(m.tiny.set(true, async () => {
		throw new Error('DISK_LOCKED: waits')
	}), /DISK_LOCKED/)
	assert.equal(await there(m.choice), false)
	assert.deepEqual(await m.tiny.set(true), {restart: true}, 'a refusal doesn’t block the next try')
	await m.done()
})

test('Tiny: if Omarchy keeps its choice somewhere else one day, the change is undone and says so', async () => {
	const m = await machine({script: '#!/bin/bash\necho "This session is the desktop"\n'})
	await assert.rejects(m.tiny.set(true), /omarchy system tiny on/)
	assert.equal(await there(m.choice), false)
	await m.done()
})

test('plugins: not installed or opened in Tiny, and the page is told', async () => {
	const home = await mkdtemp(join(os.tmpdir(), 'modc-tiny-'))
	const id = 'a.widget'
	await mkdir(join(home, '.config/omarchy/plugins', id), {recursive: true})
	await writeFile(join(home, '.config/omarchy/plugins', id, 'manifest.json'), JSON.stringify({id, name: 'Widget', kinds: ['panel'], entryPoints: {panel: 'Panel.qml'}}))
	const listing = (pid) => ({id: pid, name: pid, sourceType: 'community', installAvailable: true, repositoryLayout: 'root-plugin', repo: 'https://github.com/a/b'})
	const ran = []
	let running = true
	const plugins = createOmarchyPlugins({
		home,
		updateEveryMs: 0,
		tiny: {status: async () => ({available: true, running, next: running})},
		theme: {findCommand: async (n) => `/usr/bin/${n}`, runCommand: async (...a) => void ran.push(a)},
		fetchImpl: async () => ({ok: true, json: async () => ({plugins: [listing('b.new'), listing(id)]})}),
	})
	try {
		const listed = await plugins.list({})
		assert.equal(listed.tiny, true)
		const fresh = listed.plugins.find((p) => !p.installed)
		assert.ok(fresh)
		await assert.rejects(plugins.install({id: fresh.id}), /Turn Tiny off in Settings/)
		await assert.rejects(plugins.open({id}), /Turn Tiny off in Settings/)
		assert.equal(ran.length, 0)
		running = false
		assert.equal((await plugins.list({})).tiny, false)
		assert.equal(await plugins.open({id}), true)
	} finally {
		plugins.stop?.()
		await rm(home, {recursive: true, force: true})
	}
})

test('a restart that won’t come back asks again, and carries each answer on', async () => {
	const sent = []
	const answers = ['DISK_LOCKED: waits.', 'BOOT_START_OFF: stays off.']
	let result = null
	await sendPower('restart', async (flags) => {
		sent.push({...flags})
		if (answers.length) throw new Error(answers.shift())
		return {restarting: true}
	}, async () => true, () => assert.fail('no error'), (r) => (result = r))
	assert.deepEqual(sent, [{}, {evenIfDiskLocked: true}, {evenIfDiskLocked: true, evenIfNoBootStart: true}])
	assert.deepEqual(result, {restarting: true})
	let times = 0
	await sendPower('restart', async () => {
		times++
		throw new Error('DISK_LOCKED: waits.')
	}, async () => false, () => assert.fail('no error'), () => assert.fail('not done'))
	assert.equal(times, 1, 'saying no sends nothing more')
})

let daemon, dir, m
before(async () => {
	dir = await mkdtemp(join(os.tmpdir(), 'modc-tiny-d-'))
	m = await machine()
	const accounts = await openAccounts(dir)
	await accounts.createOwner({name: 'Chris', password: 'correct horse battery'})
	daemon = await startOmarchyd({port: 0, dataDir: dir, home: m.home, machineOptions: {run: async () => ''}, pluginOptions: {updateEveryMs: 0}, tinyOptions: {findCommand: async () => join(m.home, 'omarchy-system-tiny'), env: {PATH: process.env.PATH}}})
})
after(async () => {
	await daemon?.close?.()
	await rm(dir, {recursive: true, force: true})
	await m.done()
})

test('stopping Tiny commands does not undo a saved Tiny choice', {timeout: 8_000}, async () => {
	const script = `#!/bin/bash
[[ $1 == status ]] || exit 1
echo "This session is the desktop"
if [[ -f \${XDG_STATE_HOME:-$HOME/.local/state}/omarchy/tiny ]]; then
  echo "Every login is Tiny until: omarchy system tiny off"
  touch "$HOME/verify"
  sleep 2
fi
`
	const m = await machine({script})
	try {
		const pending = m.tiny.set(true)
		const deadline = Date.now() + 3_000
		while (Date.now() < deadline && !(await there(join(m.home, 'verify')))) await new Promise((resolve) => setTimeout(resolve, 20))
		assert.equal(await there(join(m.home, 'verify')), true)
		await m.tiny.stop()
		assert.deepEqual(await pending, {restart: true})
		assert.equal(await there(m.choice), true)
	} finally {
		await m.done()
	}
})

test('stopping Tiny commands kills a child whose parent already exited', {timeout: 8_000}, async () => {
	const script = `#!/bin/bash
sleep 8 &
echo $! > "$HOME/tiny-sleep"
exit 0
`
	const m = await machine({script})
	try {
		const pending = m.tiny.status()
		const deadline = Date.now() + 3_000
		while (Date.now() < deadline && !(await there(join(m.home, 'tiny-sleep')))) await new Promise((resolve) => setTimeout(resolve, 20))
		const sleeper = Number(await readFile(join(m.home, 'tiny-sleep'), 'utf8'))
		assert.equal(await there(`/proc/${sleeper}`), true)
		await m.tiny.stop()
		assert.equal(await there(`/proc/${sleeper}`), false, 'Tiny child stayed running after its parent exited')
		await pending
	} finally {
		const sleeper = Number(await readFile(join(m.home, 'tiny-sleep'), 'utf8').catch(() => ''))
		if (sleeper) try { process.kill(sleeper, 'SIGKILL') } catch {}
		await m.done()
	}
})

test('Tiny over the API: signed-out people can’t see or change it; the owner can', async () => {
	const call = async (path, input, token, get) => {
		const url = `${daemon.url}/trpc/${path}`
		const headers = {'content-type': 'application/json', 'x-omarchy-server': '1', ...(token ? {authorization: `Bearer ${token}`} : {})}
		const r = await fetch(url, get ? {headers} : {method: 'POST', headers, body: JSON.stringify(input ?? {})})
		return {status: r.status, body: await r.json()}
	}
	assert.equal((await call('system.tiny', null, null, true)).status, 401)
	assert.equal((await call('system.setTiny', {on: true})).status, 401)
	assert.equal(await there(m.choice), false)
	const token = (await call('user.loginNative', {userId: 'owner', password: 'correct horse battery', client: {id: 'test'}})).body.result?.data?.accessToken
	assert.ok(token)
	assert.deepEqual((await call('system.tiny', null, token, true)).body.result.data, {available: true, running: false, next: false})
	assert.equal((await call('system.setTiny', {on: 'yes'}, token)).status, 400)
	assert.deepEqual((await call('system.setTiny', {on: true}, token)).body.result.data, {restarting: true})
	assert.equal(await there(m.choice), true)
})

test('the web server passes the Tiny calls on', async () => {
	const app = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.match(app, /^\t'system\.tiny': 'query',$/m)
	assert.match(app, /^\t'system\.setTiny': 'mutation',$/m)
})
