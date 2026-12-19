// The disks the owner has said are meant to be full, one JSON file. The map rules stay in
// full-disk.mjs, which imports nothing from Node.
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {dropUnchanged, saveFullDisk} from './full-disk.mjs'

function validFile(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const disks = value.disks
	if (!disks || typeof disks !== 'object' || Array.isArray(disks)) return false
	return Object.entries(disks).every(([key, row]) => {
		if (typeof key !== 'string' || !key.trim()) return false
		if (!row || typeof row !== 'object' || Array.isArray(row)) return false
		const {atPercent, at} = row
		if (typeof atPercent !== 'number' || !Number.isInteger(atPercent) || atPercent < 0 || atPercent > 100) return false
		return Number.isFinite(at)
	})
}

export function createFullDisks({dataDir} = {}) {
	if (!dataDir) throw new Error('An expected-full store needs a data directory')
	const file = join(dataDir, 'full-disks.json')
	let tail = Promise.resolve()
	const exclusive = (fn) => {
		const run = tail.then(fn, fn)
		tail = run.then(() => {}, () => {})
		return run
	}
	async function load() {
		const state = await readJsonState(file, {validate: validFile, label: 'expected-full disks'})
		if (state.status === 'missing') return null
		if (state.status !== 'ok') throw new Error('The expected-full disks are damaged and were left unchanged.')
		return state.value.disks
	}
	async function list() {
		return exclusive(async () => (await load()) ?? {})
	}
	async function set(next) {
		return exclusive(async () => {
			const current = await load()
			const saved = saveFullDisk(current, {machineId: next?.machineId, mount: next?.mount, percent: next?.percent, at: Date.now()})
			await mkdir(dataDir, {recursive: true, mode: 0o700})
			await writeAtomic(file, JSON.stringify({disks: saved ?? {}}, null, '\t'))
			return saved ?? {}
		})
	}
	async function drop(observed) {
		return exclusive(async () => {
			const current = await load()
			if (!current) return {}
			const saved = dropUnchanged(current, observed)
			if (JSON.stringify(saved ?? {}) === JSON.stringify(current)) return current
			await mkdir(dataDir, {recursive: true, mode: 0o700})
			await writeAtomic(file, JSON.stringify({disks: saved ?? {}}, null, '\t'))
			return saved ?? {}
		})
	}
	return {list, set, drop}
}
