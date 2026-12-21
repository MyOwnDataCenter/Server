// Guests removed with a joined computer stay on this note so they cannot join again.
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'

const fileOf = (dataDir) => join(dataDir, 'destroyed-guests.json')

const empty = () => ({hosts: [], vms: [], containers: [], agents: []})

export const DESTROYED_DAMAGED = 'destroyed-guests.json is damaged and was left unchanged.'

function normalize(note) {
	const src = note && typeof note === 'object' && !Array.isArray(note) ? note : {}
	return {
		hosts: Array.isArray(src.hosts) ? src.hosts.filter((row) => row && typeof row === 'object') : [],
		vms: Array.isArray(src.vms) ? src.vms.filter((row) => row && typeof row === 'object') : [],
		containers: Array.isArray(src.containers) ? src.containers.filter((row) => row && typeof row === 'object') : [],
		agents: Array.isArray(src.agents) ? src.agents.filter((id) => typeof id === 'string' && id) : [],
	}
}

async function loadDestroyed(dataDir) {
	return readJsonState(fileOf(dataDir), {
		validate: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
		label: 'omarchyd',
	})
}

export async function readDestroyed(dataDir) {
	const got = await loadDestroyed(dataDir)
	// A missing file is no destroyed guests yet. A damaged or unreadable file is not empty.
	if (got.status === 'missing') return empty()
	if (got.status === 'ok') return normalize(got.value)
	return null
}

export async function writeDestroyed(dataDir, note) {
	const got = await loadDestroyed(dataDir)
	if (got.status === 'damaged') throw new Error(DESTROYED_DAMAGED)
	await writeAtomic(fileOf(dataDir), JSON.stringify(normalize(note), null, '\t'), {mode: 0o600})
}
