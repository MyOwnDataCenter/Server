import assert from 'node:assert/strict'
import {mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import YAML from 'yaml'

import {createApps, importComposePlan} from '../omarchyd/apps.mjs'

const OWNER = {auth: {userId: 'owner'}}

test('a Compose file becomes a listing: relative folders move under the app’s data, the first port is its web page', () => {
	const plan = importComposePlan(
		`services:
  web:
    image: ghcr.io/example/notes:1.2
    ports: ["8090:80"]
    volumes:
      - ./config:/config
      - .:/app
      - type: bind
        source: ./db
        target: /db
  worker:
    image: redis:7
`,
		{name: 'My Notes!'},
	)
	assert.equal(plan.id, 'my-notes')
	assert.equal(plan.name, 'My Notes!')
	assert.deepEqual(plan.listing.web, {service: 'web', port: 80})
	assert.equal(plan.preferredPort, 8090)
	assert.deepEqual(plan.compose.services.web.volumes.slice(0, 2), ['${APP_DATA_DIR}/data/config:/config', '${APP_DATA_DIR}/data:/app'])
	assert.equal(plan.compose.services.web.volumes[2].source, '${APP_DATA_DIR}/data/db')
	assert.equal(plan.compose.services.worker.image, 'redis:7')
})

test('a Compose file that can’t be imported says why', () => {
	const bad = (text, re, opts = {name: 'x'}) => assert.throws(() => importComposePlan(text, opts), re)
	bad('services:\n  web:\n    image: nginx\n', /name/, {name: '  '})
	bad('', /Paste a Docker Compose file/)
	bad('services: [\n', /valid YAML/)
	bad('version: "3"\n', /no services/)
	bad('services:\n  web:\n    build: .\n', /ready-made images/)
	bad('services:\n  web:\n    ports: ["80:80"]\n', /no image/)
	bad('services:\n  web:\n    image: nginx\n    env_file: .env\n', /env_file/)
	bad('services:\n  web:\n    image: nginx\n    volumes: ["../secrets:/s"]\n', /outside its own/)
	bad('services:\n  web:\n    image: nginx\n', /no service called/, {name: 'x', webService: 'api'})
	bad(`a: &a [1,1,1,1,1,1,1,1,1,1]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]\n`, /valid YAML/)
})

test('importing puts the app in the App Store under “Imported Docker Compose”, and it can be taken out again', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'compose-import-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), defaultStores: [], systemApps: null, run: async () => ''})
	t.after(() => apps.close())
	const compose = 'services:\n  app:\n    image: nginx:1.27\n    ports: ["38080:80"]\n    volumes: ["./html:/usr/share/nginx/html:ro"]\n'

	await assert.rejects(apps.procedures['apps.importCompose'].run({compose, name: 'Site'}, {auth: {userId: 'someone'}}), /owner/)
	const out = await apps.procedures['apps.importCompose'].run({compose, name: 'Site'}, OWNER)
	assert.equal(out.appId, 'site')
	assert.ok(Number.isInteger(out.port) && out.port >= 1024)

	const reg = await apps.procedures['appStore.registry'].run()
	const store = reg.find((r) => r.meta.name === 'Imported Docker Compose')
	assert.ok(store, 'the imported store is listed')
	const app = store.apps.find((a) => a.id === 'site')
	assert.equal(app.name, 'Site')
	assert.equal(app.port, out.port)
	assert.ok(app.addedAt > Date.now() - 60_000, 'it shows under Newly added')

	const dir = apps.composeStoreDir
	const written = YAML.parse(await readFile(join(dir, 'site', 'docker-compose.yml'), 'utf8'))
	assert.deepEqual(written.services.app.volumes, ['${APP_DATA_DIR}/data/html:/usr/share/nginx/html:ro'])

	const again = await apps.procedures['apps.importCompose'].run({compose, name: 'Site'}, OWNER)
	assert.equal(again.appId, 'site')

	await apps.procedures['apps.removeComposeImport'].run({appId: 'site'}, OWNER)
	const after = await apps.procedures['appStore.registry'].run()
	assert.ok(!after.some((r) => r.apps.some((a) => a.id === 'site')))
	await assert.rejects(apps.procedures['apps.removeComposeImport'].run({appId: 'site'}, OWNER), /wasn’t imported/)
})

test('an imported Compose app installs and runs like any store app', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'compose-import-run-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const prevDockerHost = process.env.DOCKER_HOST
	t.after(() => {
		if (prevDockerHost === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prevDockerHost
	})
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	const up = new Set()
	const run = async (cmd, args) => {
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			const verb = args.find((a) => ['up', 'stop', 'restart', 'pull', 'ps', 'down'].includes(a))
			if (verb === 'up' || verb === 'restart') up.add(args[1])
			if (verb === 'stop' || verb === 'down') up.delete(args[1])
			if (verb === 'ps') return JSON.stringify([{Service: 'app', State: up.has(args[1]) ? 'running' : 'exited'}])
			return ''
		}
		if (cmd === 'podman') {
			if (args[0] === 'info') return '{}'
			if (args[0] === 'ps') return JSON.stringify([...up].map((p) => ({Labels: {'com.docker.compose.project': p}, State: 'running'})))
			return ''
		}
		return ''
	}
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, run})
	t.after(() => apps.close())
	const out = await apps.procedures['apps.importCompose'].run({name: 'Static Site', compose: 'services:\n  app:\n    image: nginx:1.27\n    ports: ["8080:80"]\n    volumes: ["./html:/usr/share/nginx/html:ro"]\n'}, OWNER)
	await apps.procedures['apps.install'].run({appId: out.appId})
	let row
	for (let i = 0; i < 150; i++) {
		row = (await apps.procedures['apps.list'].run()).find((a) => a.id === out.appId)
		if (row && row.state !== 'installing') break
		await new Promise((r) => setTimeout(r, 40))
	}
	assert.equal(row?.state, 'running', row?.error)
	assert.equal(row.port, out.port)
	const ran = YAML.parse(await readFile(join(apps.appDirFor(out.appId), 'compose.omarchy.yml'), 'utf8'))
	assert.match(String(ran.services.app.ports[0]), /^127\.0\.0\.1:\d+:80$/)
	assert.deepEqual(ran.services.app.volumes, ['${APP_DATA_DIR}/data/html:/usr/share/nginx/html:ro'])
})

test('an imported Compose file gets no more than a store app would: host folders and the Docker socket still need the owner’s say', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'compose-import-perm-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const prevDockerHost = process.env.DOCKER_HOST
	t.after(() => {
		if (prevDockerHost === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prevDockerHost
	})
	await writeFile(join(root, 'podman.sock'), '')
	process.env.DOCKER_HOST = `unix://${join(root, 'podman.sock')}`
	const run = async (cmd, args) => (cmd === 'podman' && args[0] === 'info' ? '{}' : '')
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), defaultStores: [], systemApps: null, run})
	t.after(() => apps.close())
	await apps.procedures['apps.importCompose'].run({name: 'Agent', compose: 'services:\n  a:\n    image: portainer/agent\n    privileged: true\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock", "/etc:/host-etc"]\n'}, OWNER)
	const detail = await apps.procedures['appStore.app'].run({appId: 'agent'})
	assert.deepEqual([...detail.permissions].sort(), ['containers', 'privileged', 'refused'])
	await assert.rejects(apps.procedures['apps.install'].run({appId: 'agent', grant: []}), /never gives an app: \/etc/)
})

import net from 'node:net'
import {portIsFixed, publishedHostPorts} from '../omarchyd/apps.mjs'

function hold(port, host = '0.0.0.0') {
	return new Promise((resolve, reject) => {
		const s = net.createServer()
		s.once('error', reject)
		s.listen(port, host, () => resolve(s))
	})
}
async function freePort() {
	for (;;) {
		const p = 20_000 + Math.floor(Math.random() * 19_000)
		const s = await hold(p).catch(() => null)
		if (!s) continue
		await new Promise((r) => s.close(r))
		return p
	}
}
async function harness(t) {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'compose-ports-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const prevDockerHost = process.env.DOCKER_HOST
	t.after(() => {
		if (prevDockerHost === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prevDockerHost
	})
	await writeFile(join(root, 'podman.sock'), '')
	process.env.DOCKER_HOST = `unix://${join(root, 'podman.sock')}`
	const up = new Set()
	const run = async (cmd, args) => {
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			const verb = args.find((a) => ['up', 'stop', 'restart', 'pull', 'ps', 'down'].includes(a))
			if (verb === 'up' || verb === 'restart') up.add(args[1])
			if (verb === 'stop' || verb === 'down') up.delete(args[1])
			if (verb === 'ps') return JSON.stringify([{Service: 'web', State: up.has(args[1]) ? 'running' : 'exited'}])
			return ''
		}
		if (cmd === 'podman') {
			if (args[0] === 'info') return '{}'
			if (args[0] === 'ps') return JSON.stringify([...up].map((p) => ({Labels: {'com.docker.compose.project': p}, State: 'running'})))
			return ''
		}
		return ''
	}
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), gatewayHost: '127.0.0.1', defaultStores: [], systemApps: null, run})
	t.after(() => apps.close())
	const settle = async (id) => {
		let row
		for (let i = 0; i < 150; i++) {
			row = (await apps.procedures['apps.list'].run()).find((a) => a.id === id)
			if (row && row.state !== 'installing') return row
			await new Promise((r) => setTimeout(r, 40))
		}
		return row
	}
	return {apps, settle}
}

test('which published ports are found, and which can move', () => {
	const list = publishedHostPorts('services:\n  a:\n    image: x\n    ports:\n      - "3000:80"\n      - 127.0.0.1:9000:9000\n      - "53:53/udp"\n      - "${MCP_PORT:-8001}:8001"\n      - 9100-9105:9100-9105\n      - "7000"\n      - target: 22\n        published: "2222"\n  b:\n    image: y\n    network_mode: host\n    ports: ["5000:5000"]\n')
	assert.deepEqual(list.map((p) => [p.service, p.host, p.proto]), [['a', 3000, 'tcp'], ['a', 53, 'udp'], ['a', 8001, 'tcp'], ['a', 2222, 'tcp']])
	assert.equal(portIsFixed(8001), false)
	assert.equal(portIsFixed(8001, 'udp'), true)
	assert.equal(portIsFixed(32400), true)
	assert.equal(portIsFixed(443), true)
})

test('an extra port another program holds moves to a free one, and the app shows where it went', async (t) => {
	const {apps, settle} = await harness(t)
	const busy = await freePort()
	const holder = await hold(busy)
	t.after(() => holder.close())
	const out = await apps.procedures['apps.importCompose'].run({name: 'Mapper', compose: `services:\n  web:\n    image: example/mapper:1\n    ports:\n      - "3000:80"\n      - "${busy}:8001"\n`}, OWNER)
	await apps.procedures['apps.install'].run({appId: out.appId})
	const row = await settle(out.appId)
	assert.equal(row.state, 'running', row.error)
	assert.equal(row.movedPorts.length, 1)
	assert.equal(row.movedPorts[0].from, busy)
	assert.ok(row.movedPorts[0].to !== busy && row.movedPorts[0].to >= 10_000)
	const ran = YAML.parse(await readFile(join(apps.appDirFor(out.appId), 'compose.omarchy.yml'), 'utf8'))
	assert.ok(ran.services.web.ports.includes(`${row.movedPorts[0].to}:8001`), JSON.stringify(ran.services.web.ports))

	holder.close()
	await apps.procedures['apps.update'].run({appId: out.appId})
	const again = await settle(out.appId)
	assert.deepEqual(again.movedPorts, row.movedPorts)
})

test('a port other devices look for (UDP, or a known one) does not move: the install stops first and says who has it', async (t) => {
	const {apps, settle} = await harness(t)
	const busy = await freePort()
	const first = await apps.procedures['apps.importCompose'].run({name: 'Relay One', compose: `services:\n  web:\n    image: example/relay:1\n    ports:\n      - "3000:80"\n      - "${busy}:${busy}/udp"\n`}, OWNER)
	await apps.procedures['apps.install'].run({appId: first.appId})
	assert.equal((await settle(first.appId)).state, 'running')
	const second = await apps.procedures['apps.importCompose'].run({name: 'Relay Two', compose: `services:\n  web:\n    image: example/relay:1\n    ports:\n      - "3000:80"\n      - "${busy}:${busy}/udp"\n`}, OWNER)
	await assert.rejects(apps.procedures['apps.install'].run({appId: second.appId}), new RegExp(`needs port ${busy} \\(UDP\\), and Relay One already uses it`))
	assert.equal((await apps.procedures['apps.list'].run()).some((a) => a.id === second.appId), false, 'nothing was installed')
})

test('an installed app’s ports can be changed: its web page’s port and the extra ports it publishes', async (t) => {
	const {apps, settle} = await harness(t)
	const [web, extra, newWeb, newExtra] = [await freePort(), await freePort(), await freePort(), await freePort()]
	const out = await apps.procedures['apps.importCompose'].run({name: 'Mapper Two', compose: `services:\n  web:\n    image: example/mapper:1\n    ports:\n      - "${web}:80"\n      - "${extra}:8001"\n`}, OWNER)
	await apps.procedures['apps.install'].run({appId: out.appId})
	assert.equal((await settle(out.appId)).state, 'running')
	const before = await apps.procedures['apps.ports'].run({appId: out.appId})
	assert.deepEqual(before.extra.map((p) => [p.port, p.original, p.fixed]), [[extra, extra, false]])
	assert.equal(before.web.movable, true)

	await assert.rejects(apps.procedures['apps.setPorts'].run({appId: out.appId, port: 7780}), /kept for My Own Data Center/)
	await assert.rejects(apps.procedures['apps.setPorts'].run({appId: out.appId, port: 80}), /1024 to 65535/)
	await assert.rejects(apps.procedures['apps.setPorts'].run({appId: out.appId, extra: {9999: newExtra}}), /doesn’t publish port 9999/)
	await assert.rejects(apps.procedures['apps.setPorts'].run({appId: out.appId, port: newWeb, extra: {[extra]: newWeb}}), /given twice/)

	const res = await apps.procedures['apps.setPorts'].run({appId: out.appId, port: newWeb, extra: {[extra]: newExtra}})
	assert.equal(res.changed, true)
	const row = await settle(out.appId)
	assert.equal(row.state, 'running')
	assert.equal(row.port, newWeb)
	assert.deepEqual(row.movedPorts, [{from: extra, to: newExtra}])
	const ran = YAML.parse(await readFile(join(apps.appDirFor(out.appId), 'compose.omarchy.yml'), 'utf8'))
	assert.ok(ran.services.web.ports.includes(`${newExtra}:8001`), JSON.stringify(ran.services.web.ports))
	const reach = (port) => new Promise((resolve) => net.connect(port, '127.0.0.1').once('connect', function () { this.destroy(); resolve(true) }).once('error', () => resolve(false)))
	assert.equal(await reach(newWeb), true)
	assert.equal(await reach(web), false)

	await apps.procedures['apps.update'].run({appId: out.appId})
	await settle(out.appId)
	const after = YAML.parse(await readFile(join(apps.appDirFor(out.appId), 'compose.omarchy.yml'), 'utf8'))
	assert.ok(after.services.web.ports.includes(`${newExtra}:8001`))
	assert.equal((await apps.procedures['apps.list'].run()).find((a) => a.id === out.appId).port, newWeb)

	const other = await apps.procedures['apps.importCompose'].run({name: 'Other Thing', compose: `services:\n  web:\n    image: example/other:1\n    ports:\n      - "${await freePort()}:80"\n`}, OWNER)
	await apps.procedures['apps.install'].run({appId: other.appId})
	await settle(other.appId)
	await assert.rejects(apps.procedures['apps.setPorts'].run({appId: other.appId, port: newWeb}), /Mapper Two already uses port/)

	await apps.procedures['apps.setPorts'].run({appId: out.appId, extra: {[extra]: extra}})
	assert.equal((await settle(out.appId)).movedPorts, undefined)
})
