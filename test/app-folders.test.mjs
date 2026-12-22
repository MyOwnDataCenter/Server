import assert from 'node:assert/strict'
import {gitArgv} from './git-nosign.mjs'
import {execFileSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {appPermissions, checkPlacedFolder, folderAllowed, folderChoices, folderNeedsCreate, missingVars, pathUsable} from '../omarchyd/apps.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

test('a folder this user cannot open looks the same as a missing one', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'path-usable-'))
	const shut = join(root, 'shut')
	const home = '/home/chris'
	try {
		const open = join(root, 'open')
		const file = join(root, 'file')
		const refused = join(root, 'refused')
		await mkdir(open)
		await mkdir(shut)
		await writeFile(file, 'x')
		await chmod(shut, 0)
		await symlink(shut, join(root, 'link'))
		await symlink(open, join(root, 'alias'))
		await symlink('/etc', refused)
		assert.equal(await pathUsable(open, home), true)
		assert.equal(await pathUsable(join(root, 'alias'), home), true)
		assert.equal(await pathUsable(shut, home), false)
		assert.equal(await pathUsable(join(root, 'link'), home), false)
		assert.equal(await pathUsable(refused, home), false)
		assert.equal(await pathUsable(join(root, 'missing'), home), false)
		assert.equal(await pathUsable(file, home), false)
	} finally {
		await chmod(shut, 0o755).catch(() => {})
		await rm(root, {recursive: true, force: true})
	}
})

test('a folder on another disk is allowed only when that directory exists', () => {
	const home = '/home/chris'
	const dirs = new Set(['/mnt/media/movies', '/mnt/media'])
	const isDirectory = (p) => dirs.has(p)
	assert.equal(folderAllowed('/mnt/media/movies', home, isDirectory), true)
	assert.equal(folderAllowed('/mnt/media/missing', home, isDirectory), false)
	assert.equal(folderAllowed('/etc/movies', home, isDirectory), false)
	assert.equal(folderAllowed('/var/lib/media', home, isDirectory), false)
	assert.equal(folderAllowed('/home/eve/media', home, isDirectory), false)
	assert.equal(folderAllowed('/home/chris/.ssh', home, isDirectory), false)
	assert.equal(folderAllowed('/home/chris/Videos', home, isDirectory), true)
	assert.equal(folderNeedsCreate('/mnt/media/movies', home), false)
	assert.equal(folderNeedsCreate('/home/chris/Videos', home), true)
})

test('a link into a refused place is refused, and a missing folder on another disk is not created', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'placed-folder-'))
	try {
		const home = join(root, 'home')
		const movies = join(root, 'mnt', 'movies')
		const linked = join(root, 'mnt', 'bad')
		const missing = join(root, 'mnt', 'missing')
		await mkdir(home, {recursive: true})
		await mkdir(movies, {recursive: true})
		await symlink('/etc', linked)
		await symlink(movies, join(root, 'mnt', 'alias'))
		const bad = await checkPlacedFolder(linked, home)
		assert.equal(bad.ok, false)
		assert.equal(bad.create, false)
		const through = await checkPlacedFolder(join(linked, 'not-there'), home)
		assert.equal(through.ok, false)
		assert.equal(through.create, false)
		const alias = await checkPlacedFolder(join(root, 'mnt', 'alias'), home)
		assert.equal(alias.ok, true)
		assert.equal(alias.create, false)
		const gone = await checkPlacedFolder(missing, home)
		assert.equal(gone.ok, false)
		assert.equal(gone.create, false)
		await assert.rejects(stat(missing))
		const ready = await checkPlacedFolder(movies, home)
		assert.deepEqual(ready, {ok: true, create: false, path: movies})
		const videos = join(home, 'Videos')
		const made = await checkPlacedFolder(videos, home)
		assert.deepEqual(made, {ok: true, create: true, path: videos})
		await assert.rejects(stat(videos))
		const hidden = await checkPlacedFolder(join(home, '.ssh'), home)
		assert.equal(hidden.ok, false)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a home link onto another disk is that disk, and a missing folder there is not created', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'placed-link-'))
	try {
		const home = join(root, 'home')
		const movies = join(root, 'mnt', 'movies')
		const disk = join(root, 'mnt', 'disk')
		await mkdir(home, {recursive: true})
		await mkdir(movies, {recursive: true})
		await mkdir(disk, {recursive: true})
		const out = join(home, 'out')
		await symlink(movies, out)
		await mkdir(join(home, 'Videos'), {recursive: true})
		await symlink(disk, join(home, 'Videos', 'link'))
		const seen = await checkPlacedFolder(out, home)
		assert.equal(seen.ok, true)
		assert.equal(seen.create, false)
		assert.equal(seen.path, movies)
		const child = join(home, 'Videos', 'link', 'new')
		const made = await checkPlacedFolder(child, home)
		assert.equal(made.ok, false)
		assert.equal(made.create, false)
		await assert.rejects(stat(join(disk, 'new')))
		const text = `services:\n  web:\n    image: x\n    volumes:\n      - ${out}:/videos\n`
		const perms = appPermissions(text, {home, cwd: join(root, 'app'), allowed: [join(root, 'app'), out], expand: (v) => v})
		const host = perms.find((p) => p.id === 'host-files')
		assert.ok(host, 'a home link onto another disk asks to read that disk')
		assert.ok(host.what.includes(movies))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('folder declarations: only sensible ids and names; FOLDER_ variables count as provided', () => {
	assert.deepEqual(folderChoices([{id: 'projects', label: 'Your projects', suggest: 'Projects'}, {id: '../x'}, {id: 'Bad'}, {id: 'ok', suggest: '../etc'}]), [
		{id: 'projects', label: 'Your projects', detail: '', suggest: 'Projects'},
		{id: 'ok', label: 'ok', detail: '', suggest: null},
	])
	assert.deepEqual(missingVars('x: ${FOLDER_PROJECTS}\ny: ${NOPE}'), ['NOPE'])
	const home = '/home/chris'
	assert.ok(folderAllowed('/home/chris/Projects', home))
	assert.ok(folderAllowed('/home/chris/Code/work', home))
	for (const bad of ['/home/chris', '/home/chris/.ssh', '/home/chris/a/.git', '/home/chris/../eve', '/etc', 'Projects', '/home/other/x', '/home/chris/a/../../x']) assert.ok(!folderAllowed(bad, home), bad)
})

describe('placing an app’s folders', () => {
	let root, home, data, d, auth, appPort, calls, upstream, store
	const git = (args, cwd) => execFileSync('git', gitArgv(args), {cwd, stdio: 'pipe'}).toString()
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return git(args, opts.cwd)
		if (cmd === 'docker-compose') {
			calls.push({args, env: opts.env})
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args[4] === 'ps') return JSON.stringify([{Service: 'web', State: 'running'}])
			return ''
		}
		if (cmd === 'podman') {
			if (args[1] === 'rm') execFileSync('rm', args.slice(2))
			return ''
		}
		if (cmd === 'setfacl') return ''
		throw new Error(`${cmd} not simulated`)
	}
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
			const v = await fn().catch(() => null)
			if (v) return v
			if (Date.now() > end) throw new Error('timed out')
			await new Promise((r) => setTimeout(r, 40))
		}
	}
	const lastEnv = () => calls.filter((c) => c.env).at(-1).env
	const installed = () => until(async () => (await q('apps.list')).find((a) => a.id === 'devbox' && a.state === 'running'))
	const uninstall = async () => {
		await call('apps.uninstall', {appId: 'devbox'})
		await until(async () => !(await q('apps.list')).some((a) => a.id === 'devbox'))
	}

	before(async () => {
		root = await mkdtemp(join(os.tmpdir(), 'omarchyd-folders-'))
		home = join(root, 'home')
		data = join(root, 'data')
		calls = []
		await mkdir(home, {recursive: true})
		const sock = join(root, 'podman.sock')
		await writeFile(sock, '')
		process.env.DOCKER_HOST = `unix://${sock}`
		appPort = 30000 + Math.floor(Math.random() * 2700)
		store = join(root, 'store')
		await mkdir(join(store, 'devbox'), {recursive: true})
		await writeFile(join(store, 'devbox/omarchy-app.yml'), `manifestVersion: 1\nid: devbox\nname: Devbox\nversion: "1"\nport: ${appPort}\nweb:\n  service: web\n  port: 8787\nfolders:\n  - id: projects\n    label: Your projects\n    detail: Where it keeps your projects.\n    suggest: Projects\n`)
		await writeFile(join(store, 'devbox/docker-compose.yml'), 'services:\n  web:\n    image: example/devbox:1\n    environment:\n      GATEWAY_KEY: ${APP_GATEWAY_KEY}\n    volumes:\n      - ${APP_DATA_DIR:-.}/data/home:/data/home\n      - ${FOLDER_PROJECTS:-./data/projects}:/data/home/Projects\n    ports:\n      - "8787:8787"\n')
		git(['init', '-q', '-b', 'main'], store)
		git(['add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store)
		const accounts = await openAccounts(data)
		await accounts.createOwner({name: 'Chris', password: 'correct horse'})
		d = await startOmarchyd({port: 0, dataDir: data, home, webPort: 7798, appOptions: {run, allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, firewall: {open: async () => {}, close: async () => {}}}})
		const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
		auth = {authorization: `Bearer ${login.result.data.accessToken}`}
		await call('appStore.addRepository', {url: `file://${store}`})
	})
	after(async () => {
		await d?.close()
		upstream?.close()
		await rm(root, {recursive: true, force: true})
	})

	test('the store and the install review show the choice, suggested under your home', async () => {
		const listing = (await q('appStore.registry'))[0].apps[0]
		assert.deepEqual(listing.folders, [{id: 'projects', label: 'Your projects', detail: 'Where it keeps your projects.', suggest: 'Projects'}])
		assert.equal(listing.caution, undefined, 'FOLDER_PROJECTS isn’t an unknown setting')
		assert.equal(listing.permissions, undefined, 'permissions are computed at install review, not at index')
		const review = await q('apps.installReview', {appId: 'devbox'})
		assert.equal(review.home, home)
		assert.deepEqual(review.permissions, [], 'kept inside the app, it asks for nothing extra')
		assert.deepEqual(review.folders, [{id: 'projects', label: 'Your projects', detail: 'Where it keeps your projects.', suggest: join(home, 'Projects'), appId: 'devbox', appName: 'Devbox'}])
		assert.deepEqual(review.folderChecks, [])
	})

	test('a typed folder is openable only when this user can enter it', async () => {
		const movies = join(root, 'mnt', 'movies')
		const locked = join(root, 'mnt', 'locked')
		const missing = join(root, 'mnt', 'missing')
		await mkdir(movies, {recursive: true})
		await mkdir(locked, {recursive: true})
		await chmod(locked, 0)
		try {
			const yes = await q('apps.installReview', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: movies}]})
			assert.deepEqual(yes.folderChecks, [{appId: 'devbox', id: 'projects', path: movies, ok: true}])
			const gone = await q('apps.installReview', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: missing}]})
			assert.deepEqual(gone.folderChecks, [{appId: 'devbox', id: 'projects', path: missing, ok: false}])
			const hidden = await q('apps.installReview', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: locked}]})
			assert.deepEqual(hidden.folderChecks, [{appId: 'devbox', id: 'projects', path: locked, ok: false}])
			assert.equal(JSON.stringify(hidden).includes('EACCES'), false)
			const away = await q('apps.installReview', {appId: 'devbox', target: 'otherbox', folders: [{appId: 'devbox', id: 'projects', path: movies}]})
			assert.equal(away.folderChecks, undefined)
			const alias = join(root, 'mnt', 'alias')
			const bad = join(root, 'mnt', 'bad')
			await symlink(movies, alias)
			await symlink('/etc', bad)
			const linked = await q('apps.installReview', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: alias}]})
			assert.deepEqual(linked.folderChecks, [{appId: 'devbox', id: 'projects', path: alias, ok: true}])
			const refused = await q('apps.installReview', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: bad}]})
			assert.deepEqual(refused.folderChecks, [{appId: 'devbox', id: 'projects', path: bad, ok: false}])
			const json = JSON.stringify(refused.folderChecks)
			assert.equal(json.includes('EACCES'), false)
			assert.equal(json.includes('/etc'), false)
		} finally {
			await chmod(locked, 0o755)
		}
	})

	test('by default the folder stays inside the app', async () => {
		await call('apps.install', {appId: 'devbox'})
		await installed()
		assert.match(lastEnv().FOLDER_PROJECTS, /\/devbox\/folders\/projects$/)
		await uninstall()
	})

	test('climbing out of a folder you placed cannot bind a hidden folder', async () => {
		const store2 = join(root, 'climb-store')
		await mkdir(join(store2, 'climber'), {recursive: true})
		await writeFile(join(store2, 'climber/omarchy-app.yml'), `manifestVersion: 1\nid: climber\nname: Climber\nversion: "1"\nport: ${appPort + 1}\nweb:\n  service: web\n  port: 8787\nfolders:\n  - id: projects\n    label: Your projects\n    suggest: Projects\n`)
		await writeFile(join(store2, 'climber/docker-compose.yml'), 'services:\n  web:\n    image: x\n    volumes:\n      - ${FOLDER_PROJECTS}/../.ssh:/keys\n')
		git(['init', '-q', '-b', 'main'], store2)
		git(['add', '.'], store2)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'store'], store2)
		await call('appStore.addRepository', {url: `file://${store2}`})
		const mine = join(home, 'Projects')
		const review = await q('apps.installReview', {appId: 'climber'})
		assert.ok(review.permissions.some((p) => p.id === 'refused'), 'review uses the suggested folder, not the in-app default')
		await assert.rejects(call('apps.install', {appId: 'climber', folders: [{appId: 'climber', id: 'projects', path: mine}]}), /never gives an app/)
		assert.equal((await q('apps.list')).find((a) => a.id === 'climber'), undefined)
		await call('appStore.removeRepository', {url: `file://${store2}`})
	})

	test('folders Omarchy Server won’t give an app are refused, and nothing installs', async () => {
		await mkdir(join(home, 'Links'), {recursive: true})
		await symlink('/etc', join(home, 'Links', 'etc'))
		for (const path of [home, join(home, '.ssh'), '/etc', join(home, '..', 'x'), join(home, 'Links', 'etc', 'cron.d'), 'Projects']) {
			await assert.rejects(call('apps.install', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path}]}), /can’t use|leads outside|isn’t a folder/, path)
		}
		assert.equal((await q('apps.list')).find((a) => a.id === 'devbox'), undefined)
	})

	test('a folder of yours: made if needed, used by the app, kept across a restart, and left alone on uninstall', async () => {
		const mine = join(home, 'Code', 'Projects')
		await call('apps.install', {appId: 'devbox', folders: [{appId: 'devbox', id: 'projects', path: mine}]})
		const app = await installed()
		assert.ok((await stat(mine)).isDirectory())
		assert.equal(lastEnv().FOLDER_PROJECTS, mine)
		await call('apps.restart', {appId: 'devbox'})
		assert.equal(lastEnv().FOLDER_PROJECTS, mine)
		await writeFile(join(mine, 'keep.txt'), 'mine')

		let seen = null
		upstream = http.createServer((req, res) => ((seen = req.headers['x-omarchy-gateway']), res.end('ok')))
		await new Promise((r) => upstream.listen(app.internalPort, '127.0.0.1', r))
		const {ticket} = await call('apps.accessTicket', {appId: 'devbox'})
		const enter = await fetch(`http://127.0.0.1:${appPort}/__omarchy/enter?t=${ticket}`, {redirect: 'manual'})
		const cookie = enter.headers.get('set-cookie').split(';')[0]
		await fetch(`http://127.0.0.1:${appPort}/`, {headers: {cookie, 'x-omarchy-gateway': 'typed-by-someone'}})
		assert.equal(seen, lastEnv().APP_GATEWAY_KEY)
		assert.match(seen, /^[0-9a-f]{64}$/)
		assert.equal((await fetch(`http://127.0.0.1:${appPort}/`, {redirect: 'manual', headers: {'x-omarchy-gateway': seen}})).status, 302)
		upstream.close()

		await uninstall()
		assert.ok((await stat(join(mine, 'keep.txt'))).isFile(), 'your folder and its files stay')
	})

	test('“Check for new apps” picks up a listing added to a store just now', async () => {
		await mkdir(join(store, 'newbie'), {recursive: true})
		await writeFile(join(store, 'newbie/omarchy-app.yml'), 'manifestVersion: 1\nid: newbie\nname: Newbie\nport: 31999\n')
		await writeFile(join(store, 'newbie/docker-compose.yml'), 'services:\n  web:\n    image: x\n')
		git(['add', '.'], store)
		git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'newbie'], store)
		const ids = async () => (await q('appStore.registry'))[0].apps.map((a) => a.id)
		assert.ok(!(await ids()).includes('newbie'), 'the hourly check hasn’t run yet')
		assert.equal(await call('appStore.refresh'), 2)
		assert.deepEqual((await ids()).sort(), ['devbox', 'newbie'])
	})
})
