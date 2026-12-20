// The order of machine tabs for this whole server. One file, not an account and not a browser.
// Null means the default order. A saved list names every tab once.
import {plainObject, readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

export const TAB_IDS = ['summary', 'vms', 'containers', 'kubernetes', 'apps', 'files', 'clips', 'storage', 'devices', 'network', 'snapshots', 'backups', 'config', 'options', 'hardware', 'cloudinit', 'monitor', 'history', 'manage']

const CHOOSE = 'Choose each machine tab once.'

function same(list) {
	return list.length === TAB_IDS.length && list.every((id, i) => id === TAB_IDS[i])
}

function knownUnique(value) {
	if (!Array.isArray(value) || value.length === 0) return null
	const ids = []
	for (const id of value) {
		if (typeof id !== 'string' || ids.includes(id) || !TAB_IDS.includes(id)) return null
		ids.push(id)
	}
	return ids
}

// A tab added after this file was saved keeps its usual place. The saved tabs stay in the order they were given.
function withMissing(ids) {
	const result = [...ids]
	const have = new Set(ids)
	for (const id of TAB_IDS) {
		if (have.has(id)) continue
		let at = 0
		const limit = TAB_IDS.indexOf(id)
		for (let i = 0; i < limit; i++) {
			const pos = result.indexOf(TAB_IDS[i])
			if (pos !== -1) at = pos + 1
		}
		result.splice(at, 0, id)
		have.add(id)
	}
	return result
}

/** A full permutation, stored as null when it is the default. A short list is refused. */
export function acceptedOrder(value) {
	if (value === null) return {ok: true, order: null}
	const ids = knownUnique(value)
	if (!ids || ids.length !== TAB_IDS.length) return {ok: false}
	return {ok: true, order: same(ids) ? null : ids}
}

/** A saved file may be from before a tab existed. Unknown or repeated names are refused. */
export function storedOrder(value) {
	if (value === null) return {ok: true, order: null}
	const ids = knownUnique(value)
	if (!ids) return {ok: false}
	const merged = withMissing(ids)
	return {ok: true, order: same(merged) ? null : merged}
}

function validFile(value) {
	return plainObject(value) && storedOrder(value.order).ok
}

export function createMachineTabs({file, write} = {}) {
	let order = null
	let damaged = false
	let writing = Promise.resolve()
	const persist = write ?? ((body) => writeAtomic(file, body))

	function snapshot() {
		return {order: order ? [...order] : null, damaged}
	}
	function canonical() {
		return `${JSON.stringify({order})}\n`
	}
	async function load() {
		const main = await readJsonState(file, {validate: validFile, label: 'omarchyd', log: () => {}})
		if (main.status === 'ok') {
			const parsed = storedOrder(main.value.order)
			order = parsed.ok ? parsed.order : null
			damaged = false
			return snapshot()
		}
		order = null
		damaged = main.status !== 'missing'
		return snapshot()
	}
	async function set(next) {
		const parsed = acceptedOrder(next)
		if (!parsed.ok) throw new RpcError('BAD_REQUEST', CHOOSE)
		// One save at a time. A failed write puts back only the order it replaced, never a newer one that already landed.
		const run = writing.then(async () => {
			const prev = {order, damaged}
			order = parsed.order
			damaged = false
			try {
				await persist(canonical())
			} catch (error) {
				order = prev.order
				damaged = prev.damaged
				throw error
			}
			return snapshot()
		})
		writing = run.then(() => {}, () => {})
		return run
	}
	return {load, set, snapshot}
}
