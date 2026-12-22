import {mkdtemp, open, readdir, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, join} from 'node:path'

import {containerPlace, parseContainerPath} from './incus-files.mjs'
import {RpcError} from './rpc.mjs'
import {nextCopyName} from './toServerName.mjs'

const COMPUTER = '::computer/'
const MAX_FILES = 200
const MAX_BYTES = 512 * 1024 * 1024

export function locateTransferPath(path) {
	if (typeof path !== 'string' || !path || path.includes('\0')) return null
	const box = parseContainerPath(path)
	if (box) return {kind: 'container', hostId: box.hostId, name: box.name, path: box.path, place: path}
	if (path.startsWith(COMPUTER)) {
		const rest = path.slice(COMPUTER.length)
		const slash = rest.indexOf('/')
		const id = slash < 0 ? rest : rest.slice(0, slash)
		const rel = slash < 0 ? '' : rest.slice(slash + 1)
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null
		if (rel && rel.split('/').some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) return null
		return {kind: 'computer', id, rel, path}
	}
	if (path.startsWith('/') && !path.split('/').includes('..')) return {kind: 'server', path}
	return null
}

function childComputer(parent, name) {
	if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null
	const rel = parent.rel ? `${parent.rel}/${name}` : name
	return {kind: 'computer', id: parent.id, rel, path: `${COMPUTER}${parent.id}/${rel}`}
}

function childServer(parentPath, name) {
	const path = `${parentPath.replace(/\/$/, '')}/${name}`
	return {kind: 'server', path}
}

export function createFileTransfer({files, fleet, incus = null}) {
	const inside = {allowHidden: true}

	async function serverNode(path, opts) {
		const name = basename(path)
		const {real} = await files.resolve(path, opts)
		const st = await stat(real).catch(() => {
			throw new RpcError('NOT_FOUND', 'That file isn’t there')
		})
		return {dir: st.isDirectory(), name: name || 'Home', path, size: st.isDirectory() ? 0 : st.size}
	}

	async function computerNode(node) {
		const row = await fleet.stat(node.id, node.rel)
		return {dir: !!row?.dir, name: row?.name || basename(node.rel), path: node.path, size: row?.size ?? 0}
	}

	async function nodeOf(loc, opts) {
		return loc.kind === 'server' ? serverNode(loc.path, opts) : computerNode(loc)
	}

	async function listOf(loc, opts) {
		if (loc.kind === 'server') {
			const {real} = await files.resolve(loc.path, opts)
			const rows = []
			for (const name of await readdir(real)) {
				const st = await stat(join(real, name)).catch(() => null)
				if (st) rows.push({name, dir: st.isDirectory(), path: childServer(loc.path, name).path, size: st.isDirectory() ? 0 : st.size})
			}
			return rows
		}
		const listed = await fleet.list(loc.id, loc.rel)
		return (listed.entries ?? []).map((e) => ({name: e.name, dir: !!e.dir, size: e.size ?? 0}))
	}

	async function ensureComputerDir(id, rel) {
		if (rel) await fleet.mkdir(id, rel)
	}

	async function writeComputerFile(id, rel, size, readChunk) {
		await fleet.push(id, rel, size, readChunk)
	}

	async function readServer(path, opts) {
		return files.openRead(path, opts)
	}

	async function pullComputer(id, rel, progress = null, name = '') {
		const dir = await mkdtemp(join(tmpdir(), 'modc-xfer-'))
		const file = join(dir, 'file')
		const chunks = []
		let got = 0
		const meta = await fleet.pull(id, rel, async (buf) => {
			const part = Buffer.from(buf)
			chunks.push(part)
			got += part.length
			if (progress) await note(progress, (progress.done || 0) + got, name)
		})
		const body = Buffer.concat(chunks)
		return {dir, file, body, size: Number.isSafeInteger(meta?.size) ? meta.size : body.length}
	}

	async function note(progress, at, name) {
		if (!progress?.report || !(progress.total > 0)) return
		await progress.report(Math.min(at, progress.total), progress.total, name).catch(() => {})
	}

	function watching(read, progress, name) {
		if (!progress?.report || !(progress.total > 0)) return read
		let noted = 0
		return async (n) => {
			const chunk = await read(n)
			const len = chunk?.length || 0
			if (len) {
				noted += len
				await note(progress, progress.done + noted, name)
			}
			return chunk
		}
	}

	async function settle(progress, bytes, name) {
		if (!progress) return
		progress.done += Number(bytes) || 0
		await note(progress, progress.done, name)
	}

	async function measure(loc, budget, opts) {
		const info = await nodeOf(loc, opts)
		if (!info.dir) return Number(info.size) || 0
		let sum = 0
		for (const kid of await listOf(loc, opts)) {
			budget.n += 1
			if (budget.n > MAX_FILES) throw new RpcError('PRECONDITION_FAILED', 'That folder is too large to copy from here.')
			const child = loc.kind === 'computer' ? childComputer(loc, kid.name) : childServer(loc.path, kid.name)
			if (!child) continue
			sum += kid.dir ? await measure(child, budget, inside) : Number(kid.size) || 0
		}
		return sum
	}

	async function readServerBytes(path, opts) {
		const opened = await readServer(path, opts)
		if (opened.size > MAX_BYTES) throw new RpcError('PRECONDITION_FAILED', 'That file is too large to copy from here.')
		const {real} = await files.resolve(path, opts)
		const handle = await open(real, 'r')
		return {
			size: opened.size,
			close: () => handle.close(),
			read: async (n) => {
				const buf = Buffer.alloc(n)
				const {bytesRead} = await handle.read(buf, 0, n, null)
				if (!bytesRead) throw new RpcError('BAD_GATEWAY', 'The file arrived short')
				return buf.subarray(0, bytesRead)
			},
		}
	}

	async function ensureServerDir(virtual) {
		const parts = virtual.split('/').filter(Boolean)
		let path = ''
		for (const part of parts) {
			path += `/${part}`
			if (path === '/Home') continue
			await files.procedures['files.createDirectory'].run({path}).catch((error) => {
				if (error?.code !== 'CONFLICT') throw error
			})
		}
	}

	async function takenNames(dirVirtual, opts) {
		const {real} = await files.resolve(dirVirtual, opts)
		return new Set(await readdir(real))
	}

	async function writeServerCopy(dirVirtual, name, body, opts) {
		const taken = await takenNames(dirVirtual, opts)
		for (;;) {
			const picked = nextCopyName(name, taken, false)
			try {
				return await files.saveNew(dirVirtual, picked, body, 'error', opts)
			} catch (error) {
				if (error?.code !== 'CONFLICT') throw error
				taken.add(picked)
			}
		}
	}

	async function makeServerCopyDir(parentVirtual, name, opts) {
		const taken = await takenNames(parentVirtual, opts)
		for (;;) {
			const picked = nextCopyName(name, taken, true)
			const path = `${parentVirtual}/${picked}`
			try {
				await files.makeDirectory(path, opts)
				return {kind: 'server', path}
			} catch (error) {
				if (error?.code !== 'CONFLICT') throw error
				taken.add(picked)
			}
		}
	}

	async function copyFile(src, destDir, info, collision, progress = null, opts) {
		const name = info.name
		if ((info.size ?? 0) > MAX_BYTES) throw new RpcError('PRECONDITION_FAILED', 'That file is too large to copy from here.')
		if (src.kind === 'server' && destDir.kind === 'server') {
			const saved = await files.procedures['files.copy'].run({path: src.path, toDirectory: destDir.path, collision: 'keep-both'})
			await settle(progress, info.size, name)
			return saved
		}
		if (src.kind === 'server' && destDir.kind === 'computer') {
			const opened = await readServerBytes(src.path, opts)
			try {
				const rel = destDir.rel ? `${destDir.rel}/${name}` : name
				await ensureComputerDir(destDir.id, destDir.rel)
				await writeComputerFile(destDir.id, rel, opened.size, watching(opened.read, progress, name))
				await settle(progress, opened.size, name)
				return `${COMPUTER}${destDir.id}/${rel}`
			} finally {
				await opened.close()
			}
		}
		if (src.kind === 'computer' && destDir.kind === 'server') {
			const pulled = await pullComputer(src.id, src.rel, progress, name)
			try {
				if (pulled.size !== pulled.body.length) throw new RpcError('BAD_GATEWAY', 'The file arrived short')
				const saved = collision === 'copy' ? await writeServerCopy(destDir.path, name, pulled.body, opts) : await files.saveNew(destDir.path, name, pulled.body, 'keep-both', opts)
				await settle(progress, pulled.size, name)
				return saved
			} finally {
				await rm(pulled.dir, {recursive: true, force: true}).catch(() => {})
			}
		}
		const pulled = await pullComputer(src.id, src.rel)
		try {
			const rel = destDir.rel ? `${destDir.rel}/${name}` : name
			await ensureComputerDir(destDir.id, destDir.rel)
			let off = 0
			await writeComputerFile(destDir.id, rel, pulled.body.length, watching(async (n) => {
				const slice = pulled.body.subarray(off, off + n)
				off += slice.length
				if (!slice.length) throw new RpcError('BAD_GATEWAY', 'The file arrived short')
				return slice
			}, progress, name))
			await settle(progress, pulled.body.length, name)
			return `${COMPUTER}${destDir.id}/${rel}`
		} finally {
			await rm(pulled.dir, {recursive: true, force: true}).catch(() => {})
		}
	}

	async function removeNode(loc) {
		if (loc.kind === 'computer') return fleet.remove(loc.id, loc.rel)
		const {real} = await files.resolve(loc.path)
		await rm(real, {recursive: true, force: true})
		return true
	}

	async function copyNode(src, destDir, budget, collision, progress = null, opts) {
		const info = await nodeOf(src, opts)
		if (!info.dir) return copyFile(src, destDir, info, collision, progress, opts)
		if (destDir.kind === 'server' && src.kind === 'server') {
			return files.procedures['files.copy'].run({path: src.path, toDirectory: destDir.path, collision: 'keep-both'})
		}
		const folderName = info.name
		let nextDir
		if (destDir.kind === 'computer') {
			const rel = destDir.rel ? `${destDir.rel}/${folderName}` : folderName
			await fleet.mkdir(destDir.id, rel)
			nextDir = {kind: 'computer', id: destDir.id, rel, path: `${COMPUTER}${destDir.id}/${rel}`}
		} else if (collision === 'copy') {
			nextDir = await makeServerCopyDir(destDir.path, folderName, opts)
		} else {
			const path = `${destDir.path}/${folderName}`
			const made = await files.makeDirectory(path, opts).catch(async (error) => {
				if (error?.code !== 'CONFLICT') throw error
				return path
			})
			nextDir = {kind: 'server', path: typeof made === 'string' ? made : path}
		}
		const kids = await listOf(src, opts)
		for (const kid of kids) {
			budget.n += 1
			if (budget.n > MAX_FILES) throw new RpcError('PRECONDITION_FAILED', 'That folder is too large to copy from here.')
			const child = src.kind === 'computer' ? childComputer(src, kid.name) : childServer(src.path, kid.name)
			if (!child) continue
			await copyNode(child, nextDir, budget, collision, progress, inside)
		}
		return nextDir.path
	}

	async function pullContainer(from, to) {
		if (!incus?.stat || !incus?.pull) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		if (from.path === '/') throw new RpcError('BAD_REQUEST', 'Choose a file')
		const info = await incus.stat(from)
		await ensureServerDir(to.path)
		const taken = await takenNames(to.path)
		const picked = nextCopyName(info.name, taken, info.dir)
		const dest = `${to.path}/${picked}`
		const {real} = await files.resolve(dest, {mustExist: false})
		await incus.pull({hostId: from.hostId, name: from.name, path: from.path}, real, info.dir)
		return dest
	}

	async function transfer(input) {
		const copy = input?.mode !== 'move'
		const from = locateTransferPath(input?.path)
		const to = locateTransferPath(input?.toDirectory)
		if (!from || !to) throw new RpcError('BAD_REQUEST', 'Choose a folder on a machine that can be read')
		if (!from.rel && from.kind === 'computer') throw new RpcError('BAD_REQUEST', 'Choose a file')
		const collision = input?.collision === 'copy' ? 'copy' : input?.collision || 'keep-both'
		if (from.kind === 'container') {
			if (to.kind === 'container' && to.hostId === from.hostId && to.name === from.name) {
				if (from.path === '/') throw new RpcError('BAD_REQUEST', 'Choose a file')
				if (!incus?.carry) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
				const moved = await incus.carry({hostId: from.hostId, name: from.name, path: from.path}, {hostId: to.hostId, name: to.name, folder: to.path}, {cut: !copy})
				return containerPlace(to.hostId, to.name, moved?.path || to.path) || to.place
			}
			if (!copy || to.kind !== 'server' || collision !== 'copy') throw new RpcError('BAD_REQUEST', 'Choose a folder on this server')
			return pullContainer(from, to)
		}
		if (!copy && from.kind === 'server' && /^\/(Home|Trash|External(\/[^/]+)?)\/*$/.test(from.path)) throw new RpcError('BAD_REQUEST', '[cannot-move]')
		if (from.kind === 'server' && to.kind === 'server') {
			return files.procedures[copy ? 'files.copy' : 'files.move'].run({path: from.path, toDirectory: to.path, collision: collision === 'copy' ? 'keep-both' : collision})
		}
		if (from.kind === 'computer' && to.kind === 'computer' && from.id === to.id) {
			return copy ? fleet.copy(from.id, from.rel, to.rel) : fleet.move(from.id, from.rel, to.rel)
		}
		if (from.kind === 'server') await files.resolve(from.path)
		if (collision === 'copy' && to.kind === 'server') await ensureServerDir(to.path)
		const report = typeof input?.report === 'function' ? input.report : null
		const progress = report ? {done: 0, total: await measure(from, {n: 0}), report} : null
		const next = await copyNode(from, to, {n: 0}, collision, progress)
		if (!copy) await removeNode(from)
		return next
	}

	function recentEntry(row, path) {
		return {
			name: row.name,
			path,
			type: row.dir ? 'directory' : 'application/octet-stream',
			size: row.size ?? 0,
			modified: row.mtime ?? row.modified ?? 0,
			operations: ['favorite', 'copy', 'move'],
		}
	}

	async function fleetRecents() {
		const server = await files.procedures['files.recents'].run()
		const rows = Array.isArray(server) ? [...server] : []
		let agents = []
		try {
			agents = await fleet.agents()
		} catch {
			agents = []
		}
		for (const agent of agents) {
			if (!agent?.online || !agent.files) continue
			let listed = []
			try {
				listed = await fleet.recents(agent.id)
			} catch {
				continue
			}
			for (const row of listed) {
				if (!row?.name || !row.path) continue
				rows.push(recentEntry(row, `${COMPUTER}${agent.id}/${row.path}`))
			}
		}
		rows.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0))
		return rows.slice(0, 40)
	}

	return {transfer, fleetRecents}
}
