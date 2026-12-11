// Alerts out, with no network: the relay is given fetch and DNS.
import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {buildRequest, createAlertRelay} from '../omarchyd/alert-relay.mjs'

const alert = (id, extra = {}) => ({id, kind: extra.kind ?? 'disk', severity: extra.severity ?? 'warning', name: extra.name ?? 'nas', message: extra.message ?? `${id} is full`})

async function temp() {
	const root = await mkdtemp(join(tmpdir(), 'alerts-out-'))
	return {root, dataDir: join(root, 'data'), rm: () => rm(root, {recursive: true, force: true})}
}

function harness(dataDir, {list = () => [], now = () => 1_000_000, status = 200, resolve = async () => [{address: '93.184.216.34'}], serverName = () => 'Home', fetchImpl} = {}) {
	const calls = []
	const logs = []
	const relay = createAlertRelay({
		dataDir,
		alerts: async () => list(),
		serverName,
		now,
		resolve,
		log: (m) => logs.push(String(m)),
		fetchImpl: fetchImpl ?? (async (url, opts) => (calls.push({url, opts}), {status})),
	})
	return {relay, calls, logs}
}

test('ntfy and webhook bodies match the built-in shape', () => {
	const url = new URL('https://ntfy.sh/my-topic')
	const ntfy = buildRequest('ntfy', url, {
		server: 'Café',
		alerts: [{id: '1', kind: 'disk', severity: 'warning', name: 'nas', message: 'disk\nfull'}],
		cleared: [{id: '2', kind: 'temp', severity: 'critical', name: 'nas', message: 'hot'}],
	})
	assert.equal(ntfy.url, 'https://ntfy.sh/my-topic')
	assert.equal(ntfy.method, 'POST')
	assert.equal(ntfy.headers['content-type'], 'text/plain; charset=utf-8')
	assert.equal(ntfy.headers.title, 'Caf?: 2 alerts')
	assert.equal(ntfy.headers.priority, '4')
	assert.equal(ntfy.headers.tags, 'warning')
	assert.equal(ntfy.body, 'disk full\nCleared: hot')
	const one = buildRequest('ntfy', new URL('https://ntfy.sh/t'), {server: 'Home', alerts: [{id: '1', kind: 'temp', severity: 'critical', name: 'n', message: 'hot'}]})
	assert.equal(one.headers.priority, '5')
	assert.equal(one.headers.title, 'Home: one alert')
	const clearedOnly = buildRequest('ntfy', new URL('https://ntfy.sh/t'), {server: 'Home', alerts: [], cleared: [{id: '2', kind: 'temp', severity: 'warning', name: 'n', message: 'hot'}]})
	assert.equal(clearedOnly.headers.priority, '2')
	assert.equal(clearedOnly.headers.tags, 'white_check_mark')
	const hook = buildRequest('webhook', new URL('https://example.com/hook'), {
		server: 'Home',
		alerts: [{id: '1', kind: 'disk', severity: 'warning', name: 'nas', message: 'disk full'}],
		cleared: [{id: '2', kind: 'temp', severity: 'nope', name: 'nas', message: 'hot'}],
	})
	assert.equal(hook.method, 'POST')
	assert.equal(hook.headers['content-type'], 'application/json')
	assert.deepEqual(JSON.parse(hook.body), {
		source: 'my-own-data-center',
		server: 'Home',
		alerts: [
			{id: '1', kind: 'disk', severity: 'warning', machine: 'nas', message: 'disk full', state: 'raised'},
			{id: '2', kind: 'temp', severity: 'info', machine: 'nas', message: 'hot', state: 'cleared'},
		],
	})
})

test('the same id is sent once', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 1_000_000
		const live = [alert('a')]
		const {relay, calls} = harness(box.dataDir, {list: () => live, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', level: 'warning'})
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls.length, 1)
		t += 120_000
		assert.equal((await relay.check()).sent, 0)
		assert.equal((await relay.check()).reason, 'nothing new')
		assert.equal(calls.length, 1)
	} finally {
		await box.rm()
	}
})

test('a second automatic check inside a minute sends nothing, and a test does not move the clock', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 10_000
		const live = [alert('a')]
		const {relay, calls} = harness(box.dataDir, {list: () => live, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		assert.equal((await relay.check()).sent, 1)
		live.push(alert('b', {kind: 'temp', severity: 'critical', message: 'hot'}))
		t = 20_000
		const waiting = await relay.check()
		assert.equal(waiting.sent, 0)
		assert.equal(waiting.reason, 'waiting')
		assert.equal(calls.length, 1)
		await relay.procedures['alertsOut.test'].run()
		assert.equal(calls.length, 2)
		assert.match(calls[1].opts.body, /Test from Home/)
		t = 69_999
		assert.equal((await relay.check()).reason, 'waiting')
		assert.equal(calls.length, 2)
		t = 70_000
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls.length, 3)
		const sent = JSON.parse(calls[2].opts.body)
		assert.deepEqual(sent.alerts.map((a) => a.id), ['b'])
	} finally {
		await box.rm()
	}
})

test('a slow send leaves the next look free a minute later', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 1_000_000
		const live = [alert('a')]
		const calls = []
		let scheduled = null
		let ready = null
		const arrived = () => scheduled ? Promise.resolve(scheduled) : new Promise((resolve) => { ready = resolve })
		const relay = createAlertRelay({
			dataDir: box.dataDir,
			alerts: async () => live,
			serverName: () => 'Home',
			now: () => t,
			resolve: async () => [{address: '93.184.216.34'}],
			log: () => {},
			fetchImpl: async (url, opts) => {
				calls.push({url, opts})
				t += 2_000
				return {status: 200}
			},
			setTimeoutFn: (fn, ms) => {
				scheduled = {fn, ms}
				ready?.(scheduled)
				ready = null
				return {unref() {}}
			},
			clearTimeoutFn: () => {},
		})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		relay.start(60_000)
		assert.equal(scheduled.ms, 60_000)
		const first = scheduled.fn
		scheduled = null
		first()
		const afterSend = await arrived()
		assert.equal(calls.length, 1)
		assert.equal(afterSend.ms, 60_000)
		live.push(alert('b', {kind: 'temp', severity: 'critical', message: 'hot'}))
		t += afterSend.ms
		const next = afterSend.fn
		scheduled = null
		next()
		await arrived()
		assert.equal(calls.length, 2)
		assert.deepEqual(JSON.parse(calls[1].opts.body).alerts.map((item) => item.id), ['b'])
		relay.stop()
	} finally {
		await box.rm()
	}
})

test('get has no url and no topic', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const {relay} = harness(box.dataDir)
		await relay.procedures['alertsOut.set'].run({kind: 'ntfy', url: 'https://ntfy.sh/secret-topic?token=hidden', level: 'critical', resolved: true})
		const got = await relay.procedures['alertsOut.get'].run()
		assert.deepEqual(Object.keys(got).sort(), ['host', 'kind', 'level', 'on', 'resolved'])
		assert.equal(got.kind, 'ntfy')
		assert.equal(got.host, 'ntfy.sh')
		assert.equal(got.level, 'critical')
		assert.equal(got.resolved, true)
		assert.equal(got.on, true)
		assert.equal(got.url, undefined)
		const text = JSON.stringify(got)
		assert.equal(text.includes('secret-topic'), false)
		assert.equal(text.includes('hidden'), false)
		assert.equal(text.includes('https://'), false)
	} finally {
		await box.rm()
	}
})

test('a 302 fails and the fetch saw redirect manual', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const {relay, calls} = harness(box.dataDir, {list: () => [alert('a')], status: 302})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		await assert.rejects(relay.check(), /somewhere else/)
		assert.equal(calls.length, 1)
		assert.equal(calls[0].opts.redirect, 'manual')
		assert.equal(calls[0].opts.method, 'POST')
		const again = harness(box.dataDir, {list: () => [alert('a')]})
		assert.equal((await again.relay.check()).sent, 1, 'a refused redirect does not count as sent')
	} finally {
		await box.rm()
	}
})

test('public http is rejected and a private http address is allowed', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const {relay, calls} = harness(box.dataDir, {list: () => [alert('a')]})
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://example.com/hook'}), /https:\/\//)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://8.8.8.8/hook'}), /https:\/\//)
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://192.168.1.20/hook'})
		const got = await relay.procedures['alertsOut.get'].run()
		assert.equal(got.host, '192.168.1.20')
		assert.equal(got.on, true)
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls[0].url, 'http://192.168.1.20/hook')
		assert.equal(calls[0].opts.redirect, 'manual')
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		assert.equal((await relay.procedures['alertsOut.get'].run()).host, 'example.com')
	} finally {
		await box.rm()
	}
})

test('169.254.169.254 and fe80::1 are rejected', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const {relay} = harness(box.dataDir, {resolve: async () => [{address: '169.254.169.254'}]})
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://169.254.169.254/latest'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://[fe80::1]/'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://169.254.169.254/latest'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://[fe80::1]/'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://0xA9FEA9FE/latest'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://[::ffff:169.254.169.254]/latest'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://[::ffff:169.254.169.254]/latest'}), /local link/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://metadata.local/latest'}), /https:\/\//)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'ntfy', url: 'https://user:pass@ntfy.sh/my-topic'}), /sign-in/)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'ntfy', url: 'https://token@ntfy.sh/my-topic'}), /sign-in/)
	} finally {
		await box.rm()
	}
})

test('a damaged file stays off and its bytes do not change', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const file = join(box.dataDir, 'alert-relay.json')
		await writeFile(file, '{')
		const before = await readFile(file)
		const {relay, calls} = harness(box.dataDir, {list: () => [alert('a')]})
		const got = await relay.procedures['alertsOut.get'].run()
		assert.equal(got.on, false)
		assert.equal(got.kind, null)
		assert.equal(got.host, '')
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'}), /damaged/)
		assert.equal((await relay.check()).reason, 'off')
		assert.equal(calls.length, 0)
		assert.deepEqual(await readFile(file), before)
	} finally {
		await box.rm()
	}
})

test('plugins: unknown id, ignored files, a throwing build, and a returned url', async () => {
	const box = await temp()
	const plug = join(box.dataDir, 'alert-plugins')
	try {
		await mkdir(plug, {recursive: true})
		await writeFile(join(plug, 'ntfy.mjs'), "globalThis.__alertNtfyFile = true\nexport const id = 'ntfy'\nexport const label = 'Nope'\nexport function build() { return {url: 'https://example.com/x'} }\n")
		await writeFile(join(plug, 'lonely.mjs'), "export const id = 'lonely'\nexport const label = 'Lonely'\n")
		await writeFile(join(plug, 'crash.mjs'), "throw new Error('do not load')\n")
		await writeFile(join(plug, 'boom.mjs'), "export const id = 'boom'\nexport const label = 'Boom'\nexport function build() { throw new Error('https://secret.example/token-value') }\n")
		await writeFile(join(box.root, 'outside.mjs'), "globalThis.__alertOutside = true\nexport const id = 'outside'\nexport const label = 'Outside'\nexport function build() { return {url: 'https://example.com/x'} }\n")
		await symlink(join(box.root, 'outside.mjs'), join(plug, 'outside.mjs'))
		await writeFile(join(plug, 'pager.url'), 'http://203.0.113.9/hook\n')
		await writeFile(join(plug, 'pager.mjs'), [
			"import {readFileSync} from 'node:fs'",
			"export const id = 'pager'",
			"export const label = 'Pager'",
			'export function build({server, alerts}) {',
			"  const url = readFileSync(new URL('./pager.url', import.meta.url), 'utf8').trim()",
			"  return {url, method: 'PUT', headers: {'x-from': 'pager'}, body: server + ':' + alerts.length, redirect: 'follow'}",
			'}',
			'',
		].join('\n'))
		let t = 1_000_000
		const live = [alert('a')]
		const {relay, calls, logs} = harness(box.dataDir, {list: () => live, now: () => t})
		const plugins = await relay.procedures['alertsOut.plugins'].run()
		assert.deepEqual(plugins.slice(0, 2), [
			{id: 'ntfy', label: 'ntfy', needsUrl: true},
			{id: 'webhook', label: 'Webhook', needsUrl: true},
		])
		assert.equal(plugins.filter((p) => p.id === 'ntfy').length, 1)
		assert.equal(plugins.some((p) => p.id === 'lonely' || p.id === 'outside' || p.id === 'crash'), false)
		assert.deepEqual(plugins.find((p) => p.id === 'pager'), {id: 'pager', label: 'Pager', needsUrl: false})
		assert.equal(globalThis.__alertNtfyFile, undefined)
		assert.equal(globalThis.__alertOutside, undefined)
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'nope', url: 'https://example.com/hook'}), /plugin/)
		await relay.procedures['alertsOut.set'].run({kind: 'boom'})
		const quiet = await relay.check()
		assert.equal(quiet.sent, 0)
		assert.equal(calls.length, 0)
		assert.equal(logs.some((line) => line.includes('secret') || line.includes('token-value')), false)
		await relay.procedures['alertsOut.set'].run({kind: 'pager'})
		const off = await relay.procedures['alertsOut.get'].run()
		assert.equal(off.on, true)
		assert.equal(off.host, '')
		assert.equal(off.url, undefined)
		await assert.rejects(relay.check(), /https:\/\//)
		assert.equal(calls.length, 0)
		await writeFile(join(plug, 'pager.url'), 'https://alerts.example/post\n')
		const sent = await relay.check()
		assert.equal(sent.sent, 1)
		assert.equal(calls.length, 1)
		assert.equal(calls[0].url, 'https://alerts.example/post')
		assert.equal(calls[0].opts.method, 'POST')
		assert.equal(calls[0].opts.redirect, 'manual')
		assert.equal(calls[0].opts.headers['x-from'], 'pager')
		assert.equal(calls[0].opts.body, 'Home:1')
		t += 120_000
		assert.equal((await relay.check()).sent, 0)
		assert.equal(calls.length, 1)
	} finally {
		delete globalThis.__alertNtfyFile
		delete globalThis.__alertOutside
		await box.rm()
	}
})

test('a plugin with needsUrl is given the saved address, and get does not reveal it', async () => {
	const box = await temp()
	const plug = join(box.dataDir, 'alert-plugins')
	try {
		await mkdir(plug, {recursive: true})
		await writeFile(join(plug, 'hook.mjs'), [
			"export const id = 'hook'",
			"export const label = 'Hook'",
			'export const needsUrl = true',
			'export function build({url, server}) {',
			"  return {url: 'https://alerts.example/post', method: 'POST', headers: {}, body: String(url) + ' ' + server}",
			'}',
			'',
		].join('\n'))
		const {relay, calls} = harness(box.dataDir, {list: () => [alert('a')]})
		await assert.rejects(relay.procedures['alertsOut.set'].run({kind: 'hook'}), /address/)
		await relay.procedures['alertsOut.set'].run({kind: 'hook', url: 'https://owner.example/secret-topic'})
		const got = await relay.procedures['alertsOut.get'].run()
		assert.equal(got.kind, 'hook')
		assert.equal(got.host, 'owner.example')
		assert.equal(got.on, true)
		assert.equal(JSON.stringify(got).includes('secret-topic'), false)
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls[0].url, 'https://alerts.example/post')
		assert.equal(calls[0].opts.redirect, 'manual')
		assert.equal(calls[0].opts.body, 'https://owner.example/secret-topic Home')
		const listed = await relay.procedures['alertsOut.plugins'].run()
		assert.equal(listed.some((p) => JSON.stringify(p).includes('http')), false)
		assert.deepEqual(listed.find((p) => p.id === 'hook'), {id: 'hook', label: 'Hook', needsUrl: true})
	} finally {
		await box.rm()
	}
})

test('a cleared alert is forgotten, and included when the owner asked', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 5_000
		const live = [alert('a'), alert('b')]
		const {relay, calls} = harness(box.dataDir, {list: () => live, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', resolved: false})
		assert.equal((await relay.check()).sent, 2)
		live.pop()
		t += 120_000
		assert.equal((await relay.check()).sent, 0)
		assert.equal(calls.length, 1)
		live.push(alert('b'))
		t += 120_000
		assert.equal((await relay.check()).sent, 1)
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', resolved: true})
		live.pop()
		t += 120_000
		assert.equal((await relay.check()).sent, 1)
		const body = JSON.parse(calls.at(-1).opts.body)
		assert.equal(body.alerts.length, 1)
		assert.equal(body.alerts[0].id, 'b')
		assert.equal(body.alerts[0].state, 'cleared')
		t += 120_000
		assert.equal((await relay.check()).reason, 'nothing new')
	} finally {
		await box.rm()
	}
})

test('an http name is sent to the address that was checked', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 1_000_000
		let lookups = 0
		const resolve = async () => {
			lookups += 1
			return [{address: '10.0.0.8'}]
		}
		const {relay, calls} = harness(box.dataDir, {list: () => [alert('a')], resolve, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://nas.home:8080/hook'})
		const afterSet = lookups
		assert.equal((await relay.check()).sent, 1)
		assert.equal(lookups - afterSet, 1)
		assert.equal(calls[0].url, 'http://nas.home:8080/hook')
		assert.equal(calls[0].opts.pin, '10.0.0.8')
		assert.equal(calls[0].opts.headers.host, undefined)
		assert.equal(calls[0].opts.redirect, 'manual')
		t += 120_000
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls[1].url, 'https://example.com/hook')
		assert.equal(calls[1].opts.headers.host, undefined)
		t += 120_000
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'http://[::ffff:192.168.1.20]/hook'})
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls[2].url, 'http://[::ffff:c0a8:114]/hook')
		assert.equal(calls[2].opts.pin, '::ffff:c0a8:114')
	} finally {
		await box.rm()
	}
})

test('an http name is connected to the allowed address and keeps its name', async () => {
	const hits = []
	const server = http.createServer((req, res) => {
		const chunks = []
		req.on('data', (chunk) => chunks.push(chunk))
		req.on('end', () => {
			hits.push({host: req.headers.host, url: req.url, body: Buffer.concat(chunks).toString()})
			res.end('ok')
		})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const {port} = server.address()
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		const relay = createAlertRelay({
			dataDir: box.dataDir,
			alerts: async () => [alert('a')],
			resolve: async () => [{address: '127.0.0.1'}],
			serverName: () => 'Home',
			now: () => 1_000_000,
		})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: `http://nas.home:${port}/hook`})
		assert.equal((await relay.check()).sent, 1)
		assert.equal(hits.length, 1)
		assert.equal(hits[0].host, `nas.home:${port}`)
		assert.equal(hits[0].url, '/hook')
		assert.match(hits[0].body, /"state":"raised"/)
	} finally {
		server.close()
		await box.rm()
	}
})

test('an alert that is still active is not reported as cleared', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 5_000
		const live = [alert('hot', {severity: 'critical'}), alert('warm', {severity: 'warning'})]
		const {relay, calls} = harness(box.dataDir, {list: () => live, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', level: 'warning', resolved: true})
		assert.equal((await relay.check()).sent, 2)
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', level: 'critical', resolved: true})
		t += 120_000
		assert.equal((await relay.check()).sent, 0)
		assert.equal(calls.length, 1)
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', level: 'warning', resolved: true})
		t += 120_000
		assert.equal((await relay.check()).reason, 'nothing new')
		assert.equal(calls.length, 1)
		live.pop()
		t += 120_000
		assert.equal((await relay.check()).sent, 1)
		const body = JSON.parse(calls.at(-1).opts.body)
		assert.equal(body.alerts.length, 1)
		assert.equal(body.alerts[0].id, 'warm')
		assert.equal(body.alerts[0].state, 'cleared')
	} finally {
		await box.rm()
	}
})

test('an alert past the first 20 is not treated as cleared', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 5_000
		const live = Array.from({length: 21}, (_, i) => alert(String(i)))
		const {relay, calls} = harness(box.dataDir, {list: () => live, now: () => t})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook', resolved: true})
		assert.equal((await relay.check()).sent, 20)
		live.unshift(live.pop())
		t += 120_000
		assert.equal((await relay.check()).sent, 1)
		const entered = JSON.parse(calls.at(-1).opts.body).alerts
		assert.deepEqual(entered.map((a) => a.id), ['20'])
		assert.equal(entered[0].state, 'raised')
		const idx = live.findIndex((a) => a.id === '19')
		live.splice(idx, 1)
		t += 120_000
		assert.equal((await relay.check()).sent, 1)
		const gone = JSON.parse(calls.at(-1).opts.body).alerts
		assert.equal(gone[0].id, '19')
		assert.equal(gone[0].state, 'cleared')
	} finally {
		await box.rm()
	}
})

test('turning alerts off during a send does not skip that alert later', async () => {
	const box = await temp()
	try {
		await mkdir(box.dataDir)
		let t = 5_000
		let release
		let entered
		const enteredGate = new Promise((r) => { entered = r })
		const releaseGate = new Promise((r) => { release = r })
		const {relay, calls} = harness(box.dataDir, {
			list: () => [alert('a')],
			now: () => t,
			fetchImpl: async (url, opts) => {
				calls.push({url, opts})
				entered()
				await releaseGate
				return {status: 200}
			},
		})
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://example.com/hook'})
		const pending = relay.check()
		await enteredGate
		await relay.procedures['alertsOut.set'].run({kind: 'off'})
		release()
		assert.equal((await pending).reason, 'changed')
		t += 120_000
		await relay.procedures['alertsOut.set'].run({kind: 'webhook', url: 'https://other.example/hook'})
		assert.equal((await relay.check()).sent, 1)
		assert.equal(calls.length, 2)
		assert.equal(calls[0].url, 'https://example.com/hook')
		assert.equal(calls[1].url, 'https://other.example/hook')
		assert.equal(JSON.parse(calls[1].opts.body).alerts[0].id, 'a')
	} finally {
		await box.rm()
	}
})
