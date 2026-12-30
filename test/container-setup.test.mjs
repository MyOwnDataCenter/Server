import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createHash, randomBytes} from 'node:crypto'
import WebSocket from 'ws'

import {connectorScriptName, createConnector, terminalUpgradePlan} from '../omarchyd/connector.mjs'
import {appendTaskOutput, containerSetupUrl, sudoPromptWaiting} from '../web/src/containers/setupTask.ts'

test('a sudo prompt is the only time the page asks for a password', () => {
	assert.equal(sudoPromptWaiting('starting\n[sudo] password for joseph: '), true)
	assert.equal(sudoPromptWaiting('[sudo] password for joseph: \nInstalling Incus\n'), false)
	assert.equal(sudoPromptWaiting('It asks for your password when it needs it.'), false)
	assert.equal(appendTaskOutput('starting', '\r\nnext'), 'starting\nnext')
	assert.equal(appendTaskOutput('aaaa', '\rbb'), 'bb')
	assert.equal(appendTaskOutput('line\nold', '\rnew'), 'line\nnew')
})

test('the setup socket is this server’s terminal with the setup flag', () => {
	assert.equal(containerSetupUrl('a97bfffb5c03'), '/api/terminal?agentId=a97bfffb5c03&setup=1&cols=80&rows=24')
	assert.equal(containerSetupUrl('not-an-id'), '')
	assert.equal(containerSetupUrl(''), '')
})

test('the connector downloads machines-add-lxc from this server with its own key', async () => {
	assert.equal(connectorScriptName('/connector/machines-add-lxc'), 'machines-add-lxc')
	assert.equal(connectorScriptName('/connector/agent.py'), 'agent.py')
	assert.equal(connectorScriptName('/connector/virtio-multi-output'), 'virtio-multi-output')
	assert.equal(connectorScriptName('/connector/evil.sh'), '')
	assert.equal(connectorScriptName('/connector/../bin/machines-add-lxc'), '')
	const root = await mkdtemp(join(os.tmpdir(), 'setup-script-'))
	try {
		await mkdir(join(root, 'connector'))
		await mkdir(join(root, 'bin'))
		await mkdir(join(root, 'data'))
		await writeFile(join(root, 'bin', 'machines-add-lxc'), '#!/usr/bin/env bash\necho setup-lxc\n')
		const c = createConnector({dataDir: join(root, 'data'), tlsDir: root, connectorDir: join(root, 'connector')})
		try {
			const file = await c.readConnectorFile('machines-add-lxc')
			assert.match(file.bytes.toString(), /setup-lxc/)
			assert.equal(file.bytes[0], 0x23)
			assert.equal(await c.readConnectorFile('evil.sh'), null)
		} finally {
			c.close()
		}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a setup channel is system containers, and what is typed is forwarded as terminal input', async () => {
	const plan = terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', setup: '1', cols: '80', rows: '24'}))
	assert.deepEqual(plan, {kind: 'setup', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', cols: '80', rows: '24'})), {kind: 'pty', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({setup: '1', cols: '80', rows: '24'})), {kind: 'pty', agentId: ''})

	const dataDir = await mkdtemp(join(os.tmpdir(), 'setup-ch-'))
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: false, manage: false, storage: false, backup: false, services: false, files: false, vms: false, containers: true}
	await writeFile(
		join(dataDir, 'swarm.json'),
		JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed}, enrolledAt: 1, lastSeen: null, info: {hostname: 'jules'}}]}),
	)
	const c = createConnector({dataDir, tlsDir: dataDir})
	const server = http.createServer()
	server.on('upgrade', (req, socket, head) => {
		c.upgradeAgent(req, socket, head).catch(() => socket.destroy())
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const agentWs = new WebSocket(`ws://127.0.0.1:${server.address().port}/`, {headers: {authorization: `Bearer ${id}:${key}`}})
	const fromAgent = []
	agentWs.on('message', (d, isBinary) => {
		if (!isBinary) fromAgent.push(JSON.parse(String(d)))
		else fromAgent.push(Buffer.from(d))
	})
	const until = async (fn, ms = 1000) => {
		const end = Date.now() + ms
		let last
		while (Date.now() < end) {
			last = await fn()
			if (last) return last
			await new Promise((r) => setTimeout(r, 10))
		}
		return last
	}
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const listeners = new Map()
		const closes = []
		const browser = {
			OPEN: 1,
			readyState: 1,
			bufferedAmount: 0,
			send() {},
			close(code, reason) {
				closes.push(String(reason ?? ''))
				this.readyState = 3
			},
			on(ev, fn) {
				const list = listeners.get(ev) ?? []
				list.push(fn)
				listeners.set(ev, list)
			},
		}
		c.openChannel(id, 'setup', browser)
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open'))
		assert.equal(open.kind, 'setup')
		assert.equal(open.session, undefined)
		const emit = (data, isBinary) => {
			for (const fn of listeners.get('message') ?? []) fn(data, isBinary)
		}
		emit(Buffer.from('s3cret\n'), false)
		const forwarded = await until(() => fromAgent.find((m) => Buffer.isBuffer(m)))
		assert.ok(forwarded)
		assert.equal(forwarded.subarray(4).toString(), 's3cret\n')
		const before = fromAgent.length
		emit(Buffer.from('nope'), true)
		await new Promise((r) => setTimeout(r, 40))
		assert.equal(fromAgent.length, before)
		await c.procedures['swarm.setAbilities'].run({id, containers: false})
		assert.match(closes[0] ?? '', /System containers/)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(dataDir, {recursive: true, force: true})
	}
})

test('the browser and this server agree that setup is a terminal upgrade', async () => {
	const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	const web = await readFile(new URL('../server/app.mjs', import.meta.url), 'utf8')
	assert.match(server, /terminalUpgradePlan/)
	assert.match(server, /openChannel\(agentId, plan\.kind, ws/)
	assert.match(web, /setup: '1'/)
})
