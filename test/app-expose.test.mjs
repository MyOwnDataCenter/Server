import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApps} from '../omarchyd/apps.mjs'

test('an app’s ports open on this network until the owner opens them', async () => {
	const root = await mkdtemp(join(tmpdir(), 'app-expose-'))
	const data = join(root, 'data')
	const appsDir = join(data, 'apps')
	await mkdir(appsDir, {recursive: true})
	await writeFile(
		join(appsDir, 'apps.json'),
		JSON.stringify({stores: [], recent: [], apps: [{id: 'demo', name: 'Demo', state: 'stopped', port: 8123, openPorts: [8989]}]}),
	)
	const opened = []
	const closed = []
	const apps = createApps({
		dataDir: data,
		home: join(root, 'home'),
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 0,
		run: async (cmd, args) => (cmd === 'podman' && args?.[0] === 'ps' ? '[]' : ''),
		firewall: {
			open: async (port, scope) => opened.push([port, scope]),
			close: async (port) => closed.push(port),
		},
	})
	try {
		const list = await apps.procedures['apps.list'].run()
		const demo = list.find((a) => a.id === 'demo')
		assert.equal(demo.expose, 'local')
		assert.ok(opened.some((row) => row[0] === 8989 && row[1] === 'local'))
		assert.ok(opened.some((row) => row[0] === 8123 && row[1] === 'local'))
		assert.equal(opened.some((row) => row[1] !== 'local'), false)
		opened.length = 0
		assert.deepEqual(await apps.procedures['apps.setExpose'].run({appId: 'demo', expose: 'open'}), {expose: 'open'})
		assert.ok(closed.includes(8989))
		assert.ok(closed.includes(8123))
		assert.ok(opened.some((row) => row[0] === 8989 && row[1] === 'open'))
		assert.ok(opened.some((row) => row[0] === 8123 && row[1] === 'open'))
		const saved = JSON.parse(await readFile(join(appsDir, 'apps.json'), 'utf8'))
		assert.equal(saved.apps.find((a) => a.id === 'demo').expose, 'open')
		opened.length = 0
		await apps.procedures['apps.setExpose'].run({appId: 'demo', expose: 'local'})
		const again = JSON.parse(await readFile(join(appsDir, 'apps.json'), 'utf8'))
		assert.equal(again.apps.find((a) => a.id === 'demo').expose, undefined)
		assert.ok(opened.some((row) => row[0] === 8989 && row[1] === 'local'))
	} finally {
		apps.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('the app sheet offers this network first', async () => {
	const sheet = await readFile(new URL('../web/src/AppSheet.tsx', import.meta.url), 'utf8')
	assert.match(sheet, /Only this network/)
	assert.match(sheet, /apps\.setExpose/)
	assert.match(sheet, /app\.expose !== 'open'/)
	const server = await readFile(new URL('../omarchyd/server.mjs', import.meta.url), 'utf8')
	assert.match(server, /apps\.setExpose/)
	assert.match(server, /change who can reach an app/)
})
