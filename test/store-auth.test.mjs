import assert from 'node:assert/strict'
import {gitArgv} from './git-nosign.mjs'
import {execFile, execFileSync, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {promisify} from 'node:util'

import {createApps} from '../omarchyd/apps.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {parseStoreAuth, redactStoreSecrets, storeGitEnv} from '../omarchyd/store-git-auth.mjs'

const execFileP = promisify(execFile)
const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'}).toString()

async function seedStore(work) {
	await mkdir(join(work, 'one'), {recursive: true})
	await writeFile(join(work, 'omarchy-app-store.yml'), 'id: private\nname: Private Store\n')
	await writeFile(join(work, 'one', 'omarchy-app.yml'), 'manifestVersion: 1\nid: one\nname: One\ntagline: t\ncategory: files\nport: 9100\nweb:\n  service: web\n  port: 80\n')
	await writeFile(join(work, 'one', 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n')
}

async function makeBareStore(root) {
	const origin = join(root, 'store.git')
	const work = join(root, 'work')
	git(root, 'init', '-q', '--bare', '-b', 'main', origin)
	git(root, 'clone', '-q', origin, work)
	await seedStore(work)
	git(work, 'add', '-A')
	git(work, 'commit', '-qm', 'store')
	git(work, 'push', '-q', 'origin', 'HEAD:main')
	return {origin, work}
}

async function tlsPair(root) {
	const key = join(root, 'key.pem')
	const cert = join(root, 'cert.pem')
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1'], {stdio: 'pipe'})
	return {key: await readFile(key), cert: await readFile(cert)}
}

function authorized(req, {username, token, usernameRequired}) {
	const hdr = String(req.headers.authorization ?? '')
	if (!hdr.startsWith('Basic ')) return false
	const decoded = Buffer.from(hdr.slice(6), 'base64').toString('utf8')
	const cut = decoded.indexOf(':')
	if (cut < 0) return false
	const gotUser = decoded.slice(0, cut)
	const gotToken = decoded.slice(cut + 1)
	if (gotToken !== token) return false
	if (usernameRequired) return gotUser === username
	return gotUser.length > 0
}

async function startGitHttps(root, auth) {
	const tls = await tlsPair(root)
	const seen = []
	const server = https.createServer(tls, (req, res) => {
		seen.push({url: req.url, authorization: req.headers.authorization ?? ''})
		if (!authorized(req, auth)) {
			res.writeHead(401, {'WWW-Authenticate': 'Basic realm="git"'})
			res.end('auth required')
			return
		}
		const url = new URL(req.url ?? '/', 'https://127.0.0.1')
		const child = spawn('git', ['http-backend'], {
			env: {
				...process.env,
				GIT_PROJECT_ROOT: root,
				GIT_HTTP_EXPORT_ALL: '1',
				PATH_INFO: url.pathname,
				QUERY_STRING: url.search.startsWith('?') ? url.search.slice(1) : '',
				REQUEST_METHOD: req.method,
				CONTENT_TYPE: req.headers['content-type'] || '',
			},
		})
		req.pipe(child.stdin)
		let buf = Buffer.alloc(0)
		let headersDone = false
		child.stdout.on('data', (chunk) => {
			if (headersDone) {
				res.write(chunk)
				return
			}
			buf = Buffer.concat([buf, chunk])
			let sep = buf.indexOf('\r\n\r\n')
			let sepLen = 4
			if (sep < 0) {
				sep = buf.indexOf('\n\n')
				sepLen = 2
			}
			if (sep < 0) return
			headersDone = true
			const headers = {}
			let status = 200
			for (const line of buf.subarray(0, sep).toString('utf8').split(/\r?\n/)) {
				const c = line.indexOf(':')
				if (c < 0) continue
				const k = line.slice(0, c)
				const v = line.slice(c + 1).trim()
				if (k.toLowerCase() === 'status') status = parseInt(v, 10) || 200
				else headers[k] = v
			}
			res.writeHead(status, headers)
			const rest = buf.subarray(sep + sepLen)
			if (rest.length) res.write(rest)
		})
		child.stdout.on('end', () => res.end())
		child.on('error', () => {
			if (!res.headersSent) res.writeHead(500)
			res.end()
		})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const port = server.address().port
	return {
		url: `https://127.0.0.1:${port}/store.git`,
		seen,
		close: () => new Promise((resolve) => server.close(resolve)),
	}
}

function gitRun(extraEnv = {}) {
	return async (cmd, args, opts = {}) => {
		if (cmd !== 'git') return ''
		const {stdout} = await execFileP('git', args, {
			cwd: opts.cwd,
			timeout: opts.timeout,
			maxBuffer: 8 * 1024 * 1024,
			env: {...process.env, ...opts.env, GIT_SSL_NO_VERIFY: 'true', ...extraEnv},
		})
		return stdout.toString()
	}
}

function storeDirFor(dataDir, url) {
	return join(dataDir, 'apps', 'stores', createHash('sha256').update(url).digest('hex').slice(0, 16))
}

function assertNoSecret(text, secret) {
	assert.equal(String(text).includes(secret), false, `secret leaked in: ${String(text).slice(0, 200)}`)
}

test('parseStoreAuth accepts a token, an optional username, and rejects a username without a token', () => {
	assert.equal(parseStoreAuth({}), null)
	assert.deepEqual(parseStoreAuth({token: '  abc  '}), {token: 'abc'})
	assert.deepEqual(parseStoreAuth({token: 'abc', username: ' gitlab+deploy-token-1 '}), {token: 'abc', username: 'gitlab+deploy-token-1'})
	assert.throws(() => parseStoreAuth({username: 'gitlab+deploy-token-1'}), (e) => e instanceof RpcError && e.code === 'BAD_REQUEST')
	assert.throws(() => parseStoreAuth({token: 'bad\ntoken'}), (e) => e instanceof RpcError && e.code === 'BAD_REQUEST')
})

test('storeGitEnv keeps the token out of git argv and redacts it from text', async () => {
	const env = storeGitEnv({token: 'super-secret-token', username: 'git'}, '/tmp/askpass')
	assert.equal(env.MODC_STORE_GIT_TOKEN, 'super-secret-token')
	assert.equal(env.GIT_ASKPASS, '/tmp/askpass')
	assert.equal(env.GIT_TERMINAL_PROMPT, '0')
	assert.equal(env.LC_ALL, 'C')
	assert.equal(env.LANG, 'C')
	assert.equal(JSON.stringify(env).includes('http.extraHeader'), false)
	assert.equal(redactStoreSecrets('failed super-secret-token here', {token: 'super-secret-token'}), 'failed [token] here')
})

test('a public file store still adds, refreshes, and removes without a token', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'store-auth-public-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const origin = join(root, 'origin')
	await mkdir(origin, {recursive: true})
	await seedStore(origin)
	git(origin, 'init', '-q', '-b', 'main')
	git(origin, 'add', '-A')
	git(origin, 'commit', '-qm', 'store')
	const url = `file://${origin}`
	const run = async (cmd, args, opts = {}) => (cmd === 'git' ? execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString() : '')
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, defaultStores: [], systemApps: null, run})
	t.after(() => apps.close())
	assert.equal(await apps.procedures['appStore.addRepository'].run({url}), true)
	assert.deepEqual(await apps.procedures['appStore.repositories'].run(), [{url, meta: {id: 'private', name: 'Private Store'}}])
	assert.equal(await apps.procedures['appStore.refresh'].run(), 1)
	assert.equal(await apps.procedures['appStore.removeRepository'].run({url}), true)
	assert.deepEqual(await apps.procedures['appStore.repositories'].run(), [])
})

test('embedded credentials in the store URL are still refused', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'store-auth-url-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), defaultStores: [], systemApps: null, run: async () => ''})
	t.after(() => apps.close())
	await assert.rejects(apps.procedures['appStore.addRepository'].run({url: 'https://user:secret-token@github.com/someone/app-store'}), /https:\/\//)
})

async function exercisePrivateStore(t, {username, token, usernameRequired, addInput}) {
	const root = await mkdtemp(join(os.tmpdir(), 'store-auth-priv-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	await makeBareStore(root)
	const gitServer = await startGitHttps(root, {username: username ?? 'git', token, usernameRequired})
	t.after(() => gitServer.close())
	const logs = []
	const origErr = console.error
	console.error = (...args) => {
		logs.push(args.map(String).join(' '))
		origErr(...args)
	}
	t.after(() => {
		console.error = origErr
	})
	const dataDir = join(root, 'data')
	const apps = createApps({dataDir, home: join(root, 'home'), defaultStores: [], systemApps: null, run: gitRun()})
	t.after(() => apps.close())

	await assert.rejects(apps.procedures['appStore.addRepository'].run({url: gitServer.url}), (e) => {
		assert.equal(e instanceof RpcError, true)
		assert.match(e.message, /private|token|access/i)
		assertNoSecret(e.message, token)
		return true
	})

	assert.equal(await apps.procedures['appStore.addRepository'].run({url: gitServer.url, ...addInput}), true)
	const listed = await apps.procedures['appStore.repositories'].run()
	assert.equal(listed.length, 1)
	assert.equal(listed[0].url, gitServer.url)
	assert.equal(listed[0].authenticated, true)
	assert.equal('token' in listed[0], false)
	assert.equal('username' in listed[0], false)
	assertNoSecret(JSON.stringify(listed), token)

	const registry = await apps.procedures['appStore.registry'].run()
	assert.deepEqual(registry[0].apps.map((a) => a.id), ['one'])
	assertNoSecret(JSON.stringify(registry), token)

	const stateFile = join(dataDir, 'apps', 'apps.json')
	const saved = JSON.parse(await readFile(stateFile, 'utf8'))
	assert.equal(saved.stores[0].token, token)
	if (addInput.username) assert.equal(saved.stores[0].username, addInput.username)
	assert.equal((await stat(stateFile)).mode & 0o777, 0o600)

	const cloneDir = storeDirFor(dataDir, gitServer.url)
	const remote = (await readFile(join(cloneDir, '.git', 'config'), 'utf8'))
	assert.match(remote, new RegExp(gitServer.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
	assertNoSecret(remote, token)
	if (addInput.username) assertNoSecret(remote, addInput.username)

	await mkdir(join(root, 'work', 'two'), {recursive: true})
	await writeFile(join(root, 'work', 'two', 'omarchy-app.yml'), 'manifestVersion: 1\nid: two\nname: Two\ntagline: t\ncategory: files\nport: 9200\nweb:\n  service: web\n  port: 80\n')
	await writeFile(join(root, 'work', 'two', 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n')
	git(join(root, 'work'), 'add', '-A')
	git(join(root, 'work'), 'commit', '-qm', 'two')
	git(join(root, 'work'), 'push', '-q', 'origin', 'HEAD:main')

	assert.equal(await apps.procedures['appStore.refresh'].run(), 2)
	assert.deepEqual((await apps.procedures['appStore.registry'].run())[0].apps.map((a) => a.id).sort(), ['one', 'two'])

	assert.equal(await apps.procedures['appStore.removeRepository'].run({url: gitServer.url}), true)
	const after = JSON.parse(await readFile(stateFile, 'utf8'))
	assert.equal(after.stores.some((s) => s.token === token || s.url === gitServer.url), false)
	assertNoSecret(JSON.stringify(after), token)
	assert.deepEqual(await apps.procedures['appStore.repositories'].run(), [])
	assertNoSecret(logs.join('\n'), token)
}

test('a private store can be added, refreshed, and removed with a token only', async (t) => {
	await exercisePrivateStore(t, {
		token: 'token-only-secret-value',
		usernameRequired: false,
		addInput: {token: 'token-only-secret-value'},
	})
})

test('a private store can be added, refreshed, and removed with a username and token', async (t) => {
	await exercisePrivateStore(t, {
		username: 'gitlab+deploy-token-1',
		token: 'deploy-token-secret-value',
		usernameRequired: true,
		addInput: {token: 'deploy-token-secret-value', username: 'gitlab+deploy-token-1'},
	})
})

test('a wrong token is refused without echoing the token, and nothing is stored', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'store-auth-wrong-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	await makeBareStore(root)
	const gitServer = await startGitHttps(root, {username: 'git', token: 'correct-token-value', usernameRequired: false})
	t.after(() => gitServer.close())
	const dataDir = join(root, 'data')
	const apps = createApps({dataDir, home: join(root, 'home'), defaultStores: [], systemApps: null, run: gitRun()})
	t.after(() => apps.close())
	const wrong = 'wrong-token-value-xyz'
	await assert.rejects(apps.procedures['appStore.addRepository'].run({url: gitServer.url, token: wrong}), (e) => {
		assert.equal(e instanceof RpcError, true)
		assert.match(e.message, /token|access/i)
		assertNoSecret(e.message, wrong)
		assertNoSecret(e.message, 'correct-token-value')
		return true
	})
	assert.deepEqual(await apps.procedures['appStore.repositories'].run(), [])
	const saved = JSON.parse(await readFile(join(dataDir, 'apps', 'apps.json'), 'utf8').catch(() => '{"stores":[]}'))
	assert.equal((saved.stores ?? []).some((s) => s.token), false)
	assertNoSecret(JSON.stringify(saved), wrong)
})

test('git askpass helper answers username and password prompts from the environment', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'store-askpass-'))
	try {
		const {writeAskpass} = await import('../omarchyd/store-git-auth.mjs')
		const file = join(dir, 'askpass')
		await writeAskpass(file)
		assert.equal((await stat(file)).mode & 0o777, 0o700)
		const env = {...process.env, MODC_STORE_GIT_USER: 'gitlab+deploy-token-9', MODC_STORE_GIT_TOKEN: 'pw-secret'}
		const user = execFileSync(file, ["Username for 'https://gitlab.example':"], {env, encoding: 'utf8'})
		const pass = execFileSync(file, ["Password for 'https://gitlab.example':"], {env, encoding: 'utf8'})
		const passWithUsername = execFileSync(file, ["Password for 'https://Username@username.example/store':"], {env, encoding: 'utf8'})
		assert.equal(user, 'gitlab+deploy-token-9\n')
		assert.equal(pass, 'pw-secret\n')
		assert.equal(passWithUsername, 'pw-secret\n')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
