import {createAccessVerifier, validAccessConfig} from './access-jwt.mjs'

export const STALE_MS = 10 * 60_000

export const GATE_MESSAGES = {
	REMOTE_OFF: 'Remote access to this server is turned off.',
	REMOTE_STALE: 'This server couldn’t confirm its remote-access settings with myowndatacenter.com recently, so remote access is paused.',
	REMOTE_BLOCKED: 'Remote access was switched off on this server.',
	WRONG_HOST: 'This address isn’t this server’s.',
	LEGACY_ORIGIN: 'Remote access uses this server’s remote listener only.',
	ACCESS_DENIED: 'Sign in through myowndatacenter.com first.',
}

export function createRemoteGate({fetchConfig, verifier = createAccessVerifier(), now = () => Date.now(), refreshMs = 10_000, log = (m) => console.error(m)}) {
	let config = null
	let loaded = null
	let timer = null
	const closers = new Set()

	const ssoOnly = (c = config) => c?.mode === 'modc_sso'
	const modeOk = (c) => (ssoOnly(c) ? !!c.hostname : c?.mode !== 'modc_sso' && validAccessConfig(c))
	const open = (c = config) => !!c && c.enabled === true && c.verified === true && c.blocked !== true && Number.isFinite(c.syncedAt) && now() - c.syncedAt <= STALE_MS && modeOk(c)

	async function refresh() {
		const was = open()
		try {
			const c = await fetchConfig()
			config = c && typeof c === 'object' ? c : null
		} catch {
		}
		if (was && !open()) {
			log('[remote] remote access is off: closing remote connections')
			for (const fn of closers) {
				try {
					fn()
				} catch {}
			}
		}
		return config
	}

	function state() {
		if (!config || config.enabled !== true || config.verified !== true || !modeOk(config)) return 'REMOTE_OFF'
		if (config.blocked === true) return 'REMOTE_BLOCKED'
		if (!Number.isFinite(config.syncedAt) || now() - config.syncedAt > STALE_MS) return 'REMOTE_STALE'
		return 'OPEN'
	}

	async function check(req, {as, probe = false} = {}) {
		if (!loaded) loaded = refresh()
		await loaded
		const s = state()
		const offProbe = probe && as === 'modc_sso' && s === 'REMOTE_OFF' && config?.blocked !== true && !!config?.hostname
		if (s !== 'OPEN' && !offProbe) return {ok: false, status: 503, code: s, message: GATE_MESSAGES[s]}
		const host = String(req.headers.host ?? '')
			.toLowerCase()
			.replace(/:\d+$/, '')
		if (!config.hostname || host !== String(config.hostname).toLowerCase()) return {ok: false, status: 421, code: 'WRONG_HOST', message: GATE_MESSAGES.WRONG_HOST}
		if (ssoOnly() || as === 'modc_sso') {
			if (req.socket?.__modcRemote !== true) return {ok: false, status: 421, code: 'LEGACY_ORIGIN', message: GATE_MESSAGES.LEGACY_ORIGIN}
			return {ok: true, mode: 'modc_sso', claims: null}
		}
		const r = await verifier.verify(req.headers['cf-access-jwt-assertion'], config)
		if (!r.ok) return {ok: false, status: 403, code: 'ACCESS_DENIED', reason: r.reason, message: GATE_MESSAGES.ACCESS_DENIED}
		return {ok: true, mode: 'cloudflare_access', claims: r.claims}
	}

	return {
		check,
		refresh,
		state,
		isOpen: () => open(),
		connectOn: () => (config ? config.connect !== false : true),
		onClose(fn) {
			closers.add(fn)
			return () => closers.delete(fn)
		},
		start() {
			if (timer) return
			loaded = refresh()
			timer = setInterval(() => refresh().catch(() => {}), refreshMs)
			timer.unref?.()
		},
		stop() {
			if (timer) clearInterval(timer)
			timer = null
		},
	}
}
