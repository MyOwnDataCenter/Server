import {readJsonState, writeAtomic} from '../atomic.mjs'
import {RpcError} from '../rpc.mjs'

const RESOURCES = ['disk', 'memory']

function whole(value) {
	const n = Number(value)
	if (!Number.isFinite(n) || n < 0) return null
	return n
}

export function bufferFor(config, capacity) {
	const size = Math.max(0, Number(capacity) || 0)
	const fixed = config && config.fixed != null ? whole(config.fixed) : null
	const percent = config && config.percent != null ? whole(config.percent) : null
	const parts = []
	if (fixed != null) parts.push(Math.ceil(fixed))
	if (percent != null) parts.push(Math.ceil((size * percent) / 100))
	if (!parts.length) parts.push(Math.ceil(size * 0.1))
	return Math.max(...parts)
}

function cleanOne(input) {
	if (input == null) return null
	if (typeof input !== 'object' || Array.isArray(input)) throw new RpcError('BAD_REQUEST', 'A buffer must be a fixed amount, a percent, or both.')
	const out = {}
	if (input.fixed != null && input.fixed !== '') {
		const fixed = whole(input.fixed)
		if (fixed == null) throw new RpcError('BAD_REQUEST', 'A fixed buffer must be a byte amount.')
		if (fixed === 0) throw new RpcError('BAD_REQUEST', 'A buffer of zero is not allowed.')
		out.fixed = Math.ceil(fixed)
	}
	if (input.percent != null && input.percent !== '') {
		const percent = whole(input.percent)
		if (percent == null) throw new RpcError('BAD_REQUEST', 'A percent buffer must be a number.')
		if (percent === 0) throw new RpcError('BAD_REQUEST', 'A buffer of zero is not allowed.')
		out.percent = percent
	}
	return Object.keys(out).length ? out : null
}

export function createBuffers({file}) {
	let saved = {}

	async function load() {
		const state = await readJsonState(file, {label: 'resource buffers'})
		saved = state.status === 'ok' && state.value && typeof state.value === 'object' ? state.value : {}
		return get()
	}

	function get() {
		const out = {}
		for (const name of RESOURCES) if (saved[name]) out[name] = {...saved[name]}
		return out
	}

	async function set(input = {}) {
		const next = {...saved}
		for (const name of RESOURCES) {
			if (!(name in input)) continue
			const cleaned = cleanOne(input[name])
			if (cleaned) next[name] = cleaned
			else delete next[name]
		}
		saved = next
		await writeAtomic(file, `${JSON.stringify(saved, null, 2)}\n`)
		return get()
	}

	function amount(resource, capacity) {
		return bufferFor(saved[resource] ?? null, capacity)
	}

	return {load, get, set, amount, snapshot: () => get()}
}
