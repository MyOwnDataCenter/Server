import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {mergePlace} from './placeRules.mjs'

function validRow(row) {
	if (!row || typeof row !== 'object' || Array.isArray(row)) return false
	if ('fixes' in row || Array.isArray(row.lat) || Array.isArray(row.lon)) return false
	if (typeof row.machineId !== 'string' || typeof row.name !== 'string') return false
	if (row.source != null && row.source !== 'admin' && row.source !== 'gps') return false
	const latOk = row.lat == null || (typeof row.lat === 'number' && Number.isFinite(row.lat))
	const lonOk = row.lon == null || (typeof row.lon === 'number' && Number.isFinite(row.lon))
	if (!latOk || !lonOk || (row.lat == null) !== (row.lon == null)) return false
	if (row.at != null && (typeof row.at !== 'number' || !Number.isFinite(row.at) || row.source !== 'gps')) return false
	if (row.lat == null) return row.source === 'admin' && row.name !== ''
	return row.source === 'admin' || row.source === 'gps'
}

function validFile(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	if (Array.isArray(value.places) || value.fixes != null) return false
	const places = value.places
	if (!places || typeof places !== 'object' || Array.isArray(places)) return false
	return Object.entries(places).every(([id, row]) => id === row?.machineId && validRow(row))
}

function toPlace(row) {
	if (!row || typeof row.name !== 'string') return null
	const coords = typeof row.lat === 'number' && typeof row.lon === 'number'
	if (!coords) {
		if (row.name === '' || row.source !== 'admin') return null
		return {machineId: row.machineId, name: row.name, lat: null, lon: null, source: 'admin'}
	}
	if (row.source !== 'admin' && row.source !== 'gps') return null
	return {machineId: row.machineId, name: row.name, lat: row.lat, lon: row.lon, source: row.source}
}

function rowFrom(draft) {
	const row = {machineId: draft.machineId, name: draft.name, lat: draft.lat, lon: draft.lon, source: draft.source}
	if (draft.at != null) row.at = draft.at
	return row
}

export function createPlaces({dataDir} = {}) {
	if (!dataDir) throw new Error('A places store needs a data directory')
	const file = join(dataDir, 'places.json')
	let tail = Promise.resolve()
	const exclusive = (fn) => {
		const run = tail.then(fn, fn)
		tail = run.then(() => {}, () => {})
		return run
	}
	async function load() {
		const state = await readJsonState(file, {validate: validFile, label: 'places'})
		if (state.status === 'missing') return Object.create(null)
		if (state.status !== 'ok') throw new Error('Places are damaged and were left unchanged.')
		return state.value.places
	}
	async function remember(next) {
		return exclusive(async () => {
			const places = await load()
			const draft = mergePlace(places[next?.machineId] ?? null, next)
			if (!draft) return null
			places[draft.machineId] = rowFrom(draft)
			await mkdir(dataDir, {recursive: true, mode: 0o700})
			await writeAtomic(file, JSON.stringify({places}, null, '\t'))
			return toPlace(places[draft.machineId])
		})
	}
	async function list() {
		return exclusive(async () => {
			const places = await load()
			const out = []
			for (const row of Object.values(places)) {
				const place = toPlace(row)
				if (place) out.push(place)
			}
			return out
		})
	}
	return {remember, list}
}
