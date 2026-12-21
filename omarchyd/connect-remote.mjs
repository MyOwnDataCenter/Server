import {join} from 'node:path'

import {plainObject, readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

const POLL_MS = 30_000
const TROUBLE_MS = 60_000
const STALE_MS = 10 * 60_000
const TIMEOUT_MS = 20_000

export const REMOTE_ACCESS_FIELDS = {
	apiVersion: 'api_version',
	state: 'state',
	enabled: 'enabled',
	selectedConnector: 'selected_connector',
	configVersion: 'config_version',
	hostname: 'hostname',
	deviceId: 'device_id',
	dataCenterId: 'data_center_id',
	audience: 'access.audience',
	issuer: 'access.issuer',
	certsUrl: 'access.certs_url',
	algorithms: 'access.algorithms',
	jwtHeader: 'access.jwt_header',
	connectorValidated: 'connector_validation',
	rotationRequired: 'credentials.rotation_required',
	contractVersion: 'security.contract_version',
	protectionMode: 'security.protection_mode',
	origin: 'origin',
	sso: 'sso',
}

export function parseRemoteAccess(body, fields = REMOTE_ACCESS_FIELDS) {
	if (!fields || !plainObject(body)) return null
	const get = (k) => (fields[k] ? fields[k].split('.').reduce((o, p) => (plainObject(o) ? o[p] : undefined), body) : undefined)
	const out = {
		state: get('state'),
		configVersion: get('configVersion'),
		hostname: get('hostname'),
		deviceId: get('deviceId'),
		dataCenterId: get('dataCenterId'),
		audience: get('audience'),
		issuer: get('issuer'),
		certsUrl: get('certsUrl'),
		connectorValidated: get('connectorValidated'),
		apiVersion: get('apiVersion'),
		enabled: get('enabled'),
		selectedConnector: get('selectedConnector'),
		algorithms: get('algorithms'),
		jwtHeader: get('jwtHeader'),
		rotationRequired: get('rotationRequired'),
		contractVersion: get('contractVersion'),
		protectionMode: get('protectionMode'),
		origin: get('origin'),
		sso: plainObject(get('sso')) ? get('sso') : null,
	}
	if (typeof out.state !== 'string' || out.state.length > 40) return null
	if (fields.apiVersion && out.apiVersion !== 1) return null
	if (fields.configVersion && !Number.isInteger(out.configVersion)) return null
	if (out.hostname != null && (typeof out.hostname !== 'string' || !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(out.hostname))) return null
	return out
}

export const DISABLE_WARNING =
	'myowndatacenter.com couldn’t confirm that remote access was switched off. This server has blocked remote access itself and stopped its connector, so nothing gets in. Try the cloud-side switch-off again when you can.'

export function createRemoteAccess({
	dir,
	apiBase,
	credential,
	deviceId,
	onRevoked,
	stopConnector,
	fields = REMOTE_ACCESS_FIELDS,
	fetchImpl = fetch,
	now = () => Date.now(),
	autoStart = true,
	log = (m) => console.error(m),
}) {
	const base = String(apiBase).replace(/\/+$/, '')
	if (!/^https:\/\//.test(base)) throw new Error('MODC Connect needs an https address')
	const file = join(dir, 'remote.json')
	let state = {settings: null, syncedAt: null, blocked: null, warning: null}
	let live = {problem: null, nextAt: null, lastTry: null}
	const listeners = new Set()
	let timer = null
	let closed = false
	let busy = Promise.resolve()
	const serial = (fn) => {
		const run = busy.then(fn, fn)
		busy = run.catch(() => {})
		return run
	}
	const save = () => writeAtomic(file, JSON.stringify(state, null, '\t'), {mode: 0o600})
	const ready = (async () => {
		const got = await readJsonState(file, {validate: plainObject, label: 'connect', log})
		if (got.status === 'ok') state = {settings: null, syncedAt: null, blocked: null, warning: null, ...got.value}
	})()

	async function call(method, body) {
		const cred = credential()
		if (!cred) throw Object.assign(new Error('unpaired'), {unpaired: true})
		let res
		try {
			res = await fetchImpl(`${base}/remote-access`, {
				method,
				headers: {accept: 'application/json', authorization: `Bearer ${cred}`, ...(body ? {'content-type': 'application/json'} : {})},
				body: body ? JSON.stringify(body) : undefined,
				redirect: 'error',
				signal: AbortSignal.timeout(TIMEOUT_MS),
			})
		} catch {
			throw Object.assign(new Error('network'), {network: true})
		}
		let parsed = null
		try {
			const t = await res.text()
			parsed = t ? JSON.parse(t) : null
		} catch {}
		const ra = Number(res.headers?.get?.('retry-after'))
		return {status: res.status, body: plainObject(parsed) ? parsed : null, error: plainObject(parsed) ? String(parsed.error ?? parsed.code ?? '') : '', retryAfter: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) : null}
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
			serial(poll).catch(() => {})
		}, ms)
		timer.unref?.()
	}

	async function poll() {
		if (closed || !credential()) return
		live.lastTry = now()
		let r
		try {
			r = await call('GET')
		} catch (e) {
			if (e.unpaired) return
			live.problem = 'offline'
			return schedule(TROUBLE_MS)
		}
		if (r.status === 401) {
			Promise.resolve()
				.then(() => onRevoked?.())
				.catch(() => {})
			return
		}
		if (r.status === 429) {
			live.problem = 'rate_limited'
			return schedule(Math.max(TROUBLE_MS, (r.retryAfter ?? 60) * 1000))
		}
		if (r.status !== 200) {
			live.problem = r.status >= 500 ? 'unavailable' : 'error'
			return schedule(r.status >= 500 ? TROUBLE_MS : POLL_MS)
		}
		const parsed = parseRemoteAccess(r.body, fields)
		if (!parsed) {
			live.problem = fields ? 'unreadable' : 'contract_pending'
			return schedule(POLL_MS)
		}
		if (parsed.deviceId && deviceId() && parsed.deviceId !== deviceId()) {
			live.problem = 'other_device'
			return schedule(POLL_MS)
		}
		const changed = state.settings?.configVersion !== parsed.configVersion
		state.settings = parsed
		state.syncedAt = now()
		live.problem = null
		await save()
		if (changed) log('[connect] remote-access settings changed')
		for (const fn of listeners) Promise.resolve(fn(parsed, changed)).catch(() => {})
		schedule(POLL_MS)
	}

	async function disable() {
		await ready
		return serial(async () => {
			let r = null
			try {
				r = await call('POST', {action: 'disable'})
			} catch (e) {
				if (e.unpaired) throw new RpcError('PRECONDITION_FAILED', 'This server isn’t connected to myowndatacenter.com')
			}
			const verified = r?.status === 200 && r.body?.state === 'disabled' && r.body?.verified === true
			if (verified) {
				state.warning = null
				state.blocked = null
				if (state.settings) state.settings = {...state.settings, state: 'disabled'}
				state.syncedAt = now()
				await save()
				log('[connect] remote access disabled (confirmed by the website)')
				return {verified: true}
			}
			state.blocked = {at: now(), reason: r?.error || (r ? `http_${r.status}` : 'offline')}
			state.warning = {kind: 'disable_unverified', at: now()}
			await save()
			await stopConnector?.().catch(() => log('[connect] couldn’t stop the connector'))
			log('[connect] remote access blocked on this server; the website didn’t confirm the switch-off')
			return {verified: false}
		})
	}

	async function allowAgain() {
		await ready
		return serial(async () => {
			state.blocked = null
			state.warning = null
			await save()
			schedule(0)
		})
	}

	function gate() {
		const s = state.settings
		const ssoOnly = s?.contractVersion === 2 && s?.protectionMode === 'modc_sso' && s?.sso?.stage === 'sso_only' && s?.sso?.enabled === true && s?.origin === 'http://127.0.0.1:7781'
		const accessMode = s?.protectionMode === 'cloudflare_access' && s?.contractVersion === 1 && Array.isArray(s?.algorithms) && s.algorithms.includes('RS256') && String(s?.jwtHeader ?? '').toLowerCase() === 'cf-access-jwt-assertion'
		return {
			enabled: s?.state === 'enabled' && s?.enabled === true && s?.selectedConnector === true && s?.rotationRequired !== true,
			verified: ssoOnly || accessMode,
			mode: ssoOnly ? 'modc_sso' : accessMode ? 'cloudflare_access' : null,
			configVersion: s?.configVersion ?? null,
			blocked: !!state.blocked,
			syncedAt: state.syncedAt,
			hostname: s?.hostname ?? null,
			audience: s?.audience ?? null,
			issuer: s?.issuer ?? null,
			certsUrl: s?.certsUrl ?? null,
		}
	}

	function status() {
		const s = state.settings
		const stale = !state.syncedAt || now() - state.syncedAt > STALE_MS
		return {
			state: s?.state ?? null,
			hostname: s?.hostname ?? null,
			configVersion: s?.configVersion ?? null,
			accessProtected: !!(s?.audience && s?.issuer && s?.certsUrl),
			ssoOnly: s?.contractVersion === 2 && s?.protectionMode === 'modc_sso' && s?.sso?.stage === 'sso_only',
			connectorValidated: s?.connectorValidated === true,
			syncedAt: state.syncedAt,
			stale,
			blocked: state.blocked,
			warning: state.warning ? {kind: state.warning.kind, message: DISABLE_WARNING, at: state.warning.at} : null,
			problem: live.problem,
			nextCheckAt: live.nextAt,
		}
	}

	async function teardown() {
		await ready
		return serial(async () => {
			state = {settings: null, syncedAt: null, blocked: null, warning: null}
			await save()
			if (timer) clearTimeout(timer)
			timer = null
		})
	}

	return {
		ready,
		status,
		gate,
		settings: () => (state.syncedAt && now() - state.syncedAt <= STALE_MS ? state.settings : null),
		onSettings: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
		disable,
		allowAgain,
		teardown,
		check: async () => (await ready, serial(poll)),
		begin: async (delay = 5_000) => (await ready, schedule(delay)),
		tick: async () => (await ready, serial(poll)),
		close() {
			closed = true
			if (timer) clearTimeout(timer)
			timer = null
		},
	}
}
