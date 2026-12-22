
const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529])
const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])
const NO_QUOTA = /insufficient_quota|exceeded your current quota|billing|credit balance|spend.?limit/i

export const ATTEMPTS = 3
export const MAX_WAIT_MS = 20_000

const header = (res, name) => {
	try {
		return res?.headers?.get?.(name) ?? null
	} catch {
		return null
	}
}

export function retryAfterMs(res, nowMs = Date.now()) {
	const msRaw = header(res, 'retry-after-ms')
	if (msRaw != null && msRaw !== '' && Number.isFinite(Number(msRaw))) return Math.max(0, Number(msRaw))
	const raw = header(res, 'retry-after')
	if (raw == null || raw === '') return null
	const secs = Number(raw)
	if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
	const at = Date.parse(raw)
	return Number.isFinite(at) ? Math.max(0, at - nowMs) : null
}

export const backoffMs = (attempt) => 1000 * 2 ** attempt + Math.floor(Math.random() * 250)

const networkError = (e) => e?.name !== 'AbortError' && (NETWORK_CODES.has(e?.cause?.code) || NETWORK_CODES.has(e?.code))

const abortError = () => Object.assign(new Error('The operation was aborted'), {name: 'AbortError'})

export function sleepFor(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortError())
		const done = () => {
			signal?.removeEventListener?.('abort', stop)
			resolve()
		}
		const timer = setTimeout(done, ms)
		const stop = () => {
			clearTimeout(timer)
			reject(abortError())
		}
		signal?.addEventListener?.('abort', stop, {once: true})
	})
}

const replay = (res, raw) => ({ok: false, status: res.status, headers: res.headers, text: async () => raw, json: async () => JSON.parse(raw)})

export function retryingFetch(fetchImpl = fetch, {attempts = ATTEMPTS, maxWaitMs = MAX_WAIT_MS, sleep = sleepFor, onRetry} = {}) {
	return async (url, init = {}) => {
		const signal = init.signal
		for (let attempt = 0; ; attempt++) {
			const last = attempt >= attempts - 1
			let res
			try {
				res = await fetchImpl(url, init)
			} catch (e) {
				if (last || signal?.aborted || !networkError(e)) throw e
				const wait = backoffMs(attempt)
				onRetry?.({attempt: attempt + 1, wait, reason: e?.cause?.code || e?.code})
				await sleep(wait, signal)
				continue
			}
			if (res.ok || !RETRY_STATUS.has(res.status) || last) return res
			if (header(res, 'x-should-retry') === 'false') return res
			let raw = ''
			try {
				raw = await res.text()
			} catch {}
			if (res.status === 429 && NO_QUOTA.test(raw)) return replay(res, raw)
			const asked = retryAfterMs(res)
			if (asked != null && asked > maxWaitMs) return replay(res, raw)
			const wait = asked ?? backoffMs(attempt)
			onRetry?.({attempt: attempt + 1, wait, reason: res.status})
			await sleep(wait, signal)
		}
	}
}

export const retryableStreamError = (ev) => ev?.type === 'error' && ev.retryable === true
