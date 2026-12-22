import {lstat, mkdir, readFile, readdir, readlink, symlink, unlink} from 'node:fs/promises'
import {dirname, join, relative, resolve, sep} from 'node:path'

import {writeAtomic} from './atomic.mjs'
import {RpcError, sendJson} from './rpc.mjs'

export const UNLOCK_DIRS = ['connect', 'tls', 'assistant']
export const UNLOCK_KEY_MAX_BYTES = 32 * 1024 * 1024
const BLOCK = 512

const refused = () => new RpcError('BAD_REQUEST', 'That unlock key can’t be used')

function insideThree(dataDir, abs) {
	const target = resolve(abs)
	const root = resolve(dataDir)
	for (const name of UNLOCK_DIRS) {
		const base = join(root, name)
		if (target === base || target.startsWith(base + sep)) return true
	}
	return false
}

function safeParts(raw) {
	if (typeof raw !== 'string' || !raw || raw.includes('\0')) return null
	let s = raw.replace(/\\/g, '/')
	while (s.startsWith('./')) s = s.slice(2)
	if (s.startsWith('/')) return null
	if (s.endsWith('/')) s = s.slice(0, -1)
	if (!s) return null
	const parts = s.split('/')
	if (parts.some((part) => !part || part === '.' || part === '..')) return null
	if (!UNLOCK_DIRS.includes(parts[0])) return null
	return parts
}

function linkInside(dataDir, parts, linkname) {
	if (typeof linkname !== 'string' || !linkname || linkname.includes('\0')) return false
	const resolved = resolve(dirname(join(dataDir, ...parts)), linkname)
	return insideThree(dataDir, resolved)
}

async function parentsAreReal(dataDir, parts) {
	let cur = dataDir
	for (const part of parts.slice(0, -1)) {
		cur = join(cur, part)
		const st = await lstat(cur).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
		if (!st) return true
		if (st.isSymbolicLink() || !st.isDirectory()) return false
	}
	return true
}

async function ensureRealDir(dir, dataDir) {
	const root = resolve(dataDir)
	const target = resolve(dir)
	if (!insideThree(dataDir, target)) throw refused()
	const rel = relative(root, target)
	if (!rel || rel.startsWith('..')) throw refused()
	let cur = root
	for (const part of rel.split(sep)) {
		cur = join(cur, part)
		const st = await lstat(cur).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
		if (!st) {
			const parent = await lstat(dirname(cur))
			if (parent.isSymbolicLink() || !parent.isDirectory()) throw refused()
			await mkdir(cur, {mode: 0o700})
			continue
		}
		if (st.isSymbolicLink() || !st.isDirectory()) throw refused()
	}
}

function cString(buf) {
	const end = buf.indexOf(0)
	return buf.subarray(0, end < 0 ? buf.length : end).toString('utf8')
}

function parseOctal(buf) {
	if (buf.length && buf[0] & 0x80) throw refused()
	const text = buf.toString('ascii').replace(/\0.*$/, '').trim()
	if (!text) return 0
	if (!/^[0-7]+$/.test(text)) throw refused()
	return Number.parseInt(text, 8)
}

function checksumOk(header) {
	let sum = 0
	for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]
	let got
	try {
		got = parseOctal(header.subarray(148, 156))
	} catch {
		return false
	}
	return got === sum
}

function parsePax(buf) {
	const text = buf.toString('utf8')
	const out = {}
	let i = 0
	while (i < text.length) {
		const space = text.indexOf(' ', i)
		if (space < 0) break
		const len = Number(text.slice(i, space))
		if (!Number.isInteger(len) || len <= 0 || i + len > text.length) break
		const rec = text.slice(i, i + len)
		const eq = rec.indexOf('=')
		if (eq > space - i) out[rec.slice(space - i + 1, eq)] = rec.slice(eq + 1, rec.endsWith('\n') ? -1 : undefined)
		i += len
	}
	return out
}

function parseTar(buf) {
	const entries = []
	let offset = 0
	let pendingName = null
	let pendingLink = null
	let pax = null
	const globalPax = {}
	while (offset + BLOCK <= buf.length) {
		const header = buf.subarray(offset, offset + BLOCK)
		offset += BLOCK
		if (header.every((byte) => byte === 0)) break
		if (!checksumOk(header)) throw refused()
		const typeByte = header[156]
		const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
		const prefix = cString(header.subarray(345, 500))
		const shortName = cString(header.subarray(0, 100))
		let path = prefix ? `${prefix.replace(/\/$/, '')}/${shortName}` : shortName
		const size = parseOctal(header.subarray(124, 136))
		if (!Number.isSafeInteger(size) || size < 0 || size > UNLOCK_KEY_MAX_BYTES) throw refused()
		const padded = Math.ceil(size / BLOCK) * BLOCK
		if (offset + size > buf.length) throw refused()
		const data = Buffer.from(buf.subarray(offset, offset + size))
		offset += padded
		let linkname = cString(header.subarray(157, 257))
		if (type === 'g') {
			Object.assign(globalPax, parsePax(data))
			continue
		}
		if (type === 'x') {
			pax = {...globalPax, ...parsePax(data)}
			continue
		}
		if (type === 'L') {
			pendingName = data.toString('utf8').replace(/\0+$/, '')
			continue
		}
		if (type === 'K') {
			pendingLink = data.toString('utf8').replace(/\0+$/, '')
			continue
		}
		const meta = {...globalPax, ...(pax ?? {})}
		pax = null
		if (typeof meta.path === 'string') path = meta.path
		if (pendingName != null) {
			path = pendingName
			pendingName = null
		}
		if (pendingLink != null) {
			linkname = pendingLink
			pendingLink = null
		} else if (typeof meta.linkpath === 'string') linkname = meta.linkpath
		const mode = parseOctal(header.subarray(100, 108)) & 0o777
		entries.push({path, type, linkname, data, mode})
	}
	return entries
}

function putOctal(buf, value, offset, length) {
	const text = Math.max(0, value).toString(8).padStart(length - 1, '0')
	if (text.length > length - 1) throw refused()
	buf.write(text, offset, length - 1, 'ascii')
}

function putString(buf, text, offset, length) {
	Buffer.from(String(text)).subarray(0, length).copy(buf, offset)
}

function headerBlock({name, prefix = '', size, type, linkname = '', mode, mtime}) {
	const buf = Buffer.alloc(BLOCK)
	putString(buf, name, 0, 100)
	putOctal(buf, mode & 0o777, 100, 8)
	putOctal(buf, 0, 108, 8)
	putOctal(buf, 0, 116, 8)
	putOctal(buf, size, 124, 12)
	putOctal(buf, mtime, 136, 12)
	buf.fill(0x20, 148, 156)
	buf[156] = type.charCodeAt(0)
	putString(buf, linkname, 157, 100)
	buf.write('ustar\0', 257, 6, 'ascii')
	buf.write('00', 263, 2, 'ascii')
	if (prefix) putString(buf, prefix, 345, 155)
	let sum = 0
	for (const byte of buf) sum += byte
	const chk = sum.toString(8).padStart(6, '0')
	buf.write(chk, 148, 6, 'ascii')
	buf[154] = 0
	buf[155] = 0x20
	return buf
}

function nameFields(path) {
	if (Buffer.byteLength(path) <= 100) return {name: path, prefix: ''}
	const parts = path.split('/')
	for (let i = 1; i < parts.length; i++) {
		const prefix = parts.slice(0, i).join('/')
		const name = parts.slice(i).join('/')
		if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return {name, prefix}
	}
	return null
}

function padBlock(data) {
	const padded = Math.ceil(data.length / BLOCK) * BLOCK
	if (padded === data.length) return data
	const out = Buffer.alloc(padded)
	data.copy(out)
	return out
}

function encodeTar(entries) {
	const blocks = []
	const now = Math.floor(Date.now() / 1000)
	for (const entry of entries) {
		const fields = nameFields(entry.path)
		if (!fields) throw refused()
		const linkname = entry.linkname ?? ''
		if (Buffer.byteLength(linkname) > 100) throw refused()
		blocks.push(headerBlock({name: fields.name, prefix: fields.prefix, size: entry.data?.length ?? 0, type: entry.type, linkname, mode: entry.mode ?? (entry.type === '5' ? 0o700 : 0o600), mtime: entry.mtime ?? now}))
		if (entry.data?.length) blocks.push(padBlock(entry.data))
	}
	blocks.push(Buffer.alloc(BLOCK), Buffer.alloc(BLOCK))
	return Buffer.concat(blocks)
}

async function symlinkLeaves(dataDir, full, linkText) {
	if (!linkInside(dataDir, relative(dataDir, full).split(sep), linkText)) return true
	let cur = resolve(dirname(full), linkText)
	const seen = new Set()
	for (let hop = 0; hop < 8; hop++) {
		if (!insideThree(dataDir, cur) || seen.has(cur)) return true
		seen.add(cur)
		const st = await lstat(cur).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
		if (!st?.isSymbolicLink()) return false
		cur = resolve(dirname(cur), await readlink(cur))
	}
	return true
}

async function walk(dataDir, dir, rel, entries, budget) {
	const st = await lstat(dir)
	entries.push({path: rel, type: '5', mode: st.mode & 0o777 || 0o700, data: Buffer.alloc(0), mtime: Math.floor(st.mtimeMs / 1000)})
	const names = (await readdir(dir, {withFileTypes: true})).map((item) => item.name).sort()
	for (const name of names) {
		if (!name || name === '.' || name === '..' || name.includes('\0') || name.includes('/')) continue
		const full = join(dir, name)
		const relPath = `${rel}/${name}`
		const child = await lstat(full)
		if (child.isSymbolicLink()) {
			const linkText = await readlink(full)
			if (await symlinkLeaves(dataDir, full, linkText)) continue
			entries.push({path: relPath, type: '2', linkname: linkText, mode: 0o777, data: Buffer.alloc(0), mtime: Math.floor(child.mtimeMs / 1000)})
			continue
		}
		if (child.isDirectory()) {
			await walk(dataDir, full, relPath, entries, budget)
			continue
		}
		if (!child.isFile()) continue
		if (child.size > UNLOCK_KEY_MAX_BYTES || budget.total + child.size > UNLOCK_KEY_MAX_BYTES) throw new RpcError('PAYLOAD_TOO_LARGE', 'The unlock key is too large')
		const data = await readFile(full)
		if (budget.total + data.length > UNLOCK_KEY_MAX_BYTES) throw new RpcError('PAYLOAD_TOO_LARGE', 'The unlock key is too large')
		budget.total += data.length
		entries.push({path: relPath, type: '0', mode: child.mode & 0o777 || 0o600, data, mtime: Math.floor(child.mtimeMs / 1000)})
	}
}

export async function packUnlockKey(dataDir) {
	const entries = []
	const budget = {total: 0}
	for (const name of UNLOCK_DIRS) {
		const root = join(dataDir, name)
		const st = await lstat(root).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
		if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
		await walk(dataDir, root, name, entries, budget)
	}
	return encodeTar(entries)
}

export async function unpackUnlockKey(dataDir, bytes) {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
	if (buf.length > UNLOCK_KEY_MAX_BYTES) throw new RpcError('PAYLOAD_TOO_LARGE', 'That unlock key is too large')
	const entries = parseTar(buf)
	if (!entries.length) throw new RpcError('BAD_REQUEST', 'That unlock key is empty')
	const planned = []
	for (const entry of entries) {
		const parts = safeParts(entry.path)
		if (!parts || (entry.type !== '0' && entry.type !== '5' && entry.type !== '2')) throw refused()
		if (entry.type === '2' && !linkInside(dataDir, parts, entry.linkname)) throw refused()
		if (!(await parentsAreReal(dataDir, parts))) throw refused()
		const dest = join(dataDir, ...parts)
		if (entry.type === '5') {
			const st = await lstat(dest).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
			if (st && (st.isSymbolicLink() || !st.isDirectory())) throw refused()
		} else {
			const st = await lstat(dest).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
			if (st?.isDirectory() && !st.isSymbolicLink()) throw refused()
		}
		planned.push({...entry, parts})
	}
	const links = new Set(planned.filter((entry) => entry.type === '2').map((entry) => entry.parts.join('/')))
	for (const entry of planned) {
		if (entry.type === '2') continue
		for (let i = 1; i < entry.parts.length; i++) if (links.has(entry.parts.slice(0, i).join('/'))) throw refused()
	}
	let files = 0
	for (const entry of planned) {
		const dest = join(dataDir, ...entry.parts)
		if (entry.type === '5') {
			await ensureRealDir(dest, dataDir)
			continue
		}
		await ensureRealDir(dirname(dest), dataDir)
		if (!insideThree(dataDir, dest)) throw refused()
		if (entry.type === '2') {
			const st = await lstat(dest).catch((error) => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
			if (st?.isDirectory() && !st.isSymbolicLink()) throw refused()
			if (st) await unlink(dest)
			await symlink(entry.linkname, dest)
			continue
		}
		await writeAtomic(dest, entry.data, {mode: entry.mode || 0o600})
		files += 1
	}
	return {files}
}

export async function handleUnlockKeyRequest(req, res, {dataDir, owner}) {
	if (!owner) {
		sendJson(res, 403, {error: 'Only the server’s owner can save or bring back the unlock key'})
		return
	}
	if (req.method === 'GET') {
		const data = await packUnlockKey(dataDir)
		res.writeHead(200, {
			'content-type': 'application/x-tar',
			'content-length': data.length,
			'content-disposition': 'attachment; filename="unlock-key.tar"',
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
		})
		res.end(data)
		return
	}
	if (req.method !== 'POST') {
		sendJson(res, 405, {error: 'Method not allowed'})
		return
	}
	const chunks = []
	let size = 0
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		size += buf.length
		if (size > UNLOCK_KEY_MAX_BYTES) {
			req.resume?.()
			sendJson(res, 413, {error: 'That unlock key is too large'})
			return
		}
		chunks.push(buf)
	}
	const result = await unpackUnlockKey(dataDir, Buffer.concat(chunks))
	sendJson(res, 200, {ok: true, files: result.files})
}
