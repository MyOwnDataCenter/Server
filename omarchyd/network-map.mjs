// The network map: what MODC already knows about the network, in one answer. It reads the lists the rest of
// MODC keeps (joined computers, virtual machines, containers, apps) plus the default route, and never scans
// the network: every device on the map is one MODC manages or the router it found in its own routing table.

import {execFile} from 'node:child_process'
import os from 'node:os'

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
const IFACE = /^[A-Za-z0-9_.@:-]{1,32}$/

const clip = (v, n = 80) => String(v ?? '').slice(0, n)
const hostKey = (h) => (h && h !== 'server' ? String(h) : 'server')

// `ip -o route show default` → the first default route's gateway and interface, or null.
export function parseDefaultRoute(text) {
	for (const line of String(text ?? '').split('\n')) {
		const m = /^default\s+via\s+(\S+)(?:.*?\sdev\s+(\S+))?/.exec(line.trim())
		if (!m || !IPV4.test(m[1])) continue
		return {address: m[1], iface: m[2] && IFACE.test(m[2]) ? m[2] : ''}
	}
	return null
}

function portsOf(list) {
	if (!Array.isArray(list)) return []
	const out = []
	for (const p of list) {
		const host = Number(p?.hostPort ?? p?.host ?? p?.port)
		if (!Number.isInteger(host) || host < 1 || host > 65535) continue
		const protocol = p?.protocol === 'udp' ? 'udp' : 'tcp'
		if (!out.some((o) => o.port === host && o.protocol === protocol)) out.push({port: host, protocol})
		if (out.length >= 16) break
	}
	return out
}

function guestComputerOf(agent) {
	return agent?.guestOf ? {kind: 'vm', id: String(agent.guestOf)} : agent?.containerOf ? {kind: 'container', id: String(agent.containerOf), host: hostKey(agent.containerHost)} : null
}

// Pure: build the map from the lists. Exported for tests.
export function buildNetworkMap({serverName, serverAddresses = [], gateway = null, agents = [], machines = [], containers = [], apps = [], now = Date.now()}) {
	const computers = []
	const guestAgents = new Map()
	for (const a of agents) {
		const g = guestComputerOf(a)
		if (g) {
			guestAgents.set(`${g.kind}:${g.id}`, a)
			continue
		}
		computers.push({
			id: String(a.id),
			name: clip(a.name, 64),
			hostname: clip(a.info?.hostname, 64),
			os: clip(a.info?.os, 80),
			osId: clip(a.info?.osId, 32),
			addresses: Array.isArray(a.info?.addresses) ? a.info.addresses.filter((x) => IPV4.test(String(x))).slice(0, 4) : [],
			online: !!a.online,
		})
	}
	const known = new Set(['server', ...computers.map((c) => c.id)])
	const placed = (h) => (known.has(hostKey(h)) ? hostKey(h) : '')

	const guests = []
	for (const m of machines) {
		const host = placed(m.hostId)
		if (!host) continue
		const agent = guestAgents.get(`vm:${m.id}`)
		guests.push({
			kind: 'vm',
			id: String(m.id),
			name: clip(m.name, 64),
			host,
			state: clip(m.state, 24),
			ownAddress: m.networkMode === 'bridged',
			ports: portsOf(m.portForwards),
			connector: agent ? {id: String(agent.id), online: !!agent.online} : null,
			addresses: agent && Array.isArray(agent.info?.addresses) ? agent.info.addresses.filter((x) => IPV4.test(String(x))).slice(0, 4) : [],
		})
	}
	for (const c of containers) {
		const host = placed(c.hostId)
		if (!host) continue
		guests.push({
			kind: 'container',
			id: String(c.name),
			name: clip(c.name, 64),
			host,
			state: clip(c.state ?? c.status, 24).toLowerCase(),
			ownAddress: c.networkMode === 'bridged' || c.lanIdentity === true,
			ports: portsOf(c.ports),
			connector: null,
			addresses: (Array.isArray(c.addresses) ? c.addresses : []).map((x) => (typeof x === 'string' ? x : x?.address)).filter((x) => IPV4.test(String(x ?? ''))).slice(0, 4),
		})
	}
	for (const a of apps) {
		const host = placed(a.computerId)
		if (!host) continue
		guests.push({
			kind: 'app',
			id: String(a.id),
			name: clip(a.name, 64),
			host,
			state: clip(a.state, 24),
			ownAddress: a.lanIdentity === true,
			lanName: a.lanIdentity === true ? clip(a.lanName, 80) : '',
			ports: portsOf([{port: a.port}, ...(Array.isArray(a.openPorts) ? a.openPorts.map((p) => ({port: p})) : [])]),
			expose: a.expose === 'open' || a.expose === 'local' ? a.expose : '',
			connector: null,
			addresses: IPV4.test(String(a.lanAddress ?? '')) ? [a.lanAddress] : [],
		})
	}
	guests.sort((x, y) => x.host.localeCompare(y.host) || ['vm', 'container', 'app'].indexOf(x.kind) - ['vm', 'container', 'app'].indexOf(y.kind) || x.name.localeCompare(y.name))
	computers.sort((x, y) => Number(y.online) - Number(x.online) || x.name.localeCompare(y.name))

	return {
		asOf: now,
		gateway,
		server: {id: 'server', name: clip(serverName, 64) || 'This server', addresses: serverAddresses.filter((x) => IPV4.test(String(x))).slice(0, 4)},
		computers,
		guests,
	}
}

function execRun(cmd, args, {timeout = 5_000} = {}) {
	return new Promise((resolve, reject) => execFile(cmd, args, {timeout, encoding: 'utf8'}, (err, stdout) => (err ? reject(err) : resolve(stdout))))
}

export function createNetworkMap({run = execRun, serverName = () => os.hostname(), serverAddresses = () => [], lists = {}}) {
	const safe = async (fn) => {
		try {
			const v = await fn?.()
			return Array.isArray(v) ? v : []
		} catch (e) {
			console.error('[omarchyd] network map', e?.message ?? e)
			return []
		}
	}
	async function gateway() {
		try {
			return parseDefaultRoute(await run('ip', ['-o', '-4', 'route', 'show', 'default'], {timeout: 5_000}))
		} catch {
			return null
		}
	}
	async function map() {
		const [gw, agents, machines, containers, apps] = await Promise.all([gateway(), safe(lists.agents), safe(lists.machines), safe(lists.containers), safe(lists.apps)])
		const addrs = (() => {
			try {
				return (serverAddresses() ?? []).map((a) => (typeof a === 'string' ? a : a?.address))
			} catch {
				return []
			}
		})()
		return buildNetworkMap({serverName: await Promise.resolve(serverName()), serverAddresses: addrs, gateway: gw, agents, machines, containers, apps})
	}
	return {procedures: {'network.map': {kind: 'query', run: map}}}
}
