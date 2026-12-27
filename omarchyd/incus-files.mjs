import http from 'node:http'
import {existsSync} from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'

import {RpcError} from './rpc.mjs'

const PLACE = '::container/'
const HOST = /^(?:server|[0-9a-f]{12})$/
const NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export function incusSocketPath(env = process.env, home = os.homedir(), exists = existsSync) {
	if (env.INCUS_SOCKET && exists(env.INCUS_SOCKET)) return env.INCUS_SOCKET
	const userSocket = join(env.INCUS_DIR || '/var/lib/incus', 'unix.socket.user')
	if (exists(userSocket)) return userSocket
	const dir = env.INCUS_DIR || env.LXD_DIR
	const candidates = [
		dir ? join(dir, 'unix.socket') : '',
		join(home, '.config/incus/unix.socket'),
		'/var/lib/incus/unix.socket',
		'/run/incus/unix.socket',
	].filter(Boolean)
	return candidates.find((path) => exists(path)) ?? null
}

export function incusSocketRequest(socketPath) {
	return (method, urlPath, {headersOnly = false} = {}) => new Promise((resolve, reject) => {
		const req = http.request({socketPath, path: urlPath, method, headers: {Host: 'localhost', Connection: 'close'}}, (res) => {
			const type = String(res.headers['x-incus-type'] || res.headers['x-lxd-type'] || '')
			if (headersOnly || (type && type !== 'directory')) {
				res.destroy()
				resolve({status: res.statusCode || 0, headers: res.headers, body: Buffer.alloc(0)})
				return
			}
			const chunks = []
			res.on('data', (chunk) => chunks.push(chunk))
			res.on('end', () => resolve({status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks)}))
		})
		req.on('error', reject)
		req.end()
	})
}

export function fileUrl(name, path, project) {
	const query = `path=${encodeURIComponent(path)}`
	const scoped = project ? `${query}&project=${encodeURIComponent(project)}` : query
	return `/1.0/instances/${encodeURIComponent(name)}/files?${scoped}`
}

function headerType(headers = {}) {
	return String(headers['x-incus-type'] || headers['x-lxd-type'] || '').toLowerCase()
}

const SPECIAL = new Set(['socket', 'fifo', 'device', 'char', 'block'])

export function entryFromHeaders(name, headers = {}) {
	const type = headerType(headers)
	const len = Number(headers['content-length'] ?? 0)
	const folder = type === 'directory'
	return {
		name,
		type: folder ? 'folder' : type === 'symlink' ? 'link' : SPECIAL.has(type) ? type : 'file',
		size: folder ? null : Number.isFinite(len) ? len : 0,
		dir: folder,
	}
}

export async function listIncusDirectory(request, name, path, project) {
	const listed = await request('GET', fileUrl(name, path, project))
	if (listed.status === 404) throw new RpcError('NOT_FOUND', `${path} isn’t a folder in ${name}`)
	if ((listed.status || 500) >= 400) throw new RpcError('INTERNAL_SERVER_ERROR', `Incus couldn’t list ${path}`)
	let names
	try {
		names = JSON.parse(Buffer.from(listed.body ?? '').toString())
	} catch {
		throw new RpcError('NOT_FOUND', `${path} isn’t a folder in ${name}`)
	}
	if (!Array.isArray(names)) throw new RpcError('NOT_FOUND', `${path} isn’t a folder in ${name}`)
	const entries = []
	for (const child of names) {
		if (typeof child !== 'string' || !child || child.includes('/') || child === '.' || child === '..') continue
		const childPath = path === '/' ? `/${child}` : `${path}/${child}`
		const head = await request('GET', fileUrl(name, childPath, project), {headersOnly: true})
		if ((head.status || 500) >= 400) continue
		entries.push(entryFromHeaders(child, head.headers))
	}
	entries.sort((a, b) => Number(b.type === 'folder') - Number(a.type === 'folder') || a.name.localeCompare(b.name))
	return entries
}

export async function statIncusPath(request, name, path, project) {
	const head = await request('GET', fileUrl(name, path, project), {headersOnly: true})
	if (head.status === 404) throw new RpcError('NOT_FOUND', `${path} isn’t in ${name}`)
	if ((head.status || 500) >= 400) throw new RpcError('INTERNAL_SERVER_ERROR', `Incus couldn’t read ${path}`)
	const entry = entryFromHeaders(path.split('/').filter(Boolean).pop() || name, head.headers)
	return {dir: entry.dir, name: entry.name, size: entry.size ?? 0, type: entry.type}
}

export function parseContainerPath(path) {
	if (typeof path !== 'string' || !path.startsWith(PLACE) || path.includes('\0')) return null
	const rest = path.slice(PLACE.length)
	const slash = rest.indexOf('/')
	if (slash <= 0) return null
	const hostId = rest.slice(0, slash)
	const after = rest.slice(slash + 1)
	const slash2 = after.indexOf('/')
	const name = slash2 < 0 ? after : after.slice(0, slash2)
	const guest = slash2 < 0 ? '/' : `/${after.slice(slash2 + 1)}`
	if (!HOST.test(hostId) || !NAME.test(name)) return null
	if (guest.split('/').some((part) => part === '.' || part === '..')) return null
	const clean = guest.replace(/\/+$/, '') || '/'
	return {hostId, name, path: clean}
}

export function containerPlace(hostId, name, guestPath = '/') {
	if (!HOST.test(hostId) || !NAME.test(name)) return null
	const guest = String(guestPath || '/')
	if (!guest.startsWith('/') || guest.split('/').some((part) => part === '.' || part === '..')) return null
	const tail = guest === '/' ? '' : guest.replace(/\/+$/, '')
	return `${PLACE}${hostId}/${name}${tail}`
}
