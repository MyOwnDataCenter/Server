import {execFile} from 'node:child_process'
import {readFile, statfs} from 'node:fs/promises'
import os from 'node:os'
import {promisify} from 'node:util'

const exec = promisify(execFile)

function reading(value) {
	if (!value || value.capacity == null || value.free == null) return null
	const capacity = Number(value.capacity)
	const free = Number(value.free)
	if (!Number.isFinite(capacity) || !Number.isFinite(free)) return null
	return {capacity, free}
}

async function quotaFree(path, fsFree, fsCapacity) {
	try {
		const {stdout} = await exec('quota', ['-u', '-w', String(process.getuid?.() ?? '')], {timeout: 4000})
		const line = String(stdout)
			.split('\n')
			.find((row) => row.includes(path) || /^\s*\//.test(row))
		if (!line) return {capacity: fsCapacity, free: fsFree}
		const nums = line.trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n))
		if (nums.length < 2) return {capacity: fsCapacity, free: fsFree}
		const used = nums[0] * 1024
		const limit = nums[1] * 1024
		if (!(limit > 0)) return {capacity: fsCapacity, free: fsFree}
		return {capacity: Math.min(fsCapacity, limit), free: Math.min(fsFree, Math.max(0, limit - used))}
	} catch {
		return {capacity: fsCapacity, free: fsFree}
	}
}

export async function readLocalFacts(path) {
	let disk = null
	try {
		const fs = await statfs(path)
		const capacity = fs.blocks * fs.bsize
		const free = fs.bavail * fs.bsize
		disk = await quotaFree(path, free, capacity)
	} catch {
		disk = null
	}
	let free = os.freemem()
	try {
		const text = await readFile('/proc/meminfo', 'utf8')
		const hit = text.match(/^MemAvailable:\s+(\d+)\s+kB/m)
		if (hit) free = Number(hit[1]) * 1024
	} catch {
		free = os.freemem()
	}
	return {
		disk,
		memory: {capacity: os.totalmem(), free},
	}
}

export function createFacts({readLocal, readJoined, listJoined, readScratch} = {}) {
	const machines = new Map()
	let revision = 0

	function ensure(id) {
		if (!machines.has(id)) machines.set(id, {id, state: 'missing', scanId: 0, resources: {disk: null, memory: null}})
		return machines.get(id)
	}

	function markLeft(id) {
		const row = ensure(id)
		if (row.state === 'current' || row.state === 'suspect') row.state = 'suspect'
		else row.state = 'missing'
	}

	function markJoined(id) {
		const row = ensure(id)
		row.state = row.scanId ? 'suspect' : 'missing'
	}

	async function scan(id) {
		const row = ensure(id)
		let raw = null
		try {
			raw = id === 'server' ? await readLocal() : id === 'scratch' ? await readScratch?.() : await readJoined(id)
		} catch {
			raw = null
		}
		if (!raw || (id === 'scratch' && !reading(raw.disk))) {
			row.state = id === 'scratch' ? 'missing' : row.scanId ? 'suspect' : 'missing'
			if (id === 'scratch') row.resources = {disk: null, memory: null}
			return snapshot().machines[id]
		}
		revision += 1
		row.scanId = revision
		row.resources = {disk: reading(raw.disk), memory: reading(raw.memory)}
		if (raw.disk?.pool) row.resources.disk.pool = raw.disk.pool
		row.state = 'current'
		return snapshot().machines[id]
	}

	async function scanAll() {
		await scan('server')
		const joined = listJoined ? await listJoined() : []
		for (const id of joined) await scan(id)
		return snapshot()
	}

	function forget(id) {
		machines.delete(id)
	}

	function snapshot() {
		const out = {revision, machines: {}}
		for (const [id, row] of machines) {
			out.machines[id] = {
				id,
				state: row.state,
				scanId: row.scanId,
				resources: {
					disk: row.resources.disk ? {...row.resources.disk} : null,
					memory: row.resources.memory ? {...row.resources.memory} : null,
				},
			}
		}
		return out
	}

	return {scan, scanAll, markLeft, markJoined, forget, snapshot, revision: () => revision}
}
