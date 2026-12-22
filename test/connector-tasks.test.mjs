import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import WebSocket from 'ws'

import {connectorScriptName, createConnector, terminalUpgradePlan} from '../omarchyd/connector.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8')

test('a task socket names the task and refuses anything else', async () => {
	const mod = await import('../web/src/containers/setupTask.ts')
	const url = mod.connectorTaskUrl?.('a97bfffb5c03', 'update') ?? ''
	assert.equal(url, '/api/terminal?agentId=a97bfffb5c03&task=update&cols=80&rows=24')
	assert.equal(mod.connectorTaskUrl?.('a97bfffb5c03', 'screen-share'), '/api/terminal?agentId=a97bfffb5c03&task=screen-share&cols=80&rows=24')
	assert.equal(mod.connectorTaskUrl?.('a97bfffb5c03', 'permissions'), '/api/terminal?agentId=a97bfffb5c03&task=permissions&cols=80&rows=24')
	assert.equal(mod.connectorTaskUrl?.('a97bfffb5c03', 'connector'), '/api/terminal?agentId=a97bfffb5c03&task=connector&cols=80&rows=24')
	assert.equal(mod.connectorTaskUrl?.('a97bfffb5c03', 'app-runtime'), '/api/terminal?agentId=a97bfffb5c03&task=app-runtime&cols=80&rows=24')
	assert.equal(mod.connectorTaskUrl?.('a97bfffb5c03', 'sudo rm'), '')
	assert.equal(mod.connectorTaskUrl?.('not-an-id', 'update'), '')
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'update'})), {kind: 'task', task: 'update', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'screen-share'})), {kind: 'task', task: 'screen-share', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'permissions'})), {kind: 'task', task: 'permissions', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'connector'})), {kind: 'task', task: 'connector', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'app-runtime'})), {kind: 'task', task: 'app-runtime', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({task: 'app-runtime'})), {kind: 'local-task', task: 'app-runtime'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({task: 'update'})), {kind: 'refuse', agentId: ''})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'nope', task: 'app-runtime'})), {kind: 'refuse', agentId: 'nope'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', task: 'sudo-rm'})), {kind: 'refuse', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', setup: '1', task: 'update'})), {kind: 'setup', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', appId: 'home-assistant'})), {kind: 'app-shell', agentId: 'a97bfffb5c03', appId: 'home-assistant'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', appId: '../etc'})), {kind: 'refuse', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({appId: 'home-assistant'})), {kind: 'refuse', agentId: ''})
})

test('the connector can download its installer from this server', async () => {
	assert.equal(connectorScriptName('/connector/install.sh'), 'install.sh')
	assert.equal(connectorScriptName('/connector/evil.sh'), '')
	const root = await mkdtemp(join(os.tmpdir(), 'task-script-'))
	try {
		await mkdir(join(root, 'connector'))
		await mkdir(join(root, 'data'))
		await writeFile(join(root, 'connector', 'install.sh'), '#!/usr/bin/env bash\necho install-sh\n')
		const c = createConnector({dataDir: join(root, 'data'), tlsDir: root, connectorDir: join(root, 'connector')})
		try {
			const file = await c.readConnectorFile('install.sh')
			assert.match(file.bytes.toString(), /install-sh/)
			assert.equal(await c.readConnectorFile('evil.sh'), null)
		} finally {
			c.close()
		}
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

function fakeBrowser() {
	const listeners = new Map()
	const closes = []
	return {
		OPEN: 1,
		readyState: 1,
		bufferedAmount: 0,
		closes,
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
		emit(data, isBinary) {
			for (const fn of listeners.get('message') ?? []) fn(data, isBinary)
		},
	}
}

async function until(fn, ms = 1000) {
	const end = Date.now() + ms
	let last
	while (Date.now() < end) {
		last = await fn()
		if (last) return last
		await new Promise((r) => setTimeout(r, 10))
	}
	return last
}

test('update and screen sharing follow their own permission, and what is typed is the password', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'task-ch-'))
	const dataDir = join(root, 'data')
	const tlsDir = join(root, 'tls')
	await mkdir(dataDir)
	await ensureTls({dir: tlsDir})
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: true, manage: true, storage: false, backup: false, services: false, files: false, vms: false, containers: false}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed}, enrolledAt: 1, lastSeen: null, info: {hostname: 'jules'}}]}))
	const c = createConnector({dataDir, tlsDir, connectorDir: dataDir})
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
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const browser = fakeBrowser()
		c.openChannel(id, 'task', browser, {task: 'update'})
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.task === 'update'))
		assert.equal(open?.kind, 'task')
		assert.equal(open?.command, undefined)
		browser.emit(Buffer.from('s3cret\n'), false)
		const forwarded = await until(() => fromAgent.find((m) => Buffer.isBuffer(m)))
		assert.equal(forwarded?.subarray(4).toString(), 's3cret\n')
		const before = fromAgent.length
		browser.emit(Buffer.from('nope'), true)
		await new Promise((r) => setTimeout(r, 30))
		assert.equal(fromAgent.length, before)
		await c.procedures['swarm.setAbilities'].run({id, manage: false})
		assert.match(browser.closes[0] ?? '', /Manage/)

		const share = fakeBrowser()
		c.openChannel(id, 'task', share, {task: 'screen-share'})
		const shareOpen = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.task === 'screen-share'))
		assert.equal(shareOpen?.kind, 'task')
		await c.procedures['swarm.setAbilities'].run({id, desktop: false})
		assert.match(share.closes[0] ?? '', /desktop/i)

		const evil = fakeBrowser()
		c.openChannel(id, 'task', evil, {task: 'sudo-rm'})
		assert.match(evil.closes[0] ?? '', /isn’t a task|doesn’t know|Bad/)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(root, {recursive: true, force: true})
	}
})

test('change permissions hands the connector the pairing this server just made', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'task-reauth-'))
	const dataDir = join(root, 'data')
	const tlsDir = join(root, 'tls')
	await mkdir(dataDir)
	await ensureTls({dir: tlsDir})
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: false, manage: true, storage: false, backup: false, services: false, files: false, vms: false, containers: false}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed}, enrolledAt: 1, lastSeen: null, info: {hostname: 'jules'}}]}))
	const c = createConnector({dataDir, tlsDir, connectorDir: dataDir})
	const server = http.createServer()
	server.on('upgrade', (req, socket, head) => {
		c.upgradeAgent(req, socket, head).catch(() => socket.destroy())
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const agentWs = new WebSocket(`ws://127.0.0.1:${server.address().port}/`, {headers: {authorization: `Bearer ${id}:${key}`}})
	const fromAgent = []
	agentWs.on('message', (d, isBinary) => {
		if (!isBinary) fromAgent.push(JSON.parse(String(d)))
	})
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const offline = fakeBrowser()
		c.openChannel(id, 'task', offline, {task: 'permissions'})
		assert.match(offline.closes[0] ?? '', /Change permissions/)
		const pairing = await c.procedures['swarm.reauthorize'].run({id, manage: true, containers: true})
		const browser = fakeBrowser()
		c.openChannel(id, 'task', browser, {task: 'permissions'})
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.task === 'permissions'))
		assert.equal(open?.token, pairing.token)
		assert.equal(open?.ca, pairing.ca)
		assert.equal(open?.allow, 'manage,containers')
		assert.equal(open?.command, undefined)
		assert.equal(open?.server, undefined)
		const again = fakeBrowser()
		c.openChannel(id, 'task', again, {task: 'permissions'})
		const second = await until(() => fromAgent.filter((m) => m && m.task === 'permissions').length >= 2)
		assert.equal(second, true)
		assert.equal(fromAgent.filter((m) => m && m.task === 'permissions').at(-1)?.token, pairing.token)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(root, {recursive: true, force: true})
	}
})

test('update connector sends checksums for every file and never a command', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'task-connector-'))
	const dataDir = join(root, 'data')
	const tlsDir = join(root, 'tls')
	const connectorDir = join(root, 'connector')
	await mkdir(dataDir)
	await mkdir(connectorDir)
	await ensureTls({dir: tlsDir})
	const helper = Buffer.from('def helper():\n    return 1\n')
	const lxc = Buffer.from('def allow():\n    return 1\n')
	const agent = Buffer.from('def main():\n    return 1\n')
	await writeFile(join(connectorDir, 'helper.py'), helper)
	await writeFile(join(connectorDir, 'lxc-helper.py'), lxc)
	await writeFile(join(connectorDir, 'agent.py'), agent)
	const helperSha = createHash('sha256').update(helper).digest('hex')
	const lxcSha = createHash('sha256').update(lxc).digest('hex')
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: false, manage: true, storage: false, backup: false, services: false, files: false, vms: false, containers: true}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed}, enrolledAt: 1, lastSeen: null, info: {hostname: 'jules'}}]}))
	const c = createConnector({dataDir, tlsDir, connectorDir})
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
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const browser = fakeBrowser()
		c.openChannel(id, 'task', browser, {task: 'connector', command: 'sudo rm -rf /'})
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.task === 'connector'))
		assert.equal(open?.kind, 'task')
		assert.equal(open?.command, undefined)
		assert.equal(open?.script, undefined)
		assert.equal(open?.files?.find((f) => f.name === 'agent.py'), undefined)
		assert.equal(open?.files?.find((f) => f.name === 'helper.py')?.sha256, helperSha)
		assert.equal(open?.files?.find((f) => f.name === 'lxc-helper.py')?.sha256, lxcSha)
		browser.emit(Buffer.from('s3cret\n'), false)
		const forwarded = await until(() => fromAgent.find((m) => Buffer.isBuffer(m)))
		assert.equal(forwarded?.subarray(4).toString(), 's3cret\n')
		await c.procedures['swarm.setAbilities'].run({id, manage: false})
		assert.match(browser.closes[0] ?? '', /Manage/)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(root, {recursive: true, force: true})
	}
})

test('the page runs the task where the button is, and bootstrap commands stay put', async () => {
	const swarm = await read('../web/src/swarm/Swarm.tsx')
	const connectorAt = swarm.indexOf('label="Update connector"')
	const connectorRow = swarm.slice(connectorAt, swarm.indexOf('label="Update"'))
	assert.match(connectorRow, /connectorTaskUrl\(a\.id, 'connector'\)/)
	assert.match(connectorRow, /not saved/)
	assert.doesNotMatch(connectorRow, /swarm\.updateConnector/)
	const updateAt = swarm.indexOf('label="Update"')
	const update = swarm.slice(updateAt, swarm.indexOf('label="Theme"'))
	assert.match(update, /connectorTaskUrl\(a\.id, 'update'\)/)
	assert.match(update, /Runs on \$\{a\.name\}\. If it asks for a password, type it here\./)
	assert.match(update, /osId === 'windows'/)
	const helpAt = swarm.indexOf('function DesktopHelp')
	const help = swarm.slice(helpAt, swarm.indexOf('function ReauthorizeComputer'))
	assert.match(help, /connectorTaskUrl\(a\.id, 'screen-share'\)/)
	assert.doesNotMatch(help, /onTerminal\(fix\.install\)/)
	const reauth = swarm.slice(swarm.indexOf('function ReauthorizeComputer'))
	assert.match(reauth, /connectorTaskUrl\(a\.id, 'permissions'\)/)
	assert.match(reauth, /<ConnectorTask/)
	assert.match(reauth, /osId === 'windows'/)
	assert.doesNotMatch(reauth.slice(reauth.indexOf('const direct'), reauth.indexOf('const [ran')), /terminal/)
	assert.doesNotMatch(reauth, /terminal that just opened/)
	const containers = await read('../web/src/containers/CreateContainerSheet.tsx')
	const setup = containers.slice(containers.indexOf('function SetUp'), containers.indexOf('const NAME ='))
	assert.match(setup, /openTerminalWith\(status\.setupCommand\)/)
	const files = await read('../web/src/screens/Files.tsx')
	assert.match(files, /openTerminalWith\(samba\.command!\)/)
	const installer = await read('../web/src/InstallerPrompt.tsx')
	assert.match(installer, /openTerminalWith\(s\.command!\)/)
	const server = await read('../omarchyd/server.mjs')
	const web = await read('../server/app.mjs')
	assert.match(server, /plan\.kind === 'refuse'/)
	assert.match(server, /plan\.kind === 'task'/)
	assert.match(web, /screen-share/)
	assert.match(web, /update\|screen-share\|permissions\|connector\|app-runtime/)
	assert.match(web, /task: taskName/)
})

test('a container console is a channel on the computer that hosts it', async () => {
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', containerId: 'modc-probe', containerMode: 'console'})), {kind: 'lxc', agentId: 'a97bfffb5c03', name: 'modc-probe', mode: 'console'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', containerId: 'web'})), {kind: 'lxc', agentId: 'a97bfffb5c03', name: 'web', mode: 'shell'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', containerId: 'Bad'})), {kind: 'refuse', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', containerId: 'web', containerMode: 'root'})), {kind: 'refuse', agentId: 'a97bfffb5c03'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({containerId: 'web', containerMode: 'console'})), {kind: 'refuse', agentId: ''})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'nope', containerId: 'web'})), {kind: 'refuse', agentId: 'nope'})
	assert.deepEqual(terminalUpgradePlan(new URLSearchParams({agentId: 'a97bfffb5c03', setup: '1', containerId: 'web'})), {kind: 'setup', agentId: 'a97bfffb5c03'})
	const server = await read('../omarchyd/server.mjs')
	assert.match(server, /plan\.kind === 'lxc'/)
	assert.match(server, /name: plan\.name/)
	assert.match(server, /mode: plan\.mode/)
	const containers = await read('../web/src/containers/ContainerDetail.tsx')
	const embedded = containers.slice(containers.indexOf('function EmbeddedConsole'), containers.indexOf('function limitBytes'))
	assert.match(embedded, /hostId/)
	assert.match(embedded, /agentId/)
	assert.match(containers, /<EmbeddedConsole name=\{c\.name\} hostId=\{c\.hostId\}/)
	const term = await read('../web/src/Terminal.tsx')
	assert.match(term, /container\.agentId/)
	assert.match(term, /containerId: container\.name/)
	assert.match(term, /reason: e\.reason/)
	const fleet = await read('../web/src/fleet/MachineManager.tsx')
	const rowStart = fleet.indexOf('function ContainerFleetRow')
	assert.ok(rowStart > fleet.indexOf('function LineButton'))
	const row = fleet.slice(rowStart)
	assert.match(row, /c\.hostId !== SERVER_FLEET_ID/)
})

test('the container console follows system containers and forwards typing and resize', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'lxc-ch-'))
	const dataDir = join(root, 'data')
	const tlsDir = join(root, 'tls')
	await mkdir(dataDir)
	await ensureTls({dir: tlsDir})
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: false, manage: false, storage: false, backup: false, services: false, files: false, vms: false, containers: true}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed}, enrolledAt: 1, lastSeen: null, info: {hostname: 'jules'}}]}))
	const c = createConnector({dataDir, tlsDir, connectorDir: dataDir})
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
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const browser = fakeBrowser()
		c.openChannel(id, 'lxc', browser, {name: 'modc-probe', mode: 'console', cols: 100, rows: 40, command: 'rm -rf /'})
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.kind === 'lxc'))
		assert.equal(open?.name, 'modc-probe')
		assert.equal(open?.mode, 'console')
		assert.equal(open?.cols, 100)
		assert.equal(open?.rows, 40)
		assert.equal(open?.command, undefined)
		browser.emit(Buffer.from('root\n'), false)
		const forwarded = await until(() => fromAgent.find((m) => Buffer.isBuffer(m)))
		assert.equal(forwarded?.subarray(4).toString(), 'root\n')
		browser.emit(Buffer.from(JSON.stringify({type: 'resize', cols: 120, rows: 30})), true)
		const resized = await until(() => fromAgent.find((m) => m && m.op === 'resize'))
		assert.equal(resized?.cols, 120)
		assert.equal(resized?.rows, 30)
		agentWs.send(JSON.stringify({op: 'closed', ch: open.ch, code: 1011, reason: "This computer doesn’t allow the that"}))
		const stale = await until(() => browser.closes[0])
		assert.match(stale ?? '', /Update the connector on jules/)
		const off = fakeBrowser()
		await c.procedures['swarm.setAbilities'].run({id, containers: false})
		c.openChannel(id, 'lxc', off, {name: 'modc-probe', mode: 'console', cols: 80, rows: 24})
		assert.match(off.closes[0] ?? '', /System containers/)
		const bad = fakeBrowser()
		await c.procedures['swarm.setAbilities'].run({id, containers: true})
		c.openChannel(id, 'lxc', bad, {name: '../etc', mode: 'console', command: 'incus exec'})
		assert.match(bad.closes[0] ?? '', /isn’t valid|valid/)
		assert.equal(fromAgent.filter((m) => m && m.op === 'open' && m.name === '../etc').length, 0)
		assert.equal(fromAgent.some((m) => m && m.op === 'call' && m.name === 'update-self'), false)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(root, {recursive: true, force: true})
	}
})

test('an old connector is updated once before a container console opens', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'lxc-up-'))
	const dataDir = join(root, 'data')
	const connectorDir = join(root, 'connector')
	const tlsDir = join(root, 'tls')
	await mkdir(dataDir)
	await mkdir(connectorDir)
	await ensureTls({dir: tlsDir})
	const script = 'print("connector")\n'
	await writeFile(join(connectorDir, 'agent.py'), script)
	const current = createHash('sha256').update(script).digest('hex')
	const id = 'a97bfffb5c03'
	const key = randomBytes(32).toString('base64url')
	const allowed = {terminal: false, desktop: false, manage: true, storage: false, backup: false, services: false, files: false, vms: false, containers: true}
	const info = {hostname: 'jules', agentSha: 'a'.repeat(64)}
	await writeFile(join(dataDir, 'swarm.json'), JSON.stringify({agents: [{id, name: 'jules', keyHash: createHash('sha256').update(key).digest('hex'), allowed, on: {...allowed, manage: false}, enrolledAt: 1, lastSeen: null, info}]}))
	const c = createConnector({dataDir, tlsDir, connectorDir})
	const server = http.createServer()
	server.on('upgrade', (req, socket, head) => {
		c.upgradeAgent(req, socket, head).catch(() => socket.destroy())
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const agentWs = new WebSocket(`ws://127.0.0.1:${server.address().port}/`, {headers: {authorization: `Bearer ${id}:${key}`}})
	const fromAgent = []
	agentWs.on('message', (d, isBinary) => {
		if (isBinary) {
			fromAgent.push(Buffer.from(d))
			return
		}
		const msg = JSON.parse(String(d))
		fromAgent.push(msg)
		if (msg.op === 'call' && msg.name === 'update-self') {
			agentWs.send(JSON.stringify({op: 'result', id: msg.id, ok: true, data: {restarting: true}}))
			agentWs.send(JSON.stringify({op: 'hello', info: {hostname: 'jules', agentSha: current}, abilities: {...allowed, manage: true}}))
		}
	})
	try {
		await new Promise((resolve, reject) => (agentWs.once('open', resolve), agentWs.once('error', reject)))
		const blocked = fakeBrowser()
		c.openChannel(id, 'lxc', blocked, {name: 'debian-forky-1', mode: 'console', cols: 80, rows: 24})
		const why = await until(() => blocked.closes[0])
		assert.match(why ?? '', /Update the connector on jules/)
		assert.equal(fromAgent.some((m) => m && m.op === 'call'), false)
		assert.equal(fromAgent.some((m) => m && m.op === 'open'), false)
		await c.procedures['swarm.setAbilities'].run({id, manage: true})
		const browser = fakeBrowser()
		c.openChannel(id, 'lxc', browser, {name: 'debian-forky-1', mode: 'console', cols: 80, rows: 24, command: 'incus console'})
		const updated = await until(() => fromAgent.find((m) => m && m.op === 'call' && m.name === 'update-self'))
		assert.equal(updated?.args?.command, undefined)
		const open = await until(() => fromAgent.find((m) => m && m.op === 'open' && m.kind === 'lxc'))
		assert.equal(open?.name, 'debian-forky-1')
		assert.equal(open?.mode, 'console')
		assert.equal(open?.command, undefined)
		assert.equal(fromAgent.filter((m) => m && m.op === 'call' && m.name === 'update-self').length, 1)
	} finally {
		agentWs.terminate()
		c.close()
		await new Promise((r) => server.close(r))
		await rm(root, {recursive: true, force: true})
	}
})

test('task output hides OSC markers (sudo and systemd print \\e]3008;… around a session)', async () => {
	const {appendTaskOutput, sudoPromptWaiting} = await import('../web/src/containers/setupTask.ts')
	const chunk = "[sudo] password for chris: \r\n\u001b]3008;start=4711;user=chris;type=session\u001b\\warning: database file for 'core' does not exist\r\n\u001b]3008;end=4711\u001b\\\r\n"
	const out = appendTaskOutput('', chunk)
	assert.doesNotMatch(out, /3008/)
	assert.match(out, /^\[sudo\] password for chris: \nwarning: database file for 'core' does not exist\n/)
	assert.equal(sudoPromptWaiting(appendTaskOutput('', '\u001b]3008;start=1\u0007[sudo] password for chris: ')), true)
})

test('the installer refreshes pacman once, Omarchy’s way on Omarchy', async () => {
	const {readFile} = await import('node:fs/promises')
	const sh = await readFile(new URL('../connector/install.sh', import.meta.url), 'utf8')
	assert.match(sh, /pac_refresh\(\) \{\n\t\t\[ -n "\$pac_refreshed" \] && return "\$pac_refreshed"/)
	assert.match(sh, /if omarchy update -y; then pac_refreshed=0; else pac_refreshed=1; fi/)
	assert.match(sh, /elif pac_refresh && omarchy pkg add "\$p"; then :/)
	const omarchyBranch = sh.slice(sh.indexOf('if command -v omarchy >/dev/null; then\n\t\t\t\t\tif ls'), sh.indexOf('elif ls /var/lib/pacman/sync/*.db >/dev/null 2>&1 && as_root pacman -S'))
	assert.doesNotMatch(omarchyBranch, /pacman -S/)
})
