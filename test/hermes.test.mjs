import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {parseDocument} from 'yaml'

import {createAssistant} from '../omarchyd/assistant.mjs'
import {createConversations} from '../omarchyd/assistant/conversations.mjs'
import {createKeyStore} from '../omarchyd/assistant/keys.mjs'
import {createHermes, parseEnv, setEnv} from '../omarchyd/hermes.mjs'

async function setup({env = '', config = '', role = 'owner', seed = null, runProcedure: runProcedureOverride = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'hermes-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(join(home, '.hermes'), {recursive: true})
	if (env !== null) await writeFile(join(home, '.hermes', '.env'), env)
	if (config !== null) await writeFile(join(home, '.hermes', 'config.yaml'), config)
	if (seed) {
		await mkdir(dataDir, {recursive: true})
		await writeFile(join(dataDir, 'hermes.json'), JSON.stringify(seed), {mode: 0o600})
	}
	const keys = createKeyStore({dataDir})
	const conversations = createConversations({dataDir})
	const calls = []
	const runProcedure = runProcedureOverride ?? (async (name, input) => (calls.push({name, input}), {ok: true, name}))
	const accounts = {getUser: (id) => (id === 'owner1' ? {userId: id, role} : null)}
	const h = createHermes({
		dataDir,
		home,
		env: {},
		keys,
		accounts,
		conversations,
		fetchImpl: async (url, init) => (String(url).endsWith('/v1/models') && init?.headers?.authorization ? new Response(JSON.stringify({data: [{id: 'hermes-agent'}]})) : new Response('', {status: 401})),
		sh: async (cmd, args) => (cmd === 'sh' ? {ok: true, out: '/usr/bin/hermes\n'} : {ok: true, out: ''}),
		runProcedure,
	})
	const server = http.createServer((req, res) => h.handleMcp(req, res))
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const mcp = async (body, token) => {
		const r = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {method: 'POST', headers: {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {})}, body: JSON.stringify(body)})
		return {status: r.status, body: await r.json().catch(() => null)}
	}
	const auth = {userId: 'owner1', role: 'owner'}
	const run = (name, input) => h.procedures[name].run(input, {auth})
	return {root, home, dataDir, keys, calls, conversations, runProcedure, accounts, h, mcp, run, auth, close: async () => (server.close(), rm(root, {recursive: true, force: true}))}
}

test('.env edits keep comments and order, and add only what is missing', () => {
	const before = '# my keys\nOPENROUTER_API_KEY=sk-1\nAPI_SERVER_ENABLED=false\n'
	const after = setEnv(before, {API_SERVER_ENABLED: 'true', MODC_MCP_TOKEN: 'abc'})
	assert.match(after, /^# my keys\nOPENROUTER_API_KEY=sk-1\nAPI_SERVER_ENABLED=true\n/)
	assert.equal(parseEnv(after).MODC_MCP_TOKEN, 'abc')
})

test('connecting imports an existing Hermes: API server on (this machine only), this server added as an MCP server, Hermes chosen', async () => {
	const t = await setup({env: '# mine\nOPENROUTER_API_KEY=sk-or-1\n', config: '# my config\nmodel: anthropic/claude-opus-4.6\nmcp_servers:\n  github:\n    command: npx\n'})
	try {
		const before = await t.run('hermes.status')
		assert.equal(before.found, true)
		assert.equal(before.connected, false)
		const r = await t.run('hermes.connect', {})
		assert.equal(r.connected, true)
		assert.equal(r.engine, 'hermes')
		const env = parseEnv(await readFile(join(t.home, '.hermes', '.env'), 'utf8'))
		assert.equal(env.OPENROUTER_API_KEY, 'sk-or-1', 'their settings stay')
		assert.equal(env.API_SERVER_ENABLED, 'true')
		assert.match(env.API_SERVER_KEY, /^[0-9a-f]{64}$/)
		assert.equal(env.API_SERVER_HOST, undefined, 'never opened to the network')
		const configText = await readFile(join(t.home, '.hermes', 'config.yaml'), 'utf8')
		assert.match(configText, /# my config/, 'comments kept')
		const config = parseDocument(configText).toJSON()
		assert.ok(config.mcp_servers.github, 'their MCP servers stay')
		assert.equal(config.mcp_servers.modc.url, 'http://127.0.0.1:2021/mcp')
		assert.equal(config.mcp_servers.modc.headers.Authorization, 'Bearer ${MODC_MCP_TOKEN}', 'the token stays in .env')
		assert.ok((await readdir(join(t.home, '.hermes'))).some((f) => f.startsWith('config.yaml.modc-backup-')), 'a copy was kept')
		const key = await t.keys.resolveForUser('owner1')
		assert.equal(key.provider, 'hermes')
		assert.equal(key.baseUrl, 'http://127.0.0.1:8642/v1')
		await assert.rejects(() => t.keys.update(t.auth, {id: key.id, sharedWith: ['member1']}), /can’t be shared/)
		assert.equal((await t.run('assistant.setEngine', {engine: 'builtin'})).engine, 'builtin')
		await assert.rejects(() => t.keys.resolveForUser('owner1'), /Add an API key/)

		const token = env.MODC_MCP_TOKEN
		assert.equal(r.mode, 'read')
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'})).status, 401)
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, 'wrong')).status, 401)
		const init = await t.mcp({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}}, token)
		assert.equal(init.body.result.protocolVersion, '2025-06-18')
		assert.equal((await t.mcp({jsonrpc: '2.0', method: 'notifications/initialized'}, token)).status, 202)
		const tools = (await t.mcp({jsonrpc: '2.0', id: 2, method: 'tools/list'}, token)).body.result.tools.map((x) => x.name)
		assert.ok(tools.includes('apps_list') && !tools.includes('apps_start'))
		assert.ok(!tools.includes('machines_create'), 'needs a password typed in My Own Data Center')
		const looked = await t.mcp({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'system_diskUsage', arguments: {}}}, token)
		assert.equal(looked.body.result.isError, undefined)
		assert.deepEqual(t.calls.at(-1), {name: 'system.diskUsage', input: {}})
		const refused = await t.mcp({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin', grant: ['host-network']}}}, token)
		assert.equal(refused.body.result.isError, true)
		assert.equal(t.calls.length, 1)
		assert.equal((await t.conversations.list('owner1')).length, 0)

		await t.run('hermes.setMode', {mode: 'read'})
		const ro = (await t.mcp({jsonrpc: '2.0', id: 5, method: 'tools/list'}, token)).body.result.tools.map((x) => x.name)
		assert.ok(ro.includes('apps_list') && !ro.includes('apps_start'))
		const refusedAgain = await t.mcp({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'x'}}}, token)
		assert.equal(refusedAgain.body.result.isError, true)
		assert.equal(t.calls.length, 1)

		const gone = await t.run('hermes.disconnect')
		assert.equal(gone.mode, 'read')
		assert.equal(JSON.parse(await readFile(join(t.dataDir, 'hermes.json'), 'utf8')).mode, 'read')
		const after = parseDocument(await readFile(join(t.home, '.hermes', 'config.yaml'), 'utf8')).toJSON()
		assert.equal(after.mcp_servers.modc, undefined)
		assert.ok(after.mcp_servers.github)
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 7, method: 'tools/list'}, token)).status, 401)
	} finally {
		await t.close()
	}
})

test('only the owner connects; a Hermes API server open to the network without a key is refused; no Hermes is said plainly', async () => {
	const t = await setup({env: 'API_SERVER_ENABLED=true\nAPI_SERVER_HOST=0.0.0.0\n'})
	try {
		await assert.rejects(() => t.run('hermes.connect', {}), /open to the network without a key/)
	} finally {
		await t.close()
	}
	const m = await setup({role: 'member'})
	try {
		await assert.rejects(() => m.run('hermes.status'), /Only the server’s owner/)
	} finally {
		await m.close()
	}
	const none = await setup({env: null, config: null})
	try {
		await rm(join(none.home, '.hermes'), {recursive: true, force: true})
		const st = await none.h.procedures['hermes.status'].run({}, {auth: none.auth})
		assert.equal(typeof st.found, 'boolean')
	} finally {
		await none.close()
	}
})

test('Hermes on another computer or in the cloud: connect by address and key, then give it the snippet and token', async () => {
	const t = await setup({env: null, config: null})
	try {
		await assert.rejects(() => t.run('hermes.connectRemote', {baseUrl: 'ftp://x', apiKey: 'k'.repeat(20)}), /http/)
		await assert.rejects(() => t.run('hermes.connectRemote', {baseUrl: 'http://10.0.0.5:8642', apiKey: 'short'}), /API_SERVER_KEY/)
		const st = await t.run('hermes.connectRemote', {baseUrl: 'http://10.0.0.5:8642', apiKey: 'k'.repeat(32)})
		assert.equal(st.where, 'remote')
		assert.equal(st.connected, true)
		assert.equal(st.engine, 'hermes')
		assert.equal(st.mode, 'read')
		const key = await t.keys.resolveForUser('owner1')
		assert.equal(key.baseUrl, 'http://10.0.0.5:8642/v1')
		const s1 = await t.run('hermes.remoteSetup')
		assert.match(s1.token, /^[0-9a-f]{64}$/)
		assert.equal(s1.path, '/mcp')
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, s1.token)).status, 200)
		const s2 = await t.run('hermes.rotateToken')
		assert.notEqual(s2.token, s1.token)
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, s1.token)).status, 401)
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, s2.token)).status, 200)
		const gone = await t.run('hermes.disconnect')
		assert.equal(gone.mode, 'read')
		assert.equal(JSON.parse(await readFile(join(t.dataDir, 'hermes.json'), 'utf8')).mode, 'read')
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, s2.token)).status, 401)
		await assert.rejects(() => t.keys.resolveForUser('owner1'), /Add an API key/)
	} finally {
		await t.close()
	}
})

test('an unset mode is read only, and disconnect does not save full', async () => {
	const remote = await setup({seed: {token: 'abc', ownerUserId: 'owner1', where: 'remote'}})
	try {
		assert.equal((await remote.run('hermes.status')).mode, 'read')
		const tools = (await remote.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, 'abc')).body.result.tools.map((x) => x.name)
		assert.ok(tools.includes('apps_list') && !tools.includes('apps_start'))
		const refused = await remote.mcp({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'x'}}}, 'abc')
		assert.equal(refused.body.result.isError, true)
		assert.equal(remote.calls.length, 0)
		assert.equal((await remote.mcp({jsonrpc: '2.0', id: 3, method: 'tools/list'})).status, 401)
		assert.equal((await remote.run('hermes.disconnect')).mode, 'read')
		assert.equal(JSON.parse(await readFile(join(remote.dataDir, 'hermes.json'), 'utf8')).mode, 'read')
	} finally {
		await remote.close()
	}
	const local = await setup({seed: {token: 'abc', ownerUserId: 'owner1', where: 'local'}})
	try {
		assert.equal((await local.run('hermes.status')).mode, 'read')
		assert.equal((await local.run('hermes.disconnect')).mode, 'read')
		assert.equal(JSON.parse(await readFile(join(local.dataDir, 'hermes.json'), 'utf8')).mode, 'read')
	} finally {
		await local.close()
	}
})

test('full mode does not run a write RPC before approval', async () => {
	const t = await setup({env: 'OPENROUTER_API_KEY=sk-or-1\n', config: 'model: hermes\n'})
	try {
		const connected = await t.run('hermes.connect', {mode: 'full'})
		assert.equal(connected.mode, 'full')
		const token = parseEnv(await readFile(join(t.home, '.hermes', '.env'), 'utf8')).MODC_MCP_TOKEN
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'})).status, 401)
		const tools = (await t.mcp({jsonrpc: '2.0', id: 2, method: 'tools/list'}, token)).body.result.tools.map((x) => x.name)
		assert.ok(tools.includes('apps_start'))
		assert.ok(!tools.includes('machines_create'))
		const looked = await t.mcp({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'system_diskUsage', arguments: {}}}, token)
		assert.equal(looked.body.result.isError, undefined)
		assert.deepEqual(t.calls, [{name: 'system.diskUsage', input: {}}])
		const start = await t.mcp({jsonrpc: '2.0', id: 4, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin', grant: ['host-network']}}}, token)
		assert.equal(start.body.result.isError, true)
		assert.match(start.body.result.content[0].text, /Waiting for approval/)
		assert.match(start.body.result.content[0].text, /not been done/)
		assert.deepEqual(t.calls.map((c) => c.name), ['system.diskUsage'])
		const created = await t.mcp({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'machines_create', arguments: {name: 'ubuntu', osId: 'ubuntu-2404'}}}, token)
		assert.equal(created.body.result.isError, true)
		assert.match(created.body.result.content[0].text, /password/)
		const convs = await t.conversations.list('owner1')
		assert.equal(convs.length, 1)
		const row = await t.conversations.get('owner1', convs[0].id)
		assert.equal(row.actions.length, 1)
		const action = row.actions[0]
		assert.equal(action.status, 'pending')
		assert.equal(action.toolName, 'apps_start')
		assert.equal(action.rpc.path, 'apps.start')
		assert.deepEqual(action.rpc.input, {appId: 'jellyfin'})
		const asst = createAssistant({dataDir: t.dataDir, accounts: t.accounts, runProcedure: t.runProcedure, fetchImpl: async () => new Response('{}', {status: 200})})
		const done = await asst.procedures['assistant.approve'].run({actionId: action.id}, {auth: t.auth})
		assert.equal(done.status, 'done')
		assert.deepEqual(t.calls.map((c) => c.name), ['system.diskUsage', 'apps.start'])
		assert.deepEqual(t.calls.at(-1).input, {appId: 'jellyfin'})
	} finally {
		await t.close()
	}
})

test('auto approval runs a full-mode write immediately and stores no card', async () => {
	const t = await setup({env: 'OPENROUTER_API_KEY=sk-or-1\n', config: 'model: hermes\n'})
	try {
		const connected = await t.run('hermes.connect', {mode: 'full'})
		assert.equal(connected.approval, 'prompt')
		const token = parseEnv(await readFile(join(t.home, '.hermes', '.env'), 'utf8')).MODC_MCP_TOKEN
		const waiting = await t.mcp({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}}, token)
		assert.match(waiting.body.result.instructions, /it waits until the owner approves it in My Own Data Center/)
		const set = await t.run('hermes.setApproval', {approval: 'auto'})
		assert.equal(set.approval, 'auto')
		assert.equal(set.mode, 'full')
		const saved = JSON.parse(await readFile(join(t.dataDir, 'hermes.json'), 'utf8'))
		assert.equal(saved.approval, 'auto')
		assert.equal(saved.mode, 'full')
		assert.equal(saved.token, token)
		assert.equal(saved.where, 'local')
		assert.equal((await t.mcp({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin'}}})).status, 401)
		const init = await t.mcp({jsonrpc: '2.0', id: 3, method: 'initialize', params: {protocolVersion: '2025-06-18'}}, token)
		assert.match(init.body.result.instructions, /A change is done when you call it/)
		assert.doesNotMatch(init.body.result.instructions, /approv/i)
		const startTool = (await t.mcp({jsonrpc: '2.0', id: 4, method: 'tools/list'}, token)).body.result.tools.find((x) => x.name === 'apps_start')
		assert.equal(startTool.description, 'Start an app')
		const start = await t.mcp({jsonrpc: '2.0', id: 5, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin', grant: ['host-network'], password: 'secret', folders: ['/'], folderAccess: {home: true}}}}, token)
		assert.equal(start.body.result.isError, undefined)
		assert.deepEqual(t.calls, [{name: 'apps.start', input: {appId: 'jellyfin'}}])
		assert.equal((await t.conversations.list('owner1')).length, 0)
		assert.deepEqual(await t.run('hermes.pending'), [])
		const created = await t.mcp({jsonrpc: '2.0', id: 6, method: 'tools/call', params: {name: 'machines_create', arguments: {name: 'ubuntu', osId: 'ubuntu-2404'}}}, token)
		assert.equal(created.body.result.isError, true)
		assert.match(created.body.result.content[0].text, /password/)
		assert.deepEqual(t.calls.map((c) => c.name), ['apps.start'])
		const again = await t.run('hermes.connect', {})
		assert.equal(again.approval, 'auto')
		assert.equal(again.mode, 'full')
		const gone = await t.run('hermes.disconnect')
		assert.equal(gone.approval, 'auto')
		assert.equal(JSON.parse(await readFile(join(t.dataDir, 'hermes.json'), 'utf8')).approval, 'auto')
	} finally {
		await t.close()
	}
	const remote = await setup({env: null, config: null})
	try {
		await remote.run('hermes.connectRemote', {baseUrl: 'http://10.0.0.5:8642', apiKey: 'k'.repeat(32)})
		await remote.run('hermes.setApproval', {approval: 'auto'})
		await remote.run('hermes.setMode', {mode: 'full'})
		const again = await remote.run('hermes.connectRemote', {baseUrl: 'http://10.0.0.5:8642', apiKey: 'k'.repeat(32)})
		assert.equal(again.approval, 'auto')
		assert.equal(again.mode, 'full')
		const gone = await remote.run('hermes.disconnect')
		assert.equal(gone.approval, 'auto')
		assert.equal(gone.mode, 'full')
		const saved = JSON.parse(await readFile(join(remote.dataDir, 'hermes.json'), 'utf8'))
		assert.equal(saved.approval, 'auto')
		assert.equal(saved.mode, 'full')
	} finally {
		await remote.close()
	}
})

test('a bad approval value is rejected and a member cannot set it', async () => {
	const t = await setup({env: 'OPENROUTER_API_KEY=sk-or-1\n', config: 'model: hermes\n'})
	try {
		await t.run('hermes.connect', {mode: 'full'})
		await assert.rejects(() => t.run('hermes.setApproval', {approval: 'yes'}), /Choose prompt or auto/)
		await assert.rejects(() => t.run('hermes.setApproval', {}), /Choose prompt or auto/)
		assert.equal(JSON.parse(await readFile(join(t.dataDir, 'hermes.json'), 'utf8')).approval, 'prompt')
		assert.equal((await t.run('hermes.status')).approval, 'prompt')
	} finally {
		await t.close()
	}
	const member = await setup({role: 'member'})
	try {
		await assert.rejects(() => member.run('hermes.setApproval', {approval: 'auto'}), /Only the server’s owner/)
	} finally {
		await member.close()
	}
	const odd = await setup({seed: {token: 'abc', ownerUserId: 'owner1', where: 'remote', mode: 'full', approval: 'later'}})
	try {
		assert.equal((await odd.run('hermes.status')).approval, 'prompt')
		const start = await odd.mcp({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin', grant: ['host-network']}}}, 'abc')
		assert.equal(start.body.result.isError, true)
		assert.match(start.body.result.content[0].text, /Waiting for approval/)
		assert.equal(odd.calls.length, 0)
	} finally {
		await odd.close()
	}
})

test('read mode still refuses a write after approval was set to auto', async () => {
	const t = await setup({env: 'OPENROUTER_API_KEY=sk-or-1\n', config: 'model: hermes\n'})
	try {
		await t.run('hermes.connect', {mode: 'full'})
		await t.run('hermes.setApproval', {approval: 'auto'})
		const read = await t.run('hermes.setMode', {mode: 'read'})
		assert.equal(read.mode, 'read')
		assert.equal(read.approval, 'auto')
		const token = parseEnv(await readFile(join(t.home, '.hermes', '.env'), 'utf8')).MODC_MCP_TOKEN
		const names = (await t.mcp({jsonrpc: '2.0', id: 1, method: 'tools/list'}, token)).body.result.tools.map((x) => x.name)
		assert.ok(names.includes('apps_list') && !names.includes('apps_start'))
		const start = await t.mcp({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'apps_start', arguments: {appId: 'jellyfin', grant: ['host-network']}}}, token)
		assert.equal(start.body.result.isError, true)
		assert.match(start.body.result.content[0].text, /read only/)
		assert.equal(t.calls.length, 0)
		assert.equal((await t.conversations.list('owner1')).length, 0)
		assert.deepEqual(await t.run('hermes.pending'), [])
	} finally {
		await t.close()
	}
})

test('machines_list includes this server, with its name and uptime', async () => {
	const t = await setup({
		env: 'OPENROUTER_API_KEY=sk-or-1\n',
		config: 'model: hermes\n',
		runProcedure: async (name) => {
			if (name === 'machines.list') return [{id: 'abcd1234', name: 'Family NAS', state: 'running'}]
			if (name === 'system.getHostname') return 'box'
			if (name === 'system.device') return {device: 'ThinkPad', os: 'Omarchy'}
			if (name === 'system.uptime') return 90061
			return {ok: true, name}
		},
	})
	try {
		await t.run('hermes.connect', {})
		const token = parseEnv(await readFile(join(t.home, '.hermes', '.env'), 'utf8')).MODC_MCP_TOKEN
		await t.mcp({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18'}}, token)
		const looked = await t.mcp({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'machines_list', arguments: {}}}, token)
		assert.equal(looked.body.result.isError, undefined)
		const rows = JSON.parse(looked.body.result.content[0].text)
		assert.equal(rows[0].id, 'server')
		assert.equal(rows[0].kind, 'server')
		assert.equal(rows[0].name, 'ThinkPad')
		assert.equal(rows[0].hostname, 'box')
		assert.equal(rows[0].uptime, 90061)
		assert.equal(rows[0].state, 'running')
		assert.equal(rows[1].id, 'abcd1234')
		assert.equal(rows[1].name, 'Family NAS')
	} finally {
		await t.close()
	}
})
