import {createHash, randomBytes} from 'node:crypto'
import {execFile} from 'node:child_process'
import {chmod, mkdir, open, readFile, rename, rm, stat, writeFile} from 'node:fs/promises'
import {createWriteStream} from 'node:fs'
import https from 'node:https'
import {Resolver} from 'node:dns'
import os from 'node:os'
import {join} from 'node:path'
import {Readable, Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'

import {plainObject, readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

export const UNIT = 'modc-cloudflared.service'
export const MIN_VERSION = [2025, 4, 0]
export const PINNED = {
	version: '2026.11.2',
	url: (arch) => `https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-${arch}`,
	sha256: {
		amd64: '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf',
		arm64: '04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281',
	},
	maxBytes: 120 * 1024 * 1024,
}

const STATUS_EVERY_MS = 5 * 60_000
const STATUS_IDLE_MS = 30 * 60_000
const STATUS_BLOCKED_MS = 2 * 60_000
const STATUS_NOT_ALLOWED_MS = 6 * 60 * 60_000
const AFTER_START_MS = 30_000
const TOKEN_TRIES = 3
const TOKEN_LOCAL_LIMIT = 6
const STUCK_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 20_000
const TOKEN_RE = /^[A-Za-z0-9+/=_-]{32,4096}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

export const BLOCKS = {
	no_tunnel: ['No tunnel is set up for this data center yet.', 'Create it in My Data Centers on myowndatacenter.com. This server checks again every 30 minutes, or press Check now.'],
	not_allowed: ['Secure tunnels are in a limited pilot, and your account isn’t in it yet.', 'Nothing to do here; the connector stays off. Pairing and check-ins keep working.'],
	not_connector: ['The website’s tunnel still belongs to an earlier pairing of this data center, so this server isn’t running it yet.', 'On myowndatacenter.com, press Turn on remote access: it moves the tunnel to this server. This server checks again every 2 minutes, or press Check now.'],
	data_center_mismatch: ['This server isn’t attached to that tunnel’s data center.', 'Disconnect, then pair this server with the data center that has the tunnel.'],
	tunnel_missing: ['The tunnel was deleted in Cloudflare.', 'Remove the tunnel on myowndatacenter.com and create it again. The connector stays off until then.'],
	tunnel_mismatch: ['The tunnel no longer matches its record on myowndatacenter.com, so the website refused it.', 'Remove the tunnel on myowndatacenter.com and create it again.'],
	unsafe: ['The website asked for a tunnel setup this version doesn’t recognise, so the connector stays off.', 'Update My Own Data Center, then press Check now.'],
	unprotected: ['Your address is routed to this server, but this server couldn’t confirm that Cloudflare Access is in front of it, so the connector stays off.', 'Check the Access protection for your address on myowndatacenter.com, then press Check now.'],
	token_failed: ['Couldn’t get the tunnel key from myowndatacenter.com after 3 tries.', 'Wait a few minutes, then press Try again.'],
	bad_request: ['The website didn’t accept this server’s tunnel request.', 'Update My Own Data Center, then press Try again.'],
}
const PROVISIONING = {
	provisioning: 'The tunnel is still being set up on myowndatacenter.com.',
	failed: 'Setting up the tunnel failed on myowndatacenter.com. Remove it there and create it again.',
	deleting: 'The tunnel is being removed on myowndatacenter.com.',
}
const CONNECTOR_ERROR = {
	tunnel_missing: 'Cloudflare no longer has this tunnel.',
	tunnel_mismatch: 'The tunnel in Cloudflare doesn’t match the website’s record.',
	cloudflare_permission: 'myowndatacenter.com can’t read the tunnel’s health from Cloudflare right now.',
	cloudflare_error: 'Cloudflare didn’t answer the website’s health check.',
	network: 'myowndatacenter.com couldn’t reach Cloudflare for the health check.',
	unconfigured: 'myowndatacenter.com isn’t set up to check tunnel health right now.',
}

export function parseVersion(text) {
	const m = /(\d{4})\.(\d{1,2})\.(\d{1,3})/.exec(String(text ?? ''))
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
export const versionAtLeast = (v, min = MIN_VERSION) => !!v && (v[0] - min[0] || v[1] - min[1] || v[2] - min[2]) >= 0

function defaultSh(cmd, args, {timeout = 30_000} = {}) {
	return new Promise((resolve) => {
		execFile(cmd, args, {timeout, maxBuffer: 1024 * 1024, env: process.env}, (err, stdout, stderr) => {
			resolve({ok: !err, code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, missing: err?.code === 'ENOENT', out: String(stdout ?? ''), err: String(stderr ?? '')})
		})
	})
}

const archName = () => ({x64: 'amd64', arm64: 'arm64'})[process.arch] ?? null

export function unitText({bin, config, token}) {
	const q = (p) => `"${String(p).replace(/(["\\])/g, '\\$1')}"`
	return `[Unit]
Description=MODC Connect tunnel connector (cloudflared)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=10
ConditionFileNotEmpty=${token}

[Service]
Type=simple
ExecStart=/usr/bin/env -i HOME=%h PATH=/usr/local/bin:/usr/bin:/bin ${q(bin)} tunnel --no-autoupdate --config ${q(config)} run --token-file ${q(token)}
Restart=on-failure
RestartSec=15
NoNewPrivileges=yes
UMask=0077

[Install]
WantedBy=default.target
`
}

export const CONFIG_TEXT = `no-autoupdate: true
`

export const PROBE_PATHS = ['/api/health', '/api/prefs', '/api/rpc/user.get']
const BLOCKED_STATUS = new Set([404, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530])
export function probeAnswer(res) {
	const loc = res.headers?.get?.('location') ?? ''
	const gate = res.headers?.get?.('x-modc-gate') ?? null
	if ([301, 302, 303, 307, 308].includes(res.status) && isAccessLogin(loc)) return 'access'
	if (res.status === 401 && gate === 'sso_only') return 'gate'
	if (BLOCKED_STATUS.has(res.status) && gate === null) return 'blocked'
	return 'exposed'
}
export const isAccessLogin = (location) => {
	try {
		const u = new URL(location)
		return u.protocol === 'https:' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i.test(u.hostname) && u.pathname.startsWith('/cdn-cgi/access/login')
	} catch {
		return false
	}
}

const DNS_FAILURE = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'ENODATA', 'EAI_NODATA'])
export const isDnsFailure = (e) => DNS_FAILURE.has(String(e?.cause?.code ?? e?.code ?? ''))
const PUBLIC_DNS = ['1.1.1.1', '1.0.0.1']

export function publicDnsFetch(url, {timeoutMs = 15_000} = {}) {
	const resolver = new Resolver({timeout: 5_000, tries: 2})
	resolver.setServers(PUBLIC_DNS)
	const lookup = (host, opts, cb) =>
		resolver.resolve4(host, (err, addrs) => {
			if (err || !addrs?.length) return cb(err ?? Object.assign(new Error(`no address for ${host}`), {code: 'ENOTFOUND'}))
			return opts?.all ? cb(null, addrs.map((address) => ({address, family: 4}))) : cb(null, addrs[0], 4)
		})
	return new Promise((resolve, reject) => {
		const req = https.request(url, {method: 'GET', lookup, headers: {accept: 'application/json'}}, (res) => {
			res.resume()
			resolve({status: res.statusCode ?? 0, headers: {get: (k) => {
				const v = res.headers[String(k).toLowerCase()]
				return Array.isArray(v) ? v[0] ?? null : v ?? null
			}}})
		})
		req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timed out'), {code: 'ETIMEDOUT'})))
		req.on('error', reject)
		req.end()
	})
}

function validState(v) {
	return plainObject(v)
}

export function createTunnel({
	dir,
	apiBase,
	credential,
	onRevoked,
	fetchImpl = fetch,
	sh = defaultSh,
	now = () => Date.now(),
	autoStart = true,
	unitDir = join(process.env.XDG_CONFIG_HOME || join(os.homedir(), '.config'), 'systemd', 'user'),
	systemPaths = ['/usr/bin/cloudflared', '/usr/local/bin/cloudflared'],
	arch = archName(),
	log = (m) => console.error(m),
	random = Math.random,
	pinned = PINNED,
	publicFetch = null,
}) {
	const base = String(apiBase).replace(/\/+$/, '').replace(/\/api\/public\/cloud$/, '')
	if (!/^https:\/\//.test(base)) throw new Error('MODC Connect needs an https address')
	const stateFile = join(dir, 'tunnel.json')
	const tokenFile = join(dir, 'tunnel.token')
	const configFile = join(dir, 'cloudflared.yml')
	const binDir = join(dir, 'bin')
	const managedBin = join(binDir, 'cloudflared')
	const unitFile = join(unitDir, UNIT)

	let state = {enabled: false}
	let live = {problem: null, tokenTries: 0, nextAt: null, startedAt: null, installing: false, lastCheckAt: null, binary: null, others: null}
	let timer = null
	let closed = false
	let busy = Promise.resolve()
	const serial = (fn) => {
		const run = busy.then(fn, fn)
		busy = run.catch(() => {})
		return run
	}

	const save = async () => {
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(dir, 0o700)
		await writeAtomic(stateFile, JSON.stringify(state, null, '\t'), {mode: 0o600})
	}

	const ready = (async () => {
		const got = await readJsonState(stateFile, {validate: validState, label: 'connect', log: (m) => log(m)})
		if (got.status === 'ok') state = {enabled: false, ...got.value}
		const st = await stat(tokenFile).catch(() => null)
		if (st && (st.mode & 0o077) !== 0) await chmod(tokenFile, 0o600).catch(() => {})
	})()

	async function versionOf(bin) {
		const r = await sh(bin, ['--version'], {timeout: 15_000})
		if (!r.ok) return null
		return parseVersion(r.out || r.err)
	}
	async function binary(refresh = false) {
		if (live.binary && !refresh) return live.binary
		const found = []
		for (const [path, source] of [[managedBin, 'managed'], ...systemPaths.map((p) => [p, 'system'])]) {
			if (!(await stat(path).catch(() => null))) continue
			const v = await versionOf(path)
			if (v) found.push({path, source, version: v.join('.'), compatible: versionAtLeast(v)})
		}
		const pick = found.find((b) => b.compatible) ?? found[0] ?? null
		live.binary = pick ? {...pick, installed: true} : {installed: false, compatible: false, version: null, source: null}
		return live.binary
	}

	async function install() {
		await ready
		if (live.installing) throw new RpcError('CONFLICT', 'cloudflared is already being installed')
		const want = pinned.sha256[arch]
		if (!want) throw new RpcError('PRECONDITION_FAILED', `There’s no cloudflared build for this processor (${process.arch})`)
		live.installing = true
		const tmp = join(binDir, `.cloudflared.${randomBytes(6).toString('hex')}.part`)
		try {
			await mkdir(binDir, {recursive: true, mode: 0o700})
			const res = await fetchImpl(pinned.url(arch), {method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000)}).catch(() => null)
			if (!res?.ok || !res.body) throw new RpcError('BAD_GATEWAY', 'Couldn’t download cloudflared from GitHub. Check this server’s internet connection and try again.')
			const hash = createHash('sha256')
			let size = 0
			const count = new Transform({
				transform(chunk, _e, cb) {
					size += chunk.length
					if (size > pinned.maxBytes) return cb(new Error('too big'))
					hash.update(chunk)
					cb(null, chunk)
				},
			})
			const body = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body
			await pipeline(body, count, createWriteStream(tmp, {mode: 0o700})).catch(() => {
				throw new RpcError('BAD_GATEWAY', 'The cloudflared download didn’t finish. Try again.')
			})
			if (hash.digest('hex') !== want) throw new RpcError('BAD_GATEWAY', 'The downloaded cloudflared didn’t match Cloudflare’s published build, so it wasn’t installed.')
			await chmod(tmp, 0o755)
			const v = await versionOf(tmp)
			if (!versionAtLeast(v)) throw new RpcError('BAD_GATEWAY', 'The downloaded cloudflared didn’t run on this computer.')
			await rename(tmp, managedBin)
			log(`[connect] installed cloudflared ${v.join('.')}`)
			await binary(true)
			return status()
		} finally {
			live.installing = false
			await rm(tmp, {force: true}).catch(() => {})
		}
	}

	const ctl = (...args) => sh('systemctl', ['--user', ...args], {timeout: 30_000})
	async function serviceState() {
		const r = await ctl('show', UNIT, '-p', 'ActiveState', '-p', 'SubState', '-p', 'NRestarts', '-p', 'UnitFileState', '-p', 'ActiveEnterTimestamp')
		const kv = Object.fromEntries(
			r.out
				.split('\n')
				.filter((l) => l.includes('='))
				.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
		)
		const since = Date.parse(kv.ActiveEnterTimestamp ?? '')
		return {active: kv.ActiveState ?? 'unknown', sub: kv.SubState ?? '', restarts: Number(kv.NRestarts) || 0, enabled: kv.UnitFileState === 'enabled', since: Number.isFinite(since) ? since : null}
	}
	async function writeUnit(bin) {
		await mkdir(dir, {recursive: true, mode: 0o700})
		await writeAtomic(configFile, CONFIG_TEXT, {mode: 0o600})
		const text = unitText({bin, config: configFile, token: tokenFile})
		const had = await readFile(unitFile, 'utf8').catch(() => null)
		if (had === text) return false
		await mkdir(unitDir, {recursive: true})
		await writeAtomic(unitFile, text, {mode: 0o644})
		await ctl('daemon-reload')
		return true
	}
	async function startService(restart) {
		const bin = await binary(true)
		if (!bin.compatible) {
			live.problem = 'cloudflared'
			return false
		}
		const changed = await writeUnit(bin.path)
		await ctl('enable', UNIT)
		const r = await ctl(restart || changed ? 'restart' : 'start', UNIT)
		live.startedAt = now()
		if (!r.ok) {
			live.problem = 'service'
			log('[connect] the tunnel connector service didn’t start')
			return false
		}
		return true
	}
	async function stopService() {
		const had = await stat(unitFile).catch(() => null)
		if (!had) return
		await ctl('disable', '--now', UNIT)
		live.startedAt = null
	}
	async function removeUnit() {
		await stopService()
		if (await stat(unitFile).catch(() => null)) {
			await rm(unitFile, {force: true})
			await ctl('daemon-reload')
		}
	}
	async function wipeToken() {
		const st = await stat(tokenFile).catch(() => null)
		if (!st) return
		try {
			const fh = await open(tokenFile, 'r+')
			try {
				await fh.write(Buffer.alloc(st.size, 0), 0, st.size, 0)
				await fh.sync()
			} finally {
				await fh.close()
			}
		} catch {}
		await rm(tokenFile, {force: true})
	}
	async function writeToken(token) {
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(dir, 0o700)
		await writeAtomic(tokenFile, token, {mode: 0o600})
	}
	async function others() {
		const names = new Set()
		for (const scope of [['--user'], []]) {
			const r = await sh('systemctl', [...scope, 'list-units', '--all', '--plain', '--no-legend', '--type=service', 'cloudflared*'], {timeout: 15_000})
			for (const line of r.out.split('\n')) {
				const name = line.trim().split(/\s+/)[0]
				if (name && name !== UNIT && /^cloudflared[\w@.-]*\.service$/.test(name)) names.add(`${scope.length ? 'user' : 'system'}:${name}`)
			}
		}
		live.others = [...names]
		return live.others
	}

	async function call(method, path, body) {
		const cred = credential()
		if (!cred) throw Object.assign(new Error('unpaired'), {unpaired: true})
		const headers = {accept: 'application/json', authorization: `Bearer ${cred}`}
		if (body !== undefined) headers['content-type'] = 'application/json'
		let res
		try {
			res = await fetchImpl(`${base}${path}`, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)})
		} catch {
			throw Object.assign(new Error('network'), {network: true})
		}
		let parsed = null
		try {
			const text = await res.text()
			parsed = text ? JSON.parse(text) : null
		} catch {}
		const ra = Number(res.headers?.get?.('retry-after'))
		return {status: res.status, body: plainObject(parsed) ? parsed : null, error: plainObject(parsed) ? String(parsed.error ?? '') : '', retryAfter: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 6 * 3600) : null}
	}

	function schedule(ms) {
		if (timer) clearTimeout(timer)
		timer = null
		live.nextAt = null
		if (closed || !credential()) return
		live.nextAt = now() + ms
		if (!autoStart) return
		timer = setTimeout(() => {
			timer = null
			serial(step).catch((e) => log(`[connect] tunnel check failed: ${e?.message ?? 'error'}`))
		}, ms)
		timer.unref?.()
	}

	async function shutDown(block, detail) {
		await stopService()
		await wipeToken()
		state.tokenIssuedAt = null
		state.block = block ? {code: block, at: now(), ...(detail ? {detail: String(detail).slice(0, 200)} : {})} : null
		if (block && block !== 'token_failed' && block !== 'bad_request') state.snapshot = null
		live.tokenTries = 0
		await save()
	}

	async function handleStop(r) {
		if (r.status === 401) {
			await shutDown(null)
			log('[connect] the website no longer accepts this device; the tunnel connector was stopped')
			Promise.resolve()
				.then(() => onRevoked?.(r.error || 'invalid_credential'))
				.catch(() => {})
			return true
		}
		if (r.status === 403 || r.status === 404) {
			const code = r.status === 404 ? 'no_tunnel' : ['not_allowed', 'not_connector', 'data_center_mismatch'].includes(r.error) ? r.error : 'not_allowed'
			await shutDown(code)
			schedule(code === 'not_allowed' ? STATUS_NOT_ALLOWED_MS : STATUS_BLOCKED_MS)
			return true
		}
		if (r.status === 409 && (r.error === 'tunnel_missing' || r.error === 'tunnel_mismatch')) {
			await shutDown(r.error)
			schedule(STATUS_BLOCKED_MS)
			return true
		}
		return false
	}

	async function probeSafe(hostname) {
		const seen = new Set()
		let viaPublicDns = false
		for (const path of PROBE_PATHS) {
			let res
			const url = `https://${hostname}${path}`
			try {
				res = viaPublicDns ? await publicFetch(url) : await fetchImpl(url, {method: 'GET', redirect: 'manual', headers: {accept: 'application/json'}, signal: AbortSignal.timeout(15_000)})
			} catch (e) {
				let err = e
				if (!viaPublicDns && publicFetch && isDnsFailure(e)) {
					viaPublicDns = true
					try {
						res = await publicFetch(url)
					} catch (e2) {
						err = e2
					}
				}
				if (!res) {
					const why = String(err?.cause?.code ?? err?.code ?? err?.name ?? 'error').slice(0, 40)
					return {ok: false, code: 'unverified', detail: `couldn’t reach ${url} (${why}${viaPublicDns ? ', also through public DNS' : ''})`}
				}
			}
			res.body?.cancel?.().catch?.(() => {})
			const answer = probeAnswer(res)
			if (answer === 'exposed') return {ok: false, code: 'unprotected', detail: `${path} answered HTTP ${res.status} without asking anyone to sign in`}
			seen.add(answer)
		}
		return {ok: true, seen: [...seen].sort(), ...(viaPublicDns ? {viaPublicDns: true} : {})}
	}
	async function ingressPolicy(snap) {
		if (snap.ingress === 'deny_all' && snap.remoteAccess !== true) return {ok: true, mode: 'deny_all'}
		const ssoOnly = snap.protectionMode === 'modc_sso' && snap.contractVersion === 2
		const contractOk = snap.protectionMode == null || (snap.protectionMode === 'cloudflare_access' && snap.contractVersion === 1) || ssoOnly
		if (snap.ingress === 'protected_route' && snap.remoteAccess === true && snap.remoteState === 'enabled' && snap.hostname && contractOk) {
			const p = await probeSafe(snap.hostname)
			return p.ok ? {ok: true, mode: 'protected_route', hostname: snap.hostname, at: now(), seen: p.seen} : p
		}
		return {ok: false, code: 'unsafe', detail: `ingress “${snap.ingress ?? 'none'}”, remote access ${snap.remoteAccess === true ? 'on' : 'off'}`}
	}

	const backoff = (tries, retryAfter, baseMs) => Math.max((retryAfter ?? 0) * 1000, baseMs * 2 ** Math.max(0, tries - 1) * (0.8 + 0.4 * random()))

	async function fetchToken() {
		const hourAgo = now() - 3600_000
		state.tokenFetches = (state.tokenFetches ?? []).filter((t) => t > hourAgo)
		if (state.tokenFetches.length >= TOKEN_LOCAL_LIMIT) {
			live.problem = 'token_wait'
			schedule(state.tokenFetches[0] + 3600_000 - now() + 1000)
			return false
		}
		state.tokenFetches.push(now())
		live.tokenTries += 1
		let r
		try {
			r = await call('POST', '/api/public/cloud/tunnel/token', {})
		} catch (e) {
			if (e.unpaired) return false
			return retryToken(null, 30_000)
		}
		if (r.status === 200) {
			const b = r.body ?? {}
			const shapeOk = b.token_type === 'cloudflared_tunnel_token' && typeof b.tunnel_token === 'string' && TOKEN_RE.test(b.tunnel_token) && UUID.test(String(b.tunnel_id)) && HOST_RE.test(String(b.hostname))
			if (!shapeOk) return retryToken(null, 60_000)
			const denyAll = b.ingress === 'deny_all' && b.remote_access === false
			const protectedOk = b.ingress === 'protected_route' && b.remote_access === true && live.policy?.ok && live.policy.mode === 'protected_route' && live.policy.hostname === String(b.hostname).toLowerCase()
			if (!denyAll && !protectedOk) {
				await shutDown('unsafe', `token answer: ingress “${String(b.ingress ?? 'none').slice(0, 40)}”`)
				log('[connect] refused a tunnel setup that wasn’t checked')
				return false
			}
			await writeToken(b.tunnel_token)
			const issued = Date.parse(b.issued_at)
			state.tokenIssuedAt = Number.isFinite(issued) ? issued : now()
			state.tunnelId = b.tunnel_id
			state.hostname = b.hostname
			if (UUID.test(String(b.data_center_id))) state.dataCenterId = b.data_center_id
			state.block = null
			live.tokenTries = 0
			live.problem = null
			await save()
			log('[connect] got the tunnel key')
			return true
		}
		if (await handleStop(r)) return false
		if (r.status === 409 && r.error === 'tunnel_busy') return retryToken(r.retryAfter, 90_000)
		if (r.status === 409) return retryToken(r.retryAfter, 120_000)
		if (r.status === 429 || r.status >= 500) return retryToken(r.retryAfter, 60_000)
		await shutDown('bad_request')
		return false
	}
	async function retryToken(retryAfter, baseMs) {
		await save()
		if (live.tokenTries >= TOKEN_TRIES) {
			live.problem = null
			state.block = {code: 'token_failed', at: now()}
			await save()
			schedule(STATUS_EVERY_MS)
			return false
		}
		live.problem = 'token_retry'
		schedule(backoff(live.tokenTries, retryAfter, baseMs))
		return false
	}

	async function step() {
		if (closed || !credential()) return
		live.lastCheckAt = now()
		live.nextAt = null
		let r
		try {
			r = await call('GET', '/api/public/cloud/tunnel/status')
		} catch (e) {
			if (e.unpaired) return
			live.problem = 'offline'
			return schedule(state.enabled ? STATUS_EVERY_MS : STATUS_IDLE_MS)
		}
		if (r.status === 429) {
			live.problem = 'rate_limited'
			return schedule(Math.max(60_000, (r.retryAfter ?? 60) * 1000))
		}
		if (await handleStop(r)) return
		if (r.status !== 200 || !r.body) {
			live.problem = 'unavailable'
			return schedule(state.enabled ? STATUS_EVERY_MS : STATUS_IDLE_MS)
		}
		live.problem = null
		const snap = snapshot(r.body)
		state.snapshot = snap
		if (snap.hostname) state.hostname = snap.hostname
		if (snap.healthy && state.enabled) state.lastHealthyAt = now()
		const policy = await ingressPolicy(snap)
		live.policy = policy
		if (!policy.ok && policy.code === 'unverified') {
			if (live.problem !== 'protection_unverified' || live.unverifiedDetail !== policy.detail) log(`[connect] connector paused: ${policy.detail}`)
			live.problem = 'protection_unverified'
			live.unverifiedDetail = policy.detail
			await stopService()
			await save()
			return schedule(STATUS_EVERY_MS)
		}
		if (!policy.ok) {
			await shutDown(policy.code, policy.detail)
			return schedule(STATUS_EVERY_MS)
		}
		if (state.block && state.block.code !== 'token_failed') state.block = null
		await save()

		if (!state.enabled) {
			await stopService()
			return schedule(STATUS_IDLE_MS)
		}
		if (snap.provisioning !== 'active') {
			if (snap.provisioning === 'deleting') await shutDown(null)
			return schedule(STATUS_EVERY_MS)
		}
		if (state.block?.code === 'token_failed') return schedule(STATUS_EVERY_MS)

		const haveToken = !!(await stat(tokenFile).catch(() => null)) && !!state.tokenIssuedAt
		const rotated = snap.rotatedAt && state.tokenIssuedAt && snap.rotatedAt > state.tokenIssuedAt
		const svc = await serviceState()
		const stuck = svc.active === 'active' && !snap.healthy && live.startedAt && now() - live.startedAt > STUCK_MS && (!state.tokenIssuedAt || now() - state.tokenIssuedAt > 3600_000)
		if (!haveToken || rotated || stuck) {
			if (rotated) log('[connect] the tunnel’s credentials were rotated; getting the new key')
			if (!(await fetchToken())) {
				if (!live.nextAt) schedule(STATUS_EVERY_MS)
				return
			}
			await startService(true)
			return schedule(AFTER_START_MS)
		}
		if (svc.active !== 'active' && svc.active !== 'activating') {
			await startService(false)
			return schedule(AFTER_START_MS)
		}
		if (!live.startedAt) live.startedAt = svc.since ?? now()
		return schedule(STATUS_EVERY_MS)
	}

	function snapshot(b) {
		const p = plainObject(b.provisioning) ? b.provisioning : {}
		const c = plainObject(b.connector) ? b.connector : {}
		const ra = plainObject(b.remote_access) ? b.remote_access : {}
		const cr = plainObject(b.credentials) ? b.credentials : {}
		const health = ['healthy', 'degraded', 'down', 'inactive', 'unknown'].includes(c.health) ? c.health : 'unknown'
		const t = (v) => {
			const n = Date.parse(v)
			return Number.isFinite(n) ? n : null
		}
		return {
			checkedAt: t(b.checked_at) ?? now(),
			provisioning: ['provisioning', 'active', 'failed', 'deleting'].includes(p.status) ? p.status : 'unknown',
			hostname: HOST_RE.test(String(p.hostname ?? '')) ? String(p.hostname).toLowerCase() : null,
			provisionedAt: t(p.provisioned_at),
			health,
			healthy: health === 'healthy' || health === 'degraded',
			connections: Number.isInteger(c.connections) && c.connections >= 0 ? c.connections : 0,
			colos: Array.isArray(c.colos) ? c.colos.filter((x) => typeof x === 'string' && /^[a-z0-9-]{2,12}$/i.test(x)).slice(0, 8) : [],
			clientVersion: typeof c.client_version === 'string' && c.client_version.length <= 40 ? c.client_version : null,
			connectedSince: t(c.connected_since),
			connectorError: typeof c.error === 'string' && CONNECTOR_ERROR[c.error] ? c.error : null,
			remoteAccess: ra.enabled === true ? true : ra.enabled === false ? false : null,
			remoteState: typeof ra.state === 'string' ? ra.state.slice(0, 40) : null,
			protectionMode: plainObject(ra.security) && typeof ra.security.protection_mode === 'string' ? ra.security.protection_mode : null,
			contractVersion: plainObject(ra.security) ? ra.security.contract_version : null,
			ingress: typeof ra.ingress === 'string' ? ra.ingress : null,
			rotatedAt: t(cr.secret_rotated_at),
			rotationRequired: cr.rotation_required === true,
			lastTokenIssuedAt: t(cr.last_token_issued_at),
		}
	}

	async function status() {
		const bin = live.binary ?? (await binary())
		const svc = (await stat(unitFile).catch(() => null)) ? await serviceState() : {active: 'inactive', sub: '', restarts: 0, enabled: false, since: null}
		const s = state.snapshot ?? null
		const block = state.block && BLOCKS[state.block.code] ? {code: state.block.code, message: BLOCKS[state.block.code][0], recovery: BLOCKS[state.block.code][1], detail: state.block.detail ?? null, at: state.block.at} : null
		let health = s?.health ?? null
		const connecting = state.enabled && svc.active === 'active' && !s?.healthy && live.startedAt && now() - live.startedAt < 3 * 60_000
		return {
			enabled: !!state.enabled,
			hostname: state.hostname ?? s?.hostname ?? null,
			provisioning: s?.provisioning ?? null,
			provisioningNote: s && PROVISIONING[s.provisioning] ? PROVISIONING[s.provisioning] : null,
			health: connecting ? 'connecting' : health,
			connections: s?.connections ?? 0,
			colos: s?.colos ?? [],
			connectedSince: s?.connectedSince ?? null,
			connectorError: s?.connectorError ? CONNECTOR_ERROR[s.connectorError] : null,
			lastHealthyAt: state.lastHealthyAt ?? null,
			checkedAt: s?.checkedAt ?? null,
			remoteAccess: s?.remoteAccess === true,
			ingress: s?.ingress ?? 'deny_all',
			accessVerified: live.policy?.ok === true && live.policy.mode === 'protected_route',
			rotatedAt: s?.rotatedAt ?? null,
			rotationRequired: s?.rotationRequired ?? false,
			tokenIssuedAt: state.tokenIssuedAt ?? null,
			block,
			problem: live.problem,
			problemDetail: live.problem === 'protection_unverified' ? live.unverifiedDetail ?? null : null,
			nextCheckAt: live.nextAt,
			cloudflared: {installed: bin.installed, version: bin.version, compatible: bin.compatible, source: bin.source, installable: !!pinned.sha256[arch], pinnedVersion: pinned.version, minimum: MIN_VERSION.join('.'), installing: live.installing},
			service: {state: svc.active, since: svc.since, restarts: svc.restarts, failing: svc.active === 'failed' || svc.restarts >= 5, running: svc.active === 'active' || svc.active === 'activating'},
			others: live.others ?? [],
		}
	}

	async function enable() {
		await ready
		return serial(async () => {
			if (!credential()) throw new RpcError('PRECONDITION_FAILED', 'Connect this server to myowndatacenter.com first')
			const bin = await binary(true)
			if (!bin.compatible) throw new RpcError('PRECONDITION_FAILED', bin.installed ? `This computer’s cloudflared (${bin.version}) is too old. Install the newer one here.` : 'Install cloudflared first')
			state.enabled = true
			delete state.ownerOff
			if (state.block?.code === 'token_failed' || state.block?.code === 'bad_request') state.block = null
			live.tokenTries = 0
			await save()
			await others()
			await step()
			return status()
		})
	}
	async function disable() {
		await ready
		return serial(async () => {
			state.enabled = false
			state.ownerOff = true
			await removeUnit()
			await wipeToken()
			state.tokenIssuedAt = null
			live.problem = null
			await save()
			schedule(STATUS_IDLE_MS)
			return status()
		})
	}
	async function check() {
		await ready
		return serial(async () => {
			if (!credential()) throw new RpcError('PRECONDITION_FAILED', 'Connect this server to myowndatacenter.com first')
			if (live.lastCheckAt && now() - live.lastCheckAt < 15_000) throw new RpcError('TOO_MANY_REQUESTS', `Checked ${Math.round((now() - live.lastCheckAt) / 1000)} seconds ago. Try again in a few seconds.`)
			if (state.block?.code === 'token_failed' || state.block?.code === 'bad_request' || state.block?.code === 'unsafe' || state.block?.code === 'unprotected') state.block = null
			live.tokenTries = 0
			await binary(true)
			await others()
			await step()
			return status()
		})
	}
	async function teardown() {
		await ready
		return serial(async () => {
			await removeUnit()
			await wipeToken()
			state = {enabled: false}
			live = {...live, problem: null, tokenTries: 0, startedAt: null}
			if (timer) clearTimeout(timer)
			timer = null
			live.nextAt = null
			await save()
		})
	}
	async function autoEnable() {
		await ready
		if (!credential() || state.enabled || state.ownerOff) return null
		try {
			const bin = await binary(true)
			if (!bin.compatible) await install()
			const s = await enable()
			log('[connect] the connector turned on by itself after pairing')
			return s
		} catch (e) {
			log(`[connect] the connector couldn’t turn on by itself (${String(e?.message ?? e).slice(0, 120)}); turn it on in System → MODC Cloud Connect`)
			return null
		}
	}
	async function begin(delay = 10_000) {
		await ready
		if (!credential()) {
			if (state.enabled || (await stat(unitFile).catch(() => null))) await teardown()
			return
		}
		schedule(delay)
	}

	return {
		ready,
		status: async () => (await ready, status()),
		enable,
		disable,
		autoEnable,
		check,
		install,
		teardown,
		begin,
		tick: async () => (await ready, serial(step)),
		files: {tokenFile, unitFile, configFile, managedBin},
		close() {
			closed = true
			if (timer) clearTimeout(timer)
			timer = null
		},
	}
}
