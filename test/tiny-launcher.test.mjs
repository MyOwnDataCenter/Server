import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {createTinyLauncher, launcherEntry} from '../omarchyd/tiny-launcher.mjs'
import {LINK_PAGES, openLinkFrom} from '../web/src/openLink.ts'

const ROWS = {
	apps: [{id: 'nextcloud', name: 'Nextcloud'}],
	vms: [{id: 'a1b2c3d4', name: 'win11'}],
	containers: [{name: 'dns'}, {name: 'dns', hostId: 'agent1'}],
	computers: [{id: 'agent1', name: 'jarvis'}, {id: 'agent2', name: 'win11', guestOf: 'a1b2c3d4'}, {id: 'agent3', name: 'dns', containerOf: 'dns'}],
}

async function setup({running = true, rows = {...ROWS}, ...options} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-'))
	const dir = join(root, 'applications', 'modc-homelab')
	const state = {running, rows, calls: 0}
	const list = (k) => async () => {
		state.calls++
		if (state.rows[k] instanceof Error) throw state.rows[k]
		return state.rows[k]
	}
	const launcher = createTinyLauncher({
		dir,
		modc: '/home/chris/.local/bin/modc',
		tiny: {status: async () => state.status ?? {available: true, running: state.running, next: state.running}},
		lists: {apps: list('apps'), vms: list('vms'), containers: list('containers'), computers: list('computers')},
		log: () => {},
		...options,
	})
	const names = async () => (await readdir(dir).catch(() => [])).filter((n) => !n.startsWith('page-')).sort()
	return {root, dir, state, launcher, names, done: async () => (await launcher.close(), rm(root, {recursive: true, force: true}))}
}

test('in Tiny: every app, VM, container and computer gets one entry that opens it', async () => {
	const s = await setup()
	await s.launcher.sync()
	assert.deepEqual(await s.names(), ['app-nextcloud.desktop', 'computer-agent1.desktop', 'container-agent1.dns.desktop', 'container-dns.desktop', 'vm-a1b2c3d4.desktop'])
	const vm = await readFile(join(s.dir, 'vm-a1b2c3d4.desktop'), 'utf8')
	assert.match(vm, /^Name=win11 \(VM\)$/m)
	assert.match(vm, /^Exec="\/home\/chris\/\.local\/bin\/modc" open vm a1b2c3d4$/m)
	assert.match(vm, /^Keywords=modc;homelab;vm;machine;$/m)
	assert.match(await readFile(join(s.dir, 'container-agent1.dns.desktop'), 'utf8'), /open container agent1:dns$/m)
	assert.equal((await readdir(s.dir)).filter((n) => n.startsWith('page-')).length, LINK_PAGES.length)
	await s.done()
})

test('on the full desktop: nothing is listed or written, and old entries go', async () => {
	const s = await setup({running: false})
	await mkdir(s.dir, {recursive: true})
	await writeFile(join(s.dir, 'app-old.desktop'), 'x')
	await s.launcher.sync()
	assert.equal(await stat(s.dir).then(() => true, () => false), false)
	assert.equal(s.state.calls, 0, 'reading the lists wakes joined computers')
	await s.done()
})

test('removed things leave; a list that couldn’t be read keeps its entries; unchanged files aren’t rewritten', async () => {
	const s = await setup()
	await s.launcher.sync()
	const before = (await stat(join(s.dir, 'app-nextcloud.desktop'))).ino
	s.state.rows = {...ROWS, vms: [], computers: new Error('offline')}
	await s.launcher.sync()
	assert.deepEqual(await s.names(), ['app-nextcloud.desktop', 'computer-agent1.desktop', 'container-agent1.dns.desktop', 'container-dns.desktop'])
	assert.equal((await stat(join(s.dir, 'app-nextcloud.desktop'))).ino, before)
	await s.done()
})

test('a name can’t add its own lines, and an odd id gets no entry', async () => {
	const text = launcherEntry({modc: '/home/a b/50%/$x/modc', args: ['vm', 'x'], name: 'evil\nExec=rm -rf ~\u2028\\n', about: 'a', keywords: 'k', icon: 'i'})
	assert.equal(text.match(/^Exec=/gm).length, 1)
	assert.match(text, /^Name=evil Exec=rm -rf ~ n$/m)
	assert.match(text, /^Exec="\/home\/a b\/50%%\/\\\\\$x\/modc" open vm x$/m)
	const s = await setup({rows: {apps: [{id: '../../evil', name: 'x'}, {id: 'a;b', name: 'x'}, {id: '-x', name: 'x'}, {name: 'none'}], vms: [], containers: [], computers: []}})
	await s.launcher.sync()
	assert.deepEqual(await s.names(), [])
	await s.done()
})

test('turning Tiny off removes the launcher entries', async () => {
	const s = await setup()
	await s.launcher.sync()
	assert.equal((await s.names()).length > 0, true)
	s.state.running = false
	await s.launcher.sync()
	assert.equal(await stat(s.dir).then(() => true, () => false), false)
	await s.done()
})

test('a Tiny status that cannot be read keeps the launcher entries', async () => {
	const s = await setup()
	await s.launcher.sync()
	assert.equal((await s.names()).length > 0, true)
	s.state.status = {available: false, running: false, next: false}
	await s.launcher.sync()
	assert.equal((await s.names()).length > 0, true)
	await s.done()
})

test('closing a launcher that never ran leaves existing entries', async () => {
	const s = await setup()
	await mkdir(s.dir, {recursive: true})
	await writeFile(join(s.dir, 'app-old.desktop'), 'keep')
	await s.launcher.close()
	assert.equal(await readFile(join(s.dir, 'app-old.desktop'), 'utf8'), 'keep')
	await rm(s.root, {recursive: true, force: true})
})

test('closing a server leaves another data folder’s launcher entries', {timeout: 30_000}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-home-'))
	const home = join(root, 'home')
	const decoy = join(root, 'decoy')
	const foreign = join(decoy, 'applications', 'modc-homelab')
	await mkdir(home)
	await mkdir(foreign, {recursive: true})
	await writeFile(join(foreign, 'app-keep.desktop'), 'keep')
	const previous = process.env.XDG_DATA_HOME
	process.env.XDG_DATA_HOME = decoy
	let server
	try {
		server = await startOmarchyd({port: 0, dataDir: join(root, 'data'), home, machineOptions: {run: async () => ''}, updaterOptions: {autoCheck: false}})
		await server.close()
		assert.equal(await readFile(join(foreign, 'app-keep.desktop'), 'utf8'), 'keep')
	} finally {
		if (previous === undefined) delete process.env.XDG_DATA_HOME
		else process.env.XDG_DATA_HOME = previous
		await server?.close().catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('a server keeps Tiny launcher entries under the home it was given', {timeout: 30_000}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-own-'))
	const home = join(root, 'home')
	const decoy = join(root, 'decoy')
	const foreign = join(decoy, 'applications', 'modc-homelab')
	const own = join(home, '.local', 'share', 'applications', 'modc-homelab')
	await mkdir(join(home, '.local', 'bin'), {recursive: true})
	await mkdir(foreign, {recursive: true})
	await writeFile(join(foreign, 'app-keep.desktop'), 'keep')
	await writeFile(join(home, '.local', 'bin', 'omarchy-system-tiny'), '#!/bin/sh\necho "This session is Tiny"\necho "Every login is Tiny"\n')
	await chmod(join(home, '.local', 'bin', 'omarchy-system-tiny'), 0o755)
	const previous = process.env.XDG_DATA_HOME
	process.env.XDG_DATA_HOME = decoy
	let server
	try {
		server = await startOmarchyd({port: 0, dataDir: join(root, 'data'), home, updaterOptions: {autoCheck: false}})
		const deadline = Date.now() + 10_000
		while (Date.now() < deadline && !(await stat(join(own, 'page-home.desktop')).then(() => true, () => false))) await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(await stat(join(own, 'page-home.desktop')).then(() => true, () => false), true)
		assert.equal(await readFile(join(foreign, 'app-keep.desktop'), 'utf8'), 'keep')
		await server.close()
		assert.equal(await stat(own).then(() => true, () => false), false)
		assert.equal(await readFile(join(foreign, 'app-keep.desktop'), 'utf8'), 'keep')
	} finally {
		if (previous === undefined) delete process.env.XDG_DATA_HOME
		else process.env.XDG_DATA_HOME = previous
		await server?.close().catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('stopping omarchyd finishes while a connection stays open', {timeout: 30_000}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-held-'))
	const home = join(root, 'home')
	const dataHome = join(root, 'xdg')
	const dir = join(dataHome, 'applications', 'modc-homelab')
	await mkdir(join(home, '.local', 'bin'), {recursive: true})
	await writeFile(join(home, '.local', 'bin', 'omarchy-system-tiny'), '#!/bin/sh\necho "This session is Tiny"\necho "Every login is Tiny"\n')
	await chmod(join(home, '.local', 'bin', 'omarchy-system-tiny'), 0o755)
	const port = 21000 + (process.pid % 20000)
	const child = spawn(process.execPath, [fileURLToPath(new URL('../omarchyd/cli.mjs', import.meta.url)), 'serve', '--port', String(port), '--data', join(root, 'data')], {
		env: {...process.env, HOME: home, XDG_DATA_HOME: dataHome, OMARCHY_TLS_DIR: join(root, 'tls'), OMARCHY_SERVER_SOURCE: '', OMARCHY_SERVER_APP_STORE: ''},
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	let out = ''
	child.stdout.on('data', (chunk) => { out += chunk })
	child.stderr.on('data', (chunk) => { out += chunk })
	const {connect} = await import('node:net')
	let held
	try {
		const deadline = Date.now() + 15_000
		while (Date.now() < deadline && !(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false))) {
			if (child.exitCode !== null) throw new Error(`omarchyd exited before the launcher entries\n${out}`)
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false), true, out)
		held = connect(port, '127.0.0.1')
		await new Promise((resolve, reject) => {
			held.once('connect', resolve)
			held.once('error', reject)
		})
		held.write('GET / HTTP/1.1\r\nHost: x\r\n')
		held.on('error', () => {})
		await new Promise((resolve) => setTimeout(resolve, 200))
		const started = Date.now()
		child.kill('SIGTERM')
		const code = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`omarchyd stayed up after SIGTERM\n${out}`)), 8_000)
			child.once('exit', (status) => { clearTimeout(timer); resolve(status) })
		})
		assert.equal(code, 0)
		assert.ok(Date.now() - started < 6_000)
		assert.equal(await stat(dir).then(() => true, () => false), false)
	} finally {
		held?.destroy()
		if (child.exitCode === null) child.kill('SIGKILL')
		await rm(root, {recursive: true, force: true})
	}
})

test('stopping omarchyd removes launcher entries even when a refresh is still running', {timeout: 45_000}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-slow-'))
	const home = join(root, 'home')
	const dataHome = join(root, 'xdg')
	const data = join(root, 'data')
	const dir = join(dataHome, 'applications', 'modc-homelab')
	const slow = join(home, 'tiny-slow')
	const omarchy = join(root, 'omarchy')
	await mkdir(home, {recursive: true})
	await mkdir(join(omarchy, 'bin'), {recursive: true})
	await writeFile(join(omarchy, 'bin', 'omarchy-system-tiny'), `#!/bin/sh
nfile="$HOME/tiny-calls"
n=$(cat "$nfile" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$nfile"
if [ "$n" -gt 1 ]; then
	echo started > "$HOME/tiny-slow"
	sleep 8 &
	echo $! > "$HOME/tiny-sleep"
	wait
fi
echo "This session is Tiny"
echo "Every login is Tiny"
`)
	await chmod(join(omarchy, 'bin', 'omarchy-system-tiny'), 0o755)
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Ada', password: 'correct horse'})
	const port = 22000 + (process.pid % 20000)
	const child = spawn(process.execPath, [fileURLToPath(new URL('../omarchyd/cli.mjs', import.meta.url)), 'serve', '--port', String(port), '--data', data], {
		env: {...process.env, HOME: home, OMARCHY_PATH: omarchy, XDG_DATA_HOME: dataHome, OMARCHY_TLS_DIR: join(root, 'tls'), OMARCHY_SERVER_SOURCE: '', OMARCHY_SERVER_APP_STORE: ''},
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	let out = ''
	child.stdout.on('data', (chunk) => { out += chunk })
	child.stderr.on('data', (chunk) => { out += chunk })
	try {
		const deadline = Date.now() + 15_000
		while (Date.now() < deadline && !(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false))) {
			if (child.exitCode !== null) throw new Error(`omarchyd exited before the launcher entries\n${out}`)
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false), true, out)
		const login = await (await fetch(`http://127.0.0.1:${port}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		const updated = await fetch(`http://127.0.0.1:${port}/trpc/swarm.updateAllConnectors`, {method: 'POST', headers: {authorization: `Bearer ${login.result.data.accessToken}`, 'content-type': 'application/json'}, body: 'null'})
		assert.equal(updated.status, 200, await updated.text())
		const slowDeadline = Date.now() + 25_000
		while (Date.now() < slowDeadline && !(await stat(slow).then(() => true, () => false))) {
			if (child.exitCode !== null) throw new Error(`omarchyd exited before the slow refresh\n${out}`)
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(await stat(slow).then(() => true, () => false), true, out)
		child.kill('SIGTERM')
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`omarchyd stayed up after SIGTERM\n${out}`)), 12_000)
			child.once('exit', () => { clearTimeout(timer); resolve() })
		})
		assert.equal(await stat(dir).then(() => true, () => false), false, 'launcher entries remained after stop')
		const sleeper = Number(await readFile(join(home, 'tiny-sleep'), 'utf8'))
		assert.equal(await stat(`/proc/${sleeper}`).then(() => true, () => false), false, 'Tiny status child stayed running')
	} finally {
		if (child.exitCode === null) child.kill('SIGKILL')
		const sleeper = Number(await readFile(join(home, 'tiny-sleep'), 'utf8').catch(() => ''))
		if (sleeper) try { process.kill(sleeper, 'SIGKILL') } catch {}
		await rm(root, {recursive: true, force: true})
	}
})

test('stopping omarchyd removes the Tiny launcher entries', {timeout: 30_000}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-stop-'))
	const home = join(root, 'home')
	const dataHome = join(root, 'xdg')
	const dir = join(dataHome, 'applications', 'modc-homelab')
	await mkdir(join(home, '.local', 'bin'), {recursive: true})
	await writeFile(join(home, '.local', 'bin', 'omarchy-system-tiny'), '#!/bin/sh\necho "This session is Tiny"\necho "Every login is Tiny"\n')
	await chmod(join(home, '.local', 'bin', 'omarchy-system-tiny'), 0o755)
	const port = 20000 + (process.pid % 20000)
	const child = spawn(process.execPath, [fileURLToPath(new URL('../omarchyd/cli.mjs', import.meta.url)), 'serve', '--port', String(port), '--data', join(root, 'data')], {
		env: {...process.env, HOME: home, XDG_DATA_HOME: dataHome, OMARCHY_TLS_DIR: join(root, 'tls'), OMARCHY_SERVER_SOURCE: '', OMARCHY_SERVER_APP_STORE: ''},
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	let out = ''
	child.stdout.on('data', (chunk) => { out += chunk })
	child.stderr.on('data', (chunk) => { out += chunk })
	try {
		const deadline = Date.now() + 15_000
		while (Date.now() < deadline && !(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false))) {
			if (child.exitCode !== null) throw new Error(`omarchyd exited before the launcher entries\n${out}`)
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
		assert.equal(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false), true, out)
		child.kill('SIGTERM')
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`omarchyd stayed up after SIGTERM\n${out}`)), 10_000)
			child.once('exit', () => { clearTimeout(timer); resolve() })
		})
		assert.equal(await stat(dir).then(() => true, () => false), false)
	} finally {
		if (child.exitCode === null) child.kill('SIGKILL')
		await rm(root, {recursive: true, force: true})
	}
})

test('closing the launcher removes entries an unfinished refresh writes', async () => {
	let release
	const gate = new Promise((resolve) => { release = resolve })
	let entered
	const began = new Promise((resolve) => { entered = resolve })
	const s = await setup({
		lists: {
			apps: async () => {
				entered()
				await gate
				return ROWS.apps
			},
			vms: async () => ROWS.vms,
			containers: async () => ROWS.containers,
			computers: async () => ROWS.computers,
		},
	})
	await mkdir(s.dir, {recursive: true})
	await writeFile(join(s.dir, 'app-nextcloud.desktop'), 'old')
	const pending = s.launcher.sync()
	await began
	await rm(s.dir, {recursive: true, force: true})
	release()
	await pending
	await s.launcher.close()
	assert.equal(await stat(s.dir).then(() => true, () => false), false)
	await rm(s.root, {recursive: true, force: true})
})

test('modc open prints the requested page when no browser can open it', () => {
	const script = fileURLToPath(new URL('../bin/modc', import.meta.url))
	const env = {...process.env, DISPLAY: '', WAYLAND_DISPLAY: ''}
	const page = spawnSync('bash', [script, 'open', 'machines'], {env, encoding: 'utf8'})
	assert.match(`${page.stdout}${page.stderr}`, /#\/open\/machines/)
	const app = spawnSync('bash', [script, 'open', 'app', 'nextcloud'], {env, encoding: 'utf8'})
	assert.match(`${app.stdout}${app.stderr}`, /#\/open\/app\/nextcloud/)
})

test('closing the launcher does not start another refresh', {timeout: 4_000}, async () => {
	let calls = 0
	let release
	const hung = new Promise((resolve) => { release = resolve })
	const root = await mkdtemp(join(os.tmpdir(), 'modc-launcher-late-'))
	const dir = join(root, 'applications', 'modc-homelab')
	const launcher = createTinyLauncher({
		dir,
		modc: '/home/chris/.local/bin/modc',
		soonMs: 20,
		tiny: {
			status: async () => {
				calls++
				if (calls > 1) await hung
				return {available: true, running: true, next: true}
			},
			stop: async () => { await new Promise((resolve) => setTimeout(resolve, 120)) },
		},
		lists: {apps: async () => [], vms: async () => [], containers: async () => [], computers: async () => []},
		log: () => {},
	})
	try {
		await launcher.sync()
		assert.equal(await stat(join(dir, 'page-home.desktop')).then(() => true, () => false), true)
		launcher.soon()
		const started = Date.now()
		await launcher.close()
		assert.ok(Date.now() - started < 1_000, 'close waited on a refresh that started during shutdown')
		assert.equal(await stat(dir).then(() => true, () => false), false, 'launcher entries remained after close')
	} finally {
		release()
		await rm(root, {recursive: true, force: true})
	}
})

test('many changes share one refresh, and none happens outside Tiny', async () => {
	const s = await setup({soonMs: 30})
	s.launcher.soon()
	await new Promise((r) => setTimeout(r, 80))
	assert.equal(s.state.calls, 0)
	await s.launcher.sync()
	s.state.calls = 0
	for (let i = 0; i < 5; i++) s.launcher.soon()
	await new Promise((r) => setTimeout(r, 200))
	assert.equal(s.state.calls, 4, 'one read of each list')
	await s.done()
})

test('links: pages and single things, and nothing else', () => {
	for (const page of LINK_PAGES) assert.deepEqual(openLinkFrom(`#/open/${page}`), {page})
	assert.deepEqual(openLinkFrom('#/open/app/nextcloud'), {app: 'nextcloud'})
	assert.deepEqual(openLinkFrom('#/open/vm/a1b2c3d4'), {member: {kind: 'guest', id: 'a1b2c3d4'}})
	assert.deepEqual(openLinkFrom('#/open/container/agent1:dns'), {member: {kind: 'container', id: 'agent1:dns'}})
	assert.deepEqual(openLinkFrom('#/open/computer/agent1'), {member: {kind: 'computer', id: 'agent1'}})
	for (const bad of ['', '#/home', '#/open/', '#/open/nope', '#/open/nope/x', '#/open/constructor/x', '#/open/vm/', '#/open/vm/a/b', '#/open/vm/%2e%2e', '#/open/vm/<b>']) assert.equal(openLinkFrom(bad), null, bad)
})
