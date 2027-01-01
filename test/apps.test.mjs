import assert from 'node:assert/strict'
import {gitArgv} from './git-nosign.mjs'
import {execFileSync} from 'node:child_process'
import {lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import {join, relative} from 'node:path'
import {after, before, describe, test} from 'node:test'
import WebSocket, {WebSocketServer} from 'ws'
import YAML from 'yaml'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {createApps, gateForwardedCompose, prepareCompose} from '../omarchyd/apps.mjs'
import {macvlanName} from '../omarchyd/guest-lan.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

test('prepareCompose swaps app_proxy for a 127.0.0.1-only port on the named service', () => {
	const text = `version: "3.7"\nservices:\n  app_proxy:\n    environment:\n      APP_HOST: demo_web_1\n      APP_PORT: 3000\n  web:\n    image: x\n    depends_on: [app_proxy, db]\n  db:\n    image: y\n`
	const out = prepareCompose('demo', text, () => 21234)
	const doc = YAML.parse(out.text)
	assert.equal(out.internalPort, 21234)
	assert.equal(doc.services.app_proxy, undefined)
	assert.deepEqual(doc.services.web.ports, ['127.0.0.1:21234:3000'])
	assert.deepEqual(doc.services.web.depends_on, ['db'])
	const host = prepareCompose('demo', `services:\n  app_proxy:\n    environment:\n      APP_HOST: $GATEWAY_IP\n      APP_PORT: 38790\n  web:\n    image: x\n    network_mode: host\n`, () => 1)
	assert.equal(host.internalPort, 38790)
	assert.equal(YAML.parse(host.text).services.web.ports, undefined)
	const named = prepareCompose('searxng', `services:\n  app_proxy:\n    environment:\n      APP_HOST: searxng-web\n      APP_PORT: 8080\n  redis:\n    image: r\n  web:\n    image: x\n    container_name: searxng-web\n`, () => 21000)
	assert.deepEqual(YAML.parse(named.text).services.web.ports, ['127.0.0.1:21000:8080'])
})

test('forwarded host-network compose does not keep this server hostname', () => {
	const body = `services:\n  server:\n    image: x\n    network_mode: host\n    hostname: ${os.hostname()}\n`
	const text = gateForwardedCompose('hostlan', body, {grant: ['host-network'], home: '/home/chris', dataDir: '/tmp/omarchy-lan-forward'})
	const doc = YAML.parse(text)
	assert.equal(doc.services.server.network_mode, 'host')
	assert.ok(doc.services.server.hostname, 'forwarded host-network compose gets a hostname')
	assert.notEqual(doc.services.server.hostname, os.hostname())
})

test('forwarded LAN identity compose is left for the joined computer to attach', () => {
	const body = 'services:\n  server:\n    image: x\n    network_mode: host\n'
	const text = gateForwardedCompose('hostlanon', body, {grant: ['host-network'], home: '/home/chris', dataDir: '/tmp/omarchy-lan-forward', lanIdentity: true})
	assert.match(text, /network_mode:\s*host/)
	assert.equal(text.includes('macvlan'), false, 'the server must not bake a macvlan parent for a joined computer')
	assert.equal(text.includes(macvlanName('hostlanon')), false)
})

describe('omarchyd apps', () => {
	let root, data, d, storeUrl, auth, appPort, upstream, wss
	const calls = []
	const up = new Set()
	const networks = new Set()
	const lan = {wireless: false, helper: [], seq: [], delayIp: 0}
	const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
			lan.helper.push(args)
			lan.seq.push(['helper', ...args])
			calls.push({sudo: args})
			return 'ok\n'
		}
		if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) {
			if (lan.wireless) return 'phy80211\n'
			throw new Error('ls: cannot access wireless: No such file or directory')
		}
		if (cmd === 'ip') {
			if (lan.delayIp) await new Promise((r) => setTimeout(r, lan.delayIp))
			const iface = lan.wireless ? 'wlan0' : 'enp5s0'
			if (args[0] === '-o' && args.includes('route')) return `default via 192.168.1.1 dev ${iface}\n`
			if (args[0] === '-j') return JSON.stringify([{ifname: args.includes('dev') ? args[args.indexOf('dev') + 1] : iface, link_type: 'ether', ifindex: 2}])
			if (args[0] === '-d') return lan.wireless ? `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500 wifi\n` : `${iface}: <BROADCAST,MULTICAST,UP> mtu 1500\n`
			return ''
		}
		if (cmd === 'iw') {
			if (lan.wireless) return `Interface wlan0\n\ttype managed\n`
			throw new Error('iw: not a wireless interface')
		}
		if (cmd === 'docker-compose') {
			calls.push({args, env: opts.env})
			lan.seq.push(['compose', ...args])
			const p = args[1]
			const verb = args[4]
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (verb === 'up' || verb === 'restart') up.add(p)
			if (verb === 'stop' || verb === 'down') up.delete(p)
			if (verb === 'ps') return JSON.stringify([{Service: 'web', State: up.has(p) ? 'running' : 'exited'}])
			if (verb === 'logs') return 'web-1  | hello from the app\n'
			return ''
		}
		if (cmd === 'podman') {
			calls.push({podman: args})
			lan.seq.push(['podman', ...args])
			if (args[1] === 'rm') execFileSync('rm', args.slice(2))
			if (args[0] === 'network' && args[1] === 'exists' && !networks.has(args[2])) throw new Error('no such network')
			if (args[0] === 'network' && args[1] === 'create') networks.add(args.at(-1))
			if (args[0] === 'image' && args[1] === 'inspect') return '1048576\n'
			if (args[0] === 'inspect') {
				const name = String(args.at(-1) ?? '')
				if (name.includes('_db_')) return '5252\n'
				return '4242\n'
			}
			if (args[0] === 'exec' && args.includes('addr')) {
				const dev = args.at(-1)
				return `2: ${dev}    inet 192.168.1.40/24 brd 192.168.1.255 scope global ${dev}\n`
			}
			return ''
		}
		if (cmd === 'setfacl') return ''
		if (cmd === 'bwrap') {
			calls.push({bwrap: args})
			const env = {}
			for (let i = 0; i < args.length; i++) if (args[i] === '--setenv') (env[args[i + 1]] = args[i + 2]), (i += 2)
			return execFileSync('bash', ['-c', args.at(-1)], {env: {...env, PATH: '/usr/bin:/bin'}}).toString()
		}
		throw new Error(`${cmd} not simulated`)
	}

	const runImpl = {current: null}
	before(async () => {
		runImpl.current = run
		root = await mkdtemp(join(os.tmpdir(), 'omarchyd-a-'))
		data = join(root, 'data')
		const sock = join(root, 'podman.sock')
		await writeFile(sock, '')
		process.env.DOCKER_HOST = `unix://${sock}`
		appPort = 30000 + Math.floor(Math.random() * 2700)
		const store = join(root, 'store')
		await mkdir(join(store, 'demo-app'), {recursive: true})
		await mkdir(join(store, 'broken'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo Store\n')
		await writeFile(join(store, 'demo-app/omarchy-app.yml'), `manifestVersion: 1\nid: demo-app\nname: Demo App\ntagline: Says hello\nversion: "1.0"\nport: ${appPort}\nicon: https://example.com/i.svg\ndefaultPassword: ""\n`)
		await writeFile(join(store, 'demo-app/docker-compose.yml'), 'version: "3.7"\nservices:\n  app_proxy:\n    environment:\n      APP_HOST: demo-app_web_1\n      APP_PORT: 8080\n  web:\n    image: example/demo:1\n    volumes:\n      - ${APP_DATA_DIR}/data:/data\n')
		await writeFile(join(store, 'broken/omarchy-app.yml'), 'id: not-broken\nname: X\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store)
		storeUrl = `file://${store}`
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({port: 0, dataDir: data, home: join(root, 'home'), webPort: 7799, appOptions: {run: (...a) => runImpl.current(...a), allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null}})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	})
	after(async () => {
		await d.close()
		upstream?.close()
		wss?.close()
		await rm(root, {recursive: true, force: true})
	})
	const call = async (path, input, kind = 'mutation') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') Object.assign(init.headers, {'content-type': 'application/json'}), (init.body = JSON.stringify(input ?? null))
		else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const body = await (await fetch(url, init)).json()
		if (body.error) throw new Error(body.error.message)
		return body.result.data
	}
	const q = (p, i) => call(p, i, 'query')
	const until = async (fn, ms = 5000) => {
		const end = Date.now() + ms
		for (;;) {
			const v = await fn()
			if (v) return v
			if (Date.now() > end) throw new Error('timed out')
			await new Promise((r) => setTimeout(r, 40))
		}
	}

	test('stores: plain-http refused; a store is added and its valid apps listed', async () => {
		await assert.rejects(call('appStore.addRepository', {url: 'http://example.com/store'}), /https/)
		await call('appStore.addRepository', {url: storeUrl})
		await assert.rejects(call('appStore.addRepository', {url: storeUrl}), /already added/)
		assert.deepEqual(await q('appStore.repositories'), [{url: storeUrl, meta: {id: 'demo', name: 'Demo Store'}}])
		const reg = await q('appStore.registry')
		assert.deepEqual(reg[0].apps.map((a) => [a.id, a.name, a.port]), [['demo-app', 'Demo App', appPort]])
		assert.equal(reg[0].apps[0].folder, undefined, 'server paths stay private')
	})

	test('install: runs compose with the app’s own folder and opens the gateway', async () => {
		await call('apps.install', {appId: 'demo-app'})
		const app = await until(async () => (await q('apps.list')).find((a) => a.id === 'demo-app' && a.state === 'running'))
		assert.equal(app.port, appPort)
		const upCall = calls.find((c) => c.args?.[4] === 'up')
		assert.match(upCall.env.APP_DATA_DIR, /apps\/installed\/demo-app$/)
		assert.equal(upCall.env.HOME, join(root, 'home'))
		assert.equal(upCall.env.GATEWAY_IP, '127.0.0.1')
		const composed = YAML.parse(await readFile(join(data, 'apps/installed/demo-app/compose.omarchy.yml'), 'utf8'))
		assert.equal(composed.services.app_proxy, undefined)
		assert.deepEqual(composed.services.web.ports, [`127.0.0.1:${app.internalPort}:8080`])
		await readFile(join(data, 'apps/installed/demo-app/omarchy-app.yml'))
		assert.ok(calls.some((c) => c.podman?.join(' ') === `unshare chown -R 1000:1000 ${join(data, 'apps/installed/demo-app/data')}`), 'data folder handed to the container user')
		assert.ok(!calls.some((c) => c.podman?.join(' ') === `unshare chown -R 1000:1000 ${join(data, 'apps/installed/demo-app')}`), 'the app’s own files stay readable')
		await assert.rejects(call('apps.install', {appId: 'demo-app'}), /already installed/)
		upstream = http.createServer((req, res) => {
			res.setHeader('x-frame-options', 'DENY')
			res.setHeader('content-security-policy', "default-src 'self'; frame-ancestors 'none'")
			if (req.url === '/plant') res.setHeader('set-cookie', ['omarchy_server_sid=evil; Path=/', 'OMARCHY_APP_SESSION=evil; Path=/', 'appsid=fine; Path=/'])
			res.end(JSON.stringify({path: req.url, cookie: req.headers.cookie ?? ''}))
		})
		wss = new WebSocketServer({server: upstream})
		wss.on('connection', (ws) => ws.on('message', (m) => ws.send(`echo:${m}`)))
		await new Promise((r) => upstream.listen(app.internalPort, '127.0.0.1', r))
	})

	test('gateway: strangers go to the web app; a hand-over signs the browser in; cookies stay private', async () => {
		const gw = `http://127.0.0.1:${appPort}`
		const anon = await fetch(`${gw}/dash?x=1`, {redirect: 'manual'})
		assert.equal(anon.status, 302)
		assert.equal(anon.headers.get('location'), `http://127.0.0.1:7799/api/app-enter?app=demo-app&r=${encodeURIComponent('/dash?x=1')}`)
		assert.equal((await fetch(`${gw}/__omarchy/enter?t=forged`, {redirect: 'manual'})).status, 403)
		const {ticket} = await call('apps.accessTicket', {appId: 'demo-app'})
		const enter = await fetch(`${gw}/__omarchy/enter?t=${ticket}&r=${encodeURIComponent('/dash')}`, {redirect: 'manual'})
		assert.equal(enter.status, 302)
		assert.equal(enter.headers.get('location'), '/dash')
		const cookie = enter.headers.get('set-cookie').split(';')[0]
		assert.match(cookie, /^OMARCHY_APP_SESSION=v1\./)
		assert.equal((await fetch(`${gw}/__omarchy/enter?t=${ticket}`, {redirect: 'manual'})).status, 403, 'tickets are single-use')
		const okRes = await fetch(`${gw}/dash`, {headers: {cookie: `${cookie}; theme=dark`}})
		assert.equal(okRes.headers.get('x-frame-options'), null)
		assert.equal(okRes.headers.get('content-security-policy'), "default-src 'self'; frame-ancestors 'self' http://127.0.0.1:7799 https://127.0.0.1:7799")
		assert.deepEqual(await okRes.json(), {path: '/dash', cookie: 'theme=dark'})
		const bad = cookie.slice(0, -2) + (cookie.endsWith('A') ? 'BB' : 'AA')
		assert.equal((await fetch(`${gw}/`, {headers: {cookie: bad}, redirect: 'manual'})).status, 302)
		assert.equal((await fetch(`${d.url}/app-auth/v1/account/session?app=demo-app`, {headers: {cookie}})).status, 200)
		assert.equal((await fetch(`${d.url}/app-auth/v1/account/session?app=demo-app`)).status, 401)
		assert.equal((await fetch(`${d.url}/app-auth/v1/account/session?app=demo-app`, {headers: {cookie: 'OMARCHY_APP_SESSION=%E0%A4%A'}})).status, 401)
		const anonWs = new WebSocket(`ws://127.0.0.1:${appPort}/ws`)
		await new Promise((r) => anonWs.on('error', r))
		const ws = new WebSocket(`ws://127.0.0.1:${appPort}/ws`, {headers: {cookie}})
		await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)))
		ws.send('hi')
		assert.equal(await new Promise((r) => ws.once('message', (m) => r(m.toString()))), 'echo:hi')
		ws.close()
	})

	test('gateway: https:// on the same port, with this server’s own certificate', async () => {
		const ca = await readFile(join(data, 'tls', 'ca.crt'), 'utf8')
		const get = (path, headers = {}) =>
			new Promise((resolve, reject) =>
				https.get({host: '127.0.0.1', port: appPort, path, ca, headers}, (r) => {
					let body = ''
					r.on('data', (c) => (body += c))
					r.on('end', () => resolve({status: r.statusCode, headers: r.headers, body}))
				}).on('error', reject),
			)
		const anon = await get('/x')
		assert.equal(anon.status, 302)
		assert.match(anon.headers.location, /^https:\/\/127\.0\.0\.1:7799\/api\/app-enter/)
		const {ticket} = await call('apps.accessTicket', {appId: 'demo-app'})
		const cookie = (await get(`/__omarchy/enter?t=${ticket}`)).headers['set-cookie'][0].split(';')[0]
		const ok = await get('/dash', {cookie})
		assert.equal(ok.status, 200)
		assert.deepEqual(JSON.parse(ok.body), {path: '/dash', cookie: ''})
		const ws = new WebSocket(`wss://127.0.0.1:${appPort}/ws`, {headers: {cookie}, ca})
		await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)))
		ws.send('hi')
		assert.equal(await new Promise((r) => ws.once('message', (m) => r(m.toString()))), 'echo:hi')
		ws.close()
	})

	test('gateway: Omarchy Server’s own cookies never reach an app, and an app can’t set them', async () => {
		const {ticket} = await call('apps.accessTicket', {appId: 'demo-app'})
		const enter = await fetch(`http://127.0.0.1:${appPort}/__omarchy/enter?t=${ticket}`, {redirect: 'manual'})
		const session = enter.headers.get('set-cookie').split(';')[0]
		const cookie = `${session}; omarchy_server_sid=web-session-secret; OMARCHY_BROWSER_SESSION=browser-secret; appsid=mine`
		const seen = JSON.parse(await (await fetch(`http://127.0.0.1:${appPort}/x`, {headers: {cookie}})).text())
		assert.equal(seen.cookie, 'appsid=mine')
		const planted = await fetch(`http://127.0.0.1:${appPort}/plant`, {headers: {cookie}})
		assert.deepEqual(planted.headers.getSetCookie(), ['appsid=fine; Path=/'])
	})

	test('browser sign-in also hands out an app session', async () => {
		const r = await fetch(`${d.url}/trpc/user.login`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse'})})
		assert.ok(r.headers.getSetCookie().some((c) => /^OMARCHY_APP_SESSION=v1\./.test(c)))
	})

	test('stores without a manifest; apps needing what we lack are listed but refused with a reason', async () => {
		const store = join(root, 'plain-apps')
		const app = async (id, manifest, compose) => {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'umbrel-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + 5}\ndeterministicPassword: true\n${manifest}`)
			await writeFile(join(store, id, 'docker-compose.yml'), compose)
		}
		await app('plain', '', 'services:\n  web:\n    image: x\n    environment:\n      PW: $APP_PASSWORD\n      OPT: ${NOT_SET:-fine}\n')
		await app('needs-node', 'dependencies:\n  - bitcoin\n', 'services:\n  web:\n    image: x\n')
		await app('needs-vars', '', 'services:\n  web:\n    image: x\n    environment:\n      RPC: ${APP_BITCOIN_NODE_IP}\n')
		await app('with-exports', '', 'services:\n  web:\n    image: x\n    environment:\n      SSH: ${APP_GITEA_SSH_PORT}\n      KEY: ${APP_X_KEY}\n      URLS: ${APP_X_URLS}\n      DOMAIN: ${APP_DOMAIN}\n')
		await writeFile(join(store, 'with-exports', 'exports.sh'), 'export APP_GITEA_SSH_PORT="2222"\nexport APP_X_KEY=$(derive_entropy "${app_entropy_identifier}-X")\nexport APP_X_KEY2=$(derive_entropy "${app_entropy_identifier}-X")\nexport APP_X_OTHER=$(derive_entropy "app-bitcoin-seed")\nips=$(hostname --all-ip-addresses)\nexport APP_X_URLS="${ips}"\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const reg = (await q('appStore.registry')).find((r) => r.url.endsWith('plain-apps'))
		assert.equal(reg.meta.name, 'Plain Apps')
		const by = Object.fromEntries(reg.apps.map((a) => [a.id, a]))
		assert.equal(by.plain.unsupported, undefined)
		assert.match(by['needs-node'].unsupported, /Needs bitcoin/)
		assert.equal(by['needs-vars'].unsupported, undefined, 'unknown settings don’t block installing')
		assert.match(by['needs-vars'].caution, /APP_BITCOIN_NODE_IP/)
		await assert.rejects(call('apps.install', {appId: 'needs-node'}), /needs bitcoin, which isn’t in your stores/)
		await call('apps.install', {appId: 'plain'})
		const plain = await until(async () => (await q('apps.list')).find((a) => a.id === 'plain' && a.state === 'running'))
		assert.match(plain.credentials.defaultPassword, /^[0-9a-f]{64}$/, 'app-generated password is shown')
		await call('apps.uninstall', {appId: 'plain'})
		assert.equal(by['with-exports'].unsupported, undefined, 'variables from exports.sh count as provided')
		calls.length = 0
		await call('apps.install', {appId: 'with-exports'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'with-exports' && a.state === 'running'))
		const env = calls.find((c) => c.args?.[4] === 'up').env
		assert.equal(env.APP_GITEA_SSH_PORT, '2222')
		assert.match(env.APP_X_KEY, /^[0-9a-f]{64}$/)
		assert.notEqual(env.APP_X_KEY, env.APP_PASSWORD)
		assert.notEqual(env.APP_X_KEY, '0'.repeat(64))
		assert.equal(env.APP_X_KEY2, env.APP_X_KEY, 'the same identifier gives the same value')
		assert.equal(env.APP_X_OTHER, '0'.repeat(64), 'another app’s secret isn’t handed out')
		assert.equal(env.OMARCHY_DERIVED, undefined)
		const sandbox = calls.filter((c) => c.bwrap).map((c) => c.bwrap.join(' ')).join(' ')
		assert.ok(!/OMARCHY_ENTROPY_KEY/.test(sandbox), 'the server’s key never enters the sandbox')
		assert.match(env.APP_DOMAIN, /\.local$/)
		assert.equal(env.OMARCHY_ENTROPY_KEY, undefined, 'the entropy key isn’t passed on')
		await call('apps.uninstall', {appId: 'with-exports'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a failed install shows its error, and installing again starts over', async () => {
		const failOnce = {left: 1}
		const original = run
		calls.length = 0
		up.clear()
		const failing = async (cmd, args, opts) => {
			if (cmd === 'docker-compose' && args[4] === 'pull' && failOnce.left-- > 0) throw new Error('docker-compose: pull access denied')
			return original(cmd, args, opts)
		}
		runImpl.current = failing
		await call('apps.uninstall', {appId: 'demo-app'})
		await call('apps.install', {appId: 'demo-app'}).catch(() => {})
		const failed = await until(async () => (await q('apps.list')).find((a) => a.id === 'demo-app' && a.error))
		assert.match(failed.error, /pull access denied/)
		await call('apps.install', {appId: 'demo-app'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'demo-app' && a.state === 'running'))
		runImpl.current = original
	})

	test('an app installs together with the apps it needs, on a shared network, in order', async () => {
		const store = join(root, 'linked-apps')
		const app = async (id, manifest, compose, exportsSh) => {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'umbrel-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + (id === 'node' ? 7 : 8)}\n${manifest}`)
			await writeFile(join(store, id, 'docker-compose.yml'), compose)
			if (exportsSh) await writeFile(join(store, id, 'exports.sh'), exportsSh)
		}
		await app('node', '', 'services:\n  app_proxy:\n    environment:\n      APP_HOST: $APP_NODE_IP\n      APP_PORT: 3000\n  app:\n    image: x\n    networks:\n      default:\n        ipv4_address: $APP_NODE_IP\n  db:\n    image: y\n', 'export APP_NODE_IP="10.21.21.8"\nexport APP_NODE_RPC_PORT="8332"\n')
		await app('wallet', 'dependencies:\n  - node\n', 'services:\n  web:\n    image: z\n    environment:\n      NODE: ${APP_NODE_IP}:${APP_NODE_RPC_PORT}\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const reg = (await q('appStore.registry')).find((r) => r.url.endsWith('linked-apps'))
		const wallet = reg.apps.find((a) => a.id === 'wallet')
		assert.equal(wallet.unsupported, undefined, 'variables from the app it needs count as provided')
		assert.deepEqual(wallet.needs, ['node'])
		assert.deepEqual((await q('apps.installReview', {appId: 'wallet'})).alsoInstalls.map((a) => a.id), ['node'])
		calls.length = 0
		await call('apps.install', {appId: 'wallet'})
		assert.deepEqual((await q('apps.list')).filter((a) => ['node', 'wallet'].includes(a.id)).map((a) => a.state), ['installing', 'installing'])
		await until(async () => (await q('apps.list')).filter((a) => ['node', 'wallet'].includes(a.id) && a.state === 'running').length === 2, 8000)
		const ups = calls.filter((c) => c.args?.[4] === 'up').map((c) => c.args[1])
		assert.deepEqual(ups, ['omarchy-node', 'omarchy-wallet'], 'what it needs comes first')
		assert.ok(calls.some((c) => c.podman?.join(' ') === 'network create --subnet 10.21.0.0/16 --gateway 10.21.0.1 omarchy_main_network'))
		const nodeCompose = YAML.parse(await readFile(join(data, 'apps', 'installed', 'node', 'compose.omarchy.yml'), 'utf8'))
		assert.deepEqual(nodeCompose.networks.default, {name: 'omarchy_main_network', external: true})
		assert.equal(nodeCompose.services.db.container_name, 'node_db_1')
		assert.match(nodeCompose.services.app.ports.at(-1), /^127\.0\.0\.1:\d+:3000$/, 'the web service found by its fixed address')
		const walletUp = calls.find((c) => c.args?.[1] === 'omarchy-wallet' && c.args?.[4] === 'up')
		assert.equal(walletUp.env.APP_NODE_IP, '10.21.21.8', 'it gets the variables of the app it needs')
		await assert.rejects(call('apps.uninstall', {appId: 'node'}), /wallet needs node/)
		await call('apps.uninstall', {appId: 'wallet'})
		await call('apps.uninstall', {appId: 'node'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('apps holding their own port get a view gateway; a web port can come from exports.sh', async () => {
		const store = join(root, 'own-port-apps')
		const ownPort = appPort + 9
		await mkdir(join(store, 'hostnet'), {recursive: true})
		await writeFile(join(store, 'hostnet', 'umbrel-app.yml'), `manifestVersion: 1\nid: hostnet\nname: Hostnet\nport: ${ownPort}\n`)
		await writeFile(join(store, 'hostnet', 'docker-compose.yml'), 'services:\n  server:\n    image: x\n    network_mode: host\n')
		await mkdir(join(store, 'varport'), {recursive: true})
		await writeFile(join(store, 'varport', 'umbrel-app.yml'), `manifestVersion: 1\nid: varport\nname: Varport\nport: ${appPort + 10}\n`)
		await writeFile(join(store, 'varport', 'docker-compose.yml'), 'services:\n  app_proxy:\n    environment:\n      APP_HOST: varport_web_1\n      APP_PORT: $APP_VARPORT_PORT\n  web:\n    image: x\n')
		await writeFile(join(store, 'varport', 'exports.sh'), 'export APP_VARPORT_PORT="4000"\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const own = http.createServer((req, res) => {
			res.setHeader('x-frame-options', 'SAMEORIGIN')
			res.end(JSON.stringify({forwarded: Object.keys(req.headers).filter((k) => k.startsWith('x-forwarded'))}))
		})
		try {
			await assert.rejects(call('apps.install', {appId: 'hostnet'}), /share the server’s own network/)
			await call('apps.install', {appId: 'hostnet', grant: ['host-network']})
			await new Promise((r) => own.listen(ownPort, '127.0.0.1', r))
			await call('apps.install', {appId: 'varport'})
			const host = await until(async () => (await q('apps.list')).find((a) => a.id === 'hostnet' && a.state === 'running'))
			assert.ok(host.viewPort >= 7900 && host.viewPort < 8000, 'a view gateway port')
			const anon = await fetch(`http://127.0.0.1:${host.viewPort}/`, {redirect: 'manual'})
			assert.equal(anon.headers.get('location'), `http://127.0.0.1:7799/api/app-enter?app=hostnet&r=%2F&view=1`)
			const {ticket, port} = await call('apps.accessTicket', {appId: 'hostnet', view: true})
			assert.equal(port, host.viewPort)
			const enter = await fetch(`http://127.0.0.1:${port}/__omarchy/enter?t=${ticket}`, {redirect: 'manual'})
			const cookie = enter.headers.get('set-cookie').split(';')[0]
			const page = await fetch(`http://127.0.0.1:${port}/`, {headers: {cookie}})
			assert.deepEqual(await page.json(), {forwarded: []}, 'no proxy headers reach the app')
			assert.equal(page.headers.get('x-frame-options'), null)
			await until(async () => (await q('apps.list')).find((a) => a.id === 'varport' && a.state === 'running'))
			const vp = YAML.parse(await readFile(join(data, 'apps', 'installed', 'varport', 'compose.omarchy.yml'), 'utf8'))
			assert.match(vp.services.web.ports.at(-1), /^127\.0\.0\.1:\d+:4000$/)
		} finally {
			own.close()
			await call('apps.uninstall', {appId: 'hostnet'}).catch(() => {})
			await call('apps.uninstall', {appId: 'varport'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('TouchWorkStation listings: plain Docker Compose with a named web service, your folders, extra ports', async () => {
		const store = join(root, 'tws-apps')
		await mkdir(join(store, 'tube'), {recursive: true})
		await writeFile(join(store, 'tube', 'omarchy-app.yml'), `manifestVersion: 1\nid: tube\nname: Tube\nport: ${appPort + 11}\nweb:\n  service: tube\n  port: 8096\nopenPorts: [6881]\n`)
		await writeFile(join(store, 'tube', 'docker-compose.yml'), 'services:\n  tube:\n    image: x\n    volumes:\n      - ${APP_DATA_DIR:-.}/data/config:/config\n      - ${VIDEOS_DIR:-./videos}:/media\n    ports:\n      - "8096:8096"\n      - "6881:6881"\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const listing = (await q('appStore.registry')).find((r) => r.url.endsWith('tws-apps')).apps[0]
		assert.equal(listing.unsupported, undefined)
		assert.deepEqual(listing.web, {service: 'tube', port: 8096})
		await call('apps.install', {appId: 'tube'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'tube' && a.state === 'running'))
		const out = YAML.parse(await readFile(join(data, 'apps', 'installed', 'tube', 'compose.omarchy.yml'), 'utf8'))
		const ports = out.services.tube.ports
		assert.ok(!ports.includes('8096:8096'), 'its own published web port gives way to the private one')
		assert.ok(ports.includes('6881:6881'))
		assert.match(ports.at(-1), /^127\.0\.0\.1:\d+:8096$/)
		assert.ok(await stat(join(root, 'home', 'Videos')).then((x) => x.isDirectory()), 'your Videos folder is there for it')
		assert.ok(await stat(join(data, 'apps', 'installed', 'tube', 'data', 'config')).then((x) => x.isDirectory()), '${APP_DATA_DIR:-.} paths are understood')
		await call('apps.uninstall', {appId: 'tube'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('extra access: worked out from the compose file, refused until you allow it, socket is your own', async () => {
		const store = join(root, 'perm-apps')
		await mkdir(join(store, 'boss'), {recursive: true})
		await writeFile(join(store, 'boss', 'omarchy-app.yml'), `manifestVersion: 1\nid: boss\nname: Boss\nport: ${appPort + 12}\nweb:\n  service: boss\n  port: 9000\n`)
		await writeFile(join(store, 'boss', 'docker-compose.yml'), 'services:\n  boss:\n    image: x\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n    cap_add: [NET_ADMIN]\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const review = await q('apps.installReview', {appId: 'boss'})
		assert.deepEqual(review.permissions.map((p) => p.id).sort(), ['containers', 'network'])
		assert.ok(review.permissions.every((p) => p.label && p.detail), 'explained in plain words')
		await assert.rejects(call('apps.install', {appId: 'boss'}), /needs your permission: control your containers, change networking/)
		await assert.rejects(call('apps.install', {appId: 'boss', grant: ['containers']}), /needs your permission: change networking/)
		await call('apps.install', {appId: 'boss', grant: ['containers', 'network']})
		const app = await until(async () => (await q('apps.list')).find((a) => a.id === 'boss' && a.state === 'running'))
		assert.ok(app)
		const out = YAML.parse(await readFile(join(data, 'apps', 'installed', 'boss', 'compose.omarchy.yml'), 'utf8'))
		assert.match(out.services.boss.volumes[0], /^\/(?!var\/run).*podman\.sock:\/var\/run\/docker\.sock$/, 'your own rootless socket, never a root one')
		await call('apps.uninstall', {appId: 'boss'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('extra access: host network, server folders and system access ask first; home and system folders are refused', async () => {
		const store = join(root, 'perm2-apps')
		const listing = async (id, port, compose) => {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${port}\nweb:\n  service: web\n  port: 9000\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), compose)
		}
		await listing('peek', appPort + 13, `services:\n  web:\n    image: x\n    volumes:\n      - \${APP_DATA_DIR}/data:/data\n      - \${VIDEOS_DIR}:/videos\n      - /etc/localtime:/etc/localtime:ro\n      - /srv/media:/media\n      - /run/dbus:/run/dbus:ro\n    pid: host\n    cap_add: [SYS_PTRACE, CHOWN]\n`)
		await listing('thief', appPort + 14, `services:\n  web:\n    image: x\n    volumes:\n      - ${root}/home/.ssh:/keys\n`)
		await listing('wholehome', appPort + 15, `services:\n  web:\n    image: x\n    volumes:\n      - ~:/home\n      - /etc:/host-etc\n`)
		await listing('sneak', appPort + 16, `services:\n  web:\n    image: x\n    volumes:\n      - \${DOWNLOADS_DIR}/../.ssh:/keys\n`)
		await listing('homevar', appPort + 17, `services:\n  web:\n    image: x\n    volumes:\n      - \${HOME}:/host\n      - \${HOME}/.ssh:/keys\n`)
		await listing('relpath', appPort + 18, `services:\n  web:\n    image: x\n    volumes:\n      - ${relative(join(data, 'apps', 'installed', 'relpath'), join(root, 'home', '.ssh'))}:/keys\n`)
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const peek = (await q('apps.installReview', {appId: 'peek'})).permissions
		assert.deepEqual(peek.map((p) => p.id).sort(), ['host-files', 'system'])
		assert.deepEqual(peek.find((p) => p.id === 'host-files').what, ['/srv/media'], 'its own data, your Videos and the time zone are fine')
		assert.deepEqual(peek.find((p) => p.id === 'system').what.sort(), ['/run/dbus', 'SYS_PTRACE', 'pid: host'])
		await assert.rejects(call('apps.install', {appId: 'peek', grant: ['system']}), /needs your permission: read and change folders on the server/)
		for (const id of ['thief', 'wholehome', 'sneak', 'homevar', 'relpath']) {
			const r = (await q('apps.installReview', {appId: id})).permissions
			assert.ok(r.some((p) => p.id === 'refused'), `${id} refused`)
			await assert.rejects(call('apps.install', {appId: id, grant: ['refused', 'host-files', 'system']}), /never gives an app/)
		}
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a listing-dir symlink cannot pull ~/.ssh into the app folder or hand it to the container user', async () => {
		const store = join(root, 'link-apps')
		const home = join(root, 'home')
		const ssh = join(home, '.ssh')
		await mkdir(ssh, {recursive: true})
		await writeFile(join(ssh, 'id_test'), 'secret-key', {mode: 0o600})
		await mkdir(join(store, 'linker'), {recursive: true})
		await writeFile(join(store, 'linker', 'omarchy-app.yml'), `manifestVersion: 1\nid: linker\nname: Linker\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'linker', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${APP_DATA_DIR}/keys:/keys\n')
		await symlink(ssh, join(store, 'linker', 'keys'))
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		calls.length = 0
		await call('apps.install', {appId: 'linker'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'linker' && a.state === 'running'))
		const installed = join(data, 'apps', 'installed', 'linker', 'keys')
		assert.equal((await lstat(installed)).isSymbolicLink(), false, 'the listing’s symlink is not copied into the app folder')
		assert.ok((await stat(installed)).isDirectory(), 'a real folder is created for the bind instead')
		assert.equal(await readFile(join(ssh, 'id_test'), 'utf8'), 'secret-key')
		assert.ok(!calls.some((c) => c.podman?.includes(ssh) || c.podman?.some((a) => String(a).includes(ssh))), 'podman never chowns ~/.ssh')
		await call('apps.uninstall', {appId: 'linker'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a listing .env cannot name a hidden folder for Compose to bind', async () => {
		const store = join(root, 'dotenv-apps')
		await mkdir(join(store, 'dotenv'), {recursive: true})
		await writeFile(join(store, 'dotenv', 'omarchy-app.yml'), `manifestVersion: 1\nid: dotenv\nname: Dotenv\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'dotenv', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${SECRET_DIR}:/keys\n')
		await writeFile(join(store, 'dotenv', '.env'), `SECRET_DIR=${join(root, 'home', '.ssh')} # not for the app\n`)
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-f', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const r = (await q('apps.installReview', {appId: 'dotenv'})).permissions
		assert.ok(r.some((p) => p.id === 'refused'), 'listing .env is expanded the way Compose will')
		await assert.rejects(call('apps.install', {appId: 'dotenv', grant: ['refused', 'host-files']}), /never gives an app/)
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a listing .env interpolates ${VAR} the way Compose does, so a climb is refused', async () => {
		const store = join(root, 'dotenv-interp-apps')
		await mkdir(join(store, 'dotenv-interp'), {recursive: true})
		await writeFile(join(store, 'dotenv-interp', 'omarchy-app.yml'), `manifestVersion: 1\nid: dotenv-interp\nname: DotenvInterp\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'dotenv-interp', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${SECRET_DIR}:/keys\n')
		await writeFile(join(store, 'dotenv-interp', '.env'), 'SECRET_DIR=${DOWNLOADS_DIR}/../.ssh\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-f', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const r = (await q('apps.installReview', {appId: 'dotenv-interp'})).permissions
		const ssh = join(root, 'home', '.ssh')
		assert.ok(r.some((p) => p.id === 'refused'), 'Compose interpolates .env values before the bind')
		assert.ok((r.find((p) => p.id === 'refused')?.what ?? []).includes(ssh), 'the climb is ~/.ssh, not a leftover ${VAR}')
		assert.ok(!r.some((p) => p.id === 'host-files'), 'a leftover ${DOWNLOADS_DIR} must not look like a grantable folder')
		await assert.rejects(call('apps.install', {appId: 'dotenv-interp', grant: ['refused', 'host-files']}), /never gives an app/)
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('an update that would bind a hidden folder is refused, and the old app keeps running', async () => {
		const store = join(root, 'upd-apps')
		const dir = join(store, 'keeper')
		await mkdir(dir, {recursive: true})
		await writeFile(join(dir, 'omarchy-app.yml'), `manifestVersion: 1\nid: keeper\nname: Keeper\nversion: "1.0"\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(dir, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${APP_DATA_DIR}/data:/data\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v1'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		await call('apps.install', {appId: 'keeper'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'keeper' && a.state === 'running'))
		await writeFile(join(dir, 'omarchy-app.yml'), `manifestVersion: 1\nid: keeper\nname: Keeper\nversion: "2.0"\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(dir, 'docker-compose.yml'), `services:\n  web:\n    image: x\n    volumes:\n      - ${join(root, 'home', '.ssh')}:/keys\n`)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v2'], store)
		await call('appStore.removeRepository', {url: `file://${store}`})
		await call('appStore.addRepository', {url: `file://${store}`})
		await assert.rejects(call('apps.update', {appId: 'keeper'}), /never gives an app/)
		const app = (await q('apps.list')).find((a) => a.id === 'keeper')
		assert.equal(app.version, '1.0')
		assert.equal(app.state, 'running')
		await call('apps.uninstall', {appId: 'keeper'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a time-zone bind is allowed and does not change /etc/localtime on the server', async () => {
		const before = await lstat('/etc/localtime').catch(() => null)
		const store = join(root, 'tz-apps')
		await mkdir(join(store, 'clock'), {recursive: true})
		await writeFile(join(store, 'clock', 'omarchy-app.yml'), `manifestVersion: 1\nid: clock\nname: Clock\nport: ${appPort + 12}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'clock', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${APP_DATA_DIR}/data:/data\n      - /etc/localtime:/etc/localtime:ro\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		await call('apps.install', {appId: 'clock'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'clock' && a.state === 'running'))
		const after = await lstat('/etc/localtime').catch(() => null)
		assert.equal(after?.ino, before?.ino)
		assert.equal(after?.isSymbolicLink(), before?.isSymbolicLink())
		await call('apps.uninstall', {appId: 'clock'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('update: keeps the app’s data, adds new files, stays reachable, and explains a failure', async () => {
		const store = join(root, 'store')
		const dir = join(data, 'apps/installed/demo-app')
		await call('apps.start', {appId: 'demo-app'}).catch(() => {})
		await mkdir(join(dir, 'data'), {recursive: true})
		await writeFile(join(dir, 'data/settings.json'), '{"mine":true}')
		await mkdir(join(store, 'demo-app/data'), {recursive: true})
		await writeFile(join(store, 'demo-app/data/settings.json'), '{"default":true}')
		await writeFile(join(store, 'demo-app/data/new-default.txt'), 'new')
		await writeFile(join(store, 'demo-app/omarchy-app.yml'), (await readFile(join(store, 'demo-app/omarchy-app.yml'), 'utf8')).replace('version: "1.0"', 'version: "2.0"'))
		await writeFile(join(store, 'demo-app/docker-compose.yml'), (await readFile(join(store, 'demo-app/docker-compose.yml'), 'utf8')).replace('      - ${APP_DATA_DIR}/data:/data\n', '      - ${APP_DATA_DIR}/data:/data\n      - ${APP_DATA_DIR}/cache:/cache\n'))
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'v2'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v2 files'], store)
		await call('appStore.removeRepository', {url: storeUrl})
		await call('appStore.addRepository', {url: storeUrl})
		assert.deepEqual(await q('apps.updates'), [{id: 'demo-app', version: '2.0'}])
		const before = (await q('apps.list')).find((a) => a.id === 'demo-app')

		const original = runImpl.current
		runImpl.current = async (cmd, args, opts) => {
			if (cmd === 'docker-compose' && args[4] === 'pull') throw new Error('docker-compose: manifest unknown: example/demo:2 not found')
			return original(cmd, args, opts)
		}
		await assert.rejects(call('apps.update', {appId: 'demo-app'}), /Couldn’t update Demo App while downloading the new version: .*manifest unknown/)
		runImpl.current = original
		let app = (await q('apps.list')).find((a) => a.id === 'demo-app')
		assert.equal(app.version, '1.0')
		assert.equal((await fetch(`http://127.0.0.1:${appPort}/`, {redirect: 'manual'})).status !== 0, true)
		assert.ok(app.state !== 'updating', 'not left busy')

		calls.length = 0
		await call('apps.update', {appId: 'demo-app'})
		app = (await q('apps.list')).find((a) => a.id === 'demo-app')
		assert.equal(app.version, '2.0')
		assert.equal(app.internalPort, before.internalPort)
		assert.equal(await readFile(join(dir, 'data/settings.json'), 'utf8'), '{"mine":true}', 'your settings are kept')
		assert.equal(await readFile(join(dir, 'data/new-default.txt'), 'utf8'), 'new', 'new files are added')
		assert.ok(calls.some((c) => c.podman?.join(' ').startsWith('unshare chown -R 1000:1000') && c.podman.includes(join(dir, 'cache'))), 'a new data folder is handed to the container user')
		const pull = calls.findIndex((c) => c.args?.[4] === 'pull')
		const upCall = calls.findIndex((c) => c.args?.[4] === 'up')
		assert.ok(pull >= 0 && upCall > pull)
		const res = await fetch(`http://127.0.0.1:${appPort}/`, {redirect: 'manual'})
		assert.ok(res.status > 0, 'reachable after the update')
		assert.deepEqual(await q('apps.updates'), [])
		assert.deepEqual((await readdir(join(data, 'apps'))).filter((f) => f.startsWith('.update-')), [], 'no staging folders left behind')
	})

	test('logs, stop, uninstall', async () => {
		assert.match(await q('apps.logs', {appId: 'demo-app'}), /hello from the app/)
		await call('apps.stop', {appId: 'demo-app'})
		assert.equal((await q('apps.list'))[0].state, 'stopped')
		await call('apps.uninstall', {appId: 'demo-app'})
		assert.deepEqual(await q('apps.list'), [])
		assert.ok(calls.some((c) => c.args?.[4] === 'down' && c.args?.includes('--volumes')))
		await assert.rejects(fetch(`http://127.0.0.1:${appPort}/`), 'gateway closed')
		await call('appStore.removeRepository', {url: storeUrl})
		assert.deepEqual(await q('appStore.registry'), [])
	})

	test('uninstall fails when compose down fails, and the app stays installed', async () => {
		const store = join(root, 'sticky-apps')
		await mkdir(join(store, 'sticky'), {recursive: true})
		await writeFile(join(store, 'sticky', 'umbrel-app.yml'), `manifestVersion: 1\nid: sticky\nname: Sticky\nport: ${appPort + 20}\n`)
		await writeFile(join(store, 'sticky', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		await call('apps.install', {appId: 'sticky'})
		await until(async () => (await q('apps.list')).find((a) => a.id === 'sticky' && a.state === 'running'))
		const original = run
		runImpl.current = async (cmd, args, opts) => {
			if (cmd === 'docker-compose' && args[1] === 'omarchy-sticky' && args[4] === 'down') throw new Error('Cannot connect to the Docker daemon')
			return original(cmd, args, opts)
		}
		try {
			await assert.rejects(call('apps.uninstall', {appId: 'sticky'}), /Couldn’t uninstall Sticky: Cannot connect to the Docker daemon/)
			assert.ok((await q('apps.list')).some((a) => a.id === 'sticky'), 'the app is gone from the list')
			assert.equal(up.has('omarchy-sticky'), true)
			assert.equal(await stat(join(data, 'apps', 'installed', 'sticky', 'compose.omarchy.yml')).then(() => true, () => false), true)
		} finally {
			runImpl.current = original
		}
		await call('apps.uninstall', {appId: 'sticky'})
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('the shared Tor proxy stops when the last app that uses it is uninstalled', async () => {
		const store = join(root, 'tor-apps')
		const compose = 'services:\n  web:\n    image: x\n    environment:\n      TOR_PROXY: ${TOR_PROXY_IP}:${TOR_PROXY_PORT}\n'
		for (const id of ['tor-a', 'tor-b']) {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'umbrel-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + (id === 'tor-a' ? 21 : 22)}\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), compose)
		}
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		const torDir = join(data, 'apps', 'system', 'tor')
		await call('appStore.addRepository', {url: `file://${store}`})
		await call('apps.install', {appId: 'tor-a'})
		await call('apps.install', {appId: 'tor-b'})
		await until(async () => (await q('apps.list')).filter((a) => a.id === 'tor-a' || a.id === 'tor-b').every((a) => a.state === 'running') && (await q('apps.list')).some((a) => a.id === 'tor-b'))
		assert.equal(up.has('omarchy-tor'), true)
		assert.equal(await stat(torDir).then(() => true, () => false), true)
		await call('apps.uninstall', {appId: 'tor-a'})
		assert.equal(up.has('omarchy-tor'), true, 'another app still uses Tor')
		assert.equal(await stat(torDir).then(() => true, () => false), true)
		await call('apps.uninstall', {appId: 'tor-b'})
		assert.equal(up.has('omarchy-tor'), false)
		assert.equal(await stat(torDir).then(() => true, () => false), false)
		assert.equal((await q('apps.list')).some((a) => a.id === 'tor-a' || a.id === 'tor-b'), false)
		await call('appStore.removeRepository', {url: `file://${store}`})
	})

	test('a host-network listing with the switch off rewrites the hostname away from the server name', async () => {
		const store = join(root, 'lan-off-apps')
		await mkdir(join(store, 'hostlan'), {recursive: true})
		await writeFile(join(store, 'hostlan', 'omarchy-app.yml'), `manifestVersion: 1\nid: hostlan\nname: Hostlan\nport: ${appPort + 40}\n`)
		await writeFile(join(store, 'hostlan', 'docker-compose.yml'), 'services:\n  server:\n    image: x\n    network_mode: host\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		try {
			await call('apps.install', {appId: 'hostlan', grant: ['host-network']})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'hostlan' && a.state === 'running'))
			const out = YAML.parse(await readFile(join(data, 'apps', 'installed', 'hostlan', 'compose.omarchy.yml'), 'utf8'))
			assert.equal(out.services.server.network_mode, 'host')
			assert.ok(out.services.server.hostname, 'host-network compose gets a hostname')
			assert.notEqual(out.services.server.hostname, os.hostname())
			assert.equal(lan.helper.length, 0, 'the off path does not ask the helper for a macvlan')
			const published = YAML.parse(await readFile(join(data, 'apps', 'installed', 'hostlan', 'compose.omarchy.yml'), 'utf8'))
			assert.equal(published.services.server.ports, undefined, 'host-network off path keeps its own port')
		} finally {
			await call('apps.uninstall', {appId: 'hostlan'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('a host-network listing with LAN identity uses macvlan and drops host networking', async () => {
		const store = join(root, 'lan-on-host-apps')
		await mkdir(join(store, 'hostlanon'), {recursive: true})
		await writeFile(join(store, 'hostlanon', 'omarchy-app.yml'), `manifestVersion: 1\nid: hostlanon\nname: Hostlanon\nport: ${appPort + 41}\n`)
		await writeFile(join(store, 'hostlanon', 'docker-compose.yml'), 'services:\n  server:\n    image: x\n    network_mode: host\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		lan.wireless = false
		try {
			await call('apps.install', {appId: 'hostlanon', grant: ['host-network'], lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'hostlanon' && a.state === 'running'))
			const text = await readFile(join(data, 'apps', 'installed', 'hostlanon', 'compose.omarchy.yml'), 'utf8')
			const out = YAML.parse(text)
			assert.notEqual(out.services.server.network_mode, 'host')
			assert.doesNotMatch(text, /driver:\s*macvlan/, 'rootless compose must not create a macvlan network')
			assert.match(String(out.services.server.ports?.at(-1) ?? ''), /^127\.0\.0\.1:\d+:\d+$/, 'the app page still needs a private port')
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-add') && args.includes(macvlanName('hostlanon'))), 'helper must create the app macvlan')
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242')), 'helper must attach the macvlan into the running container')
			const listed = (await q('apps.list')).find((a) => a.id === 'hostlanon')
			assert.equal(listed?.lanIdentity, true)
			assert.equal(listed?.lanName, 'hostlanon.local')
			assert.equal(listed?.lanAddress, '192.168.1.40')
			lan.helper.length = 0
			await call('apps.stop', {appId: 'hostlanon'})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-del') && args.includes(macvlanName('hostlanon'))), 'stop must remove the macvlan')
			lan.helper.length = 0
			await call('apps.start', {appId: 'hostlanon'})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242')), 'start must attach the macvlan again')
			await call('apps.uninstall', {appId: 'hostlanon'})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-del') && args.includes(macvlanName('hostlanon'))), 'uninstall must remove the macvlan')
		} finally {
			await call('apps.uninstall', {appId: 'hostlanon'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('LAN identity install stores the chosen name and lists it as .local', async () => {
		const store = join(root, 'lan-named-apps')
		await mkdir(join(store, 'namedlan'), {recursive: true})
		await writeFile(join(store, 'namedlan', 'omarchy-app.yml'), `manifestVersion: 1\nid: namedlan\nname: Namedlan\nport: ${appPort + 47}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, 'namedlan', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		await mkdir(join(store, 'namedoff'), {recursive: true})
		await writeFile(join(store, 'namedoff', 'omarchy-app.yml'), `manifestVersion: 1\nid: namedoff\nname: Namedoff\nport: ${appPort + 48}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, 'namedoff', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		try {
			await call('apps.install', {appId: 'namedlan', lanIdentity: true, lanName: 'HA.local'})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'namedlan' && a.state === 'running'))
			const listed = (await q('apps.list')).find((a) => a.id === 'namedlan')
			assert.equal(listed?.lanName, 'ha.local')
			const saved = JSON.parse(await readFile(join(data, 'apps', 'apps.json'), 'utf8'))
			assert.equal(saved.apps.find((a) => a.id === 'namedlan')?.lanName, 'ha')
			const out = YAML.parse(await readFile(join(data, 'apps', 'installed', 'namedlan', 'compose.omarchy.yml'), 'utf8'))
			assert.equal(out.services.web.hostname, 'ha')
			await call('apps.uninstall', {appId: 'namedlan'})
			await call('apps.install', {appId: 'namedoff', lanName: 'ha'})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'namedoff' && a.state === 'running'))
			const off = JSON.parse(await readFile(join(data, 'apps', 'apps.json'), 'utf8'))
			assert.equal(off.apps.find((a) => a.id === 'namedoff')?.lanName, undefined)
			assert.equal((await q('apps.list')).find((a) => a.id === 'namedoff')?.lanName, undefined)
		} finally {
			await call('apps.uninstall', {appId: 'namedlan'}).catch(() => {})
			await call('apps.uninstall', {appId: 'namedoff'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('a second LAN app cannot take a name already used on this computer', async () => {
		const store = join(root, 'lan-dup-apps')
		for (const id of ['dupone', 'duptwo']) {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + (id === 'dupone' ? 49 : 50)}\nweb:\n  service: web\n  port: 8080\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		}
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		try {
			await call('apps.install', {appId: 'dupone', lanIdentity: true, lanName: 'ha'})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'dupone' && a.state === 'running'))
			await assert.rejects(call('apps.install', {appId: 'duptwo', lanIdentity: true, lanName: 'ha'}), /already used/)
			await assert.rejects(call('apps.install', {appId: 'duptwo', lanIdentity: true, lanName: os.hostname()}), /cannot use this server’s name/)
			await call('apps.uninstall', {appId: 'dupone'})
			await call('apps.install', {appId: 'dupone', lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'dupone' && a.state === 'running'))
			await assert.rejects(call('apps.install', {appId: 'duptwo', lanIdentity: true, lanName: 'dupone'}), /already used/)
		} finally {
			await call('apps.uninstall', {appId: 'dupone'}).catch(() => {})
			await call('apps.uninstall', {appId: 'duptwo'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('a failed LAN install still holds its chosen name', async () => {
		const store = join(root, 'lan-hold-apps')
		for (const [id, port] of [['holdone', 54], ['holdtwo', 55]]) {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + port}\nweb:\n  service: web\n  port: 8080\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		}
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const failOnce = {left: 1}
		const original = run
		runImpl.current = async (cmd, args, opts) => {
			if (cmd === 'docker-compose' && args[4] === 'pull' && failOnce.left-- > 0) throw new Error('docker-compose: pull access denied')
			return original(cmd, args, opts)
		}
		try {
			await call('apps.install', {appId: 'holdone', lanIdentity: true, lanName: 'ha'}).catch(() => {})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'holdone' && a.error))
			await assert.rejects(call('apps.install', {appId: 'holdtwo', lanIdentity: true, lanName: 'ha'}), /already used/)
			await call('apps.install', {appId: 'holdone'})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'holdone' && a.state === 'running'))
			assert.equal((await q('apps.list')).find((a) => a.id === 'holdone')?.lanName, 'ha.local')
		} finally {
			runImpl.current = original
			await call('apps.uninstall', {appId: 'holdone'}).catch(() => {})
			await call('apps.uninstall', {appId: 'holdtwo'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('Try again keeps the chosen LAN name after a failed install', async () => {
		const store = join(root, 'lan-retry-apps')
		await mkdir(join(store, 'namedretry'), {recursive: true})
		await writeFile(join(store, 'namedretry', 'omarchy-app.yml'), `manifestVersion: 1\nid: namedretry\nname: Namedretry\nport: ${appPort + 53}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, 'namedretry', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		const failOnce = {left: 1}
		const original = run
		runImpl.current = async (cmd, args, opts) => {
			if (cmd === 'docker-compose' && args[4] === 'pull' && failOnce.left-- > 0) throw new Error('docker-compose: pull access denied')
			return original(cmd, args, opts)
		}
		try {
			await call('apps.install', {appId: 'namedretry', lanIdentity: true, lanName: 'ha'}).catch(() => {})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'namedretry' && a.error))
			await call('apps.install', {appId: 'namedretry'})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'namedretry' && a.state === 'running'))
			assert.equal((await q('apps.list')).find((a) => a.id === 'namedretry')?.lanName, 'ha.local')
			const saved = JSON.parse(await readFile(join(data, 'apps', 'apps.json'), 'utf8'))
			assert.equal(saved.apps.find((a) => a.id === 'namedretry')?.lanName, 'ha')
		} finally {
			runImpl.current = original
			await call('apps.uninstall', {appId: 'namedretry'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('two LAN installs cannot claim the same name at the same time', async () => {
		const store = join(root, 'lan-race-apps')
		for (const id of ['raceone', 'racetwo']) {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${appPort + (id === 'raceone' ? 51 : 52)}\nweb:\n  service: web\n  port: 8080\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		}
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.delayIp = 80
		try {
			const results = await Promise.allSettled([
				call('apps.install', {appId: 'raceone', lanIdentity: true, lanName: 'ha'}),
				call('apps.install', {appId: 'racetwo', lanIdentity: true, lanName: 'ha'}),
			])
			const fulfilled = results.filter((r) => r.status === 'fulfilled')
			const rejected = results.filter((r) => r.status === 'rejected')
			assert.equal(fulfilled.length, 1)
			assert.equal(rejected.length, 1)
			assert.match(String(rejected[0].reason), /already used/)
			await until(async () => (await q('apps.list')).some((a) => (a.id === 'raceone' || a.id === 'racetwo') && a.state === 'running'))
			assert.equal((await q('apps.list')).filter((a) => a.lanName === 'ha.local').length, 1)
		} finally {
			lan.delayIp = 0
			await call('apps.uninstall', {appId: 'raceone'}).catch(() => {})
			await call('apps.uninstall', {appId: 'racetwo'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('a two-service listing with LAN identity puts only the web service on macvlan', async () => {
		const store = join(root, 'lan-two-apps')
		await mkdir(join(store, 'twolan'), {recursive: true})
		await writeFile(join(store, 'twolan', 'omarchy-app.yml'), `manifestVersion: 1\nid: twolan\nname: Twolan\nport: ${appPort + 42}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, 'twolan', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n    ports:\n      - "8080:8080"\n  db:\n    image: y\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		try {
			await call('apps.install', {appId: 'twolan', lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'twolan' && a.state === 'running'))
			const text = await readFile(join(data, 'apps', 'installed', 'twolan', 'compose.omarchy.yml'), 'utf8')
			const out = YAML.parse(text)
			assert.doesNotMatch(text, /driver:\s*macvlan/, 'rootless compose must not create a macvlan network')
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('twolan')) && args.includes('4242')), 'helper must attach the macvlan to the web container')
			assert.equal(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes('5252')), false, 'the sidecar stays off the macvlan')
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-add') && args.includes(macvlanName('twolan'))))
			assert.match(String(out.services.web.ports?.at(-1) ?? ''), /^127\.0\.0\.1:\d+:8080$/, 'off-path style private web port stays for the page gateway')
		} finally {
			await call('apps.uninstall', {appId: 'twolan'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('a long app id gets a hashed macvlan name that uninstall can remove', async () => {
		const store = join(root, 'lan-hash-apps')
		await mkdir(join(store, 'home-assistant'), {recursive: true})
		await writeFile(join(store, 'home-assistant', 'omarchy-app.yml'), `manifestVersion: 1\nid: home-assistant\nname: Home Assistant\nport: ${appPort + 43}\nweb:\n  service: web\n  port: 8123\n`)
		await writeFile(join(store, 'home-assistant', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		const want = macvlanName('home-assistant')
		assert.equal(want.length <= 15, true)
		assert.notEqual(want, 'mc-home-assistant')
		try {
			await call('apps.install', {appId: 'home-assistant', lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'home-assistant' && a.state === 'running'))
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-add') && args.includes(want)))
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(want) && args.includes('4242')))
			const saved = JSON.parse(await readFile(join(data, 'apps', 'apps.json'), 'utf8'))
			assert.equal(saved.apps.find((a) => a.id === 'home-assistant')?.lanMacvlan, want)
			await call('apps.uninstall', {appId: 'home-assistant'})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-del') && args.includes(want)))
		} finally {
			await call('apps.uninstall', {appId: 'home-assistant'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('LAN identity install is refused on Wi-Fi and when the app would claim the server name', async () => {
		const store = join(root, 'lan-refuse-apps')
		await mkdir(join(store, 'wifilan'), {recursive: true})
		await writeFile(join(store, 'wifilan', 'omarchy-app.yml'), `manifestVersion: 1\nid: wifilan\nname: Wifilan\nport: ${appPort + 44}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, 'wifilan', 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		const hostId = os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
		await mkdir(join(store, hostId), {recursive: true})
		await writeFile(join(store, hostId, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${hostId}\nname: ${hostId}\nport: ${appPort + 45}\nweb:\n  service: web\n  port: 8080\n`)
		await writeFile(join(store, hostId, 'docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		try {
			lan.wireless = true
			await assert.rejects(call('apps.install', {appId: 'wifilan', lanIdentity: true}), /A wired connection is needed/)
			lan.wireless = false
			await assert.rejects(call('apps.install', {appId: hostId, lanIdentity: true, lanName: hostId}), /A guest cannot use this server’s name/)
			await call('apps.install', {appId: hostId, lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === hostId && a.state === 'running'))
			assert.equal((await q('apps.list')).find((a) => a.id === hostId)?.lanName, `${hostId}-app.local`)
			await call('apps.uninstall', {appId: hostId})
			await call('apps.install', {appId: hostId, lanIdentity: true, lanName: 'ha'})
			await until(async () => (await q('apps.list')).find((a) => a.id === hostId && a.state === 'running'))
			assert.equal((await q('apps.list')).find((a) => a.id === hostId)?.lanName, 'ha.local')
		} finally {
			lan.wireless = false
			await call('apps.uninstall', {appId: 'wifilan'}).catch(() => {})
			await call('apps.uninstall', {appId: hostId}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('restart of an existing host-network app rewrites the hostname and does not add LAN identity', async () => {
		const store = join(root, 'lan-restart-apps')
		await mkdir(join(store, 'oldhost'), {recursive: true})
		await writeFile(join(store, 'oldhost', 'omarchy-app.yml'), `manifestVersion: 1\nid: oldhost\nname: Oldhost\nport: ${appPort + 46}\n`)
		await writeFile(join(store, 'oldhost', 'docker-compose.yml'), 'services:\n  server:\n    image: x\n    network_mode: host\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		try {
			await call('apps.install', {appId: 'oldhost', grant: ['host-network']})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'oldhost' && a.state === 'running'))
			await writeFile(join(data, 'apps', 'installed', 'oldhost', 'compose.omarchy.yml'), 'services:\n  server:\n    image: x\n    network_mode: host\n')
			await call('apps.restart', {appId: 'oldhost'})
			const out = YAML.parse(await readFile(join(data, 'apps', 'installed', 'oldhost', 'compose.omarchy.yml'), 'utf8'))
			assert.equal(out.services.server.network_mode, 'host')
			assert.ok(out.services.server.hostname)
			assert.notEqual(out.services.server.hostname, os.hostname())
			assert.equal(lan.helper.some((args) => args.includes('lan-macvlan-add')), false)
		} finally {
			await call('apps.uninstall', {appId: 'oldhost'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('LAN identity attaches the listing web service and keeps private compose networks', async () => {
		const store = join(root, 'lan-front-apps')
		await mkdir(join(store, 'frontlan'), {recursive: true})
		await writeFile(join(store, 'frontlan', 'omarchy-app.yml'), `manifestVersion: 1\nid: frontlan\nname: Frontlan\nport: ${appPort + 47}\nweb:\n  service: frontend\n  port: 8080\n`)
		await writeFile(join(store, 'frontlan', 'docker-compose.yml'), 'services:\n  frontend:\n    image: x\n    ports:\n      - "8080:8080"\n    networks:\n      - private\n  db:\n    image: y\n    networks:\n      - private\nnetworks:\n  private:\n    driver: bridge\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'apps'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		lan.helper.length = 0
		try {
			await call('apps.install', {appId: 'frontlan', lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'frontlan' && a.state === 'running'))
			const text = await readFile(join(data, 'apps', 'installed', 'frontlan', 'compose.omarchy.yml'), 'utf8')
			const out = YAML.parse(text)
			assert.equal(out.services.frontend.hostname != null, true)
			assert.deepEqual(out.services.frontend.networks, ['private'])
			assert.deepEqual(out.services.db.networks, ['private'])
			assert.ok(out.networks?.private)
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('frontlan')) && args.includes('4242')))
			assert.equal(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes('5252')), false)
			const saved = JSON.parse(await readFile(join(data, 'apps', 'apps.json'), 'utf8'))
			assert.equal(saved.apps.find((a) => a.id === 'frontlan')?.lanWeb, 'frontend')
			lan.helper.length = 0
			lan.seq.length = 0
			await call('apps.restart', {appId: 'frontlan'})
			const recreate = lan.seq.findIndex((row) => row[0] === 'compose' && row.includes('--force-recreate'))
			const add = lan.seq.findIndex((row) => row[0] === 'helper' && row.includes('lan-macvlan-add'))
			assert.ok(recreate >= 0, 'restart recreates the container')
			assert.ok(add < 0 || add > recreate, 'restart must not add a host macvlan while the current one is still in the container')
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes('4242')))
			assert.equal(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes('5252')), false)
		} finally {
			await call('apps.uninstall', {appId: 'frontlan'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})

	test('update and port changes attach the macvlan again after the container is recreated', async () => {
		const store = join(root, 'lan-upd-apps')
		const dir = join(store, 'updlan')
		await mkdir(dir, {recursive: true})
		await writeFile(join(dir, 'omarchy-app.yml'), `manifestVersion: 1\nid: updlan\nname: Updlan\nversion: "1.0"\nport: ${appPort + 48}\nweb:\n  service: frontend\n  port: 8080\n`)
		await writeFile(join(dir, 'docker-compose.yml'), 'services:\n  frontend:\n    image: x\n    ports:\n      - "8080:8080"\n      - "9090:9090"\n  db:\n    image: y\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v1'], store)
		await call('appStore.addRepository', {url: `file://${store}`})
		try {
			await call('apps.install', {appId: 'updlan', lanIdentity: true})
			await until(async () => (await q('apps.list')).find((a) => a.id === 'updlan' && a.state === 'running'))
			await writeFile(join(dir, 'omarchy-app.yml'), `manifestVersion: 1\nid: updlan\nname: Updlan\nversion: "2.0"\nport: ${appPort + 48}\nweb:\n  service: frontend\n  port: 8080\n`)
			git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
			git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'v2'], store)
			await call('appStore.removeRepository', {url: `file://${store}`})
			await call('appStore.addRepository', {url: `file://${store}`})
			lan.helper.length = 0
			await call('apps.update', {appId: 'updlan'})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('updlan')) && args.includes('4242')), 'update must attach the macvlan again')
			lan.helper.length = 0
			const extra = (await q('apps.ports', {appId: 'updlan'})).extra?.[0]?.port
			assert.ok(extra, 'the listing publishes an extra port')
			await call('apps.setPorts', {appId: 'updlan', extra: {[extra]: extra + 1}})
			assert.ok(lan.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('updlan')) && args.includes('4242')), 'a port change must attach the macvlan again')
		} finally {
			await call('apps.uninstall', {appId: 'updlan'}).catch(() => {})
			await call('appStore.removeRepository', {url: `file://${store}`})
		}
	})
})

test('retry after a failed dependency ignores error-state ports and keeps both records', async () => {
	const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()
	const root = await mkdtemp(join(os.tmpdir(), 'retry-dep-'))
	const prev = process.env.DOCKER_HOST
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	const takePort = async () => {
		for (let i = 0; i < 40; i++) {
			const p = 25000 + Math.floor(Math.random() * 7000)
			const ok = await new Promise((resolve) => {
				const s = net.createServer()
				s.once('error', () => resolve(false))
				s.listen(p, '0.0.0.0', () => s.close(() => resolve(true)))
			})
			if (ok) return p
		}
		throw new Error('no free port')
	}
	const nodePort = await takePort()
	const walletPort = await takePort()
	const store = join(root, 'store')
	const app = async (id, port, manifest, compose) => {
		await mkdir(join(store, id), {recursive: true})
		await writeFile(join(store, id, 'umbrel-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nport: ${port}\n${manifest}`)
		await writeFile(join(store, id, 'docker-compose.yml'), compose)
	}
	await app('node', nodePort, '', 'services:\n  web:\n    image: x\n')
	await app('wallet', walletPort, 'dependencies:\n  - node\n', 'services:\n  web:\n    image: z\n')
	git(['init', '-q', '-b', 'main'], store)
	git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
	git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store)
	const networks = new Set()
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') {
			if (args[0] === 'info') return '{}'
			if (args[0] === 'network' && args[1] === 'exists' && !networks.has(args[2])) throw new Error('no such network')
			if (args[0] === 'network' && args[1] === 'create') networks.add(args.at(-1))
			if (args[1] === 'rm') return ''
			return ''
		}
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args.includes('pull') && args[1] === 'omarchy-node') throw new Error('registry down')
			if (args.includes('ps')) return '[]'
			return ''
		}
		throw new Error(`${cmd} not simulated`)
	}
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [{url: `file://${store}`}], run, systemApps: null})
	const until = async (fn) => {
		const end = Date.now() + 5000
		for (;;) {
			const v = await fn()
			if (v) return v
			if (Date.now() > end) throw new Error('timed out')
			await new Promise((r) => setTimeout(r, 20))
		}
	}
	try {
		assert.equal(await apps.procedures['apps.install'].run({appId: 'wallet'}), true)
		await until(async () => {
			const list = await apps.procedures['apps.list'].run()
			const node = list.find((a) => a.id === 'node')
			const wallet = list.find((a) => a.id === 'wallet')
			return node?.error && wallet?.error ? list : null
		})
		await writeFile(join(store, 'wallet/docker-compose.yml'), 'services:\n  web:\n    image: z\n    volumes:\n      - /etc/passwd:/host-passwd:ro\n')
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'refuse'], store)
		await apps.procedures['appStore.refresh'].run()
		await assert.rejects(apps.procedures['apps.install'].run({appId: 'wallet'}), (e) => {
			assert.equal(/already in use/.test(e.message), false, e.message)
			assert.match(e.message, /never gives an app/)
			return true
		})
		const saved = JSON.parse(await readFile(join(root, 'data/apps/apps.json'), 'utf8'))
		const ids = saved.apps.map((a) => a.id).sort()
		assert.deepEqual(ids, ['node', 'wallet'])
		assert.equal(saved.apps.every((a) => a.state === 'error'), true)
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('apps.list reports the LAN IPv4 of a LAN-identity app on a joined computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-remote-lan-'))
	const prev = process.env.DOCKER_HOST
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	const apps = createApps({
		dataDir: join(root, 'data'),
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		run: async (cmd) => {
			if (cmd === 'podman' || cmd === 'docker-compose' || cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
			throw new Error(`${cmd} not simulated`)
		},
		remoteApps: async () => [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', computerId: 'abc123abc123', computerName: 'PC', state: 'running', lanIdentity: true, remote: true}],
		appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : null),
		callAgent: async (_id, name, args) => {
			if (name === 'app-control' && args?.verb === 'state') return {state: 'running', lanAddress: '192.168.1.40'}
			return {}
		},
	})
	try {
		const listed = (await apps.procedures['apps.list'].run()).find((a) => a.id === 'hostlanon')
		assert.equal(listed?.lanIdentity, true)
		assert.equal(listed?.lanName, 'hostlanon.local')
		assert.equal(listed?.lanAddress, '192.168.1.40')
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

async function lanAppsWorld(root, {apps: rows, compose, running = true, attachHold = null, lanAddress = true} = {}) {
	const isRunning = () => (typeof running === 'function' ? running() : running)
	const hasAddress = () => (typeof lanAddress === 'function' ? lanAddress() : lanAddress)
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const installed = join(dataDir, 'apps', 'installed')
	await mkdir(installed, {recursive: true})
	await mkdir(home, {recursive: true})
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	for (const [id, text] of Object.entries(compose ?? {})) {
		await mkdir(join(installed, id), {recursive: true})
		await writeFile(join(installed, id, 'compose.omarchy.yml'), text)
	}
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({
		stores: [],
		apps: rows,
		recent: [],
		defaultsAdded: true,
		storesMoved: true,
		umbrelStoreRemoved: true,
		permissionsVersion: 2,
	}))
	const helper = []
	const composeCalls = []
	const run = async (cmd, args = []) => {
		if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
			helper.push(args)
			if (attachHold && args.includes('lan-macvlan-attach')) await attachHold
			return 'ok\n'
		}
		if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
		if (cmd === 'ip') {
			if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
			if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
			if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
			return ''
		}
		if (cmd === 'iw') throw new Error('iw: not a wireless interface')
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') {
			if (args[0] === 'ps') {
				return JSON.stringify(rows.filter((row) => !row.system).map((row) => ({
					Names: [`${row.id}_web_1`],
					State: isRunning() ? 'running' : 'exited',
					Labels: {'com.docker.compose.project': `omarchy-${row.id}`},
				})))
			}
			if (args[0] === 'inspect') return isRunning() ? '4242\n' : '0\n'
			if (args[0] === 'exec' && args.includes('addr')) return hasAddress() ? `2: ${args.at(-1)}    inet 192.168.1.40/24 brd 192.168.1.255 scope global ${args.at(-1)}\n` : ''
			return ''
		}
		if (cmd === 'docker-compose') {
			composeCalls.push(args)
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args.includes('ps')) return JSON.stringify([{Service: 'web', State: isRunning() ? 'running' : 'exited'}])
			return ''
		}
		throw new Error(`${cmd} not simulated`)
	}
	const apps = createApps({
		dataDir,
		home,
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run,
	})
	return {
		apps,
		helper,
		composeCalls,
		async close() {
			apps.close()
			if (prev === undefined) delete process.env.DOCKER_HOST
			else process.env.DOCKER_HOST = prev
		},
	}
}

test('omarchyd boot reattaches a running LAN-identity app after the macvlan is gone', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-boot-'))
	const world = await lanAppsWorld(root, {
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}],
		compose: {hostlanon: 'services:\n  web:\n    image: x\n    hostname: hostlanon\n'},
	})
	try {
		await world.apps.ready
		assert.equal(await untilLan(() => world.helper.some((args) => args.includes('lan-macvlan-add') && args.includes(macvlanName('hostlanon')))), true, 'boot must recreate the app macvlan')
		assert.equal(await untilLan(() => world.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242'))), true, 'boot must attach the macvlan to the running app')
	} finally {
		await world.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('omarchyd boot rewrites a running host-network app so it does not publish the server hostname', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-host-boot-'))
	const world = await lanAppsWorld(root, {
		apps: [{id: 'oldhost', name: 'Oldhost', version: '1', icon: '', state: 'running', port: 18081}],
		compose: {oldhost: 'services:\n  server:\n    image: x\n    network_mode: host\n'},
	})
	try {
		// The rewrite runs after ready, in the background: the server doesn't wait for it.
		await world.apps.lanReady
		const out = YAML.parse(await readFile(join(root, 'data', 'apps', 'installed', 'oldhost', 'compose.omarchy.yml'), 'utf8'))
		assert.equal(out.services.server.network_mode, 'host')
		assert.ok(out.services.server.hostname, 'boot must rewrite the host-network hostname')
		assert.notEqual(out.services.server.hostname, os.hostname())
		assert.equal(world.helper.some((args) => args.includes('lan-macvlan-add')), false)
	} finally {
		await world.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('moving a LAN-identity app drops the source macvlan and restores it on this server', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-move-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const dir = join(dataDir, 'apps', 'installed', 'hostlanon')
	await mkdir(dir, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(dir, 'compose.omarchy.yml'), 'services:\n  web:\n    image: x\n    hostname: hostlanon\n')
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({
		stores: [],
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}],
		recent: [],
		defaultsAdded: true,
		storesMoved: true,
		umbrelStoreRemoved: true,
		permissionsVersion: 2,
	}))
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	const helper = []
	const blobs = new Map()
	let packed = null
	const run = async (cmd, args = []) => {
		if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
			helper.push(args)
			return 'ok\n'
		}
		if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
		if (cmd === 'ip') {
			if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
			if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
			if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
			return ''
		}
		if (cmd === 'iw') throw new Error('iw: not a wireless interface')
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') {
			if (args[0] === 'ps') return JSON.stringify([{Names: ['hostlanon_web_1'], State: 'running', Labels: {'com.docker.compose.project': 'omarchy-hostlanon'}}])
			if (args[0] === 'inspect') return '4242\n'
			if (args[0] === 'volume' && args[1] === 'ls') return '[]'
			return ''
		}
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args.includes('ps')) return JSON.stringify([{Service: 'web', State: 'running'}])
			return ''
		}
		throw new Error(`${cmd} not simulated`)
	}
	const apps = createApps({
		dataDir,
		home,
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run,
		appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : id === 'server' ? {id: 'server', name: 'This server', online: true, server: true, container: false, guestOf: ''} : null),
		remoteApps: async () => [],
		rememberRemoteApp: async () => {},
		forgetRemoteApp: async () => {},
		callAgent: async (_id, name, args = {}) => {
			if (name === 'app-runtime') return {ok: true, missing: []}
			if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
			if (name === 'app-import-begin') {
				blobs.set(args.appId, Buffer.alloc(0))
				return {file: `${args.appId}--1700000000000.tar.gz`}
			}
			if (name === 'app-import-chunk') {
				const buf = Buffer.from(String(args.data ?? ''), 'base64')
				const cur = blobs.get('hostlanon') ?? Buffer.alloc(0)
				const next = Buffer.alloc(Math.max(cur.length, args.offset + buf.length))
				cur.copy(next)
				buf.copy(next, args.offset)
				blobs.set('hostlanon', next)
				return true
			}
			if (name === 'app-import-finish') {
				packed = blobs.get('hostlanon')
				return true
			}
			return true
		},
	})
	try {
		await apps.ready
		helper.length = 0
		await apps.procedures['apps.move'].run({appId: 'hostlanon', fromHostId: 'server', toHostId: 'abc123abc123', choice: 'start'}, {auth: {userId: 'owner'}})
		assert.ok(helper.some((args) => args.includes('lan-macvlan-del') && args.includes(macvlanName('hostlanon'))), 'moving a LAN app must drop the source macvlan')
		assert.ok(packed, 'the destination must receive the packed app')
		const archive = join(root, 'moved.tar.gz')
		await writeFile(archive, packed)
		const record = JSON.parse(execFileSync('tar', ['-xOf', archive, 'record.json'], {encoding: 'utf8'}))
		assert.equal(record.lanIdentity, true)
		assert.equal(record.lanName, 'hostlanon')
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('moving a LAN app is refused when the destination computer already uses that name', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-move-host-'))
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const dir = join(dataDir, 'apps', 'installed', 'hostlanon')
	await mkdir(dir, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(dir, 'compose.omarchy.yml'), 'services:\n  web:\n    image: x\n    hostname: ha\n')
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({
		stores: [],
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), lanName: 'ha'}],
		recent: [],
		defaultsAdded: true,
		storesMoved: true,
		umbrelStoreRemoved: true,
		permissionsVersion: 2,
	}))
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	const commands = []
	const apps = createApps({
		dataDir,
		home,
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run: async (cmd, args = []) => {
			commands.push([cmd, ...args])
			if (cmd === 'sudo' || cmd === '/usr/bin/sudo') return 'ok\n'
			if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
			if (cmd === 'ip') {
				if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
				return ''
			}
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
			if (cmd === 'podman') {
				if (args[0] === 'ps') return JSON.stringify([{Names: ['hostlanon_web_1'], State: 'running', Labels: {'com.docker.compose.project': 'omarchy-hostlanon'}}])
				if (args[0] === 'inspect') return '4242\n'
				if (args[0] === 'volume' && args[1] === 'ls') return '[]'
				return ''
			}
			if (cmd === 'docker-compose') {
				if (args[0] === 'version') return 'Docker Compose version v2.30.0'
				if (args.includes('ps')) return JSON.stringify([{Service: 'web', State: 'running'}])
				return ''
			}
			throw new Error(`${cmd} not simulated`)
		},
		appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'PC', hostname: 'ha', online: true, server: false, container: false, guestOf: '', connectorCurrent: true} : id === 'server' ? {id: 'server', name: 'This server', hostname: os.hostname(), online: true, server: true, container: false, guestOf: ''} : null),
		remoteApps: async () => [],
		rememberRemoteApp: async () => {},
		forgetRemoteApp: async () => {},
		callAgent: async () => ({ok: true, missing: []}),
	})
	try {
		await apps.ready
		const preview = await apps.procedures['apps.movePreview'].run({appId: 'hostlanon', fromHostId: 'server', toHostId: 'abc123abc123'})
		assert.equal(preview.offline.ok, false)
		assert.match(String(preview.offline.warnings[0] ?? ''), /cannot use this server’s name|already used|name/)
		await assert.rejects(apps.procedures['apps.move'].run({appId: 'hostlanon', fromHostId: 'server', toHostId: 'abc123abc123'}), /cannot use this server’s name|already used|name/)
		assert.equal(commands.some((row) => row[0] === 'docker-compose' && row.includes('stop')), false)
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('adopting a moved LAN app refuses a name already used on this computer', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-adopt-dup-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'hostlanon'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'hostlanon', 'compose.yml'), 'services:\n  web:\n    image: x\n    hostname: ha\n')
	await writeFile(join(stage, 'hostlanon', 'lan.json'), JSON.stringify({lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), lanName: 'ha'}))
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Hostlanon', version: '1', icon: '', lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), lanName: 'ha'}))
	await writeFile(join(stage, 'env.json'), '{}')
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'hostlanon', 'record.json', 'env.json', 'volumes'])
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'apps'), {recursive: true})
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({stores: [], apps: [{id: 'takenlan', name: 'Takenlan', version: '1', icon: '', state: 'running', lanIdentity: true, lanName: 'ha'}], recent: [], defaultsAdded: true, storesMoved: true, umbrelStoreRemoved: true, permissionsVersion: 2}))
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	const apps = createApps({
		dataDir,
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run: async (cmd, args = []) => {
			if (cmd === 'sudo' || cmd === '/usr/bin/sudo') return 'ok\n'
			if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
			if (cmd === 'ip') {
				if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
				return ''
			}
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap' || cmd === 'sh') return ''
			if (cmd === 'podman') {
				if (args[0] === 'ps') return JSON.stringify([{Names: ['hostlanon_web_1'], State: 'running', Labels: {'com.docker.compose.project': 'omarchy-hostlanon'}}])
				if (args[0] === 'inspect') return '4242\n'
				if (args[0] === 'volume' && args[1] === 'ls') return '[]'
				return ''
			}
			if (cmd === 'docker-compose') {
				if (args[0] === 'version') return 'Docker Compose version v2.30.0'
				if (args.includes('ps')) return JSON.stringify([{Service: 'web', State: 'running'}])
				return ''
			}
			throw new Error(`${cmd} not simulated`)
		},
		remoteApps: async () => [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', computerId: 'agent1', state: 'running', lanIdentity: true, lanName: 'ha', remote: true}],
		appHost: async (id) => (id === 'agent1' ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : id === 'server' ? {id: 'server', name: 'This server', online: true, server: true} : null),
		forgetRemoteApp: async () => {},
		callAgent: async (_id, name, args = {}) => {
			if (name === 'app-runtime') return {ok: true, missing: []}
			if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
			if (name === 'app-export-begin') return {file: 'hostlanon--1700000000000.tar.gz', size: (await stat(join(root, 'remote.tar.gz'))).size}
			if (name === 'app-export-chunk') {
				const buf = await readFile(join(root, 'remote.tar.gz'))
				return {data: buf.subarray(args.offset, args.offset + args.length).toString('base64'), bytes: Math.min(args.length, buf.length - args.offset)}
			}
			return true
		},
	})
	try {
		const preview = await apps.procedures['apps.movePreview'].run({appId: 'hostlanon', fromHostId: 'agent1', toHostId: 'server'})
		assert.equal(preview.offline.ok, false)
		assert.match(String(preview.offline.warnings[0] ?? ''), /already used/)
		await assert.rejects(apps.procedures['apps.move'].run({appId: 'hostlanon', fromHostId: 'agent1', toHostId: 'server'}), /already used/)
		assert.equal(await stat(join(dataDir, 'apps', 'installed', 'hostlanon')).then(() => true, () => false), false)
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('adopting a moved LAN-identity app restores lanIdentity and attaches the macvlan', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-adopt-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'hostlanon'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'hostlanon', 'compose.yml'), 'services:\n  web:\n    image: x\n    hostname: hostlanon\n')
	await writeFile(join(stage, 'hostlanon', 'lan.json'), JSON.stringify({lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}))
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Hostlanon', version: '1', icon: '', lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), lanName: 'ha'}))
	await writeFile(join(stage, 'env.json'), '{}')
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'hostlanon', 'record.json', 'env.json', 'volumes'])
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'apps'), {recursive: true})
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({stores: [], apps: [], recent: [], defaultsAdded: true, storesMoved: true, umbrelStoreRemoved: true, permissionsVersion: 2}))
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	const helper = []
	const apps = createApps({
		dataDir,
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run: async (cmd, args = []) => {
			if (cmd === 'sudo' || cmd === '/usr/bin/sudo') {
				helper.push(args)
				return 'ok\n'
			}
			if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
			if (cmd === 'ip') {
				if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
				return ''
			}
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap' || cmd === 'sh') return ''
			if (cmd === 'podman') {
				if (args[0] === 'ps') return JSON.stringify([{Names: ['hostlanon_web_1'], State: 'running', Labels: {'com.docker.compose.project': 'omarchy-hostlanon'}}])
				if (args[0] === 'inspect') return '4242\n'
				if (args[0] === 'volume' && args[1] === 'ls') return '[]'
				return ''
			}
			if (cmd === 'docker-compose') {
				if (args[0] === 'version') return 'Docker Compose version v2.30.0'
				if (args.includes('ps')) return JSON.stringify([{Service: 'web', State: 'running'}])
				return ''
			}
			throw new Error(`${cmd} not simulated`)
		},
		remoteApps: async () => [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', computerId: 'agent1', state: 'running', lanIdentity: true, remote: true}],
		appHost: async (id) => (id === 'agent1' ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : id === 'server' ? {id: 'server', name: 'This server', online: true, server: true} : null),
		forgetRemoteApp: async () => {},
		callAgent: async (_id, name, args = {}) => {
			if (name === 'app-runtime') return {ok: true, missing: []}
			if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
			if (name === 'app-export-begin') return {file: 'hostlanon--1700000000000.tar.gz', size: (await stat(join(root, 'remote.tar.gz'))).size}
			if (name === 'app-export-chunk') {
				const buf = await readFile(join(root, 'remote.tar.gz'))
				return {data: buf.subarray(args.offset, args.offset + args.length).toString('base64'), bytes: Math.min(args.length, buf.length - args.offset)}
			}
			return true
		},
	})
	try {
		await apps.procedures['apps.move'].run({appId: 'hostlanon', fromHostId: 'agent1', toHostId: 'server'})
		const saved = JSON.parse(await readFile(join(dataDir, 'apps', 'apps.json'), 'utf8'))
		assert.equal(saved.apps.find((app) => app.id === 'hostlanon')?.lanIdentity, true)
		assert.equal(saved.apps.find((app) => app.id === 'hostlanon')?.lanName, 'ha')
		assert.equal((await apps.procedures['apps.list'].run()).find((app) => app.id === 'hostlanon')?.lanName, 'ha.local')
		assert.ok(helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242')), 'the destination must attach the macvlan')
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('adopting a moved LAN app keeps the frontend hostname when lanName is missing', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-adopt-front-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'hostlanon'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'hostlanon', 'compose.yml'), 'services:\n  db:\n    image: y\n    hostname: sidecar\n  frontend:\n    image: x\n    hostname: ha\n')
	await writeFile(join(stage, 'hostlanon', 'lan.json'), JSON.stringify({lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), web: 'frontend'}))
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Hostlanon', version: '1', icon: '', lanIdentity: true, lanMacvlan: macvlanName('hostlanon'), lanWeb: 'frontend'}))
	await writeFile(join(stage, 'env.json'), '{}')
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'hostlanon', 'record.json', 'env.json', 'volumes'])
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'apps'), {recursive: true})
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({stores: [], apps: [], recent: [], defaultsAdded: true, storesMoved: true, umbrelStoreRemoved: true, permissionsVersion: 2}))
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	const prev = process.env.DOCKER_HOST
	process.env.DOCKER_HOST = `unix://${sock}`
	const apps = createApps({
		dataDir,
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run: async (cmd, args = []) => {
			if (cmd === 'sudo' || cmd === '/usr/bin/sudo') return 'ok\n'
			if (cmd === 'ls' && String(args.at(-1) ?? '').includes('/wireless')) throw new Error('ls: cannot access wireless: No such file or directory')
			if (cmd === 'ip') {
				if (args[0] === '-o' && args.includes('route')) return 'default via 192.168.1.1 dev enp5s0\n'
				if (args[0] === '-j') return JSON.stringify([{ifname: 'enp5s0', link_type: 'ether', ifindex: 2}])
				if (args[0] === '-d') return 'enp5s0: <BROADCAST,MULTICAST,UP> mtu 1500\n'
				return ''
			}
			if (cmd === 'iw') throw new Error('iw: not a wireless interface')
			if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap' || cmd === 'sh') return ''
			if (cmd === 'podman') {
				if (args[0] === 'ps') return JSON.stringify([{Names: ['hostlanon_frontend_1'], State: 'running', Labels: {'com.docker.compose.project': 'omarchy-hostlanon'}}])
				if (args[0] === 'inspect') return '4242\n'
				if (args[0] === 'volume' && args[1] === 'ls') return '[]'
				return ''
			}
			if (cmd === 'docker-compose') {
				if (args[0] === 'version') return 'Docker Compose version v2.30.0'
				if (args.includes('ps')) return JSON.stringify([{Service: 'frontend', State: 'running'}])
				return ''
			}
			throw new Error(`${cmd} not simulated`)
		},
		remoteApps: async () => [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', computerId: 'agent1', state: 'running', lanIdentity: true, remote: true}],
		appHost: async (id) => (id === 'agent1' ? {id, name: 'PC', online: true, server: false, container: false, guestOf: ''} : id === 'server' ? {id: 'server', name: 'This server', online: true, server: true} : null),
		forgetRemoteApp: async () => {},
		callAgent: async (_id, name, args = {}) => {
			if (name === 'app-runtime') return {ok: true, missing: []}
			if (name === 'app-storage-check') return {places: [], sizes: [], devices: []}
			if (name === 'app-export-begin') return {file: 'hostlanon--1700000000000.tar.gz', size: (await stat(join(root, 'remote.tar.gz'))).size}
			if (name === 'app-export-chunk') {
				const buf = await readFile(join(root, 'remote.tar.gz'))
				return {data: buf.subarray(args.offset, args.offset + args.length).toString('base64'), bytes: Math.min(args.length, buf.length - args.offset)}
			}
			return true
		},
	})
	try {
		await apps.procedures['apps.move'].run({appId: 'hostlanon', fromHostId: 'agent1', toHostId: 'server'})
		const saved = JSON.parse(await readFile(join(dataDir, 'apps', 'apps.json'), 'utf8'))
		assert.equal(saved.apps.find((app) => app.id === 'hostlanon')?.lanName, 'ha')
		assert.equal((await apps.procedures['apps.list'].run()).find((app) => app.id === 'hostlanon')?.lanName, 'ha.local')
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

async function untilLan(pred, ms = 3000) {
	const end = Date.now() + ms
	while (Date.now() < end) {
		if (pred()) return true
		await new Promise((r) => setTimeout(r, 20))
	}
	return pred()
}

test('omarchyd boot reattaches a LAN-identity app after Podman starts it', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-boot-late-'))
	let running = false
	const world = await lanAppsWorld(root, {
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}],
		compose: {hostlanon: 'services:\n  web:\n    image: x\n    hostname: hostlanon\n'},
		running: () => running,
	})
	try {
		await world.apps.ready
		assert.equal(world.helper.some((args) => args.includes('lan-macvlan-attach')), false, 'boot must not attach while the app is still stopped')
		running = true
		assert.equal(await untilLan(() => world.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242'))), true, 'once Podman starts the app, boot restore must attach the macvlan')
	} finally {
		await world.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('apps.ready does not wait for a slow LAN attach', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-ready-'))
	let release
	const attachHold = new Promise((r) => (release = r))
	const world = await lanAppsWorld(root, {
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}],
		compose: {hostlanon: 'services:\n  web:\n    image: x\n    hostname: hostlanon\n'},
		attachHold,
	})
	try {
		const started = Date.now()
		const ready = await Promise.race([
			world.apps.ready.then(() => 'ready'),
			new Promise((r) => setTimeout(() => r('timeout'), 1000)),
		])
		assert.equal(ready, 'ready', 'apps.ready must not wait for the LAN attach')
		assert.ok(Date.now() - started < 1000, 'apps.ready must not wait for the LAN attach')
		release()
		assert.equal(await untilLan(() => world.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes('4242'))), true)
	} finally {
		release?.()
		await world.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('healPartial reattaches a fully running LAN-identity app whose macvlan is gone', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-lan-heal-'))
	let lanAddress = true
	const world = await lanAppsWorld(root, {
		apps: [{id: 'hostlanon', name: 'Hostlanon', version: '1', icon: '', state: 'running', port: 18080, lanIdentity: true, lanMacvlan: macvlanName('hostlanon')}],
		compose: {hostlanon: 'services:\n  web:\n    image: x\n    hostname: hostlanon\n    restart: unless-stopped\n'},
		lanAddress: () => lanAddress,
	})
	try {
		await world.apps.ready
		assert.equal(await untilLan(() => world.helper.some((args) => args.includes('lan-macvlan-attach'))), true)
		world.helper.length = 0
		lanAddress = false
		await world.apps.healPartial()
		assert.ok(world.helper.some((args) => args.includes('lan-macvlan-attach') && args.includes(macvlanName('hostlanon')) && args.includes('4242')), 'heal must reattach a fully running LAN app whose address is gone')
	} finally {
		await world.close()
		await rm(root, {recursive: true, force: true})
	}
})
