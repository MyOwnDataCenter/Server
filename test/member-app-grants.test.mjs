// A member may install an ordinary app. Grants that reach the host stay with the owner.
// Refused mounts stay refused for both.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {gitArgv} from './git-nosign.mjs'

const OWNER_GRANTS = ['privileged', 'devices', 'containers', 'host-network', 'host-files', 'system']

test('a member cannot grant host-reaching access; the owner still can', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-grants-'))
	const home = join(root, 'home')
	const data = join(root, 'data')
	const running = new Set()
	const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			const project = args[1]
			const verb = args[4]
			if (verb === 'up') running.add(project)
			if (verb === 'stop' || verb === 'down') running.delete(project)
			if (verb === 'ps') return JSON.stringify([{Service: 'web', State: running.has(project) ? 'running' : 'exited'}])
			return ''
		}
		if (cmd === 'podman') {
			if (args[0] === 'ps') return JSON.stringify([...running].map((id) => ({Names: [`${id}_web_1`], State: 'running', Labels: {'com.docker.compose.project': id}})))
			if (args[0] === 'network' && args[1] === 'exists') throw new Error('no such network')
			return ''
		}
		if (cmd === 'setfacl') return ''
		throw new Error(`${cmd} ${args.join(' ')} not simulated`)
	}
	let d
	try {
		await mkdir(home, {recursive: true})
		const sock = join(root, 'podman.sock')
		await writeFile(sock, '')
		process.env.DOCKER_HOST = `unix://${sock}`
		const appPort = 32000 + Math.floor(Math.random() * 2000)
		const store = join(root, 'store')
		const listing = async (id, port, compose) => {
			await mkdir(join(store, id), {recursive: true})
			await writeFile(join(store, id, 'omarchy-app.yml'), `manifestVersion: 1\nid: ${id}\nname: ${id}\nversion: "1"\nport: ${port}\nweb:\n  service: web\n  port: 9000\n`)
			await writeFile(join(store, id, 'docker-compose.yml'), compose)
		}
		await mkdir(store, {recursive: true})
		await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo Store\n')
		await listing('box', appPort, 'services:\n  web:\n    image: example/box:1\n    privileged: true\n')
		await listing('plain', appPort + 1, 'services:\n  web:\n    image: example/plain:1\n')
		await listing('thief', appPort + 2, 'services:\n  web:\n    image: example/thief:1\n    volumes:\n      - /etc:/host-etc\n')
		await listing('nested', appPort + 3, 'include:\n  - extra.yml\nservices:\n  web:\n    image: example/nested:1\n')
		await writeFile(join(store, 'nested', 'extra.yml'), 'services:\n  extra:\n    image: example/extra:1\n    privileged: true\n')
		await listing('ghost', appPort + 4, 'include:\n  - missing.yml\nservices:\n  web:\n    image: example/ghost:1\n')
		await listing('old', appPort + 5, 'services:\n  web:\n    image: example/old:1\n')
		execFileSync('git', gitArgv(['init', '-q', '-b', 'main']), {cwd: store, stdio: 'pipe'})
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.']), {cwd: store, stdio: 'pipe'})
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store']), {cwd: store, stdio: 'pipe'})
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
		state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
		state.users.push({...state.users[0], userId: 'guest', name: 'Sam', role: 'guest'})
		await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
		d = await startOmarchyd({
			port: 0,
			dataDir: data,
			home,
			webPort: 7796,
			updaterOptions: {autoCheck: false},
			appOptions: {run, allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, healEveryMs: 0},
		})
		const login = async (userId) => {
			const r = await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId, password: 'correct horse', client: {id: 't'}})})
			const body = await r.json()
			if (!body.result?.data?.accessToken) throw new Error(body.error?.message || 'login failed')
			return {authorization: `Bearer ${body.result.data.accessToken}`}
		}
		const owner = await login('owner')
		const member = await login('member')
		const guest = await login('guest')
		const rpc = async (path, input, headers, kind = 'mutation') => {
			const url = new URL(`${d.url}/trpc/${path}`)
			const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...headers}}
			if (kind === 'mutation') Object.assign(init.headers, {'content-type': 'application/json'}), (init.body = JSON.stringify(input ?? null))
			else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
			const r = await fetch(url, init)
			return {status: r.status, body: await r.json()}
		}
		const until = async (fn, ms = 8000) => {
			const end = Date.now() + ms
			for (;;) {
				const v = await fn()
				if (v) return v
				if (Date.now() > end) throw new Error('timed out')
				await new Promise((r) => setTimeout(r, 40))
			}
		}
		await rpc('appStore.addRepository', {url: `file://${store}`}, owner)
		for (const id of OWNER_GRANTS) {
			for (const who of [member, guest]) {
				const refused = await rpc('apps.install', {appId: 'box', grant: [id]}, who)
				assert.equal(refused.status, 403, id)
				assert.match(refused.body.error.message, /Only the server’s owner can grant that access/, id)
			}
		}
		const network = await rpc('apps.install', {appId: 'box', grant: ['network']}, member)
		assert.notEqual(network.status, 403, 'an ordinary grant is not owner-only')
		assert.match(network.body.error.message, /needs your permission/)
		for (const who of [member, owner]) {
			const mounts = await rpc('apps.install', {appId: 'thief', grant: ['privileged', 'host-files', 'refused']}, who)
			assert.equal(mounts.status, 403)
			assert.match(mounts.body.error.message, /never gives an app/)
		}
		const installed = await rpc('apps.install', {appId: 'box', grant: ['privileged']}, owner)
		assert.equal(installed.status, 200, installed.body.error?.message)
		assert.equal(installed.body.result.data, true)
		const box = await until(async () => {
			const row = (await rpc('apps.list', undefined, owner, 'query')).body.result.data.find((a) => a.id === 'box')
			if (row?.error || row?.state === 'running') return row
			return null
		})
		assert.equal(box.state, 'running', box.error)
		const plain = await rpc('apps.install', {appId: 'plain'}, member)
		assert.equal(plain.status, 200, plain.body.error?.message)
		const notes = await until(async () => {
			const row = (await rpc('apps.list', undefined, member, 'query')).body.result.data.find((a) => a.id === 'plain')
			if (row?.error || row?.state === 'running') return row
			return null
		})
		assert.equal(notes.state, 'running', notes.error)
		await writeFile(join(store, 'plain', 'omarchy-app.yml'), `manifestVersion: 1\nid: plain\nname: plain\nversion: "2"\nport: ${appPort + 1}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'plain', 'docker-compose.yml'), 'services:\n  web:\n    image: example/plain:1\n    privileged: true\n')
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.']), {cwd: store, stdio: 'pipe'})
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'privileged']), {cwd: store, stdio: 'pipe'})
		const refreshed = await rpc('appStore.refresh', {}, owner)
		assert.equal(refreshed.status, 200, refreshed.body.error?.message)
		const memberUpdate = await rpc('apps.update', {appId: 'plain', grant: ['privileged']}, member)
		assert.equal(memberUpdate.status, 403)
		assert.match(memberUpdate.body.error.message, /Only the server’s owner can grant that access/)
		const ownerUpdate = await rpc('apps.update', {appId: 'plain', grant: ['privileged']}, owner)
		assert.equal(ownerUpdate.status, 200, ownerUpdate.body.error?.message)
		const hiddenGrant = await rpc('apps.install', {appId: 'nested'}, member)
		assert.notEqual(hiddenGrant.status, 200, hiddenGrant.body.error?.message)
		assert.match(hiddenGrant.body.error.message, /permission/)
		const nestedOwner = await rpc('apps.install', {appId: 'nested', grant: ['privileged']}, owner)
		assert.equal(nestedOwner.status, 200, nestedOwner.body.error?.message)
		const nestedRow = await until(async () => {
			const row = (await rpc('apps.list', undefined, owner, 'query')).body.result.data.find((a) => a.id === 'nested')
			if (row?.error || row?.state === 'running') return row
			return null
		})
		assert.equal(nestedRow.state, 'running', nestedRow.error)
		assert.match(await readFile(join(data, 'apps/installed/nested/compose.omarchy.yml'), 'utf8'), /extra\.yml/)
		assert.match(await readFile(join(data, 'apps/installed/nested/extra.yml'), 'utf8'), /privileged/)
		const ghost = await rpc('apps.install', {appId: 'ghost', grant: ['privileged', 'host-files', 'system', 'containers', 'devices', 'host-network']}, owner)
		assert.equal(ghost.status, 403)
		assert.match(ghost.body.error.message, /include: missing\.yml/)
		const oldInstall = await rpc('apps.install', {appId: 'old'}, member)
		assert.equal(oldInstall.status, 200, oldInstall.body.error?.message)
		await until(async () => {
			const row = (await rpc('apps.list', undefined, member, 'query')).body.result.data.find((a) => a.id === 'old')
			if (row?.error || row?.state === 'running') return row
			return null
		})
		await d.close()
		d = null
		const appsPath = join(data, 'apps/apps.json')
		const saved = JSON.parse(await readFile(appsPath, 'utf8'))
		const oldRow = saved.apps.find((a) => a.id === 'old')
		assert.ok(oldRow)
		delete oldRow.permissions
		await writeFile(appsPath, JSON.stringify(saved))
		await writeFile(join(store, 'old', 'omarchy-app.yml'), `manifestVersion: 1\nid: old\nname: old\nversion: "2"\nport: ${appPort + 5}\nweb:\n  service: web\n  port: 9000\n`)
		await writeFile(join(store, 'old', 'docker-compose.yml'), 'services:\n  web:\n    image: example/old:1\n    privileged: true\n')
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.']), {cwd: store, stdio: 'pipe'})
		execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old privileged']), {cwd: store, stdio: 'pipe'})
		d = await startOmarchyd({
			port: 0,
			dataDir: data,
			home,
			webPort: 7797,
			updaterOptions: {autoCheck: false},
			appOptions: {run, allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, healEveryMs: 0},
		})
		const owner2 = await login('owner')
		const member2 = await login('member')
		const refreshedOld = await rpc('appStore.refresh', {}, owner2)
		assert.equal(refreshedOld.status, 200, refreshedOld.body.error?.message)
		const legacyMember = await rpc('apps.update', {appId: 'old', grant: ['privileged']}, member2)
		assert.equal(legacyMember.status, 403)
		assert.match(legacyMember.body.error.message, /Only the server’s owner can grant that access/)
		const legacyOwner = await rpc('apps.update', {appId: 'old', grant: ['privileged']}, owner2)
		assert.equal(legacyOwner.status, 200, legacyOwner.body.error?.message)
	} finally {
		await d?.close()
		await rm(root, {recursive: true, force: true})
	}
})
