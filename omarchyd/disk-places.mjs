// Where a virtual machine's disk can live on this server: its own drive, or a mounted storage pool.
//
// A disk on a pool is a file at <pool>/.modc-machines/<machine id>/<name>, with a link to it in the
// machine's own folder. Everything else (start, backups, snapshots, moves) keeps using the link, so it
// works the same wherever the disk is. Nothing here is stored: the link is the record.
import {constants} from 'node:fs'
import {access, lstat, readdir, readlink, rm, rmdir, statfs} from 'node:fs/promises'
import {basename, dirname, isAbsolute, join} from 'node:path'

import {RpcError} from './rpc.mjs'

export const PLACE_FOLDER = '.modc-machines'
export const SYSTEM_PLACE = 'system'
const GUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const DISK_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/

// The place a linked disk's file is in, from the link alone: <root>/.modc-machines/<id>/<file>.
// Anything else is not one of ours, and is never followed or deleted.
export function placedTarget(target, id) {
	if (typeof target !== 'string' || !isAbsolute(target) || target.includes('\0')) return null
	const file = basename(target)
	const guestDir = dirname(target)
	if (!DISK_FILE.test(file) || basename(guestDir) !== id || basename(dirname(guestDir)) !== PLACE_FOLDER) return null
	if (target.split('/').some((part) => part === '..' || part === '.')) return null
	return {file, guestDir, root: dirname(dirname(guestDir))}
}

export function createDiskPlaces({systemDir, pools = async () => [], fs = {access, lstat, readdir, readlink, rm, rmdir, statfs}} = {}) {
	async function space(dir) {
		const s = await fs.statfs(dir).catch(() => null)
		return s ? {size: s.blocks * s.bsize, free: s.bavail * s.bsize} : {size: null, free: null}
	}
	async function poolRows() {
		let list = []
		try {
			list = await pools()
		} catch {
			list = []
		}
		const out = []
		for (const p of Array.isArray(list) ? list : []) {
			if (!p || !p.mounted || typeof p.dir !== 'string' || !isAbsolute(p.dir) || typeof p.name !== 'string' || !p.name) continue
			const kind = p.kind === 'zfs' ? 'zfs' : 'btrfs'
			const writable = await fs.access(p.dir, constants.W_OK).then(() => true, () => false)
			if (!writable) continue
			out.push({id: `pool:${kind}:${p.name}`, name: p.name, kind, dir: p.dir, ...(await space(p.dir))})
		}
		return out
	}

	// Every place, for the browser: no paths.
	async function list() {
		const system = {id: SYSTEM_PLACE, name: 'This server’s drive', kind: 'system', ...(await space(systemDir))}
		return [system, ...(await poolRows()).map(({dir, ...row}) => row)]
	}

	// The place the browser picked, checked against the list. Never a path from the browser.
	async function resolve(placeId) {
		const id = placeId === undefined || placeId === null || placeId === '' ? SYSTEM_PLACE : String(placeId)
		if (id === SYSTEM_PLACE) return {id, name: 'This server’s drive', root: null, ...(await space(systemDir))}
		const row = (await poolRows()).find((p) => p.id === id)
		if (!row) throw new RpcError('BAD_REQUEST', 'That drive isn’t available right now. Check that its pool is mounted on Storage.')
		return {id, name: row.name, root: join(row.dir, PLACE_FOLDER), pool: row.dir, size: row.size, free: row.free}
	}

	// The linked disks in a machine's folder, with the place each one is on.
	async function linkedDisks(id, guestDir) {
		if (!GUEST_ID.test(String(id))) return []
		const names = await fs.readdir(guestDir).catch(() => [])
		const out = []
		for (const name of names) {
			const path = join(guestDir, name)
			const info = await fs.lstat(path).catch(() => null)
			if (!info?.isSymbolicLink()) continue
			const target = await fs.readlink(path).catch(() => null)
			const placed = placedTarget(target, id)
			if (placed) out.push({name, path, target, ...placed})
		}
		return out
	}

	// Which pool a machine folder's disk is on, by name, or null for this server's drive.
	async function placeOf(id, guestDir, file) {
		const name = basename(String(file ?? ''))
		const hit = (await linkedDisks(id, guestDir)).find((d) => d.name === name)
		if (!hit) return null
		const row = (await poolRows()).find((p) => hit.root === p.dir)
		return {name: row?.name ?? basename(hit.root), connected: !!row}
	}

	// Delete a machine's folder, and the files its links point to on pools.
	async function removeGuest(id, guestDir) {
		const linked = await linkedDisks(id, guestDir)
		for (const d of linked) await fs.rm(d.target, {force: true})
		for (const dir of new Set(linked.map((d) => d.guestDir))) {
			// What else the install left there (a .part) goes with it; the folder is only ever this machine's.
			await fs.rm(dir, {recursive: true, force: true}).catch(() => {})
			await fs.rmdir(dirname(dir)).catch(() => {})
		}
		await fs.rm(guestDir, {recursive: true, force: true})
	}

	// Delete one linked disk file, if that's what this is. True when it was linked.
	async function removeLinked(id, guestDir, path) {
		const hit = (await linkedDisks(id, guestDir)).find((d) => d.path === path)
		if (!hit) return false
		await fs.rm(hit.target, {force: true})
		await fs.rm(hit.path, {force: true})
		const left = await fs.readdir(hit.guestDir).catch(() => null)
		if (left && !left.length) {
			await fs.rmdir(hit.guestDir).catch(() => {})
			await fs.rmdir(dirname(hit.guestDir)).catch(() => {})
		}
		return true
	}

	// The machines with a disk under one of these folders (a pool about to be unmounted).
	async function usersOf(dirs, machines, guestDirOf) {
		const roots = dirs.filter((d) => typeof d === 'string' && isAbsolute(d)).map((d) => d.replace(/\/+$/, ''))
		if (!roots.length) return []
		const names = []
		for (const m of machines) {
			const linked = await linkedDisks(m.id, guestDirOf(m))
			if (linked.some((d) => roots.some((r) => d.root === r || d.root.startsWith(`${r}/`)))) names.push(m.name)
		}
		return names
	}

	return {list, resolve, linkedDisks, placeOf, removeGuest, removeLinked, usersOf}
}
