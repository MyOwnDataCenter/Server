import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {dualProtocolServer, ensureTls, tlsContext} from '../omarchyd/tls.mjs'
import {createApp} from '../server/app.mjs'
import {createStore} from '../server/store.mjs'

// Two whole installs, each as it runs on a computer: the web server (HTTP and HTTPS on one port, with
// its own certificate authority) in front of omarchyd. The node joins the main through the real routes.
let root
const installs = []
before(async () => {
	root = await mkdtemp(join(os.tmpdir(), 'cluster-e2e-'))
})
after(async () => {
	for (const i of installs) await i.close()
	await rm(root, {recursive: true, force: true})
})

async function install(name, clusterOptions = {}) {
	const dir = join(root, name)
	const tlsDir = join(dir, 'tls')
	const data = join(dir, 'data')
	await mkdir(data, {recursive: true})
	await ensureTls({dir: tlsDir})
	const secure = tlsContext({dir: tlsDir})
	for (let i = 0; i < 100 && !secure.get(); i++) await new Promise((r) => setTimeout(r, 50))
	const store = await createStore(join(dir, 'web'))
	const app = createApp({store, tls: secure, relayPortBase: 0, relayHost: '127.0.0.1'})
	const web = dualProtocolServer(http.createServer(app), secure.get)
	await new Promise((r) => web.listen(0, '127.0.0.1', r))
	const webPort = web.address().port
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const d = await startOmarchyd({port: 0, dataDir: data, tlsDir, home: dir, webPort, updaterOptions: {autoCheck: false}, appOptions: {run: async () => '', allowFileStores: true, defaultStores: [], systemApps: null}, clusterOptions: {hostname: () => name, lanHosts: () => [], ...clusterOptions}})
	await store.setConfig({backendUrl: d.url})
	const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: name}})})).json()
	const auth = {authorization: `Bearer ${login.result.data.accessToken}`}
	const rpc = async (path, input, kind = 'mutation') => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...auth}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		}
		const res = await fetch(url, init)
		const body = await res.json()
		if (!res.ok) throw new Error(body?.error?.message ?? `${path} ${res.status}`)
		return body.result.data
	}
	const one = {
		name,
		webPort,
		rpc,
		status: () => rpc('cluster.status', undefined, 'query'),
		close: async () => {
			await d.close()
			web.close()
			secure.close?.()
		},
	}
	installs.push(one)
	return one
}
const until = async (check, ms = 8000) => {
	const end = Date.now() + ms
	for (;;) {
		const v = await check()
		if (v) return v
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 100))
	}
}

test('a whole install joins another through its web server, beats, and is removed', async () => {
	const main = await install('modc-main')
	const node = await install('den', {beatMs: 200})
	const {code} = await main.rpc('cluster.invite')
	const joined = await node.rpc('cluster.join', {address: `127.0.0.1:${main.webPort}`, code})
	assert.equal(joined.role, 'node')
	assert.equal(joined.main.name, 'modc-main')
	assert.equal(joined.main.port, main.webPort)

	// The main hears its beats.
	const m = await until(async () => {
		const s = await main.status()
		return s.nodes?.[0]?.online && s
	})
	assert.equal(m.role, 'main')
	assert.equal(m.nodes[0].name, 'den')
	const before = (await node.status()).main.seenAgoMs
	assert.ok(before < 2000, 'the node hears back from the main')

	// Removed on the main: the node learns at its next beat.
	await main.rpc('cluster.forget', {id: m.nodes[0].id})
	await until(async () => (await node.status()).role === 'solo')
	assert.equal((await main.status()).role, 'solo')
})

// From the internet (MODC Connect) these are refused: see test/remote-access.test.mjs.
test('on the home network hello says nothing secret, and a wrong code or key changes nothing', async () => {
	const main = await install('main-2')
	const node = await install('node-2')
	const hello = await (await fetch(`http://127.0.0.1:${main.webPort}/cluster/hello`)).json()
	assert.deepEqual(Object.keys(hello).sort(), ['id', 'name', 'port', 'role', 'version'])

	await main.rpc('cluster.invite')
	await assert.rejects(node.rpc('cluster.join', {address: `127.0.0.1:${main.webPort}`, code: 'ZZZZ-ZZZZ'}), /code isn’t right/)
	assert.equal((await node.status()).role, 'solo')
	assert.equal((await main.status()).nodes.length, 0)
	// A beat without a node's key is refused.
	const beat = await fetch(`http://127.0.0.1:${main.webPort}/cluster/beat`, {method: 'POST', headers: {'content-type': 'application/json', 'x-modc-node': 'aaaaaaaaaaaa', authorization: 'Bearer nope'}, body: '{}'})
	assert.equal(beat.status, 401)
})

test('leaving on the node tells the main', async () => {
	const main = await install('main-3')
	const node = await install('node-3')
	await node.rpc('cluster.join', {address: `127.0.0.1:${main.webPort}`, code: (await main.rpc('cluster.invite')).code})
	assert.equal((await main.status()).nodes.length, 1)
	await node.rpc('cluster.leave')
	assert.equal((await node.status()).role, 'solo')
	assert.equal((await main.status()).nodes.length, 0)
})
