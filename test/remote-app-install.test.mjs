import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {describe, test} from 'node:test'

import WebSocket from 'ws'
import YAML from 'yaml'

import {chosenAppLanName, createApps, gateForwardedCompose} from '../omarchyd/apps.mjs'
import {createConnector} from '../omarchyd/connector.mjs'
import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'
import {gitArgv} from './git-nosign.mjs'

const compose = (body) => `services:\n  web:\n    image: demo\n${body}`
const plain = compose('    volumes:\n      - ${APP_DATA_DIR}/data:/data\n  app_proxy:\n    image: proxy\n    environment:\n      APP_HOST: web\n      APP_PORT: "80"\n')

function withSocket(fn) {
	const prev = process.env.DOCKER_HOST
	const sock = join(os.tmpdir(), `omarchy-forward-${process.pid}.sock`)
	process.env.DOCKER_HOST = `unix://${sock}/podman.sock`
	try {
		return fn(`${sock}/podman.sock`)
	} finally {
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
	}
}

describe('remote app install gates', {concurrency: false}, () => {
	test('a plain compose is returned unchanged, and a refused mount is refused even when granted', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-gate-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		await mkdir(home, {recursive: true})
		try {
			const text = gateForwardedCompose('plain', plain, {grant: [], home, dataDir, web: {service: 'web', port: 80}})
			assert.equal(text, plain)
			assert.match(text, /app_proxy/)
			assert.match(text, /\$\{APP_DATA_DIR\}/)
			assert.equal(text.includes('127.0.0.1'), false)
			assert.equal(text.includes(dataDir), false)
			assert.throws(
				() => gateForwardedCompose('thief', compose('    volumes:\n      - /etc:/etc\n'), {grant: ['refused', 'host-files'], home, dataDir}),
				(err) => {
					assert.equal(err.code, 'FORBIDDEN')
					assert.match(err.message, /never gives an app/)
					return true
				},
			)
			assert.throws(
				() => gateForwardedCompose('keys', compose('    volumes:\n      - ${HOME}/.ssh:/keys\n'), {grant: ['host-files', 'refused'], home, dataDir}),
				(err) => {
					assert.equal(err.code, 'FORBIDDEN')
					assert.match(err.message, /never gives an app/)
					return true
				},
			)
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	})

	test('a container socket is refused until granted, then left as the catalog wrote it', () => {
		const home = '/home/chris'
		const dataDir = '/home/chris/.local/share/omarchy'
		const raw = compose('    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n')
		assert.throws(() => gateForwardedCompose('boss', raw, {home, dataDir}), (err) => {
			assert.equal(err.code, 'PRECONDITION_FAILED')
			assert.match(err.message, /permission/)
			return true
		})
		const text = withSocket((sock) => {
			const out = gateForwardedCompose('boss', raw, {grant: ['containers'], home, dataDir})
			assert.equal(out.includes(sock), false)
			return out
		})
		assert.equal(text, raw)
		const vol = YAML.parse(text).services.web.volumes[0]
		const source = String(vol).split(':')[0]
		assert.equal(source, '/var/run/docker.sock')
		assert.equal(source.includes('podman.sock'), false)
		const longBody = 'services:\n  web:\n    image: demo\n    volumes:\n      - type: bind\n        source: /var/run/docker.sock\n        target: /run/docker.sock\n'
		const long = withSocket((sock) => {
			const out = gateForwardedCompose('boss', longBody, {grant: ['containers'], home, dataDir})
			assert.equal(out.includes(sock), false)
			return out
		})
		assert.equal(long, longBody)
		const item = YAML.parse(long).services.web.volumes[0]
		assert.equal(item.source, '/var/run/docker.sock')
		assert.equal(item.target, '/run/docker.sock')
	})

	test('dotenv expands for the check and stays unexpanded in the file that is sent', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-gate-env-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		await mkdir(join(home, 'Downloads'), {recursive: true})
		const body = compose('    volumes:\n      - ${STORE_BIND}:/data\n')
		try {
			const text = gateForwardedCompose('dot', body, {grant: [], home, dataDir, dotenv: 'STORE_BIND=${DOWNLOADS_DIR}\n'})
			assert.match(text, /\$\{STORE_BIND\}/)
			assert.equal(text.includes(join(home, 'Downloads')), false)
			assert.throws(
				() => gateForwardedCompose('dot', body, {grant: ['host-files', 'refused'], home, dataDir, dotenv: 'STORE_BIND=/etc\n'}),
				(err) => {
					assert.equal(err.code, 'FORBIDDEN')
					assert.match(err.message, /never gives an app/)
					return true
				},
			)
			assert.throws(() => gateForwardedCompose('dot', compose('    volumes:\n      - ${NOT_A_REAL_ONE}:/data\n'), {home, dataDir}), (err) => {
				assert.equal(err.code, 'FORBIDDEN')
				assert.match(err.message, /never gives an app/)
				return true
			})
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	})

	test('ungranted privileged and low ports are refused, and a caller cannot mark /etc as the app dir', () => {
		const home = '/home/chris'
		const dataDir = '/home/chris/.local/share/omarchy'
		assert.throws(() => gateForwardedCompose('priv', compose('    privileged: true\n'), {home, dataDir}), (err) => {
			assert.equal(err.code, 'PRECONDITION_FAILED')
			assert.match(err.message, /permission/)
			return true
		})
		assert.match(gateForwardedCompose('priv', compose('    privileged: true\n'), {grant: ['privileged'], home, dataDir}), /privileged/)
		assert.throws(() => gateForwardedCompose('low', compose('    ports:\n      - "80:80"\n'), {home, dataDir, web: {service: 'web', port: 80}}), (err) => {
			assert.equal(err.code, 'PRECONDITION_FAILED')
			assert.match(err.message, /ports below 1024/)
			return true
		})
		const text = gateForwardedCompose('plain', compose('    volumes:\n      - ${APP_DATA_DIR}/data:/data\n'), {
			home,
			dataDir: '/etc',
			env: {APP_DATA_DIR: '/etc', HOME: '/etc'},
		})
		assert.match(text, /\$\{APP_DATA_DIR\}/)
		assert.equal(text.includes('/etc'), false)
	})

	test('a folder that is a link outside home is not accepted', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-gate-link-'))
		const home = join(root, 'home')
		await mkdir(home, {recursive: true})
		await symlink('/etc', join(home, 'Downloads'))
		try {
			assert.throws(
				() =>
					gateForwardedCompose('pic', compose(''), {
						home,
						dataDir: join(root, 'data'),
						folderIds: ['photos'],
						folders: {photos: join(home, 'Downloads')},
					}),
				(err) => {
					assert.equal(err.code, 'BAD_REQUEST')
					assert.match(err.message, /can’t use/)
					return true
				},
			)
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	})

	test('install forwards only a checked compose, and manage has to be on', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-remote-inst-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		const tlsDir = join(root, 'tls')
		const store = join(root, 'store')
		const prev = process.env.DOCKER_HOST
		const sock = join(root, 'podman.sock')
		process.env.DOCKER_HOST = `unix://${sock}`
		await mkdir(join(home, 'Downloads'), {recursive: true})
		await mkdir(dataDir, {recursive: true})
		const app = (id, name, extra = '') => `manifestVersion: 1\nid: ${id}\nname: ${name}\nversion: "1"\nweb:\n  service: web\n  port: 80\n${extra}`
		await mkdir(join(store, 'plain'), {recursive: true})
		await mkdir(join(store, 'dotenv'), {recursive: true})
		await mkdir(join(store, 'boss'), {recursive: true})
		await mkdir(join(store, 'thief'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
		await writeFile(join(store, 'plain/omarchy-app.yml'), app('plain', 'Plain'))
		await writeFile(join(store, 'plain/docker-compose.yml'), plain)
		await writeFile(join(store, 'dotenv/omarchy-app.yml'), app('dotenv', 'Dotenv'))
		await writeFile(join(store, 'dotenv/docker-compose.yml'), compose('    volumes:\n      - ${STORE_BIND}:/data\n'))
		await writeFile(join(store, 'dotenv/.env'), 'STORE_BIND=${DOWNLOADS_DIR}\n')
		await writeFile(join(store, 'boss/omarchy-app.yml'), app('boss', 'Boss'))
		await writeFile(join(store, 'boss/docker-compose.yml'), compose('    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n'))
		await writeFile(join(store, 'thief/omarchy-app.yml'), app('thief', 'Thief'))
		await writeFile(join(store, 'thief/docker-compose.yml'), compose('    volumes:\n      - /etc:/etc\n'))
		const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'})
		git(store, 'init', '-q', '-b', 'main')
		git(store, 'add', '.')
		git(store, 'commit', '-qm', 'store')
		await ensureTls({dir: tlsDir})
		const calls = []
		const c = createConnector({dataDir, tlsDir})
		const server = http.createServer((_req, res) => {
			res.writeHead(404)
			res.end()
		})
		server.on('upgrade', (req, socket, head) => c.upgradeAgent(req, socket, head))
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		const port = server.address().port
		const run = async (cmd, args, opts = {}) => {
			if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, encoding: 'utf8', stdio: 'pipe'})
			if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
			throw new Error(`${cmd} not simulated`)
		}
		const apps = createApps({
			dataDir,
			home,
			allowFileStores: true,
			gatewayHost: '127.0.0.1',
			defaultStores: [{url: `file://${store}`}],
			run,
			systemApps: null,
			healEveryMs: 0,
			forwardInstall: (target, payload) => c.forwardAppInstall(target, payload),
			appHost: async (id) => {
				const place = await c.appHost(id)
				return place && !place.server ? {...place, connectorCurrent: true} : place
			},
			remoteApps: () => c.remoteApps(),
		})
		let ws
		try {
			const paired = await c.procedures['swarm.pair'].run({manage: true})
			const enrolled = await c.enroll({token: paired.token, info: {hostname: 'kitchen', os: 'Omarchy'}, abilities: {manage: true}})
			const agentId = enrolled.body.id
			ws = new WebSocket(`ws://127.0.0.1:${port}/connector/ws`, {headers: {authorization: `Bearer ${agentId}:${enrolled.body.key}`}})
			await new Promise((resolve, reject) => {
				ws.once('open', resolve)
				ws.once('error', reject)
			})
			ws.on('message', (raw) => {
				const msg = JSON.parse(String(raw))
				if (msg.op !== 'call') return
				calls.push(msg)
				ws.send(JSON.stringify({op: 'result', id: msg.id, ok: true, data: true}))
			})
			ws.send(JSON.stringify({op: 'hello', info: {hostname: 'kitchen', os: 'Omarchy'}, abilities: {manage: true}}))
			const end = Date.now() + 3000
			for (;;) {
				const listed = await c.procedures['swarm.list'].run()
				const agent = listed.find((a) => a.id === agentId)
				if (agent?.online && agent.allowed?.manage && agent.on?.manage) break
				if (Date.now() > end) throw new Error('agent did not come online with manage')
				await new Promise((r) => setTimeout(r, 20))
			}
			assert.equal(await apps.procedures['apps.install'].run({appId: 'plain', target: agentId, lanIdentity: true, lanName: os.hostname()}), true)
			const named = calls.at(-1)
			assert.equal(named.name, 'app-install')
			assert.equal(named.args.apps[0].lanIdentity, true)
			assert.equal(named.args.apps[0].lanName, chosenAppLanName('plain', os.hostname()))
			assert.equal(await apps.procedures['apps.install'].run({appId: 'plain', target: agentId, lanIdentity: true}), true)
			const generated = calls.at(-1)
			assert.equal(generated.name, 'app-install')
			assert.equal(generated.args.apps[0].lanIdentity, true)
			assert.equal(generated.args.apps[0].lanName, chosenAppLanName('plain', '', 'kitchen'))
			assert.equal((await apps.procedures['apps.list'].run()).find((a) => a.id === 'plain' && a.computerId === agentId)?.lanName, `${chosenAppLanName('plain', '', 'kitchen')}.local`)
			assert.equal(await apps.procedures['apps.install'].run({appId: 'plain', target: agentId}), true)
			const sent = calls.at(-1)
			assert.equal(sent.name, 'app-install')
			assert.deepEqual(Object.keys(sent.args), ['apps'])
			assert.deepEqual(Object.keys(sent.args.apps[0]).sort(), ['appId', 'compose', 'icon', 'name', 'version'])
			const storePlain = await readFile(join(store, 'plain/docker-compose.yml'), 'utf8')
			assert.equal(sent.args.apps[0].compose, storePlain)
			assert.match(sent.args.apps[0].compose, /app_proxy/)
			assert.match(sent.args.apps[0].compose, /\$\{APP_DATA_DIR\}/)
			assert.equal(sent.args.apps[0].compose.includes('127.0.0.1'), false)
			assert.equal(sent.args.apps[0].compose.includes(dataDir), false)
			assert.equal(sent.args.apps[0].compose.includes(sock), false)
			assert.equal(await apps.procedures['apps.install'].run({appId: 'dotenv', target: agentId}), true)
			const dotted = calls.at(-1).args.apps[0].compose
			assert.equal(dotted, await readFile(join(store, 'dotenv/docker-compose.yml'), 'utf8'))
			assert.match(dotted, /\$\{STORE_BIND\}/)
			assert.equal(dotted.includes(join(home, 'Downloads')), false)
			const beforeSocket = calls.length
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'boss', target: agentId}), (err) => {
				assert.equal(err.code, 'PRECONDITION_FAILED')
				assert.match(err.message, /permission/)
				return true
			})
			assert.equal(calls.length, beforeSocket)
			assert.equal(await apps.procedures['apps.install'].run({appId: 'boss', target: agentId, grant: ['containers']}), true)
			const bossSent = calls.at(-1).args.apps[0].compose
			assert.equal(bossSent, await readFile(join(store, 'boss/docker-compose.yml'), 'utf8'))
			const source = String(YAML.parse(bossSent).services.web.volumes[0]).split(':')[0]
			assert.equal(source, '/var/run/docker.sock')
			assert.equal(bossSent.includes(sock), false)
			assert.equal(source.includes('podman.sock'), false)
			const beforeThief = calls.length
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'thief', target: agentId, grant: ['refused', 'host-files']}), (err) => {
				assert.equal(err.code, 'FORBIDDEN')
				assert.match(err.message, /never gives an app/)
				return true
			})
			assert.equal(calls.length, beforeThief)
			await c.procedures['swarm.setAbilities'].run({id: agentId, manage: false})
			const beforeManage = calls.length
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'plain', target: agentId}), /isn’t switched on/)
			await assert.rejects(
				c.forwardAppInstall(agentId, {apps: [{appId: 'plain', name: 'Plain', compose: plain}], grant: [], home}),
				/isn’t switched on/,
			)
			assert.equal(calls.length, beforeManage)
		} finally {
			apps.close()
			ws?.close()
			c.close()
			await new Promise((r) => server.close(r))
			if (prev === undefined) delete process.env.DOCKER_HOST
			else process.env.DOCKER_HOST = prev
			await rm(root, {recursive: true, force: true})
		}
	})

	test('a joined empty LAN name is generated from the destination hostname', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-remote-dest-lan-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		const store = join(root, 'store')
		await mkdir(home, {recursive: true})
		await mkdir(dataDir, {recursive: true})
		await mkdir(join(store, 'plain'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
		await writeFile(join(store, 'plain/omarchy-app.yml'), 'manifestVersion: 1\nid: plain\nname: Plain\nversion: "1"\nweb:\n  service: web\n  port: 80\n')
		await writeFile(join(store, 'plain/docker-compose.yml'), plain)
		const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'})
		git(store, 'init', '-q', '-b', 'main')
		git(store, 'add', '.')
		git(store, 'commit', '-qm', 'store')
		const forwarded = []
		const remembered = []
		const apps = createApps({
			dataDir,
			home,
			allowFileStores: true,
			gatewayHost: '127.0.0.1',
			defaultStores: [{url: `file://${store}`}],
			run: async (cmd, args, opts = {}) => {
				if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, encoding: 'utf8', stdio: 'pipe'})
				if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
				throw new Error(`${cmd} not simulated`)
			},
			systemApps: null,
			healEveryMs: 0,
			appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'Kitchen', hostname: 'plain', online: true, server: false, container: false, guestOf: '', connectorCurrent: true} : null),
			forwardInstall: async (_target, payload) => {
				forwarded.push(payload)
				return true
			},
			rememberRemoteApp: async (_id, app) => {
				remembered.push(app)
			},
			remoteApps: async () => remembered.map((app) => ({...app, computerId: 'abc123abc123', state: 'running', remote: true})),
		})
		try {
			assert.equal(await apps.procedures['apps.install'].run({appId: 'plain', target: 'abc123abc123', lanIdentity: true}), true)
			assert.equal(forwarded[0].apps[0].lanName, 'plain-app')
		} finally {
			apps.close()
			await rm(root, {recursive: true, force: true})
		}
	})

	test('a joined LAN name is refused on this server when the destination already uses it', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-remote-taken-lan-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		const store = join(root, 'store')
		await mkdir(home, {recursive: true})
		await mkdir(dataDir, {recursive: true})
		await mkdir(join(store, 'plain'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
		await writeFile(join(store, 'plain/omarchy-app.yml'), 'manifestVersion: 1\nid: plain\nname: Plain\nversion: "1"\nweb:\n  service: web\n  port: 80\n')
		await writeFile(join(store, 'plain/docker-compose.yml'), plain)
		const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'})
		git(store, 'init', '-q', '-b', 'main')
		git(store, 'add', '.')
		git(store, 'commit', '-qm', 'store')
		const forwarded = []
		const apps = createApps({
			dataDir,
			home,
			allowFileStores: true,
			gatewayHost: '127.0.0.1',
			defaultStores: [{url: `file://${store}`}],
			run: async (cmd, args, opts = {}) => {
				if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, encoding: 'utf8', stdio: 'pipe'})
				if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
				throw new Error(`${cmd} not simulated`)
			},
			systemApps: null,
			healEveryMs: 0,
			appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'Kitchen', hostname: 'kitchen', online: true, server: false, container: false, guestOf: '', connectorCurrent: true} : null),
			forwardInstall: async (_target, payload) => {
				forwarded.push(payload)
				return true
			},
			remoteApps: async () => [{id: 'takenlan', name: 'Takenlan', computerId: 'abc123abc123', state: 'running', lanIdentity: true, lanName: 'ha', remote: true}],
		})
		try {
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'plain', target: 'abc123abc123', lanIdentity: true, lanName: 'ha'}), /already used/)
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'plain', target: 'abc123abc123', lanIdentity: true, lanName: 'kitchen'}), /cannot use this server’s name/)
			assert.equal(forwarded.length, 0)
		} finally {
			apps.close()
			await rm(root, {recursive: true, force: true})
		}
	})

	test('a joined LAN-name install is refused when the connector is stale', async () => {
		const root = await mkdtemp(join(os.tmpdir(), 'omarchy-remote-stale-lan-'))
		const home = join(root, 'home')
		const dataDir = join(root, 'data')
		const store = join(root, 'store')
		await mkdir(home, {recursive: true})
		await mkdir(dataDir, {recursive: true})
		await mkdir(join(store, 'plain'), {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
		await writeFile(join(store, 'plain/omarchy-app.yml'), 'manifestVersion: 1\nid: plain\nname: Plain\nversion: "1"\nweb:\n  service: web\n  port: 80\n')
		await writeFile(join(store, 'plain/docker-compose.yml'), plain)
		const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'})
		git(store, 'init', '-q', '-b', 'main')
		git(store, 'add', '.')
		git(store, 'commit', '-qm', 'store')
		const forwarded = []
		const apps = createApps({
			dataDir,
			home,
			allowFileStores: true,
			gatewayHost: '127.0.0.1',
			defaultStores: [{url: `file://${store}`}],
			run: async (cmd, args, opts = {}) => {
				if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, encoding: 'utf8', stdio: 'pipe'})
				if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
				throw new Error(`${cmd} not simulated`)
			},
			systemApps: null,
			healEveryMs: 0,
			appHost: async (id) => (id === 'abc123abc123' ? {id, name: 'Kitchen', hostname: 'kitchen', online: true, server: false, container: false, guestOf: '', connectorCurrent: false} : null),
			forwardInstall: async (_target, payload) => {
				forwarded.push(payload)
				return true
			},
		})
		try {
			await assert.rejects(apps.procedures['apps.install'].run({appId: 'plain', target: 'abc123abc123', lanIdentity: true, lanName: 'ha'}), /Update the connector on Kitchen/)
			assert.equal(forwarded.length, 0)
		} finally {
			apps.close()
			await rm(root, {recursive: true, force: true})
		}
	})
})

describe('remote install stays owner-only', {concurrency: false}, () => {
	let root, d, owner, member
	test('a member cannot install on another computer; a local install stays open', async () => {
		root = await mkdtemp(join(os.tmpdir(), 'omarchy-remote-owner-'))
		const home = join(root, 'home')
		const data = join(root, 'data')
		await mkdir(home, {recursive: true})
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
		state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
		await writeFile(join(data, 'accounts.json'), JSON.stringify(state))
		d = await startOmarchyd({
			port: 0,
			dataDir: data,
			home,
			updaterOptions: {autoCheck: false, installerCheck: true},
			appOptions: {defaultStores: [], allowFileStores: true, healEveryMs: 0},
		})
		const login = async (userId) => {
			const r = await fetch(`${d.url}/trpc/user.loginNative`, {
				method: 'POST',
				headers: {'content-type': 'application/json'},
				body: JSON.stringify({userId, password: 'correct horse', client: {id: 't'}}),
			})
			const body = await r.json()
			return {authorization: `Bearer ${body.result.data.accessToken}`}
		}
		owner = await login('owner')
		member = await login('member')
		const call = async (input, headers) => {
			const r = await fetch(`${d.url}/trpc/apps.install`, {
				method: 'POST',
				headers: {'content-type': 'application/json', ...headers},
				body: JSON.stringify(input),
			})
			return {status: r.status, body: await r.json()}
		}
		try {
			const memberRemote = await call({appId: 'plain', target: 'kitchen1'}, member)
			assert.equal(memberRemote.status, 403)
			assert.match(memberRemote.body.error.message, /Only the server’s owner can install an app on another computer/)
			const memberLocal = await call({appId: 'plain'}, member)
			assert.notEqual(memberLocal.status, 403)
			assert.equal(memberLocal.status, 404)
			const ownerRemote = await call({appId: 'plain', target: 'kitchen1'}, owner)
			assert.notEqual(ownerRemote.status, 403)
			assert.equal(ownerRemote.status, 404)
		} finally {
			await d.close()
			await rm(root, {recursive: true, force: true})
		}
	})
})
