// Choosing an app's port and its name on the home network (ha.local) when it's installed.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {gitArgv} from './git-nosign.mjs'
import {createApps, pickLanIp} from '../omarchyd/apps.mjs'
import {cleanName, createNamePublisher, nameProblem, suggestName} from '../omarchyd/mdns.mjs'
import {APP_NAMES_FILE, ensureTls} from '../omarchyd/tls.mjs'
import {createNames} from '../omarchyd/names.mjs'

const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()

test('names are one plain label, and Home Assistant is offered ha', () => {
	assert.equal(cleanName(' HA.local. '), 'ha')
	assert.equal(nameProblem('ha'), '')
	assert.match(nameProblem('-ha'), /letters, numbers and dashes/)
	assert.match(nameProblem('my_cloud'), /letters, numbers and dashes/)
	assert.match(nameProblem('a.b'), /letters, numbers and dashes/)
	assert.match(nameProblem('x'.repeat(64)), /63/)
	assert.match(nameProblem('localhost'), /kept/)
	assert.match(nameProblem('modc', {serverName: 'MODC'}), /server’s own name/)
	assert.equal(suggestName('home-assistant'), 'ha')
	assert.equal(suggestName('Uptime_Kuma'), 'uptime-kuma')
	assert.equal(suggestName('___'), '')
})

test('the name points at the home network address, not Tailscale or a container bridge', () => {
	const v4 = (address) => ({address, family: 'IPv4', internal: false})
	assert.equal(pickLanIp({lo: [{address: '127.0.0.1', family: 'IPv4', internal: true}], tailscale0: [v4('100.101.1.2')], podman0: [v4('10.88.0.1')], enp3s0: [v4('192.168.25.63')]}), '192.168.25.63')
	assert.equal(pickLanIp({tailscale0: [v4('100.101.1.2')]}), '')
	assert.equal(pickLanIp({eth0: [v4('8.8.8.8')]}), '')
})

function fakeSpawn() {
	const calls = []
	const spawn = (cmd, args) => {
		const child = new EventEmitter()
		child.stdout = new EventEmitter()
		child.stderr = new EventEmitter()
		child.exitCode = null
		child.kill = () => {
			child.exitCode = 0
			child.killed = true
			child.emit('exit', 0)
		}
		calls.push({cmd, args, child})
		return child
	}
	return {calls, spawn}
}

test('each name is one avahi-publish at this server’s address, and stops when it’s no longer wanted', async () => {
	const {calls, spawn} = fakeSpawn()
	const pub = createNamePublisher({ip: () => '192.168.1.10', spawn, hasCommand: () => true, daemonUp: () => true, retryMs: 10, maxRetryMs: 20, checkMs: 60_000})
	try {
		pub.sync(new Map([['home-assistant', 'ha']]))
		assert.deepEqual(calls.map((c) => [c.cmd, ...c.args]), [['avahi-publish', '-a', '-R', 'ha.local', '192.168.1.10']])
		assert.equal(pub.state('home-assistant'), 'starting')
		calls[0].child.stderr.emit('data', Buffer.from("Established under name 'ha.local'\n"))
		assert.equal(pub.state('home-assistant'), 'on')
		// Avahi restarted: announce it again.
		calls[0].child.exitCode = 1
		calls[0].child.emit('exit', 1)
		assert.equal(pub.state('home-assistant'), 'waiting')
		await new Promise((r) => setTimeout(r, 40))
		assert.equal(calls.length, 2)
		// Renamed: the old name ends, the new one starts.
		pub.sync(new Map([['home-assistant', 'house']]))
		assert.equal(calls[1].child.killed, true)
		assert.deepEqual(calls[2].args, ['-a', '-R', 'house.local', '192.168.1.10'])
		// Another device has it: say so, and don't keep trying.
		calls[2].child.stderr.emit('data', Buffer.from('Failed to add address: Local name collision\n'))
		assert.equal(pub.state('home-assistant'), 'taken')
		await new Promise((r) => setTimeout(r, 40))
		assert.equal(calls.length, 3)
		pub.sync(new Map())
		assert.equal(pub.state('home-assistant'), 'off')
	} finally {
		pub.close()
	}
})

test('without Avahi the name says what to turn on', () => {
	const pub = createNamePublisher({ip: () => '192.168.1.10', hasCommand: () => false, daemonUp: () => false, checkMs: 60_000})
	try {
		assert.equal(pub.available().ok, false)
		assert.match(pub.available().why, /Avahi/)
	} finally {
		pub.close()
	}
})

test('app names go in the server’s certificate', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'app-names-tls-'))
	try {
		await writeFile(join(dir, APP_NAMES_FILE), JSON.stringify(['ha.local', 'ha.lan', 'evil.example.com', 'a.b.local']))
		await ensureTls({dir, names: {dns: ['localhost', 'box.local'], ips: ['127.0.0.1']}})
		const info = JSON.parse(await readFile(join(dir, 'server.json'), 'utf8'))
		assert.deepEqual(JSON.parse(info.names).dns, ['box.local', 'ha.lan', 'ha.local', 'localhost'])
		const text = execFileSync('openssl', ['x509', '-in', join(dir, 'server.crt'), '-noout', '-ext', 'subjectAltName']).toString()
		assert.match(text, /DNS:ha\.local/)
		assert.match(text, /DNS:ha\.lan/)
		assert.doesNotMatch(text, /example\.com/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

// Outside 40000-49999, which the server keeps for itself.
let nextTry = 28_400 + (process.pid % 500)
const freePort = async () => {
	for (;;) {
		const port = nextTry++
		const ok = await new Promise((resolve) => {
			const s = net.createServer().once('error', () => resolve(false)).listen(port, '0.0.0.0', () => s.close(() => resolve(true)))
		})
		if (ok) return port
	}
}

test('an install takes the port and the name chosen for it, and the name follows the app', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'app-names-'))
	const prev = process.env.DOCKER_HOST
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') return args[0] === 'info' ? '{}' : args[0] === 'ps' ? '[]' : ''
		if (cmd === 'docker-compose') return args[0] === 'version' ? 'Docker Compose version v2.30.0' : ''
		throw new Error(`${cmd} not simulated`)
	}
	const synced = []
	const publisher = {
		available: () => ({ok: true, why: ''}),
		sync: (m) => synced.push(Object.fromEntries(m)),
		state: () => 'on',
		lookup: async (n) => (n === 'printer' ? '192.168.1.50' : ''),
		ownAddress: () => '192.168.1.10',
		close() {},
	}
	const defaultPort = await freePort()
	const chosen = await freePort()
	const busyPort = await freePort()
	const busy = net.createServer().listen(busyPort, '0.0.0.0')
	await new Promise((r) => busy.once('listening', r))
	let apps
	try {
		await writeFile(join(root, 'podman.sock'), '')
		process.env.DOCKER_HOST = `unix://${join(root, 'podman.sock')}`
		const store = join(root, 'store')
		for (const [id, network] of [['page', ''], ['hostapp', '    network_mode: host\n']]) {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, `${id}/umbrel-app.yml`), `manifestVersion: 1\nid: ${id}\nname: ${id === 'page' ? 'Page' : 'Host App'}\nport: ${id === 'page' ? defaultPort : 8123}\n`)
			await writeFile(join(store, `${id}/docker-compose.yml`), `services:\n  app_proxy:\n    environment:\n      APP_HOST: ${id}_web_1\n      APP_PORT: 8080\n  web:\n    image: x\n${network}`)
		}
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store)
		const names = createNames({dataDir: join(root, 'data'), tlsDir: join(root, 'data', 'tls'), publisher, serverName: () => 'box', networks: () => [{address: '192.168.1.10', bits: 24}]})
		apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [{url: `file://${store}`}], run, systemApps: null, healEveryMs: 0, names})
		await names.start()
		const p = apps.procedures

		const review = await p['apps.installReview'].run({appId: 'page'})
		assert.deepEqual(review.address, {port: defaultPort, portMovable: true, name: {available: true, why: '', suggest: 'page', on: false, mdns: true, mdnsWhy: '', server: 'box', suffix: 'lan'}})
		assert.equal((await p['apps.installReview'].run({appId: 'hostapp'})).address.portMovable, false)
		// On another computer: a name, but no port to choose.
		const elsewhere = (await p['apps.installReview'].run({appId: 'page', target: 'agent-1'})).address
		assert.equal(elsewhere.port, null)
		assert.equal(elsewhere.name.suggest, 'page')

		assert.deepEqual(await p['apps.portCheck'].run({appId: 'page', port: chosen}), {port: chosen, problem: '', suggest: null})
		const inUse = await p['apps.portCheck'].run({appId: 'page', port: busyPort})
		assert.match(inUse.problem, /Another program on this server already uses port/)
		assert.ok(inUse.suggest > busyPort)
		assert.match((await p['apps.portCheck'].run({appId: 'page', port: 7780})).problem, /kept for My Own Data Center/)
		assert.match((await p['apps.nameCheck'].run({appId: 'page', name: 'printer'})).problem, /Another device on your network \(192\.168\.1\.50\)/)
		assert.match((await p['apps.nameCheck'].run({appId: 'page', name: 'Bad_Name'})).problem, /letters, numbers and dashes/)

		await assert.rejects(p['apps.install'].run({appId: 'hostapp', port: 9999}), /runs its page on port 8123 itself/)
		await assert.rejects(p['apps.install'].run({appId: 'page', port: busyPort}), /already uses port/)
		await assert.rejects(p['apps.install'].run({appId: 'page', target: 'agent-1', port: 9999}), /Choosing a port works for installs on this server/)
		await assert.rejects(p['apps.install'].run({appId: 'page', name: 'box'}), /this server’s name/)

		assert.equal(await p['apps.install'].run({appId: 'page', port: chosen, name: 'My-Page.local'}), true)
		let row
		for (let i = 0; i < 400; i++) {
			row = (await p['apps.list'].run()).find((a) => a.id === 'page')
			if (row && row.state !== 'installing') break
			await new Promise((r) => setTimeout(r, 50))
		}
		assert.equal(row.port, chosen)
		assert.equal(row.hostname, 'my-page')
		assert.equal(row.hostnameState, 'on')
		assert.deepEqual(synced.at(-1), {page: 'my-page'})
		assert.equal(row.namesOn, false)
		for (let i = 0; i < 40; i++) {
			const listed = JSON.parse(await readFile(join(root, 'data', 'tls', APP_NAMES_FILE), 'utf8').catch(() => '[]'))
			if (listed.includes('my-page.lan')) break
			await new Promise((r) => setTimeout(r, 25))
		}
		assert.deepEqual(JSON.parse(await readFile(join(root, 'data', 'tls', APP_NAMES_FILE), 'utf8')), ['box.lan', 'my-page.lan', 'my-page.local'])

		// Taken by this app now; another one can't have it.
		assert.match((await p['apps.nameCheck'].run({appId: 'hostapp', name: 'my-page'})).problem, /page already uses my-page\./)
		assert.equal((await p['apps.nameCheck'].run({appId: 'page', name: 'my-page'})).problem, '')

		assert.deepEqual(await p['apps.setName'].run({appId: 'page', name: 'pg'}), {name: 'pg', state: 'on'})
		assert.deepEqual(synced.at(-1), {page: 'pg'})
		assert.deepEqual(await p['apps.setName'].run({appId: 'page', name: ''}), {name: '', state: 'off'})
		assert.deepEqual(synced.at(-1), {})
		assert.equal((await p['apps.list'].run()).find((a) => a.id === 'page').hostname, undefined)

		await p['apps.setName'].run({appId: 'page', name: 'pg'})
		await p['apps.uninstall'].run({appId: 'page'})
		for (let i = 0; i < 400 && (await p['apps.list'].run()).some((a) => a.id === 'page'); i++) await new Promise((r) => setTimeout(r, 50))
		assert.deepEqual(synced.at(-1), {})
	} finally {
		apps?.close()
		busy.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})
