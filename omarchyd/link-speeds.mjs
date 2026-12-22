import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {saveLinkSpeed} from './link-speed.mjs'

function positiveSpeed(value) {
	return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function validFile(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const speeds = value.speeds
	if (!speeds || typeof speeds !== 'object' || Array.isArray(speeds)) return false
	return Object.entries(speeds).every(([id, speed]) => typeof id === 'string' && id === id.trim() && id.length > 0 && id.length <= 200 && positiveSpeed(speed))
}

export function createLinkSpeeds({dataDir} = {}) {
	if (!dataDir) throw new Error('A link speed store needs a data directory')
	const file = join(dataDir, 'link-speeds.json')
	let tail = Promise.resolve()
	const exclusive = (fn) => {
		const run = tail.then(fn, fn)
		tail = run.then(() => {}, () => {})
		return run
	}
	async function load() {
		const state = await readJsonState(file, {validate: validFile, label: 'link speeds'})
		if (state.status === 'missing') return null
		if (state.status !== 'ok') throw new Error('Link speeds are damaged and were left unchanged.')
		return state.value.speeds
	}
	async function list() {
		return exclusive(async () => (await load()) ?? {})
	}
	async function set(next) {
		return exclusive(async () => {
			const current = await load()
			const saved = saveLinkSpeed(current, {machineId: next?.machineId, megabits: next?.megabits})
			await mkdir(dataDir, {recursive: true, mode: 0o700})
			await writeAtomic(file, JSON.stringify({speeds: saved ?? {}}, null, '\t'))
			return saved ?? {}
		})
	}
	return {list, set}
}
