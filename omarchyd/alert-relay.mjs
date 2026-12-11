// Alerts out: sends the warnings this server already raises to one place the owner chooses.
// Built in: ntfy and a webhook. Another destination is a file the owner places on this server.
//
// What it will not do:
//   - send anything until the owner sets a destination (off by default)
//   - follow a redirect, or send to http:// unless every address is on this network or this machine
//   - send to a link-local address (169.254.0.0/16 or fe80::/10), on https either
//   - look up an http name again when sending: the connection uses an address that was just allowed, and the request keeps the name
//   - send the same alert twice while it lasts, or more than one automatic message a minute
//   - show the destination to anyone but the owner (it can hold a secret topic or token)
import {readdir, realpath, stat} from 'node:fs/promises'
import {lookup} from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import {isAbsolute, join, relative, sep} from 'node:path'
import {pathToFileURL} from 'node:url'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'
import {privateAddress} from './tls.mjs'

const KINDS = ['ntfy', 'webhook']
const LEVELS = ['info', 'warning', 'critical']
const MAX_URL = 500
const MAX_ALERTS = 20
const SEND_TIMEOUT_MS = 10_000
const MIN_GAP_MS = 60_000
const OFF = {kind: null, url: '', level: 'warning', resolved: false}
const BUILTINS = [
	{id: 'ntfy', label: 'ntfy', needsUrl: true},
	{id: 'webhook', label: 'Webhook', needsUrl: true},
]

const clean = (text, max = 200) => String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
const loopback = (ip) => ip === '::1' || /^127\./.test(ip)
const validState = (v) => !!v && typeof v === 'object' && (v.settings == null || typeof v.settings === 'object') && (v.sent == null || Array.isArray(v.sent))
// 169.254.0.0/16 and fe80::/10, named here so a later change to privateAddress cannot start sending to them.
// An IPv4-mapped address is judged as the IPv4 it carries. The URL parser writes ::ffff:169.254.169.254 as ::ffff:a9fe:a9fe.
function mappedV4(ip) {
	if (net.isIPv4(ip)) return null
	const bare = String(ip).split('%')[0]
	const tail = bare.includes('.') ? bare.slice(bare.lastIndexOf(':') + 1) : ''
	if (tail && net.isIPv4(tail) && /^::ffff:/i.test(bare)) return tail
	const parts = expandV6(ip)
	if (!parts || parts.slice(0, 5).some((n) => n !== 0) || parts[5] !== 0xffff) return null
	return [(parts[6] >> 8) & 255, parts[6] & 255, (parts[7] >> 8) & 255, parts[7] & 255].join('.')
}
const linkLocal = (ip) => {
	const v4 = net.isIPv4(ip) ? ip : mappedV4(ip)
	if (v4) {
		const [a, b] = v4.split('.')
		return a === '169' && b === '254'
	}
	const parts = expandV6(ip)
	if (!parts) return false
	return parts[0] >= 0xfe80 && parts[0] <= 0xfebf
}
function expandV6(ip) {
	const bare = String(ip).split('%')[0]
	if (!bare || bare.includes('.')) return null
	const halves = bare.split('::')
	if (halves.length > 2) return null
	const parse = (half) => (half ? half.split(':').map((h) => parseInt(h || '0', 16)) : [])
	const left = parse(halves[0])
	if (halves.length === 1) return left.length === 8 && left.every((n) => n >= 0 && n <= 0xffff) ? left : null
	const right = parse(halves[1])
	const missing = 8 - left.length - right.length
	if (missing < 0) return null
	const full = [...left, ...Array(missing).fill(0), ...right]
	return full.length === 8 && full.every((n) => n >= 0 && n <= 0xffff) ? full : null
}
const allowedHere = (ip) => {
	const v4 = net.isIPv4(ip) ? ip : mappedV4(ip)
	if (v4) return !linkLocal(v4) && (privateAddress(v4) || loopback(v4))
	return !linkLocal(ip) && (privateAddress(ip) || loopback(ip))
}
const safeError = (error) => clean(String(error?.message ?? error).replace(/https?:\/\/\S+/gi, '[address]'), 160)

function parseAddress(raw) {
	const text = String(raw ?? '').trim()
	if (!text || text.length > MAX_URL) throw new RpcError('BAD_REQUEST', 'Enter the address to send alerts to')
	let url
	try {
		url = new URL(text)
	} catch {
		throw new RpcError('BAD_REQUEST', 'That isn’t a web address. It starts with https://')
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RpcError('BAD_REQUEST', 'The address starts with https://')
	if (url.username || url.password) throw new RpcError('BAD_REQUEST', 'Leave the sign-in out of the address')
	return url
}

/** The destination as the owner typed it, checked. Throws a message the owner can act on. */
export function parseDestination(kind, raw) {
	if (!KINDS.includes(kind)) throw new RpcError('BAD_REQUEST', 'Choose ntfy or a webhook')
	const url = parseAddress(raw)
	if (kind === 'ntfy' && !/^\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname)) throw new RpcError('BAD_REQUEST', 'An ntfy address ends with the topic, like https://ntfy.sh/my-topic')
	return url
}

/** http:// is allowed only to this network or this machine, where there is no certificate to check.
 *  Returns the address an http send must use, so a later lookup cannot move it. https returns null.
 *  A link-local address is refused on either scheme. */
async function checkReach(url, resolve) {
	const host = url.hostname.replace(/^\[|\]$/g, '')
	if (linkLocal(host)) throw new RpcError('BAD_REQUEST', 'That address stays on the local link')
	if (url.protocol === 'https:') return null
	const ips = net.isIP(host) ? [host] : (await resolve(host).catch(() => [])).map((a) => a.address).filter((ip) => net.isIP(ip))
	if (!ips.length || !ips.every(allowedHere)) throw new RpcError('BAD_REQUEST', 'Use https:// for an address outside your home network')
	return ips[0]
}

// fetch() drops a Host header, so an http send cannot keep the name by rewriting the URL.
// Node's HTTP client keeps the name and asks this lookup for the one address checkReach allowed.
function pinnedLookup(ip) {
	const family = net.isIP(ip)
	return (hostname, options, callback) => {
		if (typeof options === 'function') {
			callback = options
			options = {}
		}
		if (options?.all) callback(null, [{address: ip, family}])
		else callback(null, ip, family)
	}
}

function pinnedSend(url, {headers, body, pin}) {
	const target = new URL(url)
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: target.hostname.replace(/^\[|\]$/g, ''),
			port: target.port || 80,
			path: `${target.pathname}${target.search}`,
			method: 'POST',
			headers,
			lookup: pinnedLookup(pin),
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		}, (res) => {
			res.resume()
			resolve({status: res.statusCode ?? 0})
		})
		req.on('error', reject)
		if (body) req.write(body)
		req.end()
	})
}

const NTFY_PRIORITY = {info: '2', warning: '4', critical: '5'}
const worst = (alerts) => LEVELS[Math.max(0, ...alerts.map((a) => LEVELS.indexOf(a.severity)))]

/** One HTTP request for a batch of alerts. `cleared` are alerts that have gone away. */
export function buildRequest(kind, url, {server, alerts, cleared = []}) {
	const lines = [...alerts.map((a) => clean(a.message)), ...cleared.map((a) => `Cleared: ${clean(a.message)}`)]
	if (kind === 'ntfy') {
		const level = alerts.length ? worst(alerts) : 'info'
		return {
			url: url.href,
			method: 'POST',
			headers: {'content-type': 'text/plain; charset=utf-8', title: clean(`${server}: ${lines.length === 1 ? 'one alert' : `${lines.length} alerts`}`, 120).replace(/[^\x20-\x7e]/g, '?'), priority: NTFY_PRIORITY[level], tags: alerts.length ? 'warning' : 'white_check_mark'},
			body: lines.join('\n'),
		}
	}
	const row = (a, state) => ({id: clean(a.id, 120), kind: clean(a.kind, 40), severity: LEVELS.includes(a.severity) ? a.severity : 'info', machine: clean(a.name, 80), message: clean(a.message), state})
	return {url: url.href, method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({source: 'my-own-data-center', server: clean(server, 80), alerts: [...alerts.map((a) => row(a, 'raised')), ...cleared.map((a) => row(a, 'cleared'))]})}
}

const insideDir = (root, file) => {
	const rel = relative(root, file)
	return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// Owner-placed modules. Loaded once, from this directory only. A symlink that leaves it is skipped.
async function discoverPlugins(dataDir) {
	const dir = join(dataDir, 'alert-plugins')
	let names
	try {
		names = await readdir(dir)
	} catch {
		return []
	}
	let root
	try {
		root = await realpath(dir)
	} catch {
		return []
	}
	const found = []
	for (const name of names) {
		if (!/^[a-z0-9-]{1,64}\.mjs$/.test(name)) continue
		const id = name.slice(0, -4)
		if (id === 'ntfy' || id === 'webhook') continue
		const full = join(dir, name)
		let resolved
		try {
			resolved = await realpath(full)
			if (!insideDir(root, resolved)) continue
			if (!(await stat(resolved)).isFile()) continue
			const mod = await import(pathToFileURL(resolved).href)
			const label = typeof mod.label === 'string' ? mod.label.trim() : ''
			if (mod.id !== id || !label || label.length > 80 || typeof mod.build !== 'function') continue
			found.push({id, label, needsUrl: mod.needsUrl === true, build: mod.build})
		} catch {
			continue
		}
	}
	return found
}

export function createAlertRelay({dataDir, alerts, serverName = () => 'Server', fetchImpl = fetch, resolve = (host) => lookup(host, {all: true}), now = Date.now, log = (m) => console.error(m), setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout}) {
	const file = join(dataDir, 'alert-relay.json')
	const pluginsReady = discoverPlugins(dataDir).catch(() => [])
	let state = null
	let lastSend = -Infinity
	let busy = null
	let damaged = false
	// Bumped when the destination changes, so a check still in flight cannot write the old alerts back.
	let epoch = 0
	let writing = Promise.resolve()
	const enqueue = (work) => {
		const run = writing.then(work)
		writing = run.then(() => {}, () => {})
		return run
	}

	async function load() {
		if (state) return state
		const read = await readJsonState(file, {validate: validState, label: 'alerts out', log})
		// A damaged file is left as it is: alerts stay off and nothing is written over it.
		damaged = read.damaged
		const saved = read.value ?? {}
		state = {settings: {...OFF, ...(saved.settings ?? {})}, sent: Array.isArray(saved.sent) ? saved.sent.filter((a) => a && typeof a.id === 'string').slice(0, 200) : []}
		if (damaged) state = {settings: {...OFF}, sent: []}
		return state
	}
	const save = () => {
		if (damaged) throw new RpcError('CONFLICT', 'The alerts settings file is damaged and was left unchanged.')
		return enqueue(() => writeAtomic(file, JSON.stringify(state, null, '\t')))
	}
	// A check applies its sent-list only when the owner has not changed the destination since it started.
	const commit = (mutate) => {
		if (damaged) throw new RpcError('CONFLICT', 'The alerts settings file is damaged and was left unchanged.')
		return enqueue(async () => {
			if (mutate() === false) return
			await writeAtomic(file, JSON.stringify(state, null, '\t'))
		})
	}
	const wanted = (a, level) => LEVELS.indexOf(a.severity) >= LEVELS.indexOf(level)

	async function destination(kind, raw) {
		if (kind === 'ntfy' || kind === 'webhook') return raw ? {kind, raw, plugin: null} : null
		const plugin = (await pluginsReady).find((item) => item.id === kind)
		if (!plugin || (plugin.needsUrl && !raw)) return null
		return {kind, raw: plugin.needsUrl ? raw : '', plugin}
	}

	async function post(req, pin) {
		const headers = {...(req.headers ?? {})}
		// A plugin cannot choose a different name. The name is the one on the address that was checked.
		delete headers.host
		delete headers.Host
		const res = pin && fetchImpl === fetch
			? await pinnedSend(req.url, {headers, body: req.body, pin})
			: await fetchImpl(req.url, {method: 'POST', headers, body: req.body, redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS), ...(pin ? {pin} : {})})
		// A redirect is refused, not followed: the owner chose this address and no other.
		if (res.status >= 300) throw new Error(res.status < 400 ? 'The address sent us somewhere else, so nothing was sent' : `The address answered ${res.status}`)
	}

	async function pluginRequest(plugin, storedUrl, payload) {
		let built
		try {
			built = await plugin.build({server: payload.server, alerts: payload.alerts, cleared: payload.cleared ?? [], url: plugin.needsUrl ? storedUrl : ''})
		} catch {
			return null
		}
		if (!built || typeof built !== 'object') return null
		const url = parseAddress(typeof built.url === 'string' ? built.url : built.url?.href)
		const pin = await checkReach(url, resolve)
		const headers = {}
		if (built.headers && typeof built.headers === 'object' && !Array.isArray(built.headers)) {
			for (const [key, value] of Object.entries(built.headers)) if (value != null) headers[key] = String(value)
		}
		const body = typeof built.body === 'string' ? built.body : built.body == null ? '' : JSON.stringify(built.body)
		return {url: url.href, headers, body, pin}
	}

	async function deliver(dest, payload) {
		if (!dest.plugin) {
			const url = parseDestination(dest.kind, dest.raw)
			const pin = await checkReach(url, resolve)
			await post(buildRequest(dest.kind, url, payload), pin)
			return
		}
		const req = await pluginRequest(dest.plugin, dest.raw, payload)
		if (!req) {
			const error = new Error('The plugin didn’t build a message')
			error.plugin = true
			throw error
		}
		await post(req, req.pin)
	}

	/** Looks at the alerts now, and sends what is new (and what has cleared, when asked for). */
	async function check() {
		if (busy) return busy
		busy = (async () => {
			const s = await load()
			if (damaged) return {sent: 0, reason: 'off'}
			const seen = epoch
			const {kind, url: raw, level, resolved} = s.settings
			const dest = await destination(kind, raw)
			if (!dest) return {sent: 0, reason: 'off'}
			const all = await alerts()
			// Still active, even when this level or the first 20 leaves it out of the message.
			const present = new Set(all.map((a) => a.id))
			const current = all.filter((a) => wanted(a, level)).slice(0, MAX_ALERTS)
			const known = new Set(s.sent.map((a) => a.id))
			const raised = current.filter((a) => !known.has(a.id))
			const cleared = s.sent.filter((a) => !present.has(a.id))
			if (epoch !== seen) return {sent: 0, reason: 'changed'}
			if (!raised.length && !(resolved && cleared.length)) {
				// Alerts that cleared are forgotten even when the owner didn't ask to hear about it.
				if (cleared.length) await commit(() => {
					if (epoch !== seen) return false
					s.sent = s.sent.filter((a) => present.has(a.id))
				})
				return {sent: 0, reason: 'nothing new'}
			}
			if (now() - lastSend < MIN_GAP_MS) return {sent: 0, reason: 'waiting'}
			if (epoch !== seen) return {sent: 0, reason: 'changed'}
			const payload = {server: serverName(), alerts: raised, cleared: resolved ? cleared : []}
			try {
				await deliver(dest, payload)
			} catch (error) {
				if (error?.plugin) return {sent: 0, reason: 'plugin'}
				throw error
			}
			lastSend = now()
			const recorded = raised.map((a) => ({id: a.id, message: clean(a.message), severity: a.severity, kind: a.kind, name: a.name}))
			await commit(() => {
				if (epoch !== seen) return false
				s.sent = [...s.sent.filter((a) => present.has(a.id)), ...recorded]
			})
			if (epoch !== seen) return {sent: 0, reason: 'changed'}
			return {sent: raised.length + (resolved ? cleared.length : 0)}
		})().finally(() => (busy = null))
		return busy
	}

	let timer = null
	let started = false
	let everyMs = MIN_GAP_MS
	// The next look is timed from when this one finishes, so a slow send is not still inside the one-minute gap.
	function arm(delay) {
		if (!started) return
		timer = setTimeoutFn(() => {
			timer = null
			check()
				.catch((error) => log(`[omarchyd] alerts out: ${safeError(error)}`))
				.finally(() => {
					if (!started) return
					const since = now() - lastSend
					const wait = since < MIN_GAP_MS ? Math.max(everyMs, MIN_GAP_MS - since) : everyMs
					arm(wait)
				})
		}, delay)
		timer?.unref?.()
	}
	const procedures = {
		// The destination can hold a secret topic or token, so only its host is shown back.
		'alertsOut.get': {
			kind: 'query',
			run: async () => {
				const s = await load()
				const {kind, url, level, resolved} = s.settings
				const dest = damaged ? null : await destination(kind, url)
				let host = ''
				try {
					host = dest?.raw ? new URL(dest.raw).host : ''
				} catch {
					host = ''
				}
				return {kind: kind ?? null, host, level: LEVELS.includes(level) ? level : 'warning', resolved: !!resolved, on: !!dest}
			},
		},
		'alertsOut.plugins': {
			kind: 'query',
			run: async () => [...BUILTINS, ...(await pluginsReady).map(({id, label, needsUrl}) => ({id, label, needsUrl}))],
		},
		'alertsOut.set': {
			kind: 'mutation',
			run: async (input = {}) => {
				const s = await load()
				if (damaged) throw new RpcError('CONFLICT', 'The alerts settings file is damaged and was left unchanged.')
				if (input.kind == null || input.kind === 'off') {
					epoch += 1
					s.settings = {...OFF}
					s.sent = []
				} else {
					const plugins = await pluginsReady
					const builtin = input.kind === 'ntfy' || input.kind === 'webhook'
					const plugin = builtin ? null : plugins.find((item) => item.id === input.kind)
					if (!builtin && !plugin) throw new RpcError('BAD_REQUEST', 'Choose ntfy, a webhook, or a plugin')
					let url = ''
					if (builtin || plugin.needsUrl) {
						const typed = String(input.url ?? '').trim()
						const raw = typed || (s.settings.kind === input.kind ? s.settings.url : '')
						const parsed = builtin ? parseDestination(input.kind, raw) : parseAddress(raw)
						await checkReach(parsed, resolve)
						url = parsed.href
					}
					const next = {kind: input.kind, url, level: LEVELS.includes(input.level) ? input.level : 'warning', resolved: !!input.resolved}
					// A new place has not heard the alerts the previous one already got.
					const destChanged = s.settings.kind !== next.kind || s.settings.url !== next.url
					if (destChanged) epoch += 1
					s.settings = next
					if (destChanged) s.sent = []
				}
				await save()
				return true
			},
		},
		// Sends one message now, so the owner sees it arrive before relying on it.
		// It does not wait out the minute, and it does not move that clock.
		'alertsOut.test': {
			kind: 'mutation',
			run: async () => {
				const s = await load()
				if (damaged) throw new RpcError('CONFLICT', 'The alerts settings file is damaged and was left unchanged.')
				const dest = await destination(s.settings.kind, s.settings.url)
				if (!dest) throw new RpcError('BAD_REQUEST', 'Choose where alerts go first')
				const server = serverName()
				try {
					await deliver(dest, {server, alerts: [{id: 'test', kind: 'test', severity: 'info', name: server, message: `Test from ${server}. Alerts will arrive here.`}], cleared: []})
				} catch (error) {
					if (error instanceof RpcError) throw error
					throw new RpcError('BAD_GATEWAY', `Couldn’t send it: ${safeError(error)}`)
				}
				return true
			},
		},
	}
	return {
		procedures,
		check,
		start(ms = MIN_GAP_MS) {
			if (started) return
			started = true
			everyMs = ms
			arm(everyMs)
		},
		stop() {
			started = false
			if (timer != null) clearTimeoutFn(timer)
			timer = null
		},
	}
}
