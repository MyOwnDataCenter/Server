import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, test} from 'node:test'

import {createCluster, homeNetworkHosts, joinProof, modcRequest, normalizeCode, parseBrowseLine} from '../omarchyd/cluster.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'

// Two (or three) real installs: each has its own certificate authority and an HTTPS server that answers
// /cluster/* the way omarchyd does, so joining goes over real TLS.
let root
before(async () => {
	root = await mkdtemp(join(os.tmpdir(), 'cluster-'))
})
after(async () => {
	await rm(root, {recursive: true, force: true})
})

let made = 0
async function install(name, opts = {}) {
	const dir = join(root, `${name}-${++made}`)
	const tlsDir = join(dir, 'tls')
	await ensureTls({dir: tlsDir, names: {dns: ['localhost'], ips: ['127.0.0.1']}})
	const cluster = createCluster({dataDir: dir, tlsDir, webPort: 7780, version: '0.9.170', hostname: () => name, addresses: () => ['192.168.1.50'], advertise: false, lanHosts: () => [], beatMs: 0, log: () => {}, ...opts})
	await cluster.ready
	const server = await serve(tlsDir, cluster)
	const port = server.address().port
	return {dir, tlsDir, cluster, server, port, address: `127.0.0.1:${port}`, call: (name, input) => cluster.procedures[name].run(input)}
}
async function serve(tlsDir, cluster) {
	const [key, cert] = await Promise.all([readFile(join(tlsDir, 'server.key')), readFile(join(tlsDir, 'server.crt'))])
	const server = https.createServer({key, cert}, async (req, res) => {
		const send = (r) => {
			res.writeHead(r.status, {'content-type': 'application/json'})
			res.end(JSON.stringify(r.body))
		}
		if (req.url === '/cluster/hello') return send(await cluster.publicHello())
		const chunks = []
		for await (const c of req) chunks.push(c)
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
		const headers = {'x-modc-node': req.headers['x-modc-node'], authorization: req.headers.authorization}
		if (req.url === '/cluster/join') return send(await cluster.publicJoin(body))
		if (req.url === '/cluster/beat') return send(await cluster.publicBeat(body, headers))
		if (req.url === '/cluster/bye') return send(await cluster.publicBye(body, headers))
		send({status: 404, body: {}})
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	return server
}
const close = async (...installs) => {
	for (const i of installs) {
		i.cluster.close()
		await new Promise((r) => i.server.close(r))
	}
}

test('a computer joins with the code the main shows, and each side knows the other', async () => {
	const main = await install('main')
	const node = await install('node')
	try {
		assert.equal((await main.call('cluster.status')).role, 'solo')
		const {code} = await main.call('cluster.invite')
		assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
		const joined = await node.call('cluster.join', {address: main.address, code: code.toLowerCase()})
		assert.equal(joined.role, 'node')
		assert.equal(joined.main.name, 'main')
		assert.equal(joined.main.online, true)
		assert.equal(joined.main.ca, undefined, 'the main’s authority stays out of what the page sees')
		const m = await main.call('cluster.status')
		assert.equal(m.role, 'main')
		assert.equal(m.nodes.length, 1)
		assert.equal(m.nodes[0].name, 'node')
		assert.deepEqual(m.nodes[0].addresses, ['192.168.1.50'])
		assert.equal(m.nodes[0].online, true)
		assert.deepEqual(m.invites, [], 'a code works once')
		const key = await stat(join(node.dir, 'cluster-key'))
		assert.equal(key.mode & 0o777, 0o600)
		const saved = JSON.parse(await readFile(join(main.dir, 'cluster.json'), 'utf8'))
		assert.equal(JSON.stringify(saved).includes((await readFile(join(node.dir, 'cluster-key'), 'utf8')).trim()), false, 'the main keeps only a hash of the node’s key')
	} finally {
		await close(main, node)
	}
})

test('a wrong code, a used code and an old code are refused, and nothing changes', async () => {
	let clock = Date.now()
	const main = await install('main', {now: () => clock})
	const node = await install('node', {now: () => clock})
	try {
		const {code} = await main.call('cluster.invite')
		await assert.rejects(node.call('cluster.join', {address: main.address, code: 'AAAA-AAAA'}), /code isn’t right/)
		assert.equal((await node.call('cluster.status')).role, 'solo')
		assert.equal((await main.call('cluster.status')).nodes.length, 0)
		await assert.rejects(stat(join(node.dir, 'cluster-key')))
		clock += 11 * 60_000
		await assert.rejects(node.call('cluster.join', {address: main.address, code}), /no join code open/)
		assert.equal((await main.call('cluster.status')).role, 'solo')
	} finally {
		await close(main, node)
	}
})

test('too many wrong codes wait a minute, and then the codes out there are spent', async () => {
	let clock = Date.now()
	const main = await install('main', {now: () => clock})
	try {
		const {code} = await main.call('cluster.invite')
		const fp = (await modcRequest({host: '127.0.0.1', port: main.port, path: '/cluster/hello'})).fingerprint
		const wrong = async () => (await main.cluster.publicJoin({nonce: 'n'.repeat(24), proof: '0'.repeat(64)})).status
		for (let i = 0; i < 10; i++) assert.equal(await wrong(), 401)
		assert.equal(await wrong(), 429)
		clock += 61_000
		for (let i = 0; i < 10; i++) await wrong()
		assert.deepEqual((await main.call('cluster.status')).invites, [], 'after 20 wrong tries the open code is gone')
		const late = await main.cluster.publicJoin({nonce: 'n'.repeat(24), proof: joinProof(code, 'join', 'n'.repeat(24), fp)})
		assert.equal(late.status, 429)
		clock += 61_000
		assert.equal((await main.cluster.publicJoin({nonce: 'n'.repeat(24), proof: joinProof(code, 'join', 'n'.repeat(24), fp)})).status, 401)
	} finally {
		await close(main)
	}
})

test('a computer in the middle can neither learn the code nor pass the check', async () => {
	const main = await install('main')
	const node = await install('node')
	const middle = await install('middle')
	// The middle answers on its own certificate and passes everything on to the main.
	const sent = []
	const relay = https.createServer({key: await readFile(join(middle.tlsDir, 'server.key')), cert: await readFile(join(middle.tlsDir, 'server.crt'))}, async (req, res) => {
		const chunks = []
		for await (const c of req) chunks.push(c)
		const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
		sent.push(JSON.stringify(body ?? {}))
		const r = await modcRequest({host: '127.0.0.1', port: main.port, path: req.url, method: req.method, body})
		res.writeHead(r.status, {'content-type': 'application/json'})
		res.end(JSON.stringify(r.json))
	})
	await new Promise((r) => relay.listen(0, '127.0.0.1', r))
	try {
		const {code} = await main.call('cluster.invite')
		await assert.rejects(node.call('cluster.join', {address: `127.0.0.1:${relay.address().port}`, code}), /code isn’t right/)
		assert.equal(sent.some((b) => b.includes(normalizeCode(code))), false, 'the code itself never crossed the network')
		assert.equal((await main.call('cluster.status')).nodes.length, 0)
		assert.equal((await node.call('cluster.status')).role, 'solo')
	} finally {
		await new Promise((r) => relay.close(r))
		await close(main, node, middle)
	}
})

test('a "main" that can’t prove it made the code is not joined', async () => {
	const node = await install('node')
	const fake = {
		request: async ({path}) =>
			path === '/cluster/hello'
				? {status: 200, json: {id: 'aaaaaaaaaaaa', name: 'not-main', role: 'solo'}, fingerprint: 'AA:BB'}
				: {status: 200, json: {nodeId: 'bbbbbbbbbbbb', key: 'k', main: {id: 'aaaaaaaaaaaa', name: 'not-main'}, ca: '-----BEGIN CERTIFICATE-----', proof: '0'.repeat(64)}},
	}
	const other = createCluster({dataDir: node.dir, tlsDir: node.tlsDir, hostname: () => 'node', advertise: false, lanHosts: () => [], beatMs: 0, log: () => {}, ...fake})
	try {
		await other.ready
		await assert.rejects(other.procedures['cluster.join'].run({address: '10.0.0.9', code: 'ABCD-2345'}), /couldn’t prove it made the code/)
		assert.equal((await other.procedures['cluster.status'].run()).role, 'solo')
		await assert.rejects(stat(join(node.dir, 'cluster-key')))
	} finally {
		other.close()
		await close(node)
	}
})

test('a node beats; removing it on the main ends it there, and leaving tells the main', async () => {
	const main = await install('main')
	const a = await install('node-a')
	const b = await install('node-b')
	try {
		await a.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		await b.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		assert.deepEqual((await main.call('cluster.status')).nodes.map((n) => n.name), ['node-a', 'node-b'])
		await a.cluster.beat()
		assert.equal((await a.call('cluster.status')).main.online, true)

		const id = (await main.call('cluster.status')).nodes.find((n) => n.name === 'node-a').id
		await main.call('cluster.forget', {id})
		await a.cluster.beat()
		assert.equal((await a.call('cluster.status')).role, 'solo', 'node-a learns it was removed')
		await assert.rejects(stat(join(a.dir, 'cluster-key')))

		await b.call('cluster.leave')
		assert.equal((await b.call('cluster.status')).role, 'solo')
		const m = await main.call('cluster.status')
		assert.equal(m.nodes.length, 0)
		assert.equal(m.role, 'solo', 'with no nodes left the main is on its own again')
	} finally {
		await close(main, a, b)
	}
})

test('after joining, a node talks to its main only through the main’s own authority', async () => {
	const main = await install('main')
	const node = await install('node')
	const impostor = await install('impostor')
	try {
		await node.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		const port = main.port
		await new Promise((r) => main.server.close(r))
		main.server = {close: (cb) => cb()}
		// Something else takes the main's address and port, with its own certificate.
		const swap = https.createServer({key: await readFile(join(impostor.tlsDir, 'server.key')), cert: await readFile(join(impostor.tlsDir, 'server.crt'))}, (req, res) => {
			res.writeHead(200, {'content-type': 'application/json'})
			res.end(JSON.stringify({ok: true, main: {name: 'impostor'}}))
		})
		await new Promise((r) => swap.listen(port, '127.0.0.1', r))
		try {
			await node.cluster.beat()
			const st = await node.call('cluster.status')
			assert.equal(st.role, 'node')
			assert.equal(st.main.name, 'main', 'the impostor’s answer wasn’t taken')
			assert.ok(st.main.error)
		} finally {
			await new Promise((r) => swap.close(r))
		}
	} finally {
		await close(main, node, impostor)
	}
})

test('a node can’t invite, a main with nodes can’t join another, and addresses and codes are checked', async () => {
	const main = await install('main')
	const node = await install('node')
	const other = await install('other')
	try {
		await node.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		await assert.rejects(node.call('cluster.invite'), /is a node/)
		await assert.rejects(main.call('cluster.join', {address: other.address, code: (await other.call('cluster.invite')).code}), /nodes of its own/)
		await assert.rejects(other.call('cluster.join', {address: 'not a host!', code: 'ABCD-2345'}), /Type the main’s address/)
		await assert.rejects(other.call('cluster.join', {address: main.address, code: '123'}), /8 letters/)
		await assert.rejects(other.call('cluster.join', {address: other.address, code: 'ABCD-2345'}), /That’s this computer/)
		await assert.rejects(other.call('cluster.join', {address: node.address, code: 'ABCD-2345'}), /is a node itself/)
	} finally {
		await close(main, node, other)
	}
})

test('setup finds MODC installs on the network, leaving out itself and nodes', async () => {
	const line = (id, role, name, address = '192.168.1.20') => `=;eth0;IPv4;${name};_modc._tcp;local;${name}.local;${address};7780;"id=${id}" "role=${role}" "v=1"`
	assert.deepEqual(parseBrowseLine(line('0123456789ab', 'main', 'office')), {id: '0123456789ab', name: 'office', role: 'main', address: '192.168.1.20', port: 7780})
	assert.equal(parseBrowseLine('+;eth0;IPv4;office;_modc._tcp;local'), null)
	assert.equal(parseBrowseLine(line('nothex', 'main', 'x')), null)
	const me = await install('me', {
		run: async () => ({stdout: ''}),
	})
	try {
		const myId = (await me.call('cluster.status')).id
		const browse = [line('0123456789ab', 'main', 'office'), line('0123456789ab', 'main', 'office', '192.168.1.21'), line('aaaaaaaaaaaa', 'node', 'den'), line(myId, 'solo', 'me'), line('bbbbbbbbbbbb', 'solo', 'garage')].join('\n')
		const finder = createCluster({dataDir: me.dir, tlsDir: me.tlsDir, hostname: () => 'me', advertise: false, lanHosts: () => [], beatMs: 0, log: () => {}, run: async (cmd, args) => (assert.deepEqual([cmd, args], ['avahi-browse', ['-tpr', '_modc._tcp']]), {stdout: browse})})
		const {found} = await finder.procedures['cluster.discover'].run()
		assert.deepEqual(found.map((f) => f.name), ['office', 'garage'])
		finder.close()
		// No avahi (or a firewall that hides its answers): nothing breaks.
		const none = createCluster({dataDir: me.dir, tlsDir: me.tlsDir, advertise: false, lanHosts: () => [], beatMs: 0, log: () => {}, run: async () => Promise.reject(new Error('ENOENT'))})
		assert.deepEqual((await none.procedures['cluster.discover'].run()).found, [])
		none.close()
	} finally {
		await close(me)
	}
})

test('it says itself on the network, and again when it becomes a main', async () => {
	const spawned = []
	const spawnImpl = (cmd, args) => {
		const child = {args, killed: false, kill() {
			this.killed = true
		}, on() {}}
		spawned.push({cmd, ...child, child})
		return child
	}
	const main = await install('main', {advertise: true, spawnImpl})
	const node = await install('node')
	try {
		assert.equal(spawned.length, 1)
		assert.equal(spawned[0].cmd, 'avahi-publish-service')
		assert.ok(spawned[0].args.includes('_modc._tcp') && spawned[0].args.includes('role=solo'))
		await node.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		assert.equal(spawned.length, 2)
		assert.ok(spawned[1].args.includes('role=main'))
		assert.equal(spawned[0].child.killed, true)
	} finally {
		await close(main, node)
	}
})

test('setup asks once: the answer is kept', async () => {
	const me = await install('me')
	try {
		assert.equal((await me.call('cluster.status')).asked, false)
		assert.equal((await me.call('cluster.setAsked')).asked, true)
		const again = createCluster({dataDir: me.dir, tlsDir: me.tlsDir, advertise: false, lanHosts: () => [], beatMs: 0, log: () => {}})
		assert.equal((await again.procedures['cluster.status'].run()).asked, true)
		again.close()
	} finally {
		await close(me)
	}
})

test('the screens: setup asks after What’s new, Settings has Nodes, a node’s home says whose it is', async () => {
	const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8')
	const [app, settings, server, home, nodes, api, appServer] = await Promise.all(['web/src/App.tsx', 'web/src/screens/Settings.tsx', 'web/src/screens/ServerSettings.tsx', 'web/src/screens/Home.tsx', 'web/src/nodes.tsx', 'web/src/api.ts', 'server/app.mjs'].map(read))
	assert.match(app, /<NodePrompt ready=\{whatsNewDone\} \/>/)
	assert.match(settings, /if \(page === 'nodes' && owner\) return <NodesPage/)
	assert.match(server, /label="Nodes"[^>]*onClick=\{\(\) => openPage\('nodes'\)\}/)
	assert.match(home, /<NodeBanner \/>/)
	// It asks only on a computer that's on its own and hasn't answered, and only when something was found.
	assert.match(nodes, /s\?\.role === 'solo' && s\.asked === false/)
	assert.match(nodes, /if \(r\.found\.length\) setOpen\(true\)/)
	assert.match(nodes, /No, this is its own server/)
	// Nothing found: this one is the first, and isn't asked (or made to look) again.
	assert.match(nodes, /else void mutate\('cluster\.setAsked'\)/)
	assert.match(await read('web/src/desktop/Desktop.tsx'), /<div className="top-right">\s*<NodeChip \/>/)
	for (const slow of ['cluster.discover', 'cluster.join']) {
		assert.ok(api.slice(api.indexOf('const SLOW_RPC')).includes(`'${slow}'`), `${slow} waits long enough in the browser`)
		assert.match(appServer, new RegExp(`export const SLOW = new Set\\(\\[[^\\]]*'${slow.replace('.', '\\.')}'`))
	}
	// LAN only, like joining a computer.
	assert.match(appServer, /app\.use\(\['\/connector', '\/api\/connector', '\/cluster'\], \(req, res, next\) => \(remoteReq\(req\) \?/)
})

test('it also finds a MODC by asking the home network directly, so a firewall that drops mDNS doesn’t hide it', async () => {
	assert.equal(homeNetworkHosts(['192.168.1.50']).length, 253)
	assert.equal(homeNetworkHosts(['192.168.1.50']).includes('192.168.1.50'), false)
	assert.deepEqual(homeNetworkHosts(['100.101.102.103', '8.8.8.8']), [], 'not Tailscale or public addresses')
	assert.equal(homeNetworkHosts(['10.0.0.2', '192.168.1.5', '172.16.0.9']).length, 2 * 253, 'two networks at most')
	const main = await install('main')
	const node = await install('node')
	try {
		await node.call('cluster.join', {address: main.address, code: (await main.call('cluster.invite')).code})
		// From a third computer: the main and the node answer; only the main is offered.
		const looker = await install('looker', {lanHosts: () => ['127.0.0.1', '127.0.0.2'], scanPort: main.port})
		try {
			const {found} = await looker.call('cluster.discover')
			assert.deepEqual(found.map((f) => [f.name, f.role, f.address, f.port]), [['main', 'main', '127.0.0.1', main.port]])
			// And joining what it found works.
			await looker.call('cluster.join', {address: `${found[0].address}:${found[0].port}`, code: (await main.call('cluster.invite')).code})
			assert.equal((await looker.call('cluster.status')).role, 'node')
		} finally {
			await close(looker)
		}
	} finally {
		await close(main, node)
	}
})
