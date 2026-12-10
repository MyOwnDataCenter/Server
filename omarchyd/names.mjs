// Names on the home network, for everything My Own Data Center runs: apps (ha), this server, joined
// computers, virtual machines and system containers. One list, kept here (names.json), keyed by what
// the name belongs to, not by where it runs: a virtual machine moved to another computer keeps its
// name, and the name then points at its new address. Nobody has to know it moved.
//
// - App names point at this server, which opens the app wherever it runs (port-less, through the web
//   server on 80 and 443). They are also announced as name.local over mDNS.
// - A machine's name points at its own address when other devices can reach it, otherwise at the
//   computer it runs on.
// - With the name server on, this server answers name.lan for every device that uses it for DNS
//   (dns.mjs), and passes every other lookup on unchanged.
import {mkdir, readFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'

import {writeAtomic} from './atomic.mjs'
import {cleanName, nameProblem, suggestName} from './mdns.mjs'
import {APP_NAMES_FILE, ensureTls, privateAddress, writePolicy} from './tls.mjs'

export const SUFFIX = 'lan'
const KINDS = new Set(['app', 'server', 'computer', 'vm', 'container'])
const key = (kind, id) => `${kind}:${id}`
const v4 = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0)

/** This server's home-network addresses with their networks: [{address, cidr}] (IPv4, private, real cards). */
export function lanNetworks(ifaces = os.networkInterfaces()) {
	const out = []
	for (const [name, addrs] of Object.entries(ifaces ?? {})) {
		if (/^(lo|docker|podman|veth|virbr|br-|cni|incusbr|lxcbr|lxdbr|tailscale|tun|wg|zt)/i.test(name)) continue
		for (const i of addrs ?? []) {
			if (!i || (i.family !== 'IPv4' && i.family !== 4) || i.internal) continue
			if (/^(10\.88\.|10\.89\.|172\.17\.)/.test(i.address) || i.address.startsWith('100.') || !privateAddress(i.address)) continue
			const bits = Number(String(i.cidr ?? '').split('/')[1]) || 24
			out.push({address: i.address, bits})
		}
	}
	return out
}

/** Can a device on one of these networks reach this address directly? */
export function onNetworks(address, networks) {
	if (!net.isIPv4(address)) return false
	return networks.some(({address: a, bits}) => bits > 0 && v4(a) >>> (32 - bits) === v4(address) >>> (32 - bits))
}

/**
 * Where a machine's name points: its own address when devices on the home network can reach it, else
 * the computer it runs on (a virtual machine sharing its host's network, a container on a bridge).
 */
export function machineAddress(row, {networks, hostAddress}) {
	const own = (row.addresses ?? []).find((a) => onNetworks(a, networks))
	if (own) return own
	return hostAddress(row.hostId) || ''
}

export function createNames({dataDir, tlsDir, publisher, machines = async () => [], serverName = () => os.hostname(), networks = () => lanNetworks(), dns = null, firewall = null, refreshMs = 60_000} = {}) {
	const file = join(dataDir, 'names.json')
	let state = {on: false, labels: {}, off: []}
	let damaged = false
	let rows = [] // machines, as machines() last said: [{kind, id, name, hostId, addresses}]
	let refreshed = 0
	let timer = null
	let closed = false
	let certList = null

	const ready = (async () => {
		try {
			const raw = JSON.parse(await readFile(file, 'utf8'))
			if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
				state = {on: raw.on === true, labels: raw.labels && typeof raw.labels === 'object' ? raw.labels : {}, off: Array.isArray(raw.off) ? raw.off.map(String) : []}
			}
		} catch (error) {
			if (error.code !== 'ENOENT') damaged = true
		}
	})()
	const save = async () => {
		if (damaged) throw new Error('names.json is damaged and was left unchanged.')
		await mkdir(dataDir, {recursive: true})
		await writeAtomic(file, JSON.stringify(state))
	}

	const serverLabel = () => state.labels[key('server', 'server')] ?? (suggestName(cleanName(serverName())) || 'modc')

	// Every name in force: explicit ones first, then machines' own names, each label used once.
	function table() {
		const out = new Map() // label -> {kind, id, name, auto}
		const owner = new Map() // key -> label
		const put = (kind, id, name, label, auto) => {
			if (!label || out.has(label) || owner.has(key(kind, id))) return false
			out.set(label, {kind, id, name, auto})
			owner.set(key(kind, id), label)
			return true
		}
		put('server', 'server', serverName(), serverLabel(), !state.labels[key('server', 'server')])
		for (const [k, label] of Object.entries(state.labels)) {
			const at = k.indexOf(':')
			const kind = k.slice(0, at)
			if (KINDS.has(kind) && kind !== 'server') put(kind, k.slice(at + 1), rows.find((r) => key(r.kind, r.id) === k)?.name ?? '', label, false)
		}
		for (const r of rows) {
			const k = key(r.kind, r.id)
			if (owner.has(k) || state.off.includes(k)) continue
			const base = suggestName(r.name)
			if (!base) continue
			for (let i = 1; i < 50; i++) if (put(r.kind, r.id, r.name, i === 1 ? base : `${base.slice(0, 60)}-${i}`, true)) break
		}
		return {byLabel: out, byKey: owner}
	}

	const hostAddress = (hostId) => {
		const nets = networks()
		if (!hostId || hostId === 'server') return nets[0]?.address ?? ''
		const host = rows.find((r) => r.kind === 'computer' && r.id === hostId)
		return host ? machineAddress({...host, hostId: 'server'}, {networks: nets, hostAddress: () => ''}) : ''
	}

	async function refresh(force = false) {
		if (!force && Date.now() - refreshed < refreshMs / 2) return
		refreshed = Date.now()
		try {
			const next = await machines()
			if (Array.isArray(next)) rows = next.filter((r) => r && KINDS.has(r.kind) && r.kind !== 'app' && r.id)
		} catch {}
		sync()
	}

	// The names announced over mDNS (apps, pointing at this server) and the ones in this server's certificate.
	function sync() {
		if (closed) return
		const {byLabel} = table()
		const apps = new Map()
		for (const [label, t] of byLabel) if (t.kind === 'app') apps.set(t.id, label)
		publisher?.sync(apps)
		const cert = new Set()
		for (const [label, t] of byLabel) {
			if (t.kind === 'app' || t.kind === 'server') cert.add(`${label}.${SUFFIX}`)
			if (t.kind === 'app') cert.add(`${label}.local`)
		}
		const list = JSON.stringify([...cert].sort())
		if (list === certList || !tlsDir) return
		certList = list
		void (async () => {
			await mkdir(tlsDir, {recursive: true, mode: 0o700})
			await writeAtomic(join(tlsDir, APP_NAMES_FILE), list, {mode: 0o600})
			// Only once this server has its own certificates: a name never creates them.
			await readFile(join(tlsDir, 'ca.crt')).then(() => ensureTls({dir: tlsDir}), () => {})
		})().catch((error) => console.error('[omarchyd] names certificate:', error.message))
	}

	/** The address a name answers with, or null when it isn't one of ours. `local` is the address the question came in on. */
	function resolve(label, {local = ''} = {}) {
		const t = table().byLabel.get(String(label).toLowerCase())
		if (!t) return null
		const nets = networks()
		const here = local && (onNetworks(local, nets) || local.startsWith('100.')) ? local : nets[0]?.address
		if (t.kind === 'app' || t.kind === 'server') return here || null
		const row = rows.find((r) => r.kind === t.kind && r.id === t.id)
		if (!row) return null
		return machineAddress(row, {networks: nets, hostAddress: (h) => (!h || h === 'server' ? here : hostAddress(h))}) || null
	}

	// Why this label can't go to this thing, or "". Other devices are asked too (a few seconds at most).
	async function refusal(label, kind, id) {
		await ready
		const problem = nameProblem(label)
		if (problem) return problem
		if (kind !== 'server' && label === serverLabel()) return `${label} is this server’s name.`
		const t = table().byLabel.get(label)
		if (t && !(t.kind === kind && t.id === id)) {
			// A machine's own automatic name gives way to one you choose.
			if (!t.auto) return `${t.name || t.id} already uses ${label}.`
		}
		if (kind === 'app' && !(t && t.kind === kind && t.id === id)) {
			const answer = await publisher?.lookup?.(label)
			if (answer && answer !== publisher.ownAddress?.()) return `Another device on your network (${answer}) already answers to ${label}.local.`
		}
		return ''
	}

	async function set(kind, id, raw) {
		await ready
		if (!KINDS.has(kind) || !id) throw new Error('Nothing to name')
		const k = key(kind, String(id))
		const label = cleanName(raw)
		if (!label) {
			delete state.labels[k]
			// A machine with no name: also not its own automatic one.
			if (kind !== 'app' && kind !== 'server' && !state.off.includes(k)) state.off.push(k)
			await save()
			sync()
			return ''
		}
		const why = await refusal(label, kind, String(id))
		if (why) throw new Error(why)
		state.labels[k] = label
		state.off = state.off.filter((x) => x !== k)
		await save()
		sync()
		return label
	}

	async function forget(kind, id) {
		await ready
		const k = key(kind, String(id))
		if (!(k in state.labels) && !state.off.includes(k)) return
		delete state.labels[k]
		state.off = state.off.filter((x) => x !== k)
		await save()
		sync()
	}

	async function setOn(on) {
		await ready
		if (on) {
			// The name server and the port-less web addresses need ports 53, 80 and 443. The helper allows
			// them once (as it does for apps that you allow system ports), and they open to this network
			// and Tailscale only.
			await firewall?.lowPorts?.(53)
			for (const p of [53, 80, 443]) await firewall?.open?.(p, 'local')
		}
		state.on = !!on
		await save()
		if (tlsDir) await writePolicy(tlsDir, {names: state.on}).catch(() => {})
		if (state.on) await dns?.start?.()
		else {
			await dns?.stop?.()
			for (const p of [53, 80, 443]) await firewall?.close?.(p)
		}
		return status()
	}

	function status() {
		const nets = networks()
		return {on: state.on, suffix: SUFFIX, server: serverLabel(), addresses: nets.map((n) => n.address), dns: dns?.status?.() ?? null, mdns: publisher?.available?.() ?? {ok: false, why: ''}}
	}

	async function list() {
		await ready
		await refresh(true)
		const {byKey} = table()
		const out = []
		const add = (kind, id, name, extra = {}) => {
			const label = byKey.get(key(kind, id)) ?? ''
			out.push({kind, id, name, label, auto: !!label && !(key(kind, id) in state.labels), address: label ? (resolve(label) ?? '') : '', ...extra})
		}
		add('server', 'server', serverName())
		for (const r of rows) add(r.kind, r.id, r.name, {hostId: r.hostId || 'server'})
		return out
	}

	const start = async () => {
		await ready
		await refresh(true)
		if (state.on) await dns?.start?.()
		timer = setInterval(() => void refresh(), refreshMs)
		timer.unref?.()
	}

	return {
		ready,
		start,
		refresh,
		resolve,
		refusal,
		set,
		forget,
		setOn,
		status,
		list,
		sync,
		serverLabel,
		labelOf: (kind, id) => table().byKey.get(key(kind, String(id))) ?? '',
		appState: (id) => publisher?.state?.(id) ?? 'off',
		isOn: () => state.on,
		/** For the web server on this machine: which name opens which app. */
		internal() {
			const apps = {}
			for (const [label, t] of table().byLabel) if (t.kind === 'app') apps[label] = t.id
			return {on: state.on, suffix: SUFFIX, server: serverLabel(), apps}
		},
		close() {
			closed = true
			clearInterval(timer)
			publisher?.close?.()
			void dns?.stop?.()
		},
	}
}
