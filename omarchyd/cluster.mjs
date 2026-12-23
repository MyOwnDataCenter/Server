// Nodes: other full MODC installs that join this one (the main), as a first step to high availability.
//
// - The main makes a join code (8 letters, 10 minutes, once). On the new computer, setup finds MODC
//   installs on the network (avahi, _modc._tcp) or takes an address, and asks for that code.
// - The code never crosses the network. The node sends HMAC(code, its nonce and the main's certificate
//   as the node sees it); the main checks it against its own certificate, so a machine in the middle
//   can't learn the code or pass the check. The main answers with HMAC(code, …) too, which proves it's the
//   main that showed the code. Then the node keeps the main's certificate authority and talks to it only
//   through that; the main keeps a hash of a key it gave the node.
// - A node beats every 15 s, so each side knows whether the other is there. Removing a node on the main
//   ends it at its next beat; leaving on the node tells the main.
// Stage 1 of the high availability plan: no state is mirrored yet, and nothing takes over by itself.
import {spawn as nodeSpawn} from 'node:child_process'
import {createHash, createHmac, randomBytes, randomInt, timingSafeEqual, X509Certificate} from 'node:crypto'
import {readFile, rm} from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8
const INVITE_MS = 10 * 60_000
const MAX_INVITES = 3
const BEAT_MS = 15_000
const ONLINE_MS = 45_000
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*|\d{1,3}(?:\.\d{1,3}){3})$/
const ID = /^[0-9a-f]{12}$/
const SERVICE = '_modc._tcp'

const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n)
export const normalizeCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
export const showCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`
export const joinProof = (code, side, nonce, fingerprint) => createHmac('sha256', normalizeCode(code)).update(`modc-${side}\n${nonce}\n${fingerprint}`).digest('hex')
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && /^[0-9a-f]+$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))

/** One line of `avahi-browse -tpr`, parsed when it resolves a MODC install. */
export function parseBrowseLine(line) {
	const f = String(line).split(';')
	if (f[0] !== '=' || f[4] !== SERVICE || f.length < 10) return null
	const txt = {}
	for (const m of f.slice(9).join(';').matchAll(/"([a-z]+)=([^"]*)"/g)) txt[m[1]] = m[2]
	const port = Number(f[8])
	const address = f[7]
	if (!ID.test(txt.id ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) return null
	if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return null
	return {id: txt.id, name: clip(f[3].replace(/\\(\d{3})/g, (_, d) => String.fromCharCode(Number(d))), 64), role: ['main', 'node', 'solo'].includes(txt.role) ? txt.role : 'solo', address, port}
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
/** The other addresses on this computer's home network(s): the /24 around each private address it
 *  has, at most two of them (508 addresses). Tailscale and public addresses are left out. */
export function homeNetworkHosts(own = []) {
	const mine = new Set(own)
	const nets = [...new Set(own.filter((a) => PRIVATE.test(a)).map((a) => a.split('.').slice(0, 3).join('.')))].slice(0, 2)
	const out = []
	for (const net of nets) for (let i = 1; i < 255; i++) if (!mine.has(`${net}.${i}`)) out.push(`${net}.${i}`)
	return out
}

/** An HTTPS request to another MODC. With `fingerprint`, the server's certificate must be that one;
 *  with `ca`, it must come from that authority (the name isn't checked: the authority is that MODC's own). */
export function modcRequest({host, port, path, method = 'GET', body = null, headers = {}, fingerprint = null, ca = null, timeoutMs = 10_000}) {
	return new Promise((resolve, reject) => {
		const data = body == null ? null : Buffer.from(JSON.stringify(body))
		const req = https.request({
			host,
			port,
			path,
			method,
			headers: {...headers, ...(data ? {'content-type': 'application/json', 'content-length': data.length} : {})},
			rejectUnauthorized: !!ca,
			...(ca ? {ca, checkServerIdentity: () => undefined} : {}),
			agent: false,
			timeout: timeoutMs,
		})
		let seen = null
		req.on('socket', (socket) => {
			socket.once('secureConnect', () => {
				seen = socket.getPeerCertificate()?.fingerprint256 ?? null
				if (fingerprint && seen !== fingerprint) {
					req.destroy(new Error('That computer’s certificate changed while joining. Nothing was sent.'))
					return
				}
				if (data) req.end(data)
				else req.end()
			})
		})
		req.on('timeout', () => req.destroy(new Error('That computer didn’t answer in time')))
		req.on('error', reject)
		req.on('response', (res) => {
			const chunks = []
			let size = 0
			res.on('data', (c) => {
				size += c.length
				if (size > 256 * 1024) res.destroy(new Error('Too large'))
				else chunks.push(c)
			})
			res.on('error', reject)
			res.on('end', () => {
				let json = null
				try {
					json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
				} catch {}
				resolve({status: res.statusCode, json, fingerprint: seen})
			})
		})
	})
}

const validState = (s) => s && typeof s === 'object' && s.v === 1 && ID.test(s.id ?? '') && ['solo', 'main', 'node'].includes(s.role) && Array.isArray(s.nodes)

export function createCluster({
	dataDir,
	tlsDir,
	webPort = 7780,
	version = '',
	hostname = () => os.hostname(),
	addresses = () => [],
	run = null,
	spawnImpl = nodeSpawn,
	request = modcRequest,
	now = () => Date.now(),
	beatMs = BEAT_MS,
	advertise = true,
	scan = true,
	scanPort = webPort,
	lanHosts = () => homeNetworkHosts(addresses()),
	log = (msg) => console.error(msg),
} = {}) {
	const file = join(dataDir, 'cluster.json')
	const keyFile = join(dataDir, 'cluster-key')
	let state = null
	let nodeKey = null
	const invites = []
	const joinFails = []
	let failsSinceInvite = 0
	const seen = new Map()
	let mainSeen = null
	let mainError = null
	let beatTimer = null
	let beating = false
	let published = null
	let publishedAs = ''
	let closed = false

	const fresh = () => ({v: 1, id: randomBytes(6).toString('hex'), role: 'solo', asked: false, main: null, nodeId: null, nodes: []})
	const save = () => writeAtomic(file, `${JSON.stringify(state, null, '\t')}\n`)
	const loaded = (async () => {
		const read = await readJsonState(file, {validate: validState, label: 'cluster', log, preserveCopy: true}).catch(() => null)
		state = read?.value ?? null
		if (!validState(state)) {
			// A damaged file is kept beside it (readJsonState copies it); this computer starts on its own.
			state = fresh()
			await save()
		}
		if (state.role === 'node') nodeKey = (await readFile(keyFile, 'utf8').catch(() => '')).trim() || null
		if (state.role === 'node' && !nodeKey) {
			log('cluster: this node’s key is missing; it has left its main')
			state = {...state, role: 'solo', main: null, nodeId: null}
			await save()
		}
		startBeats()
		publish()
	})()

	async function ownCa() {
		return readFile(join(tlsDir, 'ca.crt'), 'utf8').catch(() => null)
	}
	async function ownFingerprint() {
		const pem = await readFile(join(tlsDir, 'server.crt'), 'utf8').catch(() => null)
		if (!pem) return null
		try {
			return new X509Certificate(pem).fingerprint256
		} catch {
			return null
		}
	}
	const online = (at) => at != null && now() - at < ONLINE_MS
	const prune = () => {
		for (let i = invites.length - 1; i >= 0; i--) if (invites[i].expires <= now()) invites.splice(i, 1)
	}

	// Advertising: lets setup on another computer find this one. Best effort: without avahi nothing breaks.
	function publish() {
		if (!advertise || closed || !state) return
		const as = `${state.id}:${state.role}`
		if (published && publishedAs === as) return
		published?.kill('SIGTERM')
		published = null
		publishedAs = as
		try {
			const child = spawnImpl('avahi-publish-service', [clip(hostname(), 60) || 'MODC', SERVICE, String(webPort), `id=${state.id}`, `role=${state.role}`, 'v=1'], {stdio: 'ignore'})
			child.on('error', () => {})
			child.on('exit', () => {
				if (published === child) published = null
			})
			published = child
		} catch {}
	}

	// Two ways, together: avahi, and asking each address on this computer's home network(s) for
	// /cluster/hello on the MODC port. The second needs nothing the installer doesn't already open
	// (a firewall that drops mDNS, as Omarchy's does by default, hides avahi answers).
	async function viaAvahi() {
		if (!run) return []
		try {
			const stdout = (await run('avahi-browse', ['-tpr', SERVICE], {timeout: 6000}))?.stdout ?? ''
			return stdout.split('\n').map(parseBrowseLine).filter(Boolean)
		} catch {
			return []
		}
	}
	async function viaNetwork() {
		const hosts = lanHosts()
		const out = []
		let next = 0
		const worker = async () => {
			while (next < hosts.length && !closed) {
				const host = hosts[next++]
				const r = await request({host, port: scanPort, path: '/cluster/hello', timeoutMs: 900}).catch(() => null)
				const j = r?.status === 200 ? r.json : null
				if (j && ID.test(j.id ?? '') && ['main', 'node', 'solo'].includes(j.role)) out.push({id: j.id, name: clip(j.name, 64) || host, role: j.role, address: host, port: scanPort})
			}
		}
		await Promise.all(Array.from({length: Math.min(64, hosts.length)}, worker))
		return out
	}
	async function discover() {
		await loaded
		const [heard, asked] = await Promise.all([viaAvahi(), scan ? viaNetwork() : []])
		const byId = new Map()
		for (const row of [...asked, ...heard]) if (row.id !== state.id && !byId.has(row.id)) byId.set(row.id, row)
		const found = [...byId.values()].filter((row) => row.role !== 'node').sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'main' ? -1 : 1))
		return {found}
	}

	function view() {
		prune()
		const base = {id: state.id, name: clip(hostname(), 64), role: state.role, asked: state.asked === true}
		// How long ago, worked out here: a phone's clock may be off.
		const ago = (at) => (at == null ? null : Math.max(0, now() - at))
		if (state.role === 'node') return {...base, main: {...state.main, ca: undefined, online: online(mainSeen), lastSeen: mainSeen, seenAgoMs: ago(mainSeen), error: mainError}, nodeId: state.nodeId}
		return {
			...base,
			nodes: state.nodes.map((n) => {
				const at = seen.get(n.id)?.at ?? n.lastSeen ?? null
				return {id: n.id, name: n.name, addresses: n.addresses, port: n.port, joinedAt: n.joinedAt, version: seen.get(n.id)?.version ?? n.version ?? '', lastSeen: at, seenAgoMs: ago(at), online: online(at)}
			}),
			invites: invites.map((i) => ({code: showCode(i.code), expiresAt: i.expires, leftMs: Math.max(0, i.expires - now())})),
		}
	}
	async function status() {
		await loaded
		return view()
	}

	async function invite() {
		await loaded
		if (state.role === 'node') throw new RpcError('PRECONDITION_FAILED', 'This computer is a node. Add nodes on its main.')
		prune()
		while (invites.length >= MAX_INVITES) invites.shift()
		let code = ''
		for (let i = 0; i < CODE_LENGTH; i++) code += CODE_LETTERS[randomInt(CODE_LETTERS.length)]
		invites.push({code, expires: now() + INVITE_MS})
		failsSinceInvite = 0
		return {code: showCode(code), expiresAt: now() + INVITE_MS, ...view()}
	}
	async function cancelInvites() {
		await loaded
		invites.length = 0
		return view()
	}
	async function setAsked() {
		await loaded
		if (state.asked !== true) {
			state = {...state, asked: true}
			await save()
		}
		return view()
	}

	// LAN only (server.mjs and the web server keep these off the internet).
	async function publicHello() {
		await loaded
		return {status: 200, body: {id: state.id, name: clip(hostname(), 64), role: state.role, version, port: webPort}}
	}

	async function publicJoin(body = {}) {
		await loaded
		const t = now()
		while (joinFails.length && joinFails[0] < t - 60_000) joinFails.shift()
		if (joinFails.length >= 10) return {status: 429, body: {error: 'Too many wrong codes. Wait a minute and try again.'}}
		if (state.role === 'node') return {status: 409, body: {error: 'This computer is a node itself. Join its main instead.'}}
		prune()
		const nonce = typeof body?.nonce === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(body.nonce) ? body.nonce : null
		const fp = await ownFingerprint()
		if (!nonce || !fp || typeof body?.proof !== 'string') return {status: 400, body: {error: 'Bad request'}}
		const at = invites.findIndex((i) => sameHex(joinProof(i.code, 'join', nonce, fp), body.proof))
		if (at < 0) {
			joinFails.push(t)
			failsSinceInvite++
			// Many wrong tries: the codes out there are spent, so a new one has to be made.
			if (failsSinceInvite >= 20) invites.length = 0
			return {status: 401, body: {error: invites.length ? 'That code isn’t right, or it has run out. Make a new one on the main.' : 'There’s no join code open on the main. Make one in Settings → Nodes → Add a node.'}}
		}
		const [used] = invites.splice(at, 1)
		const node = body?.node ?? {}
		const key = randomBytes(32).toString('base64url')
		const wanted = clip(node.name, 60) || 'node'
		let name = wanted
		for (let n = 2; state.nodes.some((row) => row.name === name); n++) name = `${wanted} ${n}`
		const record = {
			id: randomBytes(6).toString('hex'),
			clusterId: typeof node.id === 'string' && ID.test(node.id) ? node.id : null,
			name,
			addresses: (Array.isArray(node.addresses) ? node.addresses : []).filter((a) => typeof a === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(a)).slice(0, 8),
			port: Number.isInteger(node.port) && node.port > 0 && node.port < 65536 ? node.port : 7780,
			ca: typeof node.ca === 'string' && node.ca.length < 8192 && node.ca.includes('BEGIN CERTIFICATE') ? node.ca : null,
			version: clip(node.version, 32),
			keyHash: sha(key),
			joinedAt: t,
			lastSeen: t,
		}
		state = {...state, role: 'main', asked: true, nodes: [...state.nodes, record]}
		await save()
		seen.set(record.id, {at: t, version: record.version})
		publish()
		return {status: 200, body: {nodeId: record.id, key, name, main: {id: state.id, name: clip(hostname(), 64)}, ca: await ownCa(), proof: joinProof(used.code, 'main', nonce, fp)}}
	}

	function nodeFor(headers = {}) {
		const id = String(headers['x-modc-node'] ?? '')
		const auth = String(headers.authorization ?? '')
		const key = auth.startsWith('Bearer ') ? auth.slice(7) : ''
		const n = state.nodes.find((row) => row.id === id)
		if (!n || !key || !sameHex(sha(key), n.keyHash)) return null
		return n
	}
	async function publicBeat(body = {}, headers = {}) {
		await loaded
		const n = state.role === 'main' ? nodeFor(headers) : null
		if (!n) return {status: 401, body: {error: 'Not a node of this computer', gone: true}}
		const t = now()
		const version = clip(body?.version, 32)
		seen.set(n.id, {at: t, version})
		// Written now and then, not on every beat.
		if (!n.lastSeen || t - n.lastSeen > 5 * 60_000 || n.version !== version) {
			state = {...state, nodes: state.nodes.map((row) => (row.id === n.id ? {...row, lastSeen: t, version} : row))}
			await save()
		}
		return {status: 200, body: {ok: true, main: {id: state.id, name: clip(hostname(), 64)}, nodes: state.nodes.length}}
	}
	async function publicBye(_body = {}, headers = {}) {
		await loaded
		const n = state.role === 'main' ? nodeFor(headers) : null
		if (!n) return {status: 401, body: {error: 'Not a node of this computer'}}
		await dropNode(n.id)
		return {status: 200, body: {ok: true}}
	}

	async function dropNode(id) {
		const nodes = state.nodes.filter((row) => row.id !== id)
		seen.delete(id)
		state = {...state, nodes, role: nodes.length ? 'main' : 'solo'}
		await save()
		publish()
	}
	async function forget({id} = {}) {
		await loaded
		if (!state.nodes.some((row) => row.id === id)) throw new RpcError('NOT_FOUND', 'That node isn’t part of this server')
		await dropNode(id)
		return view()
	}

	function parseAddress(address) {
		const raw = String(address ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
		const m = raw.match(/^([^:]+)(?::(\d{1,5}))?$/)
		const host = m?.[1] ?? ''
		const port = m?.[2] ? Number(m[2]) : 7780
		if (!HOST.test(host) || port < 1 || port > 65535) throw new RpcError('BAD_REQUEST', 'Type the main’s address, like 192.168.1.20 or main.lan')
		return {host, port}
	}
	async function joinMain({address, code} = {}) {
		await loaded
		if (state.role === 'node') throw new RpcError('PRECONDITION_FAILED', 'This computer is already a node. Leave its main first.')
		if (state.nodes.length) throw new RpcError('PRECONDITION_FAILED', 'This computer is a main with nodes of its own. Remove them first.')
		const clean = normalizeCode(code)
		if (clean.length !== CODE_LENGTH) throw new RpcError('BAD_REQUEST', 'The join code has 8 letters and numbers, like ABCD-2345')
		const {host, port} = parseAddress(address)
		let hello
		try {
			hello = await request({host, port, path: '/cluster/hello'})
		} catch (e) {
			throw new RpcError('BAD_GATEWAY', `Couldn’t reach ${host}: ${String(e?.message ?? e).slice(0, 160)}`)
		}
		if (hello.status !== 200 || !hello.json?.id || !hello.fingerprint) throw new RpcError('BAD_GATEWAY', `${host} doesn’t look like MODC`)
		if (hello.json.id === state.id) throw new RpcError('BAD_REQUEST', 'That’s this computer')
		if (hello.json.role === 'node') throw new RpcError('BAD_REQUEST', `${clip(hello.json.name, 64) || host} is a node itself. Join its main instead.`)
		const nonce = randomBytes(24).toString('base64url')
		const res = await request({
			host,
			port,
			path: '/cluster/join',
			method: 'POST',
			fingerprint: hello.fingerprint,
			body: {nonce, proof: joinProof(clean, 'join', nonce, hello.fingerprint), node: {id: state.id, name: clip(hostname(), 60), addresses: addresses(), port: webPort, ca: await ownCa(), version}},
		}).catch((e) => {
			throw new RpcError('BAD_GATEWAY', String(e?.message ?? e).slice(0, 200))
		})
		if (res.status !== 200) throw new RpcError(res.status === 429 ? 'TOO_MANY_REQUESTS' : 'BAD_REQUEST', clip(res.json?.error, 200) || `${host} said no (${res.status})`)
		const answer = res.json ?? {}
		// The main has to prove it knows the code too, on the certificate this computer saw.
		if (!sameHex(joinProof(clean, 'main', nonce, hello.fingerprint), answer.proof)) throw new RpcError('BAD_GATEWAY', 'That computer couldn’t prove it made the code. Nothing was changed.')
		if (typeof answer.key !== 'string' || !ID.test(answer.nodeId ?? '') || !ID.test(answer.main?.id ?? '') || typeof answer.ca !== 'string' || !answer.ca.includes('BEGIN CERTIFICATE')) throw new RpcError('BAD_GATEWAY', 'That computer’s answer was incomplete. Nothing was changed.')
		await writeAtomic(keyFile, `${answer.key}\n`)
		nodeKey = answer.key
		state = {...state, role: 'node', asked: true, nodeId: answer.nodeId, main: {id: answer.main.id, name: clip(answer.main.name, 64) || host, host, port, ca: answer.ca, joinedAt: now()}, nodes: []}
		await save()
		mainSeen = now()
		mainError = null
		publish()
		startBeats()
		return view()
	}

	async function becomeSolo() {
		stopBeats()
		state = {...state, role: 'solo', main: null, nodeId: null}
		nodeKey = null
		await save()
		await rm(keyFile, {force: true}).catch(() => {})
		mainSeen = null
		mainError = null
		publish()
	}
	const asNode = () => ({'x-modc-node': state.nodeId, authorization: `Bearer ${nodeKey}`})
	async function leave() {
		await loaded
		if (state.role !== 'node') throw new RpcError('PRECONDITION_FAILED', 'This computer isn’t a node')
		const {host, port, ca} = state.main
		await request({host, port, path: '/cluster/bye', method: 'POST', ca, headers: asNode(), body: {}, timeoutMs: 5000}).catch(() => null)
		await becomeSolo()
		return view()
	}

	async function beat() {
		if (beating || closed || state?.role !== 'node' || !nodeKey) return
		beating = true
		try {
			const {host, port, ca} = state.main
			const res = await request({host, port, path: '/cluster/beat', method: 'POST', ca, headers: asNode(), body: {version}, timeoutMs: 8000})
			if (res.status === 200) {
				mainSeen = now()
				mainError = null
				const name = clip(res.json?.main?.name, 64)
				if (name && name !== state.main.name) {
					state = {...state, main: {...state.main, name}}
					await save()
				}
			} else if (res.status === 401 && res.json?.gone) {
				log(`cluster: ${state.main.name} removed this node`)
				await becomeSolo()
			} else mainError = clip(res.json?.error, 160) || `answered ${res.status}`
		} catch (e) {
			mainError = clip(e?.message ?? e, 160)
		} finally {
			beating = false
		}
	}
	function startBeats() {
		stopBeats()
		if (closed || state?.role !== 'node' || !beatMs) return
		beatTimer = setInterval(() => void beat(), beatMs)
		beatTimer.unref?.()
		void beat()
	}
	function stopBeats() {
		if (beatTimer) clearInterval(beatTimer)
		beatTimer = null
	}

	function close() {
		closed = true
		stopBeats()
		published?.kill('SIGTERM')
		published = null
	}

	return {
		ready: loaded,
		close,
		beat,
		publicHello,
		publicJoin,
		publicBeat,
		publicBye,
		procedures: {
			'cluster.status': {kind: 'query', run: status},
			'cluster.discover': {kind: 'mutation', run: discover},
			'cluster.invite': {kind: 'mutation', run: invite},
			'cluster.cancelInvites': {kind: 'mutation', run: cancelInvites},
			'cluster.join': {kind: 'mutation', run: joinMain},
			'cluster.leave': {kind: 'mutation', run: leave},
			'cluster.forget': {kind: 'mutation', run: forget},
			'cluster.setAsked': {kind: 'mutation', run: setAsked},
		},
	}
}
