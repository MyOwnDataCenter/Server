// Local swarm: other Linux computers joined to this server through the My Own Data Center connector
// (connector/agent.py). The connector dials *out* to this server over wss:// (pinned to this
// server's own certificate authority), so the other computer opens no ports.
//
// Joining: the owner makes a one-time pairing code (15 minutes, used once) with the abilities they
// allow (watching is always on; terminal, desktop, manage, storage, backup, files and virtual machines are optional). The connector trades
// it for its own id and key; only a hash of the key is kept here.
//
// Two limits on what a computer does: the abilities chosen when pairing, which the connector also
// keeps itself and enforces on its own side (so even this server can't widen them), and the
// owner's switches here, which can only narrow those.
//
// Wire format on the connector's WebSocket: JSON text messages for control, and binary frames
// starting with a 4-byte channel number for terminal, desktop, and file bytes.
import {X509Certificate, createHash, randomBytes, scrypt, timingSafeEqual} from 'node:crypto'
import dgram from 'node:dgram'
import {readFile, stat} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {basename, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {WebSocketServer} from 'ws'

import {DISK_ALERT_CRITICAL_PERCENT, DISK_ALERT_PERCENT, diskReadingPercent, expectedFull, fullDiskKey} from './full-disk.mjs'
import {gateForwardedCompose} from './apps.mjs'
import {containerPaceId} from './poll-pace.mjs'
import {readJsonState, writeAtomic} from './atomic.mjs'
import {DESTROYED_DAMAGED, readDestroyed, writeDestroyed} from './destroyedGuests.mjs'
import {GUEST_PAIR_TTL} from './guest-install.mjs'
import {createKeyedLock} from './locks.mjs'
import {cleanLook} from './looks.mjs'
import {updateNics} from './nics.mjs'
import {sumWatts} from './cpu-energy.mjs'
import {RpcError} from './rpc.mjs'
import {TAB_NAME, parseResize} from './terminal.mjs'
import {cleanAddressList} from './fleet-addresses.mjs'
import {virtualInterface} from './system.mjs'
import {fanoutWake} from './wol.mjs'

// backup: the computer backs up folders you choose to this server (see backups.mjs). Its restic
// uploads through the connector's own pinned connection, and can only add backups, never delete them.
// storage: see its drives, format extra disks, and manage pools on that computer (connector/helper.py).
// services: inspect and restart user systemd units and Podman/Docker containers.
// files: browse, upload, download, and copy files inside /Home and /Pools (and Clip Book home streaming).
// vms: create and run virtual machines on that computer (connector/vm-helper.py).
// containers: create and run system containers (Incus) on that computer (connector/lxc-helper.py).
const ABILITIES = ['terminal', 'desktop', 'manage', 'storage', 'backup', 'services', 'files', 'vms', 'containers']
const REMOTE_FILE_MAX = 20 * 1024 * 1024
const PAIR_TTL = 15 * 60_000
// Add mode: computers on this network join with a password the owner set, for a while and up to a count.
const ADD_MINUTES = {min: 5, max: 24 * 60, default: 60}
const ADD_MAX = {min: 1, max: 1000, default: 25}
const ADD_PASSWORD = {min: 8, max: 128}
const scryptKey = (password, salt) => new Promise((resolve, reject) => scrypt(String(password).normalize('NFKC'), salt, 32, (e, key) => (e ? reject(e) : resolve(key))))
// The first 16 hex of the certificate authority's fingerprint, as XXXX-XXXX-XXXX-XXXX: what a person
// compares between the server's screen and the add page. The install command pins the full one.
export const shortServerId = (fingerprint) => String(fingerprint).slice(0, 16).toUpperCase().match(/.{4}/g)?.join('-') ?? ''
// A viewer that stops reading must not queue connector frames in memory without a bound.
const VIEWER_BUFFER_LIMIT = 1024 * 1024
// File bytes use their own channel. Chunks stay small, and only a few are in flight, so a big
// copy cannot fill the socket or stall a terminal on the same computer.
const FILE_CHUNK = 64 * 1024
const FILE_WINDOW = 4
const BACKUP_CHUNK = 256 * 1024
const FILE_MS = 10 * 60_000
const BACKUP_ID = /^[\w][\w.-]{0,150}$/
const VM_BACKUP_FILE = /^(?:[a-z][a-z0-9]{0,15}\.qcow2|machine\.json|seed\.iso)$/
const LXC_BACKUP_FILE = /^([a-z]([a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz(?:\.sha256)?$/
const STORE_SOURCE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
// Keep about 2 MiB in flight at most, and grow that with the round trip so a slower link
// still fills. Four chunks is the floor the file channel already used.
export function transferWindow(rttMs, chunk = FILE_CHUNK) {
	const size = Number.isSafeInteger(chunk) && chunk > 0 ? chunk : FILE_CHUNK
	const measured = Number(rttMs)
	if (!Number.isFinite(measured) || measured <= 0) return Math.max(4, Math.min(32, Math.ceil((256 * 1024) / size)))
	const rtt = Math.max(1, Math.min(500, measured))
	const bytes = Math.min(2 * 1024 * 1024, Math.max(256 * 1024, rtt * 64 * 1024))
	return Math.max(4, Math.min(32, Math.ceil(bytes / size)))
}
function backupAbility(store) {
	if (store === 'lxc') return 'containers'
	if (store === 'computer') return 'backup'
	return 'vms'
}
function cleanBackupOpen(input) {
	const store = String(input?.store ?? '')
	const mode = input?.mode === 'write' ? 'write' : 'read'
	if (store === 'vm') {
		const backupId = String(input?.backupId ?? '')
		const name = String(input?.name ?? '')
		if (!BACKUP_ID.test(backupId) || !VM_BACKUP_FILE.test(name)) return null
		return {kind: 'backup', mode, store, backupId, name}
	}
	if (store === 'lxc') {
		const name = String(input?.name ?? '')
		if (!LXC_BACKUP_FILE.test(name)) return null
		return {kind: 'backup', mode, store, name}
	}
	if (store === 'computer') {
		const source = String(input?.source ?? '')
		const path = String(input?.path ?? '').replace(/\\/g, '/')
		const parts = path.split('/').filter(Boolean)
		if (!STORE_SOURCE.test(source) || !parts.length || parts.some((part) => part === '.' || part === '..' || part.includes('\0') || part.length > 200)) return null
		return {kind: 'backup', mode, store, source, path: parts.join('/')}
	}
	return null
}
const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const sameHash = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const clip = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n)
// RFC 6455: a close reason longer than 123 bytes throws RangeError inside ws and takes the process down.
// clip() counts characters, so a name in another language still overflows. Cut on a byte boundary instead.
export function closeReason(text) {
	const clean = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')
	const buf = Buffer.from(clean)
	if (buf.length <= 123) return clean
	let end = 123
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
	return buf.subarray(0, end).toString('utf8')
}
function closeSocket(ws, code, reason) {
	try {
		ws.close(code, closeReason(reason))
	} catch (e) {
		if (!(e instanceof RangeError)) throw e
		ws.close(code)
	}
}
// Same sentence a refused new connection gets, so an open session ends with that reason too.
function switchedOff(name, ability) {
	const what =
		ability === 'terminal'
			? 'The terminal'
			: ability === 'files'
				? 'Files'
				: ability === 'vms'
					? 'Virtual machines'
					: ability === 'containers'
						? 'System containers'
						: ability === 'manage'
							? 'Manage'
							: 'The desktop'
	return `${what} isn’t switched on for ${name}`
}
// A named task follows the ability that owns it. Change permissions is the connection itself.
const TASK_ABILITY = {update: 'manage', 'screen-share': 'desktop', permissions: null, connector: 'manage', 'app-runtime': 'manage'}
function channelAbility(channel) {
	if (!channel) return null
	if (channel.kind === 'pty') return 'terminal'
	if (channel.kind === 'setup') return 'containers'
	if (channel.kind === 'lxc') return 'containers'
	if (channel.kind === 'task') return Object.prototype.hasOwnProperty.call(TASK_ABILITY, channel.task) ? TASK_ABILITY[channel.task] : null
	if (channel.kind === 'vnc') return channel.guest ? 'vms' : 'desktop'
	if (channel.kind === 'file') return 'files'
	if (channel.kind === 'backup') return backupAbility(channel.store)
	return null
}
function isServerChannel(channel) {
	return channel?.kind === 'file' || channel?.kind === 'app' || channel?.kind === 'backup'
}
function closeLiveChannel(l, ch, reason) {
	const channel = l.channels.get(ch)
	if (!channel) return
	if (isServerChannel(channel)) return channel.end(new RpcError('FORBIDDEN', reason))
	l.channels.delete(ch)
	closeSocket(channel.ws, 1011, reason)
	if (l.ws.readyState === l.ws.OPEN) l.ws.send(JSON.stringify({op: 'close', ch}))
}
const num = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null)
const packageWattsOf = (v) => {
	const n = num(v)
	if (n == null || n < 0 || n > 1000) return null
	return Math.round(n * 10) / 10
}
// A dropped connection, a slow answer, or a reconnect is not a reason to reinstall.
// Only a connector that doesn't know the call, or a helper that isn't there, is.
function storageReadError(e, name) {
	const message = String(e?.message ?? '')
	const stale = /unknown action|storage helper|helper failed|helper\.py/i.test(message)
	const pass = /offline|reconnected|didn[\u2019']t answer in time/i.test(message)
	if (stale && !pass) return new RpcError('PRECONDITION_FAILED', `Run the connector install again on ${name}.`)
	return new RpcError('PRECONDITION_FAILED', message)
}

// Only the facts the page shows, checked and trimmed (a connector is another computer: don't
// trust its numbers to be well-formed).
const BATTERY_STATUS = new Set(['charging', 'discharging', 'full', 'not-charging', 'unknown'])

export function cleanMetrics(m = {}) {
	const disks = Array.isArray(m.disks)
		? m.disks.slice(0, 12).map((d) => ({mount: clip(d?.mount, 200), total: num(d?.total), used: num(d?.used)})).filter((d) => d.total > 0)
		: []
	const gpus = Array.isArray(m.gpus)
		? m.gpus
				.slice(0, 8)
				.map((g) => ({
					id: clip(g?.id, 80),
					index: num(g?.index) ?? 0,
					name: clip(g?.name, 80),
					used: num(g?.used),
					...(num(g?.vramUsed) !== null ? {vramUsed: num(g.vramUsed)} : {}),
					...(num(g?.vramTotal) !== null ? {vramTotal: num(g.vramTotal)} : {}),
					...(num(g?.temp) !== null ? {temp: num(g.temp)} : {}),
					...(num(g?.power) !== null ? {power: num(g.power)} : {}),
				}))
				.filter((g) => g.id)
		: []
	const net = m.net && typeof m.net === 'object' ? {rx: num(m.net.rx), tx: num(m.net.tx)} : null
	const batteries = Array.isArray(m.batteries)
		? m.batteries
				.slice(0, 4)
				.map((b) => ({
					id: clip(b?.id, 32),
					index: num(b?.index) ?? 0,
					name: clip(b?.name, 80),
					percent: num(b?.percent),
					status: BATTERY_STATUS.has(b?.status) ? b.status : 'unknown',
					secondsRemaining: num(b?.secondsRemaining),
					power: num(b?.power),
					energyNow: num(b?.energyNow),
					energyFull: num(b?.energyFull),
				}))
				.filter((b) => b.id)
		: []
	return {
		at: Date.now(),
		cpu: num(m.cpu),
		cores: num(m.cores),
		load: Array.isArray(m.load) ? m.load.slice(0, 3).map(num) : [],
		mem: {total: num(m.mem?.total), used: num(m.mem?.used)},
		swap: {total: num(m.swap?.total), used: num(m.swap?.used)},
		disks,
		gpus,
		batteries,
		net,
		temp: num(m.temp),
		uptime: num(m.uptime),
		updates: num(m.updates),
		packageWatts: packageWattsOf(m.packageWatts),
	}
}
const cleanSha = (v) => (/^[0-9a-f]{64}$/i.test(String(v ?? '')) ? String(v).toLowerCase() : '')
const CONNECTOR_SCRIPT_NAMES = new Set(['agent.py', 'helper.py', 'vm-helper.py', 'lxc-helper.py'])
const FILE_LABEL = {'agent.py': 'Connector', 'vm-helper.py': 'Virtual machine helper', 'lxc-helper.py': 'Container helper', 'helper.py': 'Storage helper'}
const shortSha = (sha) => (sha ? String(sha).slice(0, 7) : 'not installed')

export function connectorScriptName(pathname) {
	const raw = String(pathname ?? '')
	if (raw === '/connector/machines-add-lxc') return 'machines-add-lxc'
	if (raw === '/connector/install.sh') return 'install.sh'
	const m = /^\/connector\/([a-z0-9.-]+\.py)$/.exec(raw)
	return m && CONNECTOR_SCRIPT_NAMES.has(m[1]) ? m[1] : ''
}

const CONNECTOR_TASKS = new Set(['update', 'screen-share', 'permissions', 'connector', 'app-runtime'])
const LXC_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

/** A joined computer's container setup, a named task, or that computer's container console. */
export function terminalUpgradePlan(params) {
	const agentId = String(params?.get?.('agentId') ?? '')
	const idOk = /^[0-9a-f]{12}$/.test(agentId)
	if (params?.get?.('setup') === '1') return idOk ? {kind: 'setup', agentId} : {kind: 'pty', agentId: ''}
	const task = String(params?.get?.('task') ?? '')
	if (task) {
		if (!CONNECTOR_TASKS.has(task)) return {kind: 'refuse', agentId}
		// This server is not a connector. Podman installs here through the same password prompt.
		if (!idOk) {
			if (agentId) return {kind: 'refuse', agentId}
			return task === 'app-runtime' ? {kind: 'local-task', task: 'app-runtime'} : {kind: 'refuse', agentId}
		}
		return {kind: 'task', task, agentId}
	}
	const appId = String(params?.get?.('appId') ?? '')
	if (appId) {
		if (!idOk || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/.test(appId) || appId.includes('..')) return {kind: 'refuse', agentId}
		return {kind: 'app-shell', agentId, appId}
	}
	const containerId = String(params?.get?.('containerId') ?? '')
	if (containerId) {
		if (!idOk) return {kind: 'refuse', agentId}
		const mode = String(params?.get?.('containerMode') ?? 'shell')
		if (!LXC_NAME.test(containerId) || (mode !== 'console' && mode !== 'shell')) return {kind: 'refuse', agentId}
		return {kind: 'lxc', agentId, name: containerId, mode}
	}
	return {kind: 'pty', agentId}
}

export function describeConnectorUpdate(files) {
	const behind = (Array.isArray(files) ? files : []).filter((f) => f && f.current === false)
	if (!behind.length) return 'Up to date. Downloads the connector again and reconnects.'
	const bits = behind.map((f) => {
		if (f.name === 'helper.py') return 'Storage helper needs your password'
		const label = f.label || FILE_LABEL[f.name] || f.name
		if (!f.installed) return `${label} is missing → ${shortSha(f.available)}`
		return `${label} ${shortSha(f.installed)} → ${shortSha(f.available)}`
	})
	const copies = behind.some((f) => f.name !== 'helper.py')
	const password = behind.some((f) => f.name === 'helper.py')
	const tail = password
		? 'Update connector asks for that password and replaces every file.'
		: copies
			? 'Downloads the current copies and reconnects.'
			: 'Downloads the connector again and reconnects.'
	return `${bits.join('. ')}. ${tail}`
}
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i

export function buildWolPacket(mac) {
	if (!MAC_RE.test(String(mac ?? ''))) throw new RpcError('BAD_REQUEST', 'Invalid MAC address')
	const bytes = Buffer.from(mac.split(':').map((h) => parseInt(h, 16)))
	const packet = Buffer.alloc(6 + 16 * 6, 0xff)
	for (let i = 0; i < 16; i++) bytes.copy(packet, 6 + i * 6)
	return packet
}

function subnetBroadcasts() {
	const targets = new Set(['255.255.255.255'])
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		if (virtualInterface.test(name)) continue
		for (const i of list ?? []) {
			if (i.internal || i.family !== 'IPv4' || !i.netmask) continue
			const ip = i.address.split('.').map(Number)
			const mask = i.netmask.split('.').map(Number)
			if (ip.length === 4 && mask.length === 4) targets.add(ip.map((b, idx) => (b | (~mask[idx] & 0xff)) & 0xff).join('.'))
		}
	}
	return [...targets]
}

export async function sendWolPacket(mac) {
	const packet = buildWolPacket(mac)
	const sock = dgram.createSocket('udp4')
	try {
		await new Promise((resolve, reject) => {
			sock.once('error', reject)
			sock.bind(0, () => {
				sock.setBroadcast(true)
				resolve()
			})
		})
		// One address failing (no route to it) is fine. Every one failing means nothing was sent.
		let sent = 0
		let failure = null
		for (const host of subnetBroadcasts()) {
			const error = await new Promise((resolve) => sock.send(packet, 9, host, resolve))
			if (error) failure ??= error
			else sent++
		}
		if (!sent) throw failure ?? new Error('Couldn’t send a wake packet')
	} finally {
		try {
			sock.close()
		} catch {}
	}
}

function cleanPosture(p) {
	if (!p || typeof p !== 'object') return null
	const ports = Array.isArray(p.listeningPorts)
		? p.listeningPorts
				.slice(0, 50)
				.map((x) => ({
					port: num(x?.port),
					proto: x?.proto === 'tcp6' ? 'tcp6' : 'tcp',
					addr: clip(x?.addr, 32),
				}))
				.filter((x) => x.port && x.port > 0 && x.port <= 65535)
		: []
	return {
		rebootRequired: !!p.rebootRequired,
		rebootReason: clip(p.rebootReason, 120),
		securityUpdates: num(p.securityUpdates),
		listeningPorts: ports,
		failedUnits: num(p.failedUnits) ?? 0,
	}
}

function cleanInfo(i = {}) {
	return {
		hostname: clip(i.hostname, 64),
		os: clip(i.os, 80),
		osId: clip(i.osId, 32).toLowerCase(),
		kernel: clip(i.kernel, 64),
		arch: clip(i.arch, 16),
		user: clip(i.user, 32),
		version: clip(i.version, 16),
		agentSha: cleanSha(i.agentSha),
		helperSha: cleanSha(i.helperSha),
		vmHelperSha: cleanSha(i.vmHelperSha),
		lxcHelperSha: cleanSha(i.lxcHelperSha),
		macs: Array.isArray(i.macs) ? i.macs.filter((m) => MAC_RE.test(String(m ?? ''))).map((m) => String(m).toLowerCase()).slice(0, 8) : [],
		addresses: cleanAddressList(i.addresses),
		posture: cleanPosture(i.posture),
		pkg: clip(i.pkg, 16),
		updateCommand: clip(i.updateCommand, 160),
		omarchy: !!i.omarchy,
		plugins: Array.isArray(i.plugins) ? i.plugins.slice(0, 200).map((p) => clip(p, 80)) : [],
		themes: Array.isArray(i.themes) ? i.themes.slice(0, 200).map((t) => clip(t, 80)) : [],
		theme: clip(i.theme, 80),
		desktop: {kind: clip(i.desktop?.kind, 32), ok: !!i.desktop?.ok, why: clip(i.desktop?.why, 200)},
		// How the connector is kept running there: from boot, from sign-in, or only while signed in.
		startsAt: ['boot', 'sign-in', 'session'].includes(i.startsAt) ? i.startsAt : '',
		libvirt: i.libvirt === true,
	}
}

// This server's addresses other computers can reach: its network addresses (Tailscale's too).
function serverAddresses() {
	const out = []
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		for (const i of list ?? []) {
			if (i.internal || i.family !== 'IPv4' || virtualInterface.test(name)) continue
			out.push({address: i.address, tailscale: /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(i.address) || name.startsWith('tailscale')})
		}
	}
	return out
}

/** End a connector connection that a newer one from the same computer replaced, saying why. */
function endReplaced(ws) {
	try {
		ws.close(4000, 'Replaced: this computer connected again')
	} catch {
		// already closing
	}
	setTimeout(() => ws.terminate(), 1000).unref?.()
}

export function createConnector({dataDir, tlsDir, connectorDir = fileURLToPath(new URL('../connector', import.meta.url)), plugins = null, files = null, webPort = 7780, now = () => Date.now(), pingInterval = 25_000, sendWol = sendWolPacket, onOnline = null, pace = null, onJoined = null, fullDisks = null, machines = null, containers = null}) {
	const file = join(dataDir, 'swarm.json')
	let state = {agents: []}
	// Set when swarm.json exists but cannot be used. Nothing may write it until the owner repairs it.
	let damaged = false
	const bundledCache = new Map()
	let bundledShas = {agentSha: '', helperSha: '', vmSha: '', lxcSha: ''}
	async function readBundledFile(name, path = join(connectorDir, name)) {
		try {
			const st = await stat(path)
			const prev = bundledCache.get(name)
			if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return prev
			const bytes = await readFile(path)
			const entry = {bytes, sha256: createHash('sha256').update(bytes).digest('hex'), mtimeMs: st.mtimeMs, size: st.size}
			bundledCache.set(name, entry)
			return entry
		} catch {
			return null
		}
	}
	async function refreshBundledShas() {
		const [agent, helper, vm, lxc] = await Promise.all(['agent.py', 'helper.py', 'vm-helper.py', 'lxc-helper.py'].map((name) => readBundledFile(name)))
		bundledShas = {agentSha: agent?.sha256 ?? '', helperSha: helper?.sha256 ?? '', vmSha: vm?.sha256 ?? '', lxcSha: lxc?.sha256 ?? ''}
		return bundledShas
	}
	async function readConnectorFile(name) {
		if (name === 'machines-add-lxc') return readBundledFile(name, join(connectorDir, '..', 'bin', name))
		if (name === 'install.sh') return readBundledFile(name)
		if (!CONNECTOR_SCRIPT_NAMES.has(name)) return null
		return readBundledFile(name)
	}
	function fileStatus(name, installed, available) {
		const inst = installed || ''
		const avail = available || ''
		return {name, label: FILE_LABEL[name] || name, installed: inst, available: avail, current: Boolean(avail) && inst === avail}
	}
	function connectorUpdateFor(a) {
		if (!a.info) return {current: true, summary: describeConnectorUpdate([]), files: []}
		const files = [fileStatus('agent.py', a.info.agentSha, bundledShas.agentSha)]
		if (a.allowed?.vms && bundledShas.vmSha) files.push(fileStatus('vm-helper.py', a.info.vmHelperSha, bundledShas.vmSha))
		if (a.allowed?.containers && bundledShas.lxcSha) files.push(fileStatus('lxc-helper.py', a.info.lxcHelperSha, bundledShas.lxcSha))
		if ((a.allowed?.storage || a.allowed?.containers) && bundledShas.helperSha) files.push(fileStatus('helper.py', a.info.helperSha, bundledShas.helperSha))
		const current = files.every((f) => f.current)
		return {current, summary: describeConnectorUpdate(files), files}
	}
	async function updatePayload(a) {
		await refreshBundledShas()
		const agent = await readBundledFile('agent.py')
		if (!agent) throw new RpcError('PRECONDITION_FAILED', 'The bundled connector script wasn’t found on this server')
		const files = [{name: 'agent.py', sha256: agent.sha256}]
		if (a.allowed?.vms && bundledShas.vmSha) files.push({name: 'vm-helper.py', sha256: bundledShas.vmSha})
		if (a.allowed?.containers && bundledShas.lxcSha) files.push({name: 'lxc-helper.py', sha256: bundledShas.lxcSha})
		if ((a.allowed?.storage || a.allowed?.containers) && bundledShas.helperSha) files.push({name: 'helper.py', sha256: bundledShas.helperSha})
		return {sha256: agent.sha256, files}
	}
	async function readAgentScript() {
		const entry = await readBundledFile('agent.py')
		if (!entry) throw new RpcError('PRECONDITION_FAILED', 'The bundled connector script wasn’t found on this server')
		bundledShas.agentSha = entry.sha256
		return {bytes: entry.bytes, sha256: entry.sha256}
	}
	const agentOk = (a) => !!a && typeof a === 'object' && !Array.isArray(a) && typeof a.id === 'string' && !!a.allowed && typeof a.allowed === 'object' && !Array.isArray(a.allowed) && !!a.on && typeof a.on === 'object' && !Array.isArray(a.on)
	// Install and Change permissions must use the connector files on this server. The GitHub raw
	// URL always means main, which can be older than this server: that copy drops abilities it does
	// not know (such as containers) and then this server reports the computer as out of date.
	// An empty source tells the install command to download /api/connector from this server.
	const connectorFileSource = ''
	// A missing file is no computers yet. A parse error used to reject this promise with nobody
	// waiting, which ended the process. The file stays so its key hashes can be repaired.
	const loaded = (async () => {
		let text
		try {
			text = await readFile(file, 'utf8')
		} catch (error) {
			if (error.code === 'ENOENT') return
			damaged = true
			console.error('[omarchyd] couldn’t load swarm.json; leaving it unchanged')
			return
		}
		let data
		try {
			data = JSON.parse(text)
		} catch {
			data = undefined
		}
		const ok = !!data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.agents) && data.agents.every(agentOk)
		if (ok) state = data
		else {
			damaged = true
			console.error('[omarchyd] couldn’t load swarm.json; leaving it unchanged')
		}
	})()
	const save = () => (damaged ? Promise.reject(new RpcError('PRECONDITION_FAILED', 'swarm.json is damaged and was left unchanged.')) : writeAtomic(file, JSON.stringify(state, null, '\t'), {mode: 0o600}))
	const pairings = new Map() // sha(token) -> {abilities, expires, guestOf?}
	// The raw pairing for a permissions task. It stays until it expires so a closed socket can open again.
	const pendingReauth = new Map()
	const live = new Map() // agentId -> {ws, metrics, info, channels: Map, nextCh, calls: Map, nextCall}
	const history = new Map() // agentId -> {fine: Point[], coarse: Point[]}
	const wss = new WebSocketServer({noServer: true, maxPayload: 16 * 1024 * 1024})

	function gpuPercent(gpus) {
		const known = (Array.isArray(gpus) ? gpus : []).map((gpu) => gpu?.used).filter((n) => typeof n === 'number' && Number.isFinite(n))
		if (!known.length) return null
		return known.reduce((sum, n) => sum + n, 0) / known.length
	}

	function recordHistory(agentId, m) {
		const root = m.disks?.find((d) => d.mount === '/') ?? m.disks?.[0]
		const pt = {
			at: m.at ?? now(),
			cpu: m.cpu,
			memPct: m.mem?.total > 0 && m.mem?.used != null ? Math.round((1000 * m.mem.used) / m.mem.total) / 10 : null,
			diskPct: root?.total > 0 && root?.used != null ? Math.round((1000 * root.used) / root.total) / 10 : null,
			gpuPct: gpuPercent(m.gpus),
			temp: m.temp,
			netRx: m.net?.rx ?? null,
			netTx: m.net?.tx ?? null,
			power: sumWatts([m.packageWatts, ...(Array.isArray(m.gpus) ? m.gpus.map((gpu) => gpu?.power) : [])]),
		}
		let ring = history.get(agentId)
		if (!ring) {
			ring = {fine: [], coarse: []}
			history.set(agentId, ring)
		}
		ring.fine.push(pt)
		if (ring.fine.length > 1200) ring.fine.splice(0, ring.fine.length - 1200)
		const lastCoarse = ring.coarse[ring.coarse.length - 1]
		if (!lastCoarse || pt.at - lastCoarse.at >= 60_000) {
			ring.coarse.push(pt)
			if (ring.coarse.length > 1440) ring.coarse.splice(0, ring.coarse.length - 1440)
		}
	}

	const find = (id) => state.agents.find((a) => a.id === id)
	// A guest connector is the same agent, remembered against the virtual machine it was installed on.
	// Anything else stays a physical computer. A bad value must not hide that computer.
	const guestOf = (a) => (typeof a?.guestOf === 'string' && /^[a-f0-9]{8}$/.test(a.guestOf) ? a.guestOf : '')
	// An LXC connector is remembered against the Incus instance name (same rules as containers.mjs NAME).
	const CONTAINER_OF = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
	const containerOf = (a) => (typeof a?.containerOf === 'string' && CONTAINER_OF.test(a.containerOf) ? a.containerOf : '')
	// The computer that hosts that container. Empty on pairings made before the host was recorded.
	const containerHostOf = (a) => {
		const id = typeof a?.containerHost === 'string' ? a.containerHost.trim() : ''
		if (id === 'server' || /^[0-9a-f]{12}$/.test(id)) return id
		return ''
	}
	function reportedMacs(info) {
		const nics = info?.nics
		if (Array.isArray(nics) && nics.length) {
			return nics.map((n) => (typeof n === 'string' ? n : n?.mac)).filter(Boolean)
		}
		return Array.isArray(info?.macs) ? info.macs : []
	}
	function rememberedMacs(a) {
		const fromNics = (a.nics ?? []).map((n) => n.mac).filter(Boolean)
		if (fromNics.length) return fromNics
		return Array.isArray(a.info?.macs) ? a.info.macs : []
	}
	function tickNics(a, reported) {
		const t = now()
		const elapsed = a.nicTick ? Math.max(0, t - a.nicTick) : 0
		a.nicTick = t
		a.nics = updateNics(a.nics, reported, {now: t, session: a.nicSession ?? 0, elapsedOnlineMs: elapsed})
	}

	const view = (a) => {
		const l = live.get(a.id)
		const t = now()
		const connectorUpdate = connectorUpdateFor(a)
		const m = l?.metrics ?? a.metrics ?? null
		const lastSeen = l ? (l.lastActivity ?? t) : (a.lastSeen ?? null)
		const activityAgeMs = l ? Math.max(0, t - (l.lastActivity ?? t)) : null
		const freshness = !l ? 'offline' : activityAgeMs > 120_000 ? 'stale' : 'live'
		const macs = rememberedMacs(a)
		const info = a.info || macs.length ? {...(a.info ?? {}), macs} : null
		return {
			id: a.id,
			name: a.name,
			online: !!l,
			lastSeen,
			asOf: lastSeen,
			freshness,
			enrolledAt: a.enrolledAt,
			guestOf: guestOf(a),
			containerOf: containerOf(a),
			containerHost: containerOf(a) ? containerHostOf(a) : '',
			// What it may do: allowed at pairing (and by the connector itself) and still switched on here.
			allowed: a.allowed,
			on: a.on,
			info,
			macs,
			libvirt: a.info?.libvirt === true,
			metrics: m,
			// helper.py is root-owned. Update connector skips it when sudo cannot replace the file,
			// so a stale root helper must not keep offering an update that cannot finish.
			updateAvailable: Boolean(a.info) && connectorUpdate.files.some((f) => f.name !== 'helper.py' && !f.current),
			helperUpdateAvailable: Boolean(connectorUpdate.files.some((f) => f.name === 'helper.py' && !f.current)),
			connectorUpdate,
		}
	}

	async function caCertificate() {
		const pem = await readFile(join(tlsDir, 'ca.crt'), 'utf8').catch(() => null)
		if (!pem || !pem.includes('BEGIN CERTIFICATE')) throw new RpcError('PRECONDITION_FAILED', 'This server’s secure address (https) isn’t set up yet, and the connector needs it.')
		return pem
	}
	async function caFingerprint() {
		return new X509Certificate(await caCertificate()).fingerprint256.replace(/:/g, '').toLowerCase()
	}

	// ---- owner actions (tRPC) ------------------------------------------------------------------
	function pairingGuest(input) {
		if (input == null || input === '') return ''
		const id = String(input)
		if (!/^[a-f0-9]{8}$/.test(id)) throw new RpcError('BAD_REQUEST', 'That virtual machine isn’t valid')
		return id
	}
	function pairingContainer(input) {
		if (input == null || input === '') return ''
		const name = String(input)
		if (!CONTAINER_OF.test(name)) throw new RpcError('BAD_REQUEST', 'That container isn’t valid')
		return name
	}
	function pairingContainerHost(input) {
		if (input == null || input === '') return ''
		const id = String(input).trim()
		if (id === 'server' || /^[0-9a-f]{12}$/.test(id)) return id
		throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
	}
	async function pair(input = {}) {
		await loaded
		const abilities = Object.fromEntries(ABILITIES.map((k) => [k, input?.[k] === true]))
		const linked = pairingGuest(input?.machineId)
		const linkedContainer = pairingContainer(input?.containerOf)
		const linkedHost = pairingContainerHost(input?.containerHost)
		if (linked && linkedContainer) throw new RpcError('BAD_REQUEST', 'A connector can’t belong to both a virtual machine and a container')
		if (linkedHost && !linkedContainer) throw new RpcError('BAD_REQUEST', 'That container isn’t valid')
		const token = randomBytes(24).toString('base64url')
		for (const [k, p] of pairings) if (p.expires < now()) pairings.delete(k)
		// A network-boot join asks for a longer window: the computer reboots onto the new disk before it enrolls.
		const requested = Number(input?.ttl)
		const ttl = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 30 * 60_000) : (linked || linkedContainer ? GUEST_PAIR_TTL : PAIR_TTL)
		// A name and an icon chosen in Add a computer, for when it joins.
		const joinName = typeof input?.name === 'string' ? input.name.replace(/\s+/g, ' ').trim().slice(0, 60) : ''
		let joinLook = null
		if (input?.look && typeof input.look === 'object') {
			try {
				const look = cleanLook({glyph: input.look.glyph, color: input.look.color, picture: input.look.picture})
				joinLook = Object.keys(look).length ? look : null
			} catch (e) {
				throw new RpcError('BAD_REQUEST', e.message)
			}
		}
		pairings.set(sha(token), {
			abilities,
			expires: now() + ttl,
			...(joinName ? {name: joinName} : {}),
			...(joinLook ? {look: joinLook} : {}),
			...(linked ? {guestOf: linked} : {}),
			...(linkedContainer ? {containerOf: linkedContainer} : {}),
			...(linkedHost ? {containerHost: linkedHost} : {}),
		})
		return {token, ca: await caFingerprint(), expiresAt: now() + ttl, abilities, source: connectorFileSource, port: webPort, addresses: serverAddresses()}
	}
	// Re-authorize an existing computer in place so its name, id, metrics and backups stay intact.
	async function reauthorize(input = {}) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		const abilities = Object.fromEntries(ABILITIES.map((k) => [k, input?.[k] === true]))
		const token = randomBytes(24).toString('base64url')
		for (const [k, p] of pairings) if (p.expires < now()) pairings.delete(k)
		const expires = now() + PAIR_TTL
		pairings.set(sha(token), {abilities, expires, agentId: a.id})
		const ca = await caFingerprint()
		const allow = ABILITIES.filter((k) => abilities[k]).join(',')
		pendingReauth.set(a.id, {token, ca, allow, expires})
		return {token, ca, expiresAt: expires, abilities, source: connectorFileSource, port: webPort, addresses: serverAddresses(), agentId: a.id, name: a.name}
	}
	// ---- add mode ---------------------------------------------------------------------------------
	// The owner turns it on with a password, permissions, a time limit and a count. Until it closes, a
	// computer on this network opens /add, types the password, and gets a one-time install command (a
	// normal pairing code with those permissions). Kept in memory only: a restart turns it off.
	let addMode = null // {session, salt, key, abilities, startedAt, expires, max, joined}
	const addFails = new Map() // client -> [times of wrong passwords]
	const addTries = [] // every claim, for the global limit
	const addOpen = () => (addMode && addMode.expires > now() && addMode.joined < addMode.max ? addMode : null)
	async function addModeStatus() {
		await loaded
		const m = addOpen()
		const serverId = shortServerId(await caFingerprint())
		const where = {addresses: serverAddresses(), port: webPort}
		if (!addMode) return {open: false, serverId, ...where}
		return {
			open: !!m,
			serverId,
			...where,
			startedAt: addMode.startedAt,
			expiresAt: addMode.expires,
			max: addMode.max,
			joined: addMode.joined,
			abilities: addMode.abilities,
			why: m ? null : addMode.joined >= addMode.max ? 'full' : 'expired',
		}
	}
	async function addModeStart(input = {}) {
		await loaded
		const password = typeof input?.password === 'string' ? input.password : ''
		if ([...password.normalize('NFKC')].length < ADD_PASSWORD.min) throw new RpcError('BAD_REQUEST', `The password needs at least ${ADD_PASSWORD.min} characters`)
		if ([...password].length > ADD_PASSWORD.max) throw new RpcError('BAD_REQUEST', 'That password is too long')
		const whole = (v, r) => {
			const n = v == null || v === '' ? r.default : Number(v)
			if (!Number.isInteger(n) || n < r.min || n > r.max) throw new RpcError('BAD_REQUEST', `Choose between ${r.min} and ${r.max}`)
			return n
		}
		const minutes = whole(input?.minutes, ADD_MINUTES)
		const max = whole(input?.max, ADD_MAX)
		const abilities = Object.fromEntries(ABILITIES.map((k) => [k, input?.[k] === true]))
		const salt = randomBytes(16)
		const key = await scryptKey(password, salt)
		forgetPairings((p) => p.addSession != null)
		addMode = {session: randomBytes(8).toString('hex'), salt, key, abilities, startedAt: now(), expires: now() + minutes * 60_000, max, joined: 0}
		addFails.clear()
		return addModeStatus()
	}
	async function addModeStop() {
		await loaded
		addMode = null
		// Install commands handed out but not used yet stop working too.
		forgetPairings((p) => p.addSession != null)
		return addModeStatus()
	}
	// What the add page may know: whether this server is taking computers, and its ID to compare.
	async function addPublicStatus() {
		const s = await addModeStatus()
		return {status: 200, body: {open: s.open, serverId: s.serverId, name: clip(os.hostname(), 64)}}
	}
	// A computer's password for a one-time install command. client is its network address (for the limit).
	async function addClaim(body) {
		await loaded
		if (damaged) return {status: 503, body: {error: 'swarm.json is damaged and was left unchanged.'}}
		const t = now()
		const client = String(body?.client ?? '').slice(0, 64) || 'unknown'
		while (addTries.length && addTries[0] < t - 60_000) addTries.shift()
		const fails = (addFails.get(client) ?? []).filter((x) => x > t - 60_000)
		if (fails.length >= 5 || addTries.length >= 120) return {status: 429, body: {error: 'Too many tries. Wait a minute and try again.'}}
		addTries.push(t)
		const m = addOpen()
		if (!m) return {status: 403, body: {error: 'This server isn’t adding computers right now. On the server, open Machines → Add a computer → Join from the network.'}}
		const password = typeof body?.password === 'string' ? body.password.slice(0, 512) : ''
		const key = await scryptKey(password, m.salt)
		if (!timingSafeEqual(key, m.key)) {
			fails.push(t)
			addFails.set(client, fails)
			if (addFails.size > 5000) addFails.clear()
			return {status: 401, body: {error: 'That password isn’t right.'}}
		}
		// Codes handed out and not used yet: enough for a room full of computers at once, no more.
		for (const [k, p] of pairings) if (p.expires < t) pairings.delete(k)
		const waiting = [...pairings.values()].filter((p) => p.addSession === m.session).length
		if (waiting >= Math.min(50, m.max - m.joined + 10)) return {status: 429, body: {error: 'Lots of computers are joining at once. Wait a minute and try again.'}}
		const token = randomBytes(24).toString('base64url')
		pairings.set(sha(token), {abilities: {...m.abilities}, expires: t + PAIR_TTL, addSession: m.session})
		return {status: 200, body: {token, ca: await caFingerprint(), expiresAt: t + PAIR_TTL, abilities: m.abilities, source: connectorFileSource, port: webPort, addresses: serverAddresses()}}
	}
	function connectorBehind(a) {
		const agentHave = a.info?.agentSha || ''
		const agentWant = bundledShas.agentSha || ''
		const lxcHave = a.info?.lxcHelperSha || ''
		const lxcWant = bundledShas.lxcSha || ''
		return Boolean((agentHave && agentWant && agentHave !== agentWant) || (lxcHave && lxcWant && lxcHave !== lxcWant))
	}
	// One update, then wait for the new hello. A missing checksum is not "stale": tests and a
	// connector that has not reported yet keep working. Manage has to be on to replace the files.
	async function prepareAgent(id) {
		await loaded
		await refreshBundledShas()
		const a = find(String(id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!connectorBehind(a)) return {ok: true, updated: false}
		if (!may(a, 'manage')) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${a.name}, then try again.`)
		if (!live.has(a.id)) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		const before = live.get(a.id)?.helloGen ?? 0
		try {
			await updateConnector({id: a.id})
		} catch {
			throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${a.name}, then try again.`)
		}
		const want = bundledShas.agentSha
		const until = Date.now() + 45_000
		while (Date.now() < until) {
			const liveA = find(a.id)
			const l2 = live.get(a.id)
			const shaOk = !want || liveA?.info?.agentSha === want
			if (l2 && (l2.helloGen ?? 0) > before && l2.ws.readyState === l2.ws.OPEN && shaOk) return {ok: true, updated: true}
			await new Promise((r) => setTimeout(r, 50))
		}
		throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${a.name}, then try again.`)
	}
	async function updateConnector(input = {}) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!may(a, 'manage')) throw new RpcError('FORBIDDEN', `Managing ${a.name} isn’t switched on`)
		if (!live.has(a.id)) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		const payload = await updatePayload(a)
		await call(a.id, 'update-self', payload, 60_000)
		return {ok: true, sha256: payload.sha256}
	}
	async function updateAllConnectors() {
		await loaded
		await refreshBundledShas()
		const updated = []
		const skipped = []
		const failed = []
		for (const a of state.agents) {
			const v = view(a)
			if (!v.online || !may(a, 'manage') || !v.updateAvailable) {
				skipped.push(a.id)
				continue
			}
			try {
				await updateConnector({id: a.id})
				updated.push(a.id)
			} catch (e) {
				failed.push({id: a.id, name: a.name, error: String(e?.message ?? 'Update failed')})
			}
		}
		return {updated, skipped, failed}
	}
	// Fleet gauges sample only while this server is reading them. A list (the swarm
	// screen, or the assistant) asks each computer to sample; the connector stops
	// on its own about 15s after the last ask.
	let watchedAt = 0
	// A guest connector follows the virtual machine. A container connector follows the container.
	function paceTarget(agent) {
		if (!agent) return ''
		const guest = guestOf(agent)
		if (guest) return guest
		const box = containerOf(agent)
		if (box) {
			const id = containerPaceId(box, containerHostOf(agent) || 'server')
			if (id) return id
		}
		return agent.id
	}
	function paceBody(agent) {
		if (!pace) return null
		const target = paceTarget(agent)
		if (!target || typeof pace.connectorFields !== 'function') return null
		return pace.connectorFields(target)
	}
	function sendPace(l, agent) {
		const fields = paceBody(agent)
		if (!fields || l.ws.readyState !== l.ws.OPEN) return
		try {
			l.ws.send(JSON.stringify({op: 'pace', ...fields}))
		} catch {}
	}
	function pushPace() {
		if (!pace) return
		for (const [id, l] of live) sendPace(l, find(id))
	}
	function watchLive() {
		const t = Date.now()
		if (!pace) {
			if (t - watchedAt < 2_000) return
			watchedAt = t
			for (const l of live.values()) {
				if (l.ws.readyState !== l.ws.OPEN) continue
				try {
					l.ws.send(JSON.stringify({op: 'watch'}))
				} catch {}
			}
			return
		}
		for (const [id, l] of live) {
			if (l.ws.readyState !== l.ws.OPEN) continue
			const agent = find(id)
			const fields = paceBody(agent)
			const gap = fields ? pace.watchMs(paceTarget(agent)) : 2_000
			if (t - (l.pacedWatchAt ?? 0) < gap) continue
			l.pacedWatchAt = t
			try {
				l.ws.send(JSON.stringify(fields ? {op: 'watch', ...fields} : {op: 'watch'}))
			} catch {}
		}
	}
	async function getHistory(input = {}) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		const range = input?.range === '24h' ? '24h' : '1h'
		const ring = history.get(a.id)
		const cutoff = now() - (range === '24h' ? 24 * 3600_000 : 3600_000)
		const src = range === '24h' && (ring?.coarse?.length ?? 0) >= 2 ? ring.coarse : (ring?.fine ?? [])
		return {id: a.id, range, points: src.filter((p) => p.at >= cutoff)}
	}
	// The stored fullness is this computer's current reading. A percent in the request is not stored:
	// a higher number would keep the alert quiet while the disk fills up to it.
	async function setExpectedFull(input = {}) {
		await loaded
		if (!fullDisks) throw new RpcError('PRECONDITION_FAILED', 'Disks that are meant to be full are not available.')
		const percent = input?.percent
		if (percent !== null && percent !== undefined && (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 0 || percent > 100)) {
			throw new RpcError('BAD_REQUEST', 'Give how full the disk is as a whole percent from 0 to 100, or empty to clear it.')
		}
		const machineId = typeof input?.machineId === 'string' ? input.machineId.trim() : ''
		const mount = typeof input?.mount === 'string' ? input.mount.trim() : ''
		if (!fullDiskKey(machineId, mount)) throw new RpcError('BAD_REQUEST', 'Name the computer and the disk.')
		if (percent === null) return fullDisks.set({machineId, mount, percent: null})
		const a = find(machineId)
		if (!a || guestOf(a) || containerOf(a)) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!live.get(a.id)) throw new RpcError('PRECONDITION_FAILED', 'That computer is offline, so its disk cannot be accepted yet.')
		const disks = live.get(a.id)?.metrics?.disks ?? a.metrics?.disks ?? []
		const disk = disks.find((d) => d && d.mount === mount)
		const livePercent = diskReadingPercent(disk)
		if (livePercent == null) throw new RpcError('PRECONDITION_FAILED', 'That disk has no reading yet.')
		return fullDisks.set({machineId: a.id, mount, percent: livePercent})
	}
	async function getAlerts() {
		await loaded
		await refreshBundledShas()
		const t = now()
		const out = []
		// A disk the owner has said is meant to be full stays quiet until it gets fuller than it
		// was when they said so. Drop an acceptance only when this sample shows that mount under
		// the alert line, or the computer is gone. A sample that omits the disk leaves it alone.
		// A damaged or unreadable file is not an empty list: reading it as empty and then pruning
		// would replace the owner's file. Alerts continue with nothing accepted, and the file stays.
		let acceptedFull = {}
		if (fullDisks) {
			try {
				acceptedFull = await fullDisks.list()
			} catch {
				acceptedFull = {}
			}
		}
		const dropAccepted = {}
		const joined = new Set()
		for (const a of state.agents) {
			if (!guestOf(a) && !containerOf(a)) joined.add(a.id)
		}
		for (const [key, row] of Object.entries(acceptedFull)) {
			if (!joined.has(key.split('\u0000')[0])) dropAccepted[key] = row?.at
		}
		for (const a of state.agents) {
			// A guest or container connector belongs to that machine. Its card carries the status.
			if (guestOf(a) || containerOf(a)) continue
			const v = view(a)
			if (!v.online) {
				if (a.lastSeen && t - a.lastSeen > 120_000) {
					const mins = Math.max(2, Math.round((t - a.lastSeen) / 60_000))
					out.push({id: `${a.id}:offline`, agentId: a.id, name: a.name, kind: 'offline', severity: 'warning', message: `${a.name} has been offline for ${mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`}`})
				}
				continue
			}
			const m = v.metrics
			if (m) {
				for (const d of m.disks ?? []) {
					if (d.total > 0 && d.used != null) {
						const p = Math.round((100 * d.used) / d.total)
						const key = fullDiskKey(a.id, d.mount)
						if (p >= DISK_ALERT_PERCENT) {
							if (!expectedFull(acceptedFull[key], p)) {
								out.push({id: `${a.id}:disk:${d.mount}`, agentId: a.id, name: a.name, kind: 'disk', severity: p >= DISK_ALERT_CRITICAL_PERCENT ? 'critical' : 'warning', message: `${a.name} disk ${d.mount} is ${p}% full`})
							}
						} else if (acceptedFull[key]) {
							dropAccepted[key] = acceptedFull[key].at
						}
					}
				}
				if (typeof m.temp === 'number' && m.temp >= 85) {
					out.push({id: `${a.id}:temp`, agentId: a.id, name: a.name, kind: 'temp', severity: m.temp >= 95 ? 'critical' : 'warning', message: `${a.name} is running hot (${Math.round(m.temp)}°C)`})
				}
				if (typeof m.updates === 'number' && m.updates > 0) {
					out.push({id: `${a.id}:updates`, agentId: a.id, name: a.name, kind: 'updates', severity: 'info', message: `${a.name} has ${m.updates} update${m.updates === 1 ? '' : 's'} waiting`})
				}
			}
			if (v.updateAvailable) {
				out.push({id: `${a.id}:connector`, agentId: a.id, name: a.name, kind: 'connector-update', severity: 'info', message: `Connector update available for ${a.name}`})
			}
			const posture = a.info?.posture
			if (posture?.rebootRequired) {
				out.push({id: `${a.id}:reboot`, agentId: a.id, name: a.name, kind: 'reboot-required', severity: 'warning', message: `${a.name} needs a restart${posture.rebootReason ? ` (${posture.rebootReason})` : ''}`})
			}
			if (typeof posture?.securityUpdates === 'number' && posture.securityUpdates > 0) {
				out.push({id: `${a.id}:security-updates`, agentId: a.id, name: a.name, kind: 'security-updates', severity: 'warning', message: `${a.name} has ${posture.securityUpdates} security update${posture.securityUpdates === 1 ? '' : 's'} waiting`})
			}
			if (typeof posture?.failedUnits === 'number' && posture.failedUnits > 0) {
				out.push({id: `${a.id}:failed-units`, agentId: a.id, name: a.name, kind: 'failed-units', severity: 'warning', message: `${a.name} has ${posture.failedUnits} failed system service${posture.failedUnits === 1 ? '' : 's'}`})
			}
		}
		if (fullDisks && Object.keys(dropAccepted).length) {
			await fullDisks.drop(dropAccepted).catch(() => {})
		}
		return out
	}
	async function wake(input = {}) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!may(a, 'manage')) throw new RpcError('FORBIDDEN', `Managing ${a.name} isn’t switched on`)
		const macs = rememberedMacs(a)
		const mac = String(input?.mac || macs[0] || '').trim().toLowerCase()
		try {
			const out = await fanoutWake({
				macs,
				selfId: a.id,
				onlineIds: [...live.keys()],
				sendLocal: async (list) => {
					for (const one of list) await sendWol(one)
				},
				sendRemote: (id, list) => call(id, 'wol', {macs: list}, 4_000),
			})
			return {ok: true, mac, ...out}
		} catch (e) {
			if (/remembered/i.test(e?.message ?? '')) throw new RpcError('PRECONDITION_FAILED', 'No network address remembered yet. It has to be online once so its network card can be learned.')
			if (e instanceof RpcError) throw e
			throw new RpcError('BAD_GATEWAY', 'Couldn’t send a wake packet from this server or any computer that’s on')
		}
	}
	async function list() {
		await loaded
		await refreshBundledShas()
		watchLive()
		return state.agents.map(view)
	}
	async function hostContainers(hostId) {
		if (typeof containers?.previewHostGuests !== 'function') return null
		try {
			const rows = await containers.previewHostGuests(hostId)
			if (!Array.isArray(rows)) return null
			return rows.map((row) => ({name: row.name, protected: row.protected === true}))
		} catch {
			return null
		}
	}
	async function removePreview(input) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a || guestOf(a) || containerOf(a)) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		let vms = []
		if (machines?.procedures?.['machines.list']) {
			const rows = await machines.procedures['machines.list'].run()
			vms = (Array.isArray(rows) ? rows : []).filter((row) => row.hostId === a.id).map((row) => ({id: row.id, name: row.name, protected: row.protected === true}))
		}
		const online = live.has(a.id)
		if (!online) return {vms, containers: null, containersKnown: false}
		const listed = await hostContainers(a.id)
		if (!listed) return {vms, containers: null, containersKnown: false}
		return {vms, containers: listed, containersKnown: true}
	}
	async function rememberDestroyed(host, vms, droppedContainers, before, {includeHost = false} = {}) {
		const note = await readDestroyed(dataDir)
		if (!note) throw new RpcError('PRECONDITION_FAILED', DESTROYED_DAMAGED)
		if (includeHost && !note.hosts.some((row) => row.id === host.id)) note.hosts.push({id: host.id, name: host.name, removedAt: now()})
		for (const vm of vms) {
			if (!note.vms.some((row) => row.id === vm.id && row.hostId === vm.hostId)) note.vms.push({id: vm.id, hostId: vm.hostId})
		}
		for (const row of droppedContainers) {
			if (!note.containers.some((item) => item.name === row.name && item.hostId === row.hostId)) note.containers.push({name: row.name, hostId: row.hostId})
		}
		const gone = new Set(includeHost ? [host.id] : [])
		for (const agent of before) {
			if (guestOf(agent) && vms.some((vm) => vm.id === guestOf(agent))) gone.add(agent.id)
			if (containerOf(agent) && droppedContainers.some((row) => row.name === containerOf(agent) && (containerHostOf(agent) || 'server') === row.hostId)) gone.add(agent.id)
		}
		for (const id of gone) if (!note.agents.includes(id)) note.agents.push(id)
		try {
			await writeDestroyed(dataDir, note)
		} catch (error) {
			if (error?.message === DESTROYED_DAMAGED) throw new RpcError('PRECONDITION_FAILED', DESTROYED_DAMAGED)
			throw error
		}
	}
	async function unnameStillPresent(host, vms, droppedContainers, before) {
		const note = await readDestroyed(dataDir)
		if (!note) throw new RpcError('PRECONDITION_FAILED', DESTROYED_DAMAGED)
		note.vms = note.vms.filter((row) => !vms.some((vm) => vm.id === row.id && vm.hostId === row.hostId))
		note.containers = note.containers.filter((row) => !droppedContainers.some((item) => item.name === row.name && item.hostId === row.hostId))
		const keepAgents = new Set()
		for (const agent of before) {
			if (guestOf(agent) && vms.some((vm) => vm.id === guestOf(agent))) keepAgents.add(agent.id)
			if (containerOf(agent) && droppedContainers.some((row) => row.name === containerOf(agent) && (containerHostOf(agent) || 'server') === row.hostId)) keepAgents.add(agent.id)
		}
		note.agents = note.agents.filter((id) => !keepAgents.has(id))
		try {
			await writeDestroyed(dataDir, note)
		} catch (error) {
			if (error?.message === DESTROYED_DAMAGED) throw new RpcError('PRECONDITION_FAILED', DESTROYED_DAMAGED)
			throw error
		}
	}
	async function removeHostGuests(a, includeProtected) {
		if (typeof machines?.forgetHostGuests !== 'function' || typeof containers?.forgetHostGuests !== 'function') {
			throw new RpcError('PRECONDITION_FAILED', 'This server can’t remove that computer’s virtual machines and containers right now.')
		}
		if (!(await readDestroyed(dataDir))) throw new RpcError('PRECONDITION_FAILED', DESTROYED_DAMAGED)
		const before = state.agents.slice()
		const preview = await removePreview({id: a.id})
		const plannedVms = []
		const plannedContainers = []
		const droppedVms = new Set()
		const droppedContainers = new Set()
		// Write the planned names first so a later write failure cannot leave a dropped guest unnamed.
		// If a drop then fails, names of guests still present are removed so those guests can stay joined.
		try {
			await machines.forgetHostGuests({
				hostId: a.id,
				includeProtected,
				onPlanned: async (vms) => {
					plannedVms.push(...vms)
					await rememberDestroyed(a, vms, [], before)
				},
				onDropped: async (vm) => {
					droppedVms.add(vm.id)
					await rememberDestroyed(a, [vm], [], before)
				},
			})
			await containers.forgetHostGuests({
				hostId: a.id,
				includeProtected,
				forceUnknown: preview.containersKnown !== true,
				onPlanned: async (rows) => {
					plannedContainers.push(...rows)
					await rememberDestroyed(a, [], rows, before)
				},
				onDropped: async (row) => {
					droppedContainers.add(`${row.hostId}\0${row.name}`)
					await rememberDestroyed(a, [], [row], before)
				},
			})
		} catch (error) {
			const stillVms = plannedVms.filter((vm) => !droppedVms.has(vm.id))
			const stillContainers = plannedContainers.filter((row) => !droppedContainers.has(`${row.hostId}\0${row.name}`))
			if (stillVms.length || stillContainers.length) {
				try {
					await unnameStillPresent(a, stillVms, stillContainers, before)
				} catch (unnameError) {
					// A still-present guest left on the note cannot join. Report that write failure.
					const surfaced = unnameError instanceof RpcError
						? unnameError
						: new RpcError('PRECONDITION_FAILED', String(unnameError?.message ?? unnameError))
					if (surfaced.cause == null) surfaced.cause = error
					throw surfaced
				}
			}
			throw error
		}
		await rememberDestroyed(a, [], [], before, {includeHost: true})
	}
	async function remove(input) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!guestOf(a) && !containerOf(a) && input?.removeGuests === true) await removeHostGuests(a, input?.includeProtected === true)
		state.agents = state.agents.filter((x) => x !== a)
		await save()
		history.delete(a.id)
		if (pace && !guestOf(a) && !containerOf(a)) void Promise.resolve(pace.forget(a.id)).catch(() => {})
		await forgetRemote(a.id).catch(() => {})
		await files?.forgetComputer?.(a.id)?.catch(() => {})
		const l = live.get(a.id)
		// Tell it to forget this server and stop; then cut it off either way. Terminals, desktops and
		// transfers that are open end at once, with the real reason, not after the delay as "went offline".
		if (l) {
			const reason = 'This computer was removed from the swarm'
			for (const ch of [...l.channels.keys()]) closeLiveChannel(l, ch, reason)
			for (const c of l.calls.values()) (clearTimeout(c.timer), c.reject(new RpcError('BAD_GATEWAY', reason)))
			l.calls.clear()
			try {
				l.ws.send(JSON.stringify({op: 'removed'}))
			} catch {}
			setTimeout(() => l.ws.terminate(), 500).unref?.()
		}
		return true
	}
	async function rename(input) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		const name = clip(input?.name, 48).trim()
		if (!name) throw new RpcError('BAD_REQUEST', 'Give it a name')
		// Joining already picks a free suffix. A person renaming is told the name is taken.
		if (name !== a.name && state.agents.some((other) => other.name === name)) throw new RpcError('CONFLICT', 'That name’s already taken')
		a.name = name
		await save()
		return true
	}
	// Switch abilities on or off here. Never more than it was allowed when it joined.
	async function setAbilities(input) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		// Check the whole request before changing anything, so a later refusal cannot leave
		// earlier abilities off in memory while the file and the open session still say on.
		const next = {...a.on}
		for (const k of ABILITIES) {
			if (input?.[k] === undefined) continue
			if (input[k] === true && !a.allowed[k]) throw new RpcError('FORBIDDEN', `${a.name} wasn’t allowed ${k} when it joined. Pair it again with ${k} switched on to allow it.`)
			next[k] = input[k] === true && a.allowed[k]
		}
		a.on = next
		await save()
		// A switch only saved before, so a terminal or desktop already open kept forwarding.
		const l = live.get(a.id)
		if (l) {
			for (const [ch, channel] of [...l.channels]) {
				const ability = channelAbility(channel)
				if (ability && !may(a, ability)) closeLiveChannel(l, ch, switchedOff(a.name, ability))
			}
			if (!may(a, 'terminal') && l.ws.readyState === l.ws.OPEN) {
				try {
					l.ws.send(JSON.stringify({op: 'kill', session: '*'}))
				} catch {}
			}
		}
		return true
	}
	const may = (a, ability) => a.allowed[ability] && a.on[ability]

	async function requireAgent(input, needStorage) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!live.has(a.id)) throw new RpcError('PRECONDITION_FAILED', 'That computer is offline right now')
		if (needStorage && !may(a, 'storage')) throw new RpcError('FORBIDDEN', `Pair ${a.name} again with Storage switched on`)
		return a
	}
	async function requireAbility(input, ability, label) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!live.has(a.id)) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		if (!may(a, ability)) throw new RpcError('FORBIDDEN', `${label} isn’t switched on for ${a.name}`)
		return a
	}
	async function readRemoteFile(id, remotePath) {
		const a = await requireAbility({id}, 'files', 'File access')
		const res = await call(a.id, 'files-read', {path: String(remotePath ?? '')}, 60_000)
		const buf = Buffer.from(String(res?.data ?? ''), 'base64')
		if (buf.length > REMOTE_FILE_MAX) throw new RpcError('BAD_REQUEST', 'File is larger than 20 MB')
		return {name: clip(res?.name || basename(String(remotePath ?? 'file')), 200) || 'file', path: String(res?.path ?? remotePath), data: buf}
	}
	async function writeRemoteFile(id, remotePath, buf) {
		const a = await requireAbility({id}, 'files', 'File access')
		if (!Buffer.isBuffer(buf) || buf.length > REMOTE_FILE_MAX) throw new RpcError('BAD_REQUEST', 'Files larger than 20 MB can’t be transferred through the swarm')
		return call(a.id, 'files-write', {path: String(remotePath ?? ''), data: buf.toString('base64')}, 60_000)
	}

	function call(id, name, args = {}, timeout = 10 * 60_000, onProgress) {
		const l = live.get(id)
		if (!l) return Promise.reject(new RpcError('PRECONDITION_FAILED', 'That computer is offline right now'))
		const n = ++l.nextCall
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => (l.calls.delete(n), reject(new RpcError('BAD_GATEWAY', 'That computer didn’t answer in time'))), timeout)
			l.calls.set(n, {resolve, reject, timer, onProgress: typeof onProgress === 'function' ? onProgress : null})
			l.ws.send(JSON.stringify({op: 'call', id: n, name, args}))
		})
	}
	// Manage: a short list of things the connector knows how to do itself (it has no "run this").
	async function action(input) {
		await loaded
		const a = find(String(input?.id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (!may(a, 'manage')) throw new RpcError('FORBIDDEN', `Managing ${a.name} isn’t switched on`)
		const name = String(input?.name ?? '')
		if (name === 'plugin-install') {
			// Same rule as the App Store: a plugin listed in the Omarchy registry, from its official repository,
			// at the newest commit there (the connector installs exactly that commit and validates it).
			const p = await plugins?.find(String(input?.pluginId ?? ''))
			if (!p) throw new RpcError('NOT_FOUND', 'That plugin isn’t in the Omarchy plugin registry')
			const commit = await plugins.headCommit(p).catch((e) => {
				throw new RpcError('BAD_GATEWAY', e.message)
			})
			return call(a.id, 'plugin-install', {id: p.id, repo: p.repo, commit})
		}
		if (name === 'plugin-remove') return call(a.id, 'plugin-remove', {id: clip(input?.pluginId, 80)})
		if (name === 'theme-set') return call(a.id, 'theme-set', {name: clip(input?.theme, 80)})
		if (name === 'reboot') return call(a.id, 'reboot', {}, 30_000)
		if (name === 'shutdown') return call(a.id, 'shutdown', {}, 30_000)
		if (name === 'suspend') return call(a.id, 'suspend', {}, 30_000)
		throw new RpcError('BAD_REQUEST', 'Unknown action')
	}

	// ---- connector side (HTTP enroll + WebSocket) ----------------------------------------------
	const enrollTries = []
	async function enroll(body) {
		await loaded
		// An error string, the shape the installer already prints, instead of a thrown object.
		// The pairing code is not used, and this does not count toward the rate limit.
		if (damaged) return {status: 503, body: {error: 'swarm.json is damaged and was left unchanged.'}}
		const destroyed = await readDestroyed(dataDir)
		if (!destroyed) return {status: 503, body: {error: DESTROYED_DAMAGED}}
		// A handful of tries a minute is plenty for people; it stops guessing.
		const t = now()
		while (enrollTries.length && enrollTries[0] < t - 60_000) enrollTries.shift()
		if (enrollTries.length >= 20) return {status: 429, body: {error: 'Too many tries. Wait a minute.'}}
		enrollTries.push(t)
		const p = pairings.get(sha(body?.token ?? ''))
		pairings.delete(sha(body?.token ?? ''))
		if (!p || p.expires < t) return {status: 401, body: {error: 'That pairing code isn’t valid any more. Make a new one in Machines → Local swarm → Add a computer.'}}
		if (p.guestOf && destroyed.vms.some((row) => row.id === p.guestOf)) return {status: 401, body: {error: 'That virtual machine was removed with its computer.'}}
		if (p.containerOf) {
			const host = p.containerHost || 'server'
			if (destroyed.containers.some((row) => row.name === p.containerOf && row.hostId === host)) return {status: 401, body: {error: 'That container was removed with its computer.'}}
		}
		const info = cleanInfo(body?.info)
		// The connector's own limits (what its installer was told) and the pairing's, together.
		const local = body?.abilities ?? {}
		const allowed = Object.fromEntries(ABILITIES.map((k) => [k, p.abilities[k] === true && local[k] === true]))
		if (p.agentId) {
			const existing = find(p.agentId)
			if (!existing) return {status: 404, body: {error: 'That computer is no longer in your swarm.'}}
			const key = randomBytes(32).toString('base64url')
			existing.keyHash = sha(key)
			existing.allowed = allowed
			existing.on = {...allowed}
			existing.info = info
			tickNics(existing, reportedMacs(body?.info ?? info))
			await save()
			const old = live.get(existing.id)
			if (old) {
				old.progress = null
				for (const ch of [...old.channels.values()]) {
					// A file transfer has no browser socket, only a way to end it.
					if (isServerChannel(ch)) ch.end(new RpcError('BAD_GATEWAY', 'Permissions updated'))
					else closeSocket(ch.ws, 1000, 'Permissions updated')
				}
				for (const c of old.calls.values()) (clearTimeout(c.timer), c.reject(new RpcError('BAD_GATEWAY', 'Permissions updated')))
				old.channels.clear()
				old.calls.clear()
				live.delete(existing.id)
				old.ws.terminate()
			}
			return {status: 200, body: {id: existing.id, key, name: existing.name, abilities: allowed, reauthorized: true}}
		}
		const id = randomBytes(6).toString('hex')
		const key = randomBytes(32).toString('base64url')
		const wanted = p.name || info.hostname || 'computer'
		let name = wanted
		for (let n = 2; state.agents.some((a) => a.name === name); n++) name = `${wanted} ${n}`
		const agent = {id, name, keyHash: sha(key), allowed, on: {...allowed}, enrolledAt: t, lastSeen: null, info}
		tickNics(agent, reportedMacs(body?.info ?? info))
		if (p.guestOf) agent.guestOf = p.guestOf
		if (p.containerOf) agent.containerOf = p.containerOf
		if (p.containerHost) agent.containerHost = p.containerHost
		state.agents.push(agent)
		await save()
		if (p.look) onJoined?.(id, p.look)
		if (p.addSession && addMode?.session === p.addSession) addMode.joined++
		// A code from add mode was handed out after a password check; joining with it isn't guessing,
		// so a room of computers joining at once isn't held to the per-minute limit.
		if (p.addSession) enrollTries.pop()
		return {status: 200, body: {id, key, name, abilities: allowed}}
	}

	function authAgent(req) {
		const m = /^Bearer ([0-9a-f]{12}):([A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization ?? ''))
		if (!m) return null
		const a = find(m[1])
		return a && sameHash(a.keyHash, sha(m[2])) ? a : null
	}

	async function upgradeAgent(req, socket, head) {
		await loaded
		// 401 is the connector's signal that this computer was removed, and it then deletes its key.
		// A file that cannot be read is not that: answer 503 so the computer keeps its key and retries.
		if (damaged) {
			socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
			return socket.destroy()
		}
		const destroyed = await readDestroyed(dataDir)
		if (!destroyed) {
			socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
			return socket.destroy()
		}
		const a = authAgent(req)
		if (!a || destroyed.agents.includes(a.id)) {
			socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
			return socket.destroy()
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			// One connection per computer: a new one replaces the old. Its viewers and waiting calls
			// end now (its own close handler sees it's no longer the live one and skips this).
			const old = live.get(a.id)
			if (old) {
				old.progress = null
				for (const ch of [...old.channels.values()]) {
					if (isServerChannel(ch)) ch.end(new RpcError('BAD_GATEWAY', 'The computer reconnected'))
					else closeSocket(ch.ws, 1000, 'The computer reconnected')
				}
				for (const c of old.calls.values()) (clearTimeout(c.timer), c.reject(new RpcError('BAD_GATEWAY', 'The computer reconnected')))
				old.channels.clear()
				old.calls.clear()
				// Said to the old connection, so a connector log shows why it was let go (two copies
				// of the connector on one computer push each other off like this).
				endReplaced(old.ws)
			}
			a.nicSession = (a.nicSession ?? 0) + 1
			a.nicTick = now()
			const l = {ws, metrics: a.metrics ?? null, lastActivity: now(), channels: new Map(), nextCh: 0, calls: new Map(), nextCall: 0, reportedNics: null, helloGen: 0}
			live.set(a.id, l)
			sendPace(l, a)
			let ponged = true
			ws.on('pong', () => {
				ponged = true
				l.lastActivity = now()
				if (l.pingAt) l.rttMs = Math.max(1, now() - l.pingAt)
			})
			l.pingAt = now()
			ponged = false
			ws.ping()
			const alive = setInterval(() => {
				if (ws.readyState !== ws.OPEN) return
				if (!ponged) {
					console.error(`[omarchyd] connector ${a.name}: no answer to the last ping; ending its connection`)
					return ws.terminate()
				}
				ponged = false
				l.pingAt = now()
				ws.ping()
			}, pingInterval)
			alive.unref?.()
			ws.on('message', async (data, isBinary) => {
				l.lastActivity = now()
				try {
					if (isBinary) {
						const buf = Buffer.from(data)
						if (buf.length < 4) return
						const id = buf.readUInt32BE(0)
						const ch = l.channels.get(id)
						// A file channel has no browser socket. Touching ch.ws here would throw.
						if (isServerChannel(ch)) {
							ch.onBinary(buf.subarray(4))
							return
						}
						if (ch && ch.ws.readyState === ch.ws.OPEN) {
							if (ch.ws.bufferedAmount > VIEWER_BUFFER_LIMIT) closeLiveChannel(l, id, 'The viewer fell behind')
							else ch.ws.send(buf.subarray(4), {binary: true})
						}
						return
					}
					let msg
					try {
						msg = JSON.parse(String(data))
					} catch {
						return
					}
					if (msg.op === 'hello') {
						l.helloGen = (l.helloGen ?? 0) + 1
						a.info = cleanInfo(msg.info)
						l.reportedNics = reportedMacs(msg.info)
						if (!l.reportedNics.length) l.reportedNics = a.info?.macs ?? []
						tickNics(a, l.reportedNics)
						// The connector's own limits win if they're narrower than what was stored.
						for (const k of ABILITIES) if (msg.abilities?.[k] !== true) a.allowed[k] = a.on[k] = false
						a.lastSeen = now()
						// A full disk must not reject this listener: that rejection is unhandled and exits the process.
						try {
							await save()
						} catch {
							console.error('[omarchyd] couldn’t save swarm.json')
						}
						// Not awaited: a vm-start result is a later message on this socket.
						if (typeof onOnline === 'function') onOnline(a.id)
					} else if (msg.op === 'metrics') {
						l.metrics = cleanMetrics(msg.metrics)
						a.metrics = l.metrics
						if (l.reportedNics) tickNics(a, l.reportedNics)
						recordHistory(a.id, l.metrics)
					} else if (msg.op === 'file' || msg.op === 'ack' || msg.op === 'ready') {
						const ch = l.channels.get(Number(msg.ch))
						if (isServerChannel(ch)) ch.onControl(msg)
					} else if (msg.op === 'attached') {
						const ch = l.channels.get(Number(msg.ch))
						if (ch && ch.kind === 'pty' && ch.ws.readyState === ch.ws.OPEN) {
							ch.ws.send(JSON.stringify({type: 'session', resumed: !!msg.resumed, cols: num(msg.cols), rows: num(msg.rows)}))
						}
					} else if (msg.op === 'closed') {
						const ch = l.channels.get(Number(msg.ch))
						if (!ch) return
						if (isServerChannel(ch)) {
							ch.onControl(msg)
							return
						}
						l.channels.delete(Number(msg.ch))
						// A connector from before container consoles answers kind lxc as if it were an unknown ability.
						const reason = ch.kind === 'lxc' && /allow the that/i.test(String(msg.reason ?? '')) ? `Update the connector on ${a.name}, then open the console again.` : msg.reason
						closeSocket(ch.ws, msg.code === 1011 ? 1011 : 1000, reason)
					} else if (msg.op === 'progress') {
						// A long call (a backup) saying how far it's got. A report for a call that
						// already finished must not become the next call's progress.
						const callId = Number(msg.id)
						const pending = l.calls.get(callId)
						if (!pending) return
						const report = {call: callId, percent: Math.max(0, Math.min(1, num(msg.percent) ?? 0)), step: clip(msg.step, 80), at: now()}
						l.progress = report
						pending.onProgress?.(report)
					} else if (msg.op === 'result') {
						const callId = Number(msg.id)
						const c = l.calls.get(callId)
						if (!c) return
						l.calls.delete(callId)
						clearTimeout(c.timer)
						if (l.progress?.call === callId) l.progress = null
						if (msg.ok) c.resolve(msg.data ?? true)
						else c.reject(new RpcError('BAD_GATEWAY', clip(msg.error, 400) || 'That didn’t work'))
					}
				} catch {
					console.error('[omarchyd] couldn’t handle a connector message')
				}
			})
			const gone = async () => {
				clearInterval(alive)
				if (live.get(a.id)?.ws !== ws) return
				l.progress = null
				live.delete(a.id)
				for (const ch of [...l.channels.values()]) {
					if (isServerChannel(ch)) ch.end(new RpcError('BAD_GATEWAY', 'The computer went offline'))
					else closeSocket(ch.ws, 1000, 'The computer went offline')
				}
				for (const c of l.calls.values()) (clearTimeout(c.timer), c.reject(new RpcError('BAD_GATEWAY', 'The computer went offline')))
				a.lastSeen = now()
				await save().catch(() => {})
			}
			ws.on('close', (code, reason) => {
				// Why a computer went offline, in omarchyd's log: replaced by another connection from it,
				// no answer to pings, or the connector closing.
				if (live.get(a.id)?.ws === ws) console.error(`[omarchyd] connector ${a.name} disconnected (${code}${reason?.length ? ` ${String(reason).slice(0, 120)}` : ''})`)
				else if (code === 4000) console.error(`[omarchyd] connector ${a.name}: an older connection was replaced by a newer one from the same computer`)
				gone()
			})
			ws.on('error', (e) => {
				console.error(`[omarchyd] connector ${a.name}: ${String(e?.message ?? e).slice(0, 160)}`)
				gone()
			})
		})
	}

	// A browser's terminal or desktop viewer, joined to a channel on the computer's connector.
	function openChannel(agentId, kind, browserWs, opts = {}) {
		const a = find(agentId)
		const l = live.get(agentId)
		// Container setup is its own terminal: the connector runs machines-add-lxc, and keystrokes
		// reach that script only. It follows System containers, including when Terminal is off.
		if (kind === 'setup') {
			const why = !a ? 'Unknown computer' : !l ? 'That computer is offline' : !may(a, 'containers') ? switchedOff(a.name, 'containers') : ''
			if (why) return closeSocket(browserWs, 1011, why)
			const ch = ++l.nextCh
			l.channels.set(ch, {ws: browserWs, kind: 'setup'})
			l.ws.send(JSON.stringify({op: 'open', ch, kind: 'setup'}))
			const head = Buffer.alloc(4)
			head.writeUInt32BE(ch)
			browserWs.on('message', (d, isBinary) => {
				if (l.ws.readyState !== l.ws.OPEN || isBinary) return
				const text = Buffer.from(d)
				if (!text.length || text.length > 1024) return
				l.ws.send(Buffer.concat([head, text]), {binary: true})
			})
			const end = () => {
				if (!l.channels.delete(ch)) return
				if (l.ws.readyState === l.ws.OPEN) l.ws.send(JSON.stringify({op: 'close', ch}))
			}
			browserWs.on('close', end)
			browserWs.on('error', end)
			return
		}
		// A named task: the connector runs one fixed script. Keystrokes reach that script only,
		// and only while sudo is asking. The browser does not choose the command.
		if (kind === 'task') {
			const task = String(opts.task ?? '')
			if (!Object.prototype.hasOwnProperty.call(TASK_ABILITY, task)) return closeSocket(browserWs, 1011, 'That isn’t a task this server runs')
			const ability = TASK_ABILITY[task]
			const why = !a ? 'Unknown computer' : !l ? 'That computer is offline' : ability && !may(a, ability) ? switchedOff(a.name, ability) : ''
			if (why) return closeSocket(browserWs, 1011, why)
			const attach = (liveAgent, extra) => {
				if (browserWs.readyState !== browserWs.OPEN || liveAgent.ws.readyState !== liveAgent.ws.OPEN) return
				const ch = ++liveAgent.nextCh
				const openMsg = {op: 'open', ch, kind: 'task', task, ...extra}
				liveAgent.channels.set(ch, {ws: browserWs, kind: 'task', task})
				liveAgent.ws.send(JSON.stringify(openMsg))
				const head = Buffer.alloc(4)
				head.writeUInt32BE(ch)
				browserWs.on('message', (d, isBinary) => {
					if (liveAgent.ws.readyState !== liveAgent.ws.OPEN || isBinary) return
					const text = Buffer.from(d)
					if (!text.length || text.length > 1024) return
					liveAgent.ws.send(Buffer.concat([head, text]), {binary: true})
				})
				const end = () => {
					if (!liveAgent.channels.delete(ch)) return
					if (liveAgent.ws.readyState === liveAgent.ws.OPEN) liveAgent.ws.send(JSON.stringify({op: 'close', ch}))
				}
				browserWs.on('close', end)
				browserWs.on('error', end)
			}
			if (task === 'permissions') {
				const pending = pendingReauth.get(a.id)
				if (!pending || pending.expires < now()) {
					pendingReauth.delete(a.id)
					return closeSocket(browserWs, 1011, 'Change permissions again so this computer can update')
				}
				return attach(l, {token: pending.token, ca: pending.ca, allow: pending.allow})
			}
			// The root helper is installed with sudo. The password is typed into this task, only
			// while sudo asks, and it is not saved. Replace the connector first when it is older
			// than this server, so the computer knows this task, then hand it the checksums.
			// The browser names the task. It does not send the command or the password.
			if (task === 'connector') {
				void (async () => {
					try {
						await prepareAgent(a.id)
						const current = find(a.id)
						const liveAgent = live.get(a.id)
						if (!current || !liveAgent || browserWs.readyState !== browserWs.OPEN) return
						if (!may(current, 'manage')) return closeSocket(browserWs, 1011, switchedOff(current.name, 'manage'))
						const payload = await updatePayload(current)
						const files = (Array.isArray(payload.files) ? payload.files : [])
							.filter((f) => f && f.name && f.name !== 'agent.py' && /^[0-9a-f]{64}$/.test(String(f.sha256 ?? '')))
							.map((f) => ({name: f.name, sha256: f.sha256}))
						attach(liveAgent, {files})
					} catch (e) {
						if (browserWs.readyState !== browserWs.OPEN) return
						closeSocket(browserWs, 1011, e?.message || `Update the connector on ${a.name}, then try again.`)
					}
				})()
				return
			}
			// Screen sharing's install command lives in the connector: bring an older one up to date first
			// (when Manage allows it), so it runs this server's fixes. If it can't be updated, run it as is.
			if (task === 'screen-share') {
				void (async () => {
					try {
						if (may(a, 'manage')) await prepareAgent(a.id)
					} catch {}
					const liveAgent = live.get(a.id)
					if (!liveAgent) return closeSocket(browserWs, 1011, 'That computer is offline')
					attach(liveAgent, {})
				})()
				return
			}
			return attach(l, {})
		}
		// A shell in an app container on this computer. The server names the app. The browser does not choose the command.
		if (kind === 'app-shell') {
			const appId = String(opts.appId ?? '')
			if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/.test(appId) || appId.includes('..')) return closeSocket(browserWs, 1011, 'That app isn’t valid')
			const why = !a ? 'Unknown computer' : !l ? 'That computer is offline' : !may(a, 'terminal') ? switchedOff(a.name, 'terminal') : ''
			if (why) return closeSocket(browserWs, 1011, why)
			const ch = ++l.nextCh
			l.channels.set(ch, {ws: browserWs, kind: 'app-shell'})
			l.ws.send(JSON.stringify({op: 'open', ch, kind: 'app-shell', appId, cols: opts.cols, rows: opts.rows}))
			const head = Buffer.alloc(4)
			head.writeUInt32BE(ch)
			browserWs.on('message', (d, isBinary) => {
				if (l.ws.readyState !== l.ws.OPEN) return
				if (isBinary) {
					const size = parseResize(d, true)
					if (size) l.ws.send(JSON.stringify({op: 'resize', ch, cols: size.cols, rows: size.rows}))
					return
				}
				const text = Buffer.from(d)
				if (!text.length) return
				l.ws.send(Buffer.concat([head, text]), {binary: true})
			})
			const end = () => {
				if (!l.channels.delete(ch)) return
				if (l.ws.readyState === l.ws.OPEN) l.ws.send(JSON.stringify({op: 'close', ch}))
			}
			browserWs.on('close', end)
			browserWs.on('error', end)
			return
		}
		// A container console on this computer: incus console or a root shell, under System containers.
		// The browser names the container. It does not send the command.
		if (kind === 'lxc') {
			const name = String(opts.name ?? '')
			const mode = opts.mode === 'console' ? 'console' : opts.mode === 'shell' ? 'shell' : ''
			if (!LXC_NAME.test(name) || !mode) return closeSocket(browserWs, 1011, 'That container isn’t valid')
			const why = !a ? 'Unknown computer' : !l ? 'That computer is offline' : !may(a, 'containers') ? switchedOff(a.name, 'containers') : ''
			if (why) return closeSocket(browserWs, 1011, why)
			const attach = (liveAgent) => {
				const ch = ++liveAgent.nextCh
				liveAgent.channels.set(ch, {ws: browserWs, kind: 'lxc'})
				liveAgent.ws.send(JSON.stringify({op: 'open', ch, kind: 'lxc', name, mode, cols: opts.cols, rows: opts.rows}))
				const head = Buffer.alloc(4)
				head.writeUInt32BE(ch)
				browserWs.on('message', (d, isBinary) => {
					if (liveAgent.ws.readyState !== liveAgent.ws.OPEN) return
					if (isBinary) {
						const size = parseResize(d, true)
						if (size) liveAgent.ws.send(JSON.stringify({op: 'resize', ch, cols: size.cols, rows: size.rows}))
						return
					}
					const text = Buffer.from(d)
					if (!text.length) return
					liveAgent.ws.send(Buffer.concat([head, text]), {binary: true})
				})
				const end = () => {
					if (!liveAgent.channels.delete(ch)) return
					if (liveAgent.ws.readyState === liveAgent.ws.OPEN) liveAgent.ws.send(JSON.stringify({op: 'close', ch}))
				}
				browserWs.on('close', end)
				browserWs.on('error', end)
			}
			// An older connector does not know this channel. Update it once, then open. No general shell.
			void (async () => {
				try {
					await prepareAgent(a.id)
				} catch {
					return closeSocket(browserWs, 1011, `Update the connector on ${a.name}, then open the console again.`)
				}
				const liveAgent = live.get(a.id)
				const current = find(a.id)
				if (!liveAgent || !current || browserWs.readyState !== browserWs.OPEN) return
				if (!may(current, 'containers')) return closeSocket(browserWs, 1011, switchedOff(current.name, 'containers'))
				attach(liveAgent)
			})()
			return
		}
		// Only a terminal or a desktop is a browser socket. A file channel is opened by the server
		// itself (files.pull / files.push). Treating "file" as a desktop would let a browser read it.
		// A guest console is VNC on that VM (ability vms). VNC without guest is still the desktop.
		if (kind === 'vnc' && typeof opts.guest === 'string' && !/^[a-f0-9]{8}(?:\.[2-4])?$/.test(opts.guest)) {
			return closeSocket(browserWs, 1011, 'That virtual machine isn’t valid')
		}
		const guest = kind === 'vnc' && typeof opts.guest === 'string' ? opts.guest : undefined
		const ability = kind === 'pty' ? 'terminal' : kind === 'vnc' ? (guest ? 'vms' : 'desktop') : null
		const why = !a ? 'Unknown computer' : !l ? 'That computer is offline' : !ability ? 'That isn’t a terminal or a desktop' : switchedOff(a.name, ability)
		if (!a || !l || !ability || !may(a, ability)) return closeSocket(browserWs, 1011, why)
		const ch = ++l.nextCh
		l.channels.set(ch, guest ? {ws: browserWs, kind, guest} : {ws: browserWs, kind})
		const openMsg = {op: 'open', ch, kind, cols: opts.cols, rows: opts.rows}
		if (guest) openMsg.guest = guest
		if (kind === 'pty') {
			openMsg.session = typeof opts.session === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(opts.session) ? opts.session : 'main'
			if (opts.fresh) openMsg.fresh = true
		}
		l.ws.send(JSON.stringify(openMsg))
		const head = Buffer.alloc(4)
		head.writeUInt32BE(ch)
		browserWs.on('message', (d, isBinary) => {
			if (l.ws.readyState !== l.ws.OPEN) return
			// A terminal's binary frames are size changes (what's typed is text); the connector
			// resizes its shell. (A desktop's binary frames are the screen's own data.)
			if (kind === 'pty' && isBinary) {
				const size = parseResize(d, true)
				if (size) l.ws.send(JSON.stringify({op: 'resize', ch, cols: size.cols, rows: size.rows}))
				return
			}
			l.ws.send(Buffer.concat([head, Buffer.from(d)]), {binary: true})
		})
		const end = () => {
			if (!l.channels.delete(ch)) return
			if (l.ws.readyState === l.ws.OPEN) l.ws.send(JSON.stringify({op: 'close', ch}))
		}
		browserWs.on('close', end)
		browserWs.on('error', end)
	}

	// A path the connector may open: relative to that computer's home folder. Empty is only "list home".
	function safeHomePath(input, {empty = false} = {}) {
		const raw = String(input ?? '').replace(/\\/g, '/').trim()
		if (raw.startsWith('/') || raw.startsWith('~') || /[\u0000-\u001f\u007f]/.test(raw)) return null
		if (raw === '') return empty ? '' : null
		const parts = raw.split('/').filter((part) => part.length > 0)
		if (!parts.length) return empty ? '' : null
		for (const part of parts) {
			if (part === '.' || part === '..' || part.length > 200) return null
		}
		const path = parts.join('/')
		return path.length > 1024 ? null : path
	}
	function cleanFileRow(row) {
		if (!row || typeof row !== 'object') return null
		const name = typeof row.name === 'string' ? row.name : ''
		if (!name || name.length > 200 || name === '.' || name === '..' || /[\u0000-\u001f\u007f/\\]/.test(name)) return null
		const dir = row.dir === true
		const size = !dir && Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : 0
		const mtime = Number.isSafeInteger(row.mtime) ? row.mtime : null
		return {name, size, mtime, dir}
	}
	async function requireFilesAgent(id) {
		await loaded
		const a = find(String(id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		const l = live.get(a.id)
		if (!l) throw new RpcError('PRECONDITION_FAILED', 'That computer is offline right now')
		if (!may(a, 'files')) throw new RpcError('FORBIDDEN', `Add ${a.name} again with Files switched on.`)
		return {a, l}
	}
	// One file transfer on the connector socket. The promise only ever resolves; the caller throws
	// session.failure, so a drop before the first await cannot become an unhandled rejection.
	function openFileSession(l, open, writeChunk) {
		const ch = ++l.nextCh
		let dead = false
		let failure = null
		let result = null
		let meta = null
		let got = 0
		let unacked = 0
		let committed = false
		let chain = Promise.resolve()
		const ackWaiters = []
		let markReady = () => {}
		const ready = new Promise((resolve) => {
			markReady = resolve
		})
		let settle = () => {}
		const settled = new Promise((resolve) => {
			settle = resolve
		})
		const timer = setTimeout(() => finish(new RpcError('BAD_GATEWAY', 'That computer didn’t answer in time')), FILE_MS)
		timer.unref?.()
		const wakeAcks = () => {
			for (const wait of ackWaiters.splice(0)) wait()
		}
		function sendJson(obj) {
			if (l.ws.readyState !== l.ws.OPEN) return false
			try {
				l.ws.send(JSON.stringify(obj))
				return true
			} catch {
				return false
			}
		}
		function finish(err, value) {
			if (dead) return
			dead = true
			clearTimeout(timer)
			l.channels.delete(ch)
			failure = err ?? null
			result = value ?? null
			markReady()
			wakeAcks()
			if (err) sendJson({op: 'close', ch})
			settle()
		}
		async function applyBinary(buf) {
			if (dead) return
			if (open.mode !== 'read') return finish(new RpcError('BAD_GATEWAY', 'That computer sent file bytes it wasn’t asked for'))
			if (!meta || !Number.isSafeInteger(meta.size) || meta.size < 0) return finish(new RpcError('BAD_GATEWAY', 'The file started before its size arrived'))
			if (got + buf.length > meta.size) return finish(new RpcError('BAD_GATEWAY', 'That file is larger than it said'))
			got += buf.length
			await writeChunk(buf)
			if (dead) return
			sendJson({op: 'ack', ch})
		}
		function applyClosed(msg) {
			if (dead) return
			const reason = clip(msg.reason, 200)
			if (msg.code === 1011) return finish(new RpcError('BAD_GATEWAY', reason || 'That computer couldn’t transfer the file'))
			if (open.mode === 'read') {
				if (!meta || !Number.isSafeInteger(meta.size) || got !== meta.size) return finish(new RpcError('BAD_GATEWAY', reason || 'The file changed while it was being read'))
				return finish(null, {size: meta.size, mtime: Number.isSafeInteger(meta.mtime) ? meta.mtime : null})
			}
			if (!committed) return finish(new RpcError('BAD_GATEWAY', reason || 'That computer closed the file early'))
			return finish(null, {size: open.size})
		}
		const windowSize = Number.isSafeInteger(open.window) && open.window > 0 ? open.window : FILE_WINDOW
		const channel = {
			kind: open.kind === 'backup' ? 'backup' : 'file',
			store: open.store,
			end: (err) => finish(err instanceof RpcError ? err : new RpcError('BAD_GATEWAY', 'The computer went offline')),
			onBinary(buf) {
				chain = chain.then(() => applyBinary(buf)).catch((e) => finish(e instanceof RpcError ? e : new RpcError('BAD_GATEWAY', 'Couldn’t transfer that file')))
			},
			onControl(msg) {
				if (msg.op === 'file') {
					meta = msg
					markReady()
					return
				}
				if (msg.op === 'ack') {
					unacked = Math.max(0, unacked - 1)
					wakeAcks()
					return
				}
				if (msg.op === 'closed') chain = chain.then(() => applyClosed(msg)).catch((e) => finish(e instanceof RpcError ? e : new RpcError('BAD_GATEWAY', 'Couldn’t transfer that file')))
			},
		}
		l.channels.set(ch, channel)
		if (!sendJson({op: 'open', ch, ...open})) finish(new RpcError('BAD_GATEWAY', 'The computer went offline'))
		return {
			get failure() {
				return failure
			},
			get result() {
				return result
			},
			get meta() {
				return meta
			},
			ready,
			settled,
			end: channel.end,
			async waitWindow() {
				while (unacked >= windowSize && !dead) await new Promise((resolve) => ackWaiters.push(resolve))
			},
			async waitDrained() {
				while (unacked > 0 && !dead) await new Promise((resolve) => ackWaiters.push(resolve))
			},
			noteSent() {
				unacked += 1
			},
			sendFrame(payload) {
				if (l.ws.readyState !== l.ws.OPEN) return false
				const frame = Buffer.alloc(4 + payload.length)
				frame.writeUInt32BE(ch, 0)
				payload.copy(frame, 4)
				try {
					l.ws.send(frame)
					return true
				} catch {
					return false
				}
			},
			sendJson,
			commit() {
				committed = true
				return sendJson({op: 'commit', ch})
			},
		}
	}
	async function statFile(id, path) {
		const rel = safeHomePath(path)
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		const {a} = await requireFilesAgent(id)
		const row = cleanFileRow(await call(a.id, 'files-stat', {path: rel}))
		if (!row) throw new RpcError('BAD_GATEWAY', 'That computer’s answer wasn’t a file')
		return row
	}
	async function listFiles(id, path, offset = 0) {
		const rel = safeHomePath(path ?? '', {empty: true})
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0
		const {a} = await requireFilesAgent(id)
		const data = await call(a.id, 'files-list', start ? {path: rel, offset: start} : {path: rel})
		const entries = Array.isArray(data?.entries) ? data.entries.slice(0, 1000).map(cleanFileRow).filter(Boolean) : []
		const next = Number.isSafeInteger(data?.next) && data.next > start ? data.next : null
		return {path: rel, entries, truncated: data?.truncated === true, ...(next != null ? {next} : {})}
	}
	async function pullFile(id, path, writeChunk) {
		const rel = safeHomePath(path)
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		if (typeof writeChunk !== 'function') throw new RpcError('BAD_REQUEST', 'Nowhere to write that file')
		const {l} = await requireFilesAgent(id)
		const session = openFileSession(l, {kind: 'file', mode: 'read', path: rel, chunk: FILE_CHUNK, window: transferWindow(l.rttMs, FILE_CHUNK)}, writeChunk)
		await session.ready
		if (session.failure) throw session.failure
		const size = session.meta?.size
		if (!Number.isSafeInteger(size) || size < 0) {
			session.end(new RpcError('BAD_GATEWAY', 'That computer didn’t say how big the file is'))
			throw session.failure
		}
		await session.settled
		if (session.failure) throw session.failure
		return session.result
	}
	async function pushFile(id, path, size, readChunk) {
		if (!Number.isSafeInteger(size) || size < 0) throw new RpcError('BAD_REQUEST', 'That file’s size isn’t usable')
		const rel = safeHomePath(path)
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		if (typeof readChunk !== 'function') throw new RpcError('BAD_REQUEST', 'Nowhere to read that file')
		const {l} = await requireFilesAgent(id)
		const window = transferWindow(l.rttMs, FILE_CHUNK)
		const session = openFileSession(l, {kind: 'file', mode: 'write', path: rel, size, chunk: FILE_CHUNK, window}, async () => {})
		await session.ready
		if (session.failure) throw session.failure
		if (session.meta?.ready !== true) {
			session.end(new RpcError('BAD_GATEWAY', 'That computer didn’t open the file'))
			throw session.failure
		}
		let sent = 0
		while (sent < size) {
			if (session.failure) throw session.failure
			await session.waitWindow()
			if (session.failure) throw session.failure
			let chunk
			try {
				chunk = await readChunk(Math.min(FILE_CHUNK, size - sent))
			} catch {
				session.end(new RpcError('BAD_GATEWAY', 'Couldn’t read that file'))
				throw session.failure
			}
			const payload = Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk) : null
			if (!payload || payload.length === 0 || payload.length > Math.min(FILE_CHUNK, size - sent)) {
				session.end(new RpcError('BAD_GATEWAY', 'The file arrived short'))
				throw session.failure
			}
			session.noteSent()
			if (!session.sendFrame(payload)) {
				session.end(new RpcError('BAD_GATEWAY', 'The computer went offline'))
				throw session.failure
			}
			sent += payload.length
		}
		await session.waitDrained()
		if (session.failure) throw session.failure
		if (!session.commit()) {
			session.end(new RpcError('BAD_GATEWAY', 'The computer went offline'))
			throw session.failure
		}
		await session.settled
		if (session.failure) throw session.failure
		return session.result
	}
	async function requireBackupStream(id, store) {
		await loaded
		const a = find(String(id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		const l = live.get(a.id)
		if (!l) throw new RpcError('PRECONDITION_FAILED', 'That computer is offline right now')
		const ability = backupAbility(store)
		if (!may(a, ability)) throw new RpcError('FORBIDDEN', `${ability === 'vms' ? 'Virtual machines' : ability === 'containers' ? 'Containers' : 'Backups'} aren’t switched on for ${a.name}`)
		return {a, l}
	}
	async function pullBackup(id, input, writeChunk) {
		const open = cleanBackupOpen({...input, mode: 'read'})
		if (!open) throw new RpcError('BAD_REQUEST', 'That backup isn’t valid')
		if (typeof writeChunk !== 'function') throw new RpcError('BAD_REQUEST', 'Nowhere to write that backup')
		const {l} = await requireBackupStream(id, open.store)
		const session = openFileSession(l, {...open, chunk: BACKUP_CHUNK, window: transferWindow(l.rttMs, BACKUP_CHUNK)}, writeChunk)
		await session.ready
		if (session.failure) throw session.failure
		const size = session.meta?.size
		if (!Number.isSafeInteger(size) || size < 0) {
			session.end(new RpcError('BAD_GATEWAY', 'That computer didn’t say how big the backup is'))
			throw session.failure
		}
		await session.settled
		if (session.failure) throw session.failure
		return session.result
	}
	async function pushBackup(id, input, size, readChunk) {
		if (!Number.isSafeInteger(size) || size < 0) throw new RpcError('BAD_REQUEST', 'That backup’s size isn’t usable')
		const open = cleanBackupOpen({...input, mode: 'write'})
		if (!open) throw new RpcError('BAD_REQUEST', 'That backup isn’t valid')
		if (typeof readChunk !== 'function') throw new RpcError('BAD_REQUEST', 'Nowhere to read that backup')
		const {l} = await requireBackupStream(id, open.store)
		const session = openFileSession(l, {...open, size, chunk: BACKUP_CHUNK, window: transferWindow(l.rttMs, BACKUP_CHUNK)}, async () => {})
		await session.ready
		if (session.failure) throw session.failure
		if (session.meta?.ready !== true) {
			session.end(new RpcError('BAD_GATEWAY', 'That computer didn’t open the backup'))
			throw session.failure
		}
		let sent = 0
		while (sent < size) {
			if (session.failure) throw session.failure
			await session.waitWindow()
			if (session.failure) throw session.failure
			let chunk
			try {
				chunk = await readChunk(Math.min(BACKUP_CHUNK, size - sent))
			} catch {
				session.end(new RpcError('BAD_GATEWAY', 'Couldn’t read that backup'))
				throw session.failure
			}
			const payload = Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk) : null
			if (!payload || payload.length === 0 || payload.length > Math.min(BACKUP_CHUNK, size - sent)) {
				session.end(new RpcError('BAD_GATEWAY', 'The backup arrived short'))
				throw session.failure
			}
			session.noteSent()
			if (!session.sendFrame(payload)) {
				session.end(new RpcError('BAD_GATEWAY', 'The computer went offline'))
				throw session.failure
			}
			sent += payload.length
		}
		await session.waitDrained()
		if (session.failure) throw session.failure
		if (!session.commit()) {
			session.end(new RpcError('BAD_GATEWAY', 'The computer went offline'))
			throw session.failure
		}
		await session.settled
		if (session.failure) throw session.failure
		return session.result
	}

	// For backups.mjs: the computers that may back up, and calls to their connector's backup side.
	const backupCalls = new Set(['backup-folders', 'backup-run', 'backup-restore', 'computer-store-put', 'computer-store-list', 'computer-store-get', 'computer-store-delete'])
	const backup = {
		async agents() {
			await loaded
			return state.agents.map((a) => ({id: a.id, name: a.name, online: live.has(a.id), allowed: !!a.allowed.backup, on: may(a, 'backup'), user: a.info?.user ?? '', hostname: a.info?.hostname ?? '', os: a.info?.os ?? '', osId: a.info?.osId ?? '', info: a.info ?? null, guestOf: guestOf(a), containerOf: containerOf(a)}))
		},
		async call(id, name, args, timeout) {
			await loaded
			const a = find(id)
			if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
			if (!backupCalls.has(name)) throw new RpcError('BAD_REQUEST', 'Unknown action')
			if (!may(a, 'backup')) throw new RpcError('FORBIDDEN', `Backups aren’t switched on for ${a.name}`)
			return call(a.id, name, args, timeout)
		},
		progress: (id) => live.get(id)?.progress ?? null,
		pull: pullBackup,
		push: pushBackup,
		// The backup store's HTTP side: which computer is asking (its own key), if it may back up.
		authenticate(req) {
			const a = authAgent(req)
			return a && may(a, 'backup') ? a.id : null
		},
	}

	async function transferOn(id, from, to, copy) {
		const {a} = await requireFilesAgent(id)
		const relFrom = safeHomePath(from)
		const relTo = safeHomePath(to ?? '', {empty: true})
		if (relFrom == null || relTo == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		return call(a.id, copy ? 'files-copy' : 'files-move', {from: relFrom, to: relTo})
	}
	async function removeOn(id, path) {
		const {a} = await requireFilesAgent(id)
		const rel = safeHomePath(path)
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		return call(a.id, 'files-delete', {path: rel})
	}
	async function mkdirOn(id, path) {
		const {a} = await requireFilesAgent(id)
		const rel = safeHomePath(path, {empty: true})
		if (rel == null) throw new RpcError('BAD_REQUEST', 'Use a path inside that computer’s home folder')
		if (!rel) return true
		return call(a.id, 'files-mkdir', {path: rel})
	}
	async function recentsOn(id) {
		const {a} = await requireFilesAgent(id)
		const data = await call(a.id, 'files-recents', {})
		const files = Array.isArray(data?.files) ? data.files : []
		return files.slice(0, 40).flatMap((row) => {
			const rel = safeHomePath(row?.path)
			if (!rel || typeof row?.name !== 'string') return []
			return [{name: clip(row.name, 200), path: rel, size: Number(row.size) || 0, mtime: Number(row.mtime) || 0, dir: row.dir === true}]
		})
	}
	async function fileAgents() {
		await loaded
		return state.agents.filter((a) => may(a, 'files')).map((a) => ({id: a.id, name: a.name, online: live.has(a.id), files: true}))
	}
	const remoteFile = join(dataDir, 'remote-apps.json')
	const APP_INSTALL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/
	const remotePort = (value) => {
		const port = Number(value)
		return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0
	}
	const validRemote = (value) => value !== null && typeof value === 'object' && Array.isArray(value.apps)
	let remoteDamagedLogged = false
	// A damaged file is not an empty list: it is reported once and never overwritten.
	async function readRemote() {
		const res = await readJsonState(remoteFile, remoteDamagedLogged ? {validate: validRemote, log: null} : {validate: validRemote})
		remoteDamagedLogged = res.damaged
		return {apps: res.status === 'ok' ? res.value.apps : [], damaged: res.damaged}
	}
	async function writeRemote(apps) {
		await writeAtomic(remoteFile, JSON.stringify({apps}), {mode: 0o600})
	}
	// Installs and removals read, change and write the same file: one at a time, so none is lost.
	const remoteLock = createKeyedLock()
	const updateRemote = (change) =>
		remoteLock('remote-apps', async () => {
			const {apps, damaged} = await readRemote()
			if (!damaged) await writeRemote(change(apps))
		})
	function remoteUsbDevices(list) {
		if (!Array.isArray(list)) return []
		const out = []
		for (const d of list.slice(0, 16)) {
			const id = String(d?.id ?? '')
			if (!/^[A-Za-z0-9._:-]{1,160}$/.test(id) || id.includes('..')) continue
			const path = typeof d?.path === 'string' ? d.path : ''
			if (path && !/^\/dev\/(serial\/by-id\/usb-[A-Za-z0-9._+:@=#-]+|ttyUSB[0-9]+|ttyACM[0-9]+)$/.test(path)) continue
			const vendorId = /^[0-9a-f]{4}$/.test(String(d?.vendorId ?? '')) ? String(d.vendorId) : ''
			const productId = /^[0-9a-f]{4}$/.test(String(d?.productId ?? '')) ? String(d.productId) : ''
			const serial = typeof d?.serial === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(d.serial) ? d.serial : null
			out.push({id, name: clip(d?.name || id, 80), vendorId, productId, serial, ...(path ? {path} : {})})
		}
		return out
	}
	function remoteUsbApplied(list) {
		if (!Array.isArray(list)) return []
		return list.filter((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(id) && !id.includes('..')).slice(0, 16)
	}
	async function forgetRemote(computerId) {
		await updateRemote((apps) => apps.filter((a) => a.computerId !== computerId))
	}
	async function forgetRemoteApp(computerId, appId) {
		await updateRemote((apps) => apps.filter((a) => !(a.computerId === computerId && a.id === appId)))
	}
	async function rememberRemote(agent, apps) {
		const ids = new Set(apps.map((a) => a.appId))
		await updateRemote((current) => [
			...current.filter((a) => !(a.computerId === agent.id && ids.has(a.id))),
			...apps.map((a) => {
				const old = current.find((row) => row.computerId === agent.id && row.id === a.appId)
				const port = remotePort(a.port) || remotePort(old?.port)
				const internalPort = remotePort(a.internalPort) || remotePort(old?.internalPort)
				const viewPort = remotePort(a.viewPort) || remotePort(old?.viewPort)
				const path = typeof a.path === 'string' ? a.path : typeof old?.path === 'string' ? old.path : ''
				const state = a.state === 'stopped' ? 'stopped' : 'running'
				const usbDevices = Array.isArray(a.usbDevices) ? remoteUsbDevices(a.usbDevices) : (Array.isArray(old?.usbDevices) ? old.usbDevices : [])
				const usbApplied = Array.isArray(a.usbApplied) ? remoteUsbApplied(a.usbApplied) : (Array.isArray(old?.usbApplied) ? old.usbApplied : [])
				return {
					id: a.appId,
					name: clip(a.name || a.appId, 80),
					version: clip(a.version || '', 40),
					icon: typeof a.icon === 'string' ? a.icon.slice(0, 500) : '',
					computerId: agent.id,
					computerName: agent.name,
					state,
					installedAt: old?.installedAt || Date.now(),
					...(port ? {port} : {}),
					...(internalPort ? {internalPort} : {}),
					...(viewPort ? {viewPort} : {}),
					...(path.startsWith('/') && path.length <= 200 && !path.includes('\0') ? {path} : {}),
					...(usbDevices.length ? {usbDevices} : {}),
					...(usbApplied.length ? {usbApplied} : {}),
				}
			}),
		])
	}
	async function remoteApps() {
		await loaded
		const names = new Map(state.agents.map((a) => [a.id, a.name]))
		return (await readRemote()).apps
			.filter((a) => a && names.has(a.computerId) && typeof a.id === 'string')
			.map((a) => ({
				id: a.id,
				name: a.name || a.id,
				version: a.version || '',
				icon: a.icon || '',
				state: a.state === 'stopped' ? 'stopped' : 'running',
				computerId: a.computerId,
				computerName: names.get(a.computerId) || a.computerName || 'Computer',
				...(remotePort(a.port) ? {port: remotePort(a.port)} : {}),
				...(remotePort(a.internalPort) ? {internalPort: remotePort(a.internalPort)} : {}),
				...(remotePort(a.viewPort) ? {viewPort: remotePort(a.viewPort)} : {}),
				...(typeof a.path === 'string' && a.path.startsWith('/') && a.path.length <= 200 ? {path: a.path} : {}),
				...(Array.isArray(a.usbDevices) && a.usbDevices.length ? {usbDevices: a.usbDevices} : {}),
				...(Array.isArray(a.usbApplied) && a.usbApplied.length ? {usbApplied: a.usbApplied} : {}),
				remote: true,
			}))
	}
	function agentForInstall(target) {
		return state.agents.find((a) => a.id === target || guestOf(a) === target) ?? null
	}
	async function forwardAppInstall(target, payload) {
		await loaded
		const agent = agentForInstall(String(target ?? ''))
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		if (containerOf(agent)) throw new RpcError('PRECONDITION_FAILED', 'System containers don’t run the App Store. Install apps on this server, a joined computer, or a virtual machine.')
		if (!live.has(agent.id)) throw new RpcError('PRECONDITION_FAILED', `${agent.name} is offline, so it can’t take an install.`)
		// An older connector runs app-install with no ability check. Do not send it unless manage is on.
		if (!may(agent, 'manage')) throw new RpcError('FORBIDDEN', `Managing ${agent.name} isn’t switched on`)
		const apps = Array.isArray(payload?.apps) ? payload.apps : []
		if (!apps.length || apps.length > 8) throw new RpcError('BAD_REQUEST', 'Nothing to install')
		const grant = Array.isArray(payload?.grant) ? payload.grant.map(String) : []
		const prepared = []
		for (const app of apps) {
			const id = String(app?.appId ?? '')
			if (!APP_INSTALL_ID.test(id) || id.includes('..')) throw new RpcError('BAD_REQUEST', 'Unknown app')
			if (typeof app?.compose !== 'string' || !app.compose || app.compose.length > 200_000 || app.compose.includes('\0')) throw new RpcError('PRECONDITION_FAILED', `${app?.name || id} has no compose file this computer can install.`)
			const compose = gateForwardedCompose(id, app.compose, {
				grant,
				home: payload?.home,
				dataDir,
				name: app?.name || id,
				dotenv: app?.dotenv,
				env: app?.env,
				folders: app?.folders,
				folderIds: app?.folderIds,
				libraries: app?.libraries,
				web: app?.web ?? null,
				mcp: app?.mcp ?? null,
				shared: app?.shared === true,
				publish: app?.publish === true,
			})
			prepared.push({appId: id, name: clip(app.name || id, 80), version: clip(app.version || '', 40), icon: typeof app.icon === 'string' ? app.icon.slice(0, 500) : '', compose, ...(app?.libraries && typeof app.libraries === 'object' ? {libraries: app.libraries} : {})})
		}
		await call(agent.id, 'app-install', {apps: prepared})
		await rememberRemote(agent, prepared)
		return true
	}
	async function appHost(target) {
		await loaded
		const id = String(target ?? '')
		if (!id || id === 'server') return {id: 'server', name: 'This server', online: true, server: true, container: false, guestOf: '', connectorCurrent: true}
		const agent = agentForInstall(id)
		if (!agent) return null
		// App move only needs agent.py. An empty bundle, or a connector that has not reported a hash yet, is left current so a move is not blocked on a guess.
		await refreshBundledShas()
		const bundled = bundledShas.agentSha
		const connectorCurrent = !bundled || !agent.info ? true : (agent.info.agentSha || '') === bundled
		if (containerOf(agent)) return {id: agent.id, name: agent.name, online: live.has(agent.id), server: false, container: true, guestOf: '', connectorCurrent}
		return {id: agent.id, name: agent.name, online: live.has(agent.id), server: false, container: false, guestOf: guestOf(agent) || '', connectorCurrent}
	}
	async function rememberRemoteApp(target, app) {
		await loaded
		const agent = agentForInstall(String(target ?? ''))
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		await rememberRemote(agent, [{appId: app?.id, name: app?.name, version: app?.version, icon: app?.icon, port: app?.port, internalPort: app?.internalPort, viewPort: app?.viewPort, path: app?.path, state: app?.state, ...(Array.isArray(app?.usbDevices) ? {usbDevices: app.usbDevices} : {}), ...(Array.isArray(app?.usbApplied) ? {usbApplied: app.usbApplied} : {})}])
	}
	// One local port per app page. Each browser connection is its own channel to 127.0.0.1 on that computer.
	const appRelays = new Map()
	function openAppRelay(agentId, appId, port) {
		const id = String(agentId ?? '')
		const app = String(appId ?? '')
		const listen = remotePort(port)
		if (!/^[0-9a-f]{12}$/.test(id)) throw new RpcError('BAD_REQUEST', 'Unknown computer')
		if (!APP_INSTALL_ID.test(app) || app.includes('..')) throw new RpcError('BAD_REQUEST', 'Unknown app')
		if (!listen) throw new RpcError('BAD_REQUEST', 'That app has no page')
		const key = `${id}:${app}:${listen}`
		const existing = appRelays.get(key)
		if (existing) return existing
		const created = new Promise((resolve, reject) => {
			const server = net.createServer((socket) => {
				const l = live.get(id)
				if (!l || l.ws.readyState !== l.ws.OPEN) return socket.destroy()
				const ch = ++l.nextCh
				const head = Buffer.alloc(4)
				head.writeUInt32BE(ch)
				let ready = false
				const pending = []
				let pendingBytes = 0
				const drop = () => {
					if (!l.channels.delete(ch)) return
					if (l.ws.readyState === l.ws.OPEN) l.ws.send(JSON.stringify({op: 'close', ch}))
				}
				const channel = {
					kind: 'app',
					onBinary(buf) {
						if (!socket.destroyed) socket.write(buf)
					},
					onControl(msg) {
						if (msg.op === 'ready') {
							ready = true
							for (const chunk of pending.splice(0)) {
								if (l.ws.readyState === l.ws.OPEN) l.ws.send(Buffer.concat([head, chunk]), {binary: true})
							}
							pendingBytes = 0
							return
						}
						if (msg.op === 'closed') socket.destroy()
					},
					end() {
						socket.destroy()
					},
				}
				l.channels.set(ch, channel)
				socket.on('data', (chunk) => {
					if (l.ws.readyState !== l.ws.OPEN) return socket.destroy()
					if (!ready) {
						pendingBytes += chunk.length
						if (pendingBytes > 1_000_000) return socket.destroy()
						pending.push(Buffer.from(chunk))
						return
					}
					l.ws.send(Buffer.concat([head, chunk]), {binary: true})
				})
				socket.on('close', drop)
				socket.on('error', () => socket.destroy())
				if (l.ws.readyState !== l.ws.OPEN) return socket.destroy()
				l.ws.send(JSON.stringify({op: 'open', ch, kind: 'app', app, port: listen}))
			})
			server.once('error', reject)
			server.listen(0, '127.0.0.1', () => {
				const bound = server.address()
				resolve({
					port: bound && typeof bound === 'object' ? bound.port : 0,
					close() {
						server.close()
						appRelays.delete(key)
					},
				})
			})
		})
		appRelays.set(key, created)
		created.catch(() => appRelays.delete(key))
		return created
	}
	async function noteRemoteView(computerId, appId, viewPort) {
		const port = remotePort(viewPort)
		if (!port) return
		await updateRemote((apps) => apps.map((app) => (app.computerId === computerId && app.id === appId ? {...app, viewPort: port} : app)))
	}

	// Releases share one chain so two lists cannot each save an older copy of the swarm.
	let releaseChain = Promise.resolve()
	const withRelease = (fn) => {
		const run = releaseChain.then(fn, fn)
		releaseChain = run.then(() => {}, () => {})
		return run
	}
	function forgetPairings(match) {
		for (const [key, pairing] of pairings) if (match(pairing)) pairings.delete(key)
	}
	async function dropAgents(match) {
		return withRelease(async () => {
			await loaded
			const gone = state.agents.filter(match)
			for (const agent of gone) {
				try {
					await remove({id: agent.id})
				} catch (error) {
					if (!(error instanceof RpcError) || error.code !== 'NOT_FOUND') throw error
				}
			}
			return gone.length
		})
	}
	async function releaseGuests(machineId) {
		const id = guestOf({guestOf: machineId})
		if (!id) return 0
		forgetPairings((pairing) => pairing.guestOf === id)
		return dropAgents((agent) => guestOf(agent) === id)
	}
	async function releaseContainers(containerName) {
		const linked = containerOf({containerOf: containerName})
		if (!linked) return 0
		forgetPairings((pairing) => pairing.containerOf === linked)
		return dropAgents((agent) => containerOf(agent) === linked)
	}
	async function releaseHostContainer(containerName, hostId) {
		const linked = containerOf({containerOf: containerName})
		const host = hostId === 'server' || /^[0-9a-f]{12}$/.test(String(hostId ?? '')) ? String(hostId) : ''
		if (!linked || !host) return 0
		forgetPairings((pairing) => pairing.containerOf === linked && (pairing.containerHost || 'server') === host)
		return dropAgents((agent) => containerOf(agent) === linked && (containerHostOf(agent) || 'server') === host)
	}
	// machineIds is every virtual machine this server still has. Callers pass it only after machines.json loaded.
	async function releaseAbsentGuests(machineIds) {
		if (!(machineIds instanceof Set)) return 0
		forgetPairings((pairing) => pairing.guestOf && !machineIds.has(pairing.guestOf))
		return dropAgents((agent) => {
			const linked = guestOf(agent)
			return linked !== '' && !machineIds.has(linked)
		})
	}
	// names is every container still listed on one host that answered.
	// hostId names that computer. A connector is dropped only when its host answered and that
	// host’s list does not contain containerOf. A missing host keeps the older global name sweep.
	async function releaseAbsentContainers(names, hostId) {
		if (!(names instanceof Set)) return 0
		const host = hostId == null || hostId === ''
			? ''
			: (hostId === 'server' || /^[0-9a-f]{12}$/.test(String(hostId)) ? String(hostId) : null)
		if (host === null) return 0
		const hostOf = (item) => containerHostOf(item)
		const absent = (item) => {
			const linked = containerOf(item)
			if (!linked || names.has(linked)) return false
			const itemHost = hostOf(item)
			if (!itemHost) return false
			return host === '' || itemHost === host
		}
		forgetPairings((pairing) => pairing.containerOf && absent(pairing))
		return dropAgents((agent) => absent(agent))
	}

	function sortTerminalTabs(names) {
		const tabs = new Set(['main'])
		for (const n of Array.isArray(names) ? names : []) {
			const name = String(n ?? '')
			if (name === 'main' || TAB_NAME.test(name)) tabs.add(name)
		}
		return [...tabs].sort((a, b) => (a === 'main' ? -1 : b === 'main' ? 1 : a.localeCompare(b, undefined, {numeric: true})))
	}
	async function terminalTabs(agentId) {
		const a = await requireAbility({id: agentId}, 'terminal', 'Terminal')
		const data = await call(a.id, 'terminal-tabs', {}, 15_000)
		return sortTerminalTabs(data?.tabs)
	}
	async function closeTerminalTab(agentId, tab) {
		const a = await requireAbility({id: agentId}, 'terminal', 'Terminal')
		const name = String(tab ?? '')
		if (name !== 'main' && !TAB_NAME.test(name)) throw new RpcError('BAD_REQUEST', 'That isn’t a terminal tab')
		const data = await call(a.id, 'terminal-close-tab', {tab: name}, 15_000)
		return sortTerminalTabs(data?.tabs)
	}
	const fleetFiles = {stat: statFile, list: listFiles, pull: pullFile, push: pushFile, copy: (id, from, to) => transferOn(id, from, to, true), move: (id, from, to) => transferOn(id, from, to, false), remove: removeOn, mkdir: mkdirOn, recents: recentsOn, agents: fileAgents}

	return {
		caCertificate,
		addClaim,
		addPublicStatus,
		prepareAgent,
		releaseGuests,
		releaseContainers,
		releaseHostContainer,
		releaseAbsentGuests,
		releaseAbsentContainers,
		// Null while swarm.json is still loading or could not be read, so favorites are left alone.
		roster: async () => {
			await loaded
			return state.agents.map((a) => ({id: a.id, guestOf: guestOf(a), containerOf: containerOf(a)}))
		},
		pushPace,
		enrolledIds: async () => {
			await loaded
			if (damaged) return null
			return new Set(state.agents.map((agent) => agent.id))
		},
		files: fleetFiles,
		backup,
		call,
		terminalTabs,
		closeTerminalTab,
		progress: (id) => live.get(id)?.progress ?? null,
		// The alerts this server already raises. Callers send them on; the rules stay here.
		getAlerts,
		setExpectedFull,
		procedures: {
			'swarm.list': {kind: 'query', run: list},
			'swarm.history': {kind: 'query', run: getHistory},
			'swarm.alerts': {kind: 'query', run: getAlerts},
			'swarm.wake': {kind: 'mutation', run: wake},
			'swarm.files.recents': {kind: 'query', run: async (input) => ({files: await recentsOn(input?.id)})},
			'swarm.pair': {kind: 'mutation', run: pair},
			'swarm.addMode.status': {kind: 'query', run: addModeStatus},
			// What an uninstall command needs: where the installer is, and the certificate to pin.
			'swarm.serverInfo': {kind: 'query', run: async () => ({ca: await caFingerprint(), source: connectorFileSource, port: webPort, addresses: serverAddresses()})},
			'swarm.addMode.start': {kind: 'mutation', run: addModeStart},
			'swarm.addMode.stop': {kind: 'mutation', run: addModeStop},
			'swarm.reauthorize': {kind: 'mutation', run: reauthorize},
			'swarm.updateConnector': {kind: 'mutation', run: updateConnector},
			'swarm.updateAllConnectors': {kind: 'mutation', run: updateAllConnectors},
			'swarm.removePreview': {kind: 'query', run: removePreview},
			'swarm.remove': {kind: 'mutation', run: remove},
			'swarm.rename': {kind: 'mutation', run: rename},
			'swarm.setAbilities': {kind: 'mutation', run: setAbilities},
			'swarm.action': {kind: 'mutation', run: action},
			'swarm.storage.status': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, false)
					const storageAllowed = may(a, 'storage')
					if (!storageAllowed) return {helperAvailable: false, zfsAvailable: false, storageAllowed: false}
					try {
						const s = await call(a.id, 'storage-status', {})
						return {helperAvailable: !!s?.helperAvailable, zfsAvailable: !!s?.zfsAvailable, storageAllowed: true}
					} catch (e) {
						if (/allow Storage|doesn’t allow/i.test(e.message)) return {helperAvailable: false, zfsAvailable: false, storageAllowed: false}
						throw storageReadError(e, a.name)
					}
				},
			},
			'swarm.vms.status': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, false)
					if (!may(a, 'vms')) return {vmsAllowed: false, libvirt: false}
					try {
						const raw = await call(a.id, 'vm-status', {}, 30_000)
						const s = typeof raw === 'string' ? JSON.parse(raw) : raw
						const libvirt = s?.libvirt === true
						const kvm = s?.kvm === true
						const models = Array.isArray(s?.videoModels) ? s.videoModels.filter((m) => m === 'vga' || m === 'virtio' || m === 'bochs' || m === 'qxl' || m === 'cirrus' || m === 'none') : []
						return {
							vmsAllowed: true,
							libvirt,
							kvm,
							arch: s?.arch === 'arm64' ? 'arm64' : 'amd64',
							threads: num(s?.threads),
							memoryMb: num(s?.memoryMb),
							freeGb: num(s?.freeGb),
							libvirtVersion: typeof s?.libvirtVersion === 'string' ? s.libvirtVersion : null,
							qemuVersion: typeof s?.qemu === 'string' ? s.qemu : null,
							videoModels: models,
							...(libvirt && !kvm ? {performanceWarning: 'Hardware virtualization (KVM) isn’t available, so machines run much slower. Turn on VT-x/AMD-V in the BIOS, or nested virtualization if this is itself a VM.'} : {}),
						}
					} catch (e) {
						throw new RpcError('BAD_GATEWAY', e.message)
					}
				},
			},
			'swarm.storage.disks': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						return await call(a.id, 'storage-disks', {})
					} catch (e) {
						throw storageReadError(e, a.name)
					}
				},
			},
			'swarm.storage.unmount': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-unmount', {device: String(input?.device ?? '')})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.mount': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-mount', {device: String(input?.device ?? '')})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.format': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					const filesystem = String(input?.filesystem ?? '')
					if (!['blank', 'ext4', 'exfat'].includes(filesystem)) throw new RpcError('BAD_REQUEST', 'Choose blank, ext4 or exfat')
					try {
						await call(a.id, 'storage-format', {device: String(input?.device ?? ''), filesystem})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.pools': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						return await call(a.id, 'storage-pools', {})
					} catch (e) {
						throw storageReadError(e, a.name)
					}
				},
			},
			'swarm.storage.importable': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						return await call(a.id, 'storage-importable', {})
					} catch (e) {
						throw storageReadError(e, a.name)
					}
				},
			},
			'swarm.storage.createPool': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-createPool', {
							name: String(input?.name ?? ''),
							fs: input?.fs,
							profile: String(input?.profile ?? ''),
							devices: Array.isArray(input?.devices) ? input.devices.map(String) : [],
						})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.addToPool': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-addToPool', {name: String(input?.name ?? ''), device: String(input?.device ?? '')})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.importPool': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-importPool', {name: String(input?.name ?? ''), uuid: String(input?.uuid ?? ''), force: input?.force === true})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.forgetPool': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-forgetPool', {name: String(input?.name ?? ''), kind: input?.kind})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.scrub': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-scrub', {name: String(input?.name ?? ''), kind: input?.kind})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			'swarm.storage.setSleep': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						await call(a.id, 'storage-setSleep', {device: String(input?.device ?? ''), minutes: Number(input?.minutes)})
						return true
					} catch (e) {
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			// The joined computer's system drive, and how much of it the filesystem does not use yet.
			'swarm.storage.growStatus': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAgent(input, true)
					try {
						const drive = await call(a.id, 'storage-grow-status', {})
						return drive && typeof drive === 'object' ? drive : null
					} catch (e) {
						throw storageReadError(e, a.name)
					}
				},
			},
			// Grow that drive. The disk password, if any, is passed through to the connector and is not stored.
			'swarm.storage.growSystem': {
				kind: 'mutation',
				run: async (input) => {
					const pw = typeof input?.password === 'string' ? input.password : ''
					if (pw.length > 512 || /[\r\n]/.test(pw)) throw new RpcError('BAD_REQUEST', 'Bad password')
					const a = await requireAgent(input, true)
					try {
						return await call(a.id, 'storage-grow', pw ? {password: pw} : {})
					} catch (e) {
						if (/Unknown action/.test(e.message)) throw new RpcError('PRECONDITION_FAILED', `Run the connector install again on ${a.name}.`)
						throw new RpcError('PRECONDITION_FAILED', e.message)
					}
				},
			},
			// Before showing a computer's screen: can it, and if not, why (in words, not a socket code).
			'swarm.desktopCheck': {
				kind: 'query',
				run: async (input) => {
					await loaded
					const a = find(String(input?.id ?? ''))
					if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
					if (!may(a, 'desktop')) throw new RpcError('FORBIDDEN', `Seeing ${a.name}’s desktop isn’t switched on`)
					if (!live.has(a.id)) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
					const d = a.info?.desktop
					if (d && !d.ok) throw new RpcError('PRECONDITION_FAILED', d.why || 'Its desktop can’t be shown')
					return true
				},
			},
			'swarm.services.list': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAbility(input, 'services', 'Services')
					return call(a.id, 'services-list', {}, 30_000)
				},
			},
			'swarm.services.logs': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAbility(input, 'services', 'Services')
					return call(a.id, 'services-logs', {kind: String(input?.kind ?? ''), name: String(input?.name ?? ''), lines: Number(input?.lines) || 200}, 30_000)
				},
			},
			// What's using that computer's memory and processor, and closing one of its user's programs.
			'swarm.processes': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAbility(input, 'manage', 'Manage')
					try {
						return await call(a.id, 'processes-list', {}, 20_000)
					} catch (e) {
						if (/Unknown action/i.test(String(e?.message))) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${a.name} to see what’s running there.`)
						throw e
					}
				},
			},
			'swarm.endProcesses': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'manage', 'Manage')
					const pids = (Array.isArray(input?.pids) ? input.pids : []).map(Number).filter((n) => Number.isInteger(n) && n > 1).slice(0, 500)
					return call(a.id, 'processes-end', {name: String(input?.name ?? '').slice(0, 200), pids, force: input?.force === true}, 20_000)
				},
			},
			'swarm.services.control': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'services', 'Services')
					return call(a.id, 'services-control', {kind: String(input?.kind ?? ''), name: String(input?.name ?? ''), action: String(input?.action ?? '')}, 60_000)
				},
			},
			// The computer’s own journal. Connector is its user unit. System is the host journal. An older connector has no host-logs yet.
			'swarm.hostLogs': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAbility(input, 'manage', 'Manage')
					const type = input?.type === 'system' ? 'system' : 'connector'
					const lines = Math.max(50, Math.min(5000, Number(input?.lines) || 1500))
					try {
						const data = await call(a.id, 'host-logs', {type, lines}, 20_000)
						const text = typeof data === 'string' ? data : String(data?.logs ?? '')
						return {logs: text.length > 400_000 ? text.slice(-400_000) : text}
					} catch (e) {
						if (/unknown action/i.test(String(e?.message ?? ''))) throw new RpcError('PRECONDITION_FAILED', `Update the connector on ${a.name} to read its logs.`)
						throw e
					}
				},
			},
			'swarm.files.read': {
				kind: 'query',
				run: async (input) => {
					const a = await requireAbility(input, 'files', 'File access')
					let path = String(input?.path ?? '')
					if (path && !path.startsWith('/')) path = `/Home/${path}`
					return call(a.id, 'files-read', {path}, 60_000)
				},
			},
			'swarm.files.write': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'files', 'File access')
					let path = String(input?.path ?? '')
					if (path && !path.startsWith('/')) path = `/Home/${path}`
					const buf = Buffer.from(String(input?.data ?? ''), 'base64')
					return writeRemoteFile(a.id, path, buf)
				},
			},
			'swarm.files.list': {
				kind: 'query',
				run: async (input) => {
					const path = input?.path ?? ''
					const raw = Number(input?.offset)
					const start = Number.isSafeInteger(raw) && raw > 0 ? Math.floor(raw) : 0
					// A leading slash is the Home and Pools browser. Anything else is a path inside that computer's home folder.
					if (typeof path === 'string' && path.startsWith('/')) {
						const a = await requireAbility(input, 'files', 'File access')
						return call(a.id, 'files-list', start ? {path, offset: start} : {path}, 30_000)
					}
					return listFiles(input?.id, path, start)
				},
			},
			'swarm.files.mkdir': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'files', 'File access')
					return call(a.id, 'files-mkdir', {path: String(input?.path ?? '')}, 30_000)
				},
			},
			'swarm.files.rename': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'files', 'File access')
					return call(a.id, 'files-rename', {path: String(input?.path ?? ''), newName: String(input?.newName ?? '')}, 30_000)
				},
			},
			'swarm.files.trash': {
				kind: 'mutation',
				run: async (input) => {
					const a = await requireAbility(input, 'files', 'File access')
					return call(a.id, 'files-trash', {path: String(input?.path ?? '')}, 30_000)
				},
			},
			'swarm.files.copyToServer': {
				kind: 'mutation',
				run: async (input) => {
					if (!files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
					const remote = await readRemoteFile(input?.id, input?.remotePath)
					const destVirtual = String(input?.serverDir || '/Home').replace(/\/+$/, '') || '/Home'
					const safeName = remote.name.replace(/[/\\\0]/g, '_')
					if (!safeName || safeName === '.' || safeName === '..') throw new RpcError('BAD_REQUEST', 'Invalid file name')
					const {real: destDir} = await files.resolve(destVirtual, {mustExist: true})
					const destSt = await stat(destDir).catch(() => null)
					if (!destSt?.isDirectory()) throw new RpcError('BAD_REQUEST', 'Destination must be a folder')
					const fullVirtual = `${destVirtual}/${safeName}`
					const {real: destFile} = await files.resolve(fullVirtual, {mustExist: false})
					await writeAtomic(destFile, remote.data)
					return {path: fullVirtual, size: remote.data.length}
				},
			},
			'swarm.files.copyFromServer': {
				kind: 'mutation',
				run: async (input) => {
					if (!files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
					const srcVirtual = String(input?.serverPath ?? '')
					const {real: srcPath} = await files.resolve(srcVirtual, {mustExist: true})
					const srcSt = await stat(srcPath)
					if (!srcSt.isFile()) throw new RpcError('BAD_REQUEST', 'Only regular files can be copied')
					if (srcSt.size > REMOTE_FILE_MAX) throw new RpcError('BAD_REQUEST', 'Files larger than 20 MB can’t be transferred through the swarm')
					const buf = await readFile(srcPath)
					const remoteDir = String(input?.remoteDir || '/Home').replace(/\/+$/, '') || '/Home'
					const name = basename(srcPath)
					return writeRemoteFile(input?.id, `${remoteDir}/${name}`, buf)
				},
			},
		},
		enroll,
		forwardAppInstall,
		remoteApps,
		appHost,
		rememberRemoteApp,
		forgetRemoteApp,
		openAppRelay,
		noteRemoteView,
		authenticateAgent: async (req) => {
			await loaded
			return authAgent(req)
		},
		readAgentScript,
		readConnectorFile,
		readRemoteFile,
		writeRemoteFile,
		summary: async () => {
			await loaded
			return {total: state.agents.length, online: state.agents.filter((a) => live.has(a.id)).length}
		},
		upgradeAgent,
		openChannel,
		isAgentMachine: (machineId) => /^agent-[0-9a-f]{12}$/.test(machineId),
		close: () => {
			for (const l of live.values()) l.ws.terminate()
		},
	}
}
