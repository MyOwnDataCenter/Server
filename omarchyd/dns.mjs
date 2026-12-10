// A small name server for the home network. It answers the names in names.mjs (ha.lan, media.lan,
// and name.local for devices that ask a DNS server for those) and passes every other question to the
// network's own DNS server unchanged, byte for byte, over UDP or TCP. Nothing is cached or rewritten.
//
// It listens on port 53 of this server's home-network and Tailscale addresses only (not every
// address: systemd-resolved and container networks have their own port 53), and answers only devices
// with private addresses, so it is never an open resolver for the internet.
import dgram from 'node:dgram'
import {readFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'

import {privateAddress} from './tls.mjs'

const A = 1
const AAAA = 28
const ANY = 255
const IN = 1

/** The first question of a DNS message: {name, type, end} (end: the byte after it), or null. */
export function readQuestion(msg) {
	if (!Buffer.isBuffer(msg) || msg.length < 17 || msg.readUInt16BE(4) < 1) return null
	const labels = []
	let at = 12
	for (let hops = 0; hops < 128; hops++) {
		if (at >= msg.length) return null
		const len = msg[at]
		if (len === 0) {
			at++
			break
		}
		// A question doesn't point elsewhere (compression). One that does isn't for us: pass it on.
		if (len > 63 || at + 1 + len > msg.length) return null
		labels.push(msg.subarray(at + 1, at + 1 + len).toString('latin1').toLowerCase())
		at += 1 + len
	}
	if (at + 4 > msg.length) return null
	return {name: labels.join('.'), type: msg.readUInt16BE(at), klass: msg.readUInt16BE(at + 2), end: at + 4}
}

/** An answer to this question: one A record (or none, for AAAA and the rest), authoritative. */
export function answer(msg, q, address, rcode = 0) {
	const head = Buffer.alloc(12)
	head.writeUInt16BE(msg.readUInt16BE(0), 0)
	const rd = msg[2] & 0x01
	const opcode = msg[2] & 0x78
	head[2] = 0x80 | opcode | 0x04 | rd // QR, AA
	head[3] = 0x80 | (rcode & 0x0f) // RA
	head.writeUInt16BE(1, 4)
	const withA = rcode === 0 && address && (q.type === A || q.type === ANY) && q.klass === IN
	head.writeUInt16BE(withA ? 1 : 0, 6)
	const question = msg.subarray(12, q.end)
	if (!withA) return Buffer.concat([head, question])
	const rr = Buffer.alloc(16)
	rr.writeUInt16BE(0xc00c, 0) // the name in the question
	rr.writeUInt16BE(A, 2)
	rr.writeUInt16BE(IN, 4)
	rr.writeUInt32BE(30, 6) // short, so a move shows up quickly
	rr.writeUInt16BE(4, 10)
	address.split('.').forEach((o, i) => (rr[12 + i] = Number(o)))
	return Buffer.concat([head, question, rr])
}

const refuse = (msg) => {
	const out = Buffer.alloc(12)
	out.writeUInt16BE(msg.readUInt16BE(0), 0)
	out[2] = 0x80 | (msg[2] & 0x79)
	out[3] = 0x80 | 5 // REFUSED
	return out
}
const servfail = (msg) => {
	const q = readQuestion(msg)
	return q ? answer(msg, q, '', 2) : refuse(msg)
}

/** Which of our names a question asks about: the label, or "" for anything else. */
export function ownLabel(name, suffixes = ['lan', 'local']) {
	const at = name.indexOf('.')
	if (at < 1) return ''
	return suffixes.includes(name.slice(at + 1)) ? name.slice(0, at) : ''
}

/** The network's own DNS servers, never this server itself (that would ask itself forever). */
export async function upstreamServers({own = [], read = (f) => readFile(f, 'utf8'), gateway = defaultGateway} = {}) {
	const found = []
	for (const f of ['/run/systemd/resolve/resolv.conf', '/etc/resolv.conf']) {
		const text = await read(f).catch(() => '')
		for (const line of text.split('\n')) {
			const m = /^\s*nameserver\s+(\S+)/.exec(line)
			if (m && net.isIPv4(m[1]) && !m[1].startsWith('127.') && !own.includes(m[1]) && !found.includes(m[1])) found.push(m[1])
		}
		if (found.length) break
	}
	if (!found.length) {
		const gw = await gateway().catch(() => '')
		if (gw && !own.includes(gw)) found.push(gw)
	}
	return found
}

async function defaultGateway() {
	const text = await readFile('/proc/net/route', 'utf8')
	for (const line of text.split('\n').slice(1)) {
		const f = line.trim().split(/\s+/)
		if (f[1] === '00000000' && f[2] && f[2] !== '00000000') {
			const n = Number.parseInt(f[2], 16)
			return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255].join('.')
		}
	}
	return ''
}

export function createDnsServer({resolve, addresses, upstreams = () => upstreamServers({own: addresses()}), port = 53, upstreamPort = 53, timeoutMs = 2500, recheckMs = 60_000, log = (...a) => console.error('[omarchyd] dns:', ...a)} = {}) {
	const listeners = new Map() // address -> {udp, tcp}
	const errors = new Map() // address -> message
	let upstream = []
	let timer = null
	let on = false

	const allowed = (from) => {
		const a = String(from ?? '').replace(/^::ffff:/, '')
		return privateAddress(a) || a.startsWith('127.')
	}

	async function forwardUdp(msg) {
		for (const server of upstream) {
			const reply = await new Promise((done) => {
				const sock = dgram.createSocket('udp4')
				const id = (Math.random() * 0xffff) | 0
				const out = Buffer.from(msg)
				out.writeUInt16BE(id, 0)
				const t = setTimeout(() => (sock.close(), done(null)), timeoutMs)
				sock.on('error', () => (clearTimeout(t), sock.close(), done(null)))
				sock.on('message', (r, from) => {
					if (from.address !== server || r.length < 12 || r.readUInt16BE(0) !== id) return
					clearTimeout(t)
					sock.close()
					const back = Buffer.from(r)
					back.writeUInt16BE(msg.readUInt16BE(0), 0)
					done(back)
				})
				sock.send(out, upstreamPort, server)
			})
			if (reply) return reply
		}
		return servfail(msg)
	}

	function forwardTcp(msg) {
		const tryServer = (i) =>
			new Promise((done) => {
				if (i >= upstream.length) return done(servfail(msg))
				const sock = net.connect(upstreamPort, upstream[i])
				let buf = Buffer.alloc(0)
				const t = setTimeout(() => sock.destroy(new Error('timeout')), timeoutMs * 2)
				sock.on('connect', () => {
					const len = Buffer.alloc(2)
					len.writeUInt16BE(msg.length)
					sock.write(Buffer.concat([len, msg]))
				})
				sock.on('data', (d) => {
					buf = Buffer.concat([buf, d])
					if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
						clearTimeout(t)
						sock.destroy()
						done(buf.subarray(2, 2 + buf.readUInt16BE(0)))
					}
				})
				sock.on('error', () => {
					clearTimeout(t)
					done(tryServer(i + 1))
				})
			})
		return tryServer(0)
	}

	// Ours, answered here; anything else, passed on.
	async function handle(msg, local, from, viaTcp) {
		if (!allowed(from)) return refuse(msg)
		const q = readQuestion(msg)
		const label = q && (msg[2] & 0x78) === 0 ? ownLabel(q.name) : ''
		if (label) {
			const address = resolve(label, {local})
			if (address !== null) return answer(msg, q, q.type === AAAA ? '' : address)
		}
		return viaTcp ? forwardTcp(msg) : forwardUdp(msg)
	}

	function listenOn(address) {
		const udp = dgram.createSocket({type: 'udp4', reuseAddr: false})
		const tcp = net.createServer((sock) => {
			let buf = Buffer.alloc(0)
			sock.setTimeout(10_000, () => sock.destroy())
			sock.on('error', () => {})
			sock.on('data', async (d) => {
				buf = Buffer.concat([buf, d])
				while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
					const msg = buf.subarray(2, 2 + buf.readUInt16BE(0))
					buf = buf.subarray(2 + msg.length)
					if (msg.length < 12) return sock.destroy()
					const reply = await handle(msg, address, sock.remoteAddress, true).catch(() => servfail(msg))
					const len = Buffer.alloc(2)
					len.writeUInt16BE(reply.length)
					if (!sock.destroyed) sock.write(Buffer.concat([len, reply]))
				}
			})
		})
		udp.on('message', async (msg, rinfo) => {
			if (msg.length < 12 || msg[2] & 0x80) return
			const reply = await handle(msg, address, rinfo.address, false).catch(() => servfail(msg))
			udp.send(reply, rinfo.port, rinfo.address)
		})
		const fail = (error) => {
			errors.set(address, error.code === 'EADDRINUSE' ? `Another program already uses port 53 on ${address}.` : error.code === 'EACCES' ? 'This server isn’t allowed to use port 53 yet.' : error.message)
			close(address)
		}
		udp.once('error', fail)
		tcp.once('error', fail)
		udp.bind(port, address, () => {
			errors.delete(address)
			udp.removeListener('error', fail)
			udp.on('error', () => {})
		})
		tcp.listen(port, address)
		listeners.set(address, {udp, tcp})
	}

	function close(address) {
		const l = listeners.get(address)
		if (!l) return
		try {
			l.udp.close()
		} catch {}
		l.tcp.close()
		listeners.delete(address)
	}

	// The addresses to listen on, and where to pass questions on, change with the network: look again now and then.
	async function settle() {
		if (!on) return
		upstream = await upstreams().catch(() => upstream)
		const want = new Set(addresses())
		for (const a of [...listeners.keys()]) if (!want.has(a)) close(a)
		for (const a of want) if (!listeners.has(a)) listenOn(a)
	}

	return {
		async start() {
			if (on) return
			on = true
			await settle()
			timer = setInterval(() => void settle(), recheckMs)
			timer.unref?.()
		},
		async stop() {
			on = false
			clearInterval(timer)
			for (const a of [...listeners.keys()]) close(a)
			errors.clear()
		},
		status: () => ({on, listening: [...listeners.keys()].filter((a) => !errors.has(a)), errors: Object.fromEntries(errors), upstream: [...upstream]}),
		handle,
	}
}

/** Where the name server listens: this server's home-network addresses, and its Tailscale one. */
export function listenAddresses(ifaces = os.networkInterfaces(), lan = []) {
	const out = lan.map((n) => n.address)
	for (const [name, addrs] of Object.entries(ifaces ?? {})) {
		if (!/^tailscale/i.test(name)) continue
		for (const i of addrs ?? []) if (i && (i.family === 'IPv4' || i.family === 4) && !i.internal) out.push(i.address)
	}
	return [...new Set(out)]
}
