import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {gitArgv} from './git-nosign.mjs'

const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'}).toString()

test('partly running app: stopped long-running services start again; one-off and fully stopped apps are left alone', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'app-partly-')))
	const prevDockerHost = process.env.DOCKER_HOST
	t.after(async () => {
		if (prevDockerHost === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prevDockerHost
		await rm(root, {recursive: true, force: true})
	})
	const data = join(root, 'data')
	const home = join(root, 'home')
	await mkdir(home, {recursive: true})
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`

	const store = join(root, 'store')
	await mkdir(join(store, 'photos'), {recursive: true})
	await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo Store\n')
	await writeFile(join(store, 'photos', 'omarchy-app.yml'), 'manifestVersion: 1\nid: photos\nname: Photos\nversion: "1.0"\nport: 31977\nweb:\n  service: web\n  port: 80\n')
	await writeFile(
		join(store, 'photos', 'docker-compose.yml'),
		['services:', '  web:', '    image: nginx', '    restart: always', '  redis:', '    image: valkey', '    restart: on-failure', '  db:', '    image: postgres', '    restart: unless-stopped', '  setup:', '    image: busybox', '    restart: "no"', ''].join('\n'),
	)
	git(store, 'init', '-q', '-b', 'main')
	git(store, 'add', '.')
	git(store, 'commit', '-qm', 'init')

	const P = 'omarchy-photos'
	const svc = new Map()
	const composeCalls = []
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString()
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			const i = args.findIndex((a) => ['up', 'stop', 'restart', 'pull', 'ps', 'down'].includes(a))
			const verb = args[i]
			if (verb !== 'ps' && verb !== 'pull') composeCalls.push(args.slice(i))
			if (verb === 'up') {
				const named = args.slice(i + 1).filter((a) => !a.startsWith('-'))
				for (const s of named.length ? named : ['web', 'redis', 'db', 'setup']) svc.set(s, s === 'setup' ? 'exited' : 'running')
			}
			if (verb === 'stop' || verb === 'down') for (const s of svc.keys()) svc.set(s, 'exited')
			if (verb === 'ps') return JSON.stringify([...svc].map(([Service, State]) => ({Service, State})))
			return ''
		}
		if (cmd === 'podman') {
			if (args[0] === 'info') return '{}'
			if (args[0] === 'ps') return JSON.stringify([...svc].map(([s, State]) => ({Labels: {'com.docker.compose.project': P, 'com.docker.compose.service': s}, State})))
			return ''
		}
		return ''
	}

	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const d = await startOmarchyd({port: 0, dataDir: data, home, webPort: 7798, updaterOptions: {autoCheck: false}, appOptions: {run, allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, healEveryMs: 0}})
	t.after(() => d.close())
	const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
	const auth = {authorization: `Bearer ${login.result.data.accessToken}`, 'content-type': 'application/json'}
	const rpc = (path, input) => fetch(`${d.url}/trpc/${path}`, {method: 'POST', headers: auth, body: JSON.stringify(input ?? null)}).then((r) => r.json())
	await rpc('appStore.addRepository', {url: `file://${store}`})
	await rpc('apps.install', {appId: 'photos'})
	const listed = async () => (await (await fetch(`${d.url}/trpc/apps.list`, {headers: auth})).json()).result.data.find((a) => a.id === 'photos')
	for (let i = 0; i < 150 && (await listed())?.state !== 'running'; i++) await new Promise((r) => setTimeout(r, 40))
	assert.equal(svc.get('web'), 'running', 'installed and running')

	composeCalls.length = 0
	assert.deepEqual(await d.apps.healPartial(), [])
	assert.equal(composeCalls.length, 0)

	svc.set('redis', 'exited')
	svc.set('db', 'exited')
	assert.deepEqual(await d.apps.healPartial(), [{appId: 'photos', services: ['redis', 'db']}])
	assert.deepEqual(composeCalls, [['up', '-d', '--no-recreate', 'redis', 'db']], 'only what is missing, nothing recreated')
	assert.equal(svc.get('redis'), 'running')
	assert.equal(svc.get('setup'), 'exited', 'one-off setup is not run again')

	composeCalls.length = 0
	svc.set('redis', 'exited')
	assert.deepEqual(await d.apps.healPartial(), [])
	assert.equal(composeCalls.length, 0)

	for (const s of svc.keys()) svc.set(s, 'exited')
	assert.deepEqual(await d.apps.healPartial(), [])
	assert.equal(composeCalls.length, 0)
})
