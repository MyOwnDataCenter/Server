// Clip book: one private book for each signed-in person, outside Home so Files, Samba, and the
// download URL cannot serve it. A file on the server or another computer is a reference. The bytes
// move only when the person pastes. A damaged book is left byte-for-byte and new clips are refused.
import {createReadStream, createWriteStream} from 'node:fs'
import {chmod, mkdir, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {once} from 'node:events'
import {finished, pipeline} from 'node:stream/promises'
import JSZip from 'jszip'
import {randomBytes} from 'node:crypto'
import {dirname, join} from 'node:path'

import {readJsonState, writeAtomic, plainObject} from './atomic.mjs'
import {clipIsGoneContainer, clipIsGoneGuest} from './guest-traces.mjs'
import {RpcError, sendError, sendJson} from './rpc.mjs'
import {FOLDER_FROM_COMPUTER, FOLDER_TO_COMPUTER, MISSING_FILE} from './transferRules.mjs'

export const CLIP_LIMITS = {
	text: 256 * 1024,
	image: 8 * 1024 * 1024,
	stats: 256 * 1024,
	budget: 100 * 1024 * 1024,
	max: 200,
	preview: 240,
}
const RPC_TEXT = 48 * 1024
const PASTE_TEXT = 32 * 1024
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/
const CLIP_ID = /^[0-9a-f]{16}$/
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const FULL = 'The clip book is full. Remove a clip first.'
const DAMAGED = 'The clip book is damaged and was left unchanged.'
const STILL = 'That file is still on that computer.'
const TOO_WIDE = 'That folder has more files than can be copied at once.'
const TOO_DEEP = 'That folder is nested too deeply to copy.'
const CHANGED = 'That file changed, so it was left where it is.'
const OWNER = 'Only the server’s owner can use files on another computer'

const oneLine = (text, n = CLIP_LIMITS.preview) =>
	String(text ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, n)

function cleanLabel(input, fallback) {
	const text = oneLine(input || fallback || 'Clip', 80)
	return text || 'Clip'
}

function fileName(label, ext) {
	// A name Files can save: no slash, and not hidden (a copied path or ".env" would be refused).
	const base = cleanLabel(label, 'clip').replace(/[/\\]/g, '_').replace(/^\.+/, '').trim().slice(0, 80) || 'clip'
	const lower = base.toLowerCase()
	const named = ext && !lower.endsWith(ext) ? `${base}${ext}` : base
	return named.slice(0, 120)
}

function itemOk(item, scope) {
	if (!plainObject(item)) return false
	if (typeof item.path !== 'string' || item.path.length < 1 || item.path.length > 1024 || /[\u0000-\u001f\u007f]/.test(item.path)) return false
	if (scope === 'server' && !item.path.startsWith('/')) return false
	if (item.dir != null && item.dir !== true) return false
	if (item.dir === true) return Number.isSafeInteger(item.mtime)
	return Number.isSafeInteger(item.size) && item.size >= 0 && Number.isSafeInteger(item.mtime)
}

function refOk(ref, kind) {
	if (kind !== 'file') return ref == null
	if (!plainObject(ref)) return false
	if (ref.scope !== 'server' && ref.scope !== 'swarm' && ref.scope !== 'machine' && ref.scope !== 'container') return false
	if (typeof ref.path !== 'string' || ref.path.length < 1 || ref.path.length > 1024 || /[\u0000-\u001f\u007f]/.test(ref.path)) return false
	if ((ref.scope === 'server' || ref.scope === 'container') && !ref.path.startsWith('/')) return false
	if (ref.scope === 'container' && (typeof ref.container !== 'string' || !/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(ref.container))) return false
	if (ref.scope !== 'server' && (typeof ref.id !== 'string' || !USER_ID.test(ref.id))) return false
	if (ref.dir != null && ref.dir !== true) return false
	if (ref.items != null) {
		if (!Array.isArray(ref.items) || ref.items.length < 2 || ref.items.length > 40) return false
		if (!ref.items.every((item) => itemOk(item, ref.scope))) return false
	}
	if (ref.scope === 'machine') return ref.size == null && ref.mtime == null
	return Number.isSafeInteger(ref.size) && ref.size >= 0 && Number.isSafeInteger(ref.mtime)
}

function clipOk(clip, seen) {
	if (!plainObject(clip) || typeof clip.id !== 'string' || !CLIP_ID.test(clip.id) || seen.has(clip.id)) return false
	seen.add(clip.id)
	if (!['text', 'image', 'stats', 'file'].includes(clip.kind)) return false
	if (!Number.isSafeInteger(clip.at) || clip.at < 0) return false
	if (typeof clip.label !== 'string' || clip.label.length < 1 || clip.label.length > 80) return false
	if (typeof clip.where !== 'string' || clip.where.length > 16) return false
	if (typeof clip.name !== 'string' || clip.name.length < 1 || clip.name.length > 120) return false
	if (typeof clip.preview !== 'string' || clip.preview.length > CLIP_LIMITS.preview) return false
	if (clip.cut != null && clip.cut !== true) return false
	if (clip.kind === 'file') return refOk(clip.ref, 'file') && clip.bytes == null
	return Number.isSafeInteger(clip.bytes) && clip.bytes >= 0 && clip.ref == null
}

function validBook(value) {
	if (!plainObject(value) || !Array.isArray(value.clips)) return false
	const seen = new Set()
	return value.clips.every((clip) => clipOk(clip, seen))
}

async function readCapped(req, cap) {
	const declared = req.headers?.['content-length']
	if (declared != null && declared !== '') {
		const n = Number(declared)
		if (!Number.isInteger(n) || n < 0 || n > cap) throw new RpcError('BAD_REQUEST', 'That clip is too big.')
	}
	const chunks = []
	let total = 0
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		total += buf.length
		if (total > cap) {
			req.destroy?.()
			throw new RpcError('BAD_REQUEST', 'That clip is too big.')
		}
		chunks.push(buf)
	}
	return Buffer.concat(chunks)
}

function decodeText(buf) {
	let text
	try {
		text = new TextDecoder('utf-8', {fatal: true}).decode(buf)
	} catch {
		throw new RpcError('BAD_REQUEST', 'That text isn’t valid.')
	}
	if (!text.trim()) throw new RpcError('BAD_REQUEST', 'There’s nothing to clip.')
	return text
}

function chunker(stream) {
	const it = stream[Symbol.asyncIterator]()
	let pending = Buffer.alloc(0)
	let done = false
	return async (n) => {
		while (pending.length < n && !done) {
			const step = await it.next()
			if (step.done) {
				done = true
				break
			}
			const part = Buffer.from(step.value)
			pending = pending.length ? Buffer.concat([pending, part]) : part
		}
		if (!pending.length) return Buffer.alloc(0)
		const out = pending.subarray(0, Math.min(n, pending.length))
		pending = pending.subarray(out.length)
		return Buffer.from(out)
	}
}

// One folder is one transfer item. Report bytes as each file is pushed so the row can move before the folder finishes.
function trackBytes(total, report) {
	let done = 0
	const tell = async (at, name) => {
		if (typeof report !== 'function' || !(total > 0)) return
		await report(Math.max(0, Math.min(at, total)), total, name).catch(() => {})
	}
	return {
		done: () => done,
		async onChunk(fileNoted, name) {
			await tell(done + fileNoted, name)
		},
		async landed(size, noted, name) {
			done += noted > 0 ? noted : Number(size) || 0
			await tell(done, name)
		},
	}
}

function streamedPush(readChunk, size, name, track) {
	let noted = 0
	return {
		read: async (n) => {
			const chunk = await readChunk(n)
			const len = chunk?.length || 0
			if (len) {
				noted += len
				await track?.onChunk(noted, name)
			}
			return chunk
		},
		finish: () => track?.landed(size, noted, name),
	}
}

function disposition(name, inline) {
	const ascii = String(name || 'clip').replace(/[^\w. -]/g, '_').slice(0, 100) || 'clip'
	return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"`
}

// A percentage is printed only for a real number. An object from a sampler must not become "CPU [object Object]%".
function finite(v) {
	return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function cpuBit(v) {
	const n = finite(v)
	return n == null ? 'CPU' : `CPU ${Math.round(n)}%`
}
function statsPreview(scope, name, stats) {
	if (scope === 'server') {
		const used = finite(stats?.memory?.totalUsed)
		const size = finite(stats?.memory?.size)
		const memBit = used != null && size != null && size > 0 ? `memory ${Math.round(used / 1048576)} of ${Math.round(size / 1048576)} MB` : 'memory'
		return oneLine(`This server · ${cpuBit(stats?.cpu?.totalUsed)} · ${memBit}`)
	}
	if (scope === 'machine') {
		const mem = finite(stats?.last?.memMb)
		return oneLine(`${name || 'Machine'} · ${cpuBit(stats?.last?.cpu)} · ${mem == null ? 'memory' : `memory ${Math.round(mem)} MB`}`)
	}
	const used = finite(stats?.mem?.used)
	const total = finite(stats?.mem?.total)
	const memBit = used != null && total != null ? `memory ${Math.round(used / 1048576)} of ${Math.round(total / 1048576)} MB` : 'memory'
	return oneLine(`${name || 'Computer'} · ${cpuBit(stats?.cpu)} · ${memBit}`)
}

function amount(bytes) {
	const gb = bytes / 1024 ** 3
	if (gb >= 10) return `${Math.round(gb)} GB`
	if (gb >= 1) return `${Math.round(gb * 10) / 10} GB`
	return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
}

// A container's disk is the Incus limit, not the pool the guest's df reports.
export function diskFitMessage(name, diskBytes, needBytes) {
	const who = String(name || 'That computer')
	return `${who} is out of space for this. Its disk is ${amount(diskBytes)} and the copy needs ${amount(needBytes)}.`
}

export function createClips({dataDir, files, fleet, incus = null, readers = {}, roleOf = () => 'member', authenticate = () => null, urlUser = () => null, limits: override = {}, capacity = null, now = () => Date.now()} = {}) {
	const limits = {...CLIP_LIMITS, ...override}
	const tails = new Map()
	const withBook = (userId, fn) => {
		const prev = tails.get(userId) ?? Promise.resolve()
		const run = prev.catch(() => {}).then(fn)
		const tail = run.catch(() => {})
		tails.set(userId, tail)
		tail.then(() => {
			if (tails.get(userId) === tail) tails.delete(userId)
		})
		return run
	}

	function actor(auth) {
		const userId = String(auth?.userId ?? '')
		if (!USER_ID.test(userId)) throw new RpcError('FORBIDDEN', 'That account can’t keep a clip book')
		const given = auth?.role
		const role = given === 'owner' || given === 'member' ? given : roleOf(userId) === 'owner' ? 'owner' : 'member'
		return {userId, role}
	}
	const requireOwner = (who) => {
		if (who.role !== 'owner') throw new RpcError('FORBIDDEN', OWNER)
	}
	const bookDir = (userId) => join(dataDir, 'clips', userId)
	const bookFile = (userId) => join(bookDir(userId), 'book.json')

	async function ensure(userId) {
		const root = join(dataDir, 'clips')
		const dir = bookDir(userId)
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(root, 0o700)
		await chmod(dir, 0o700)
		return dir
	}
	async function load(userId) {
		const file = bookFile(userId)
		const state = await readJsonState(file, {validate: validBook, label: 'omarchyd'})
		if (state.damaged) return {damaged: true, clips: null, file}
		if (state.status === 'missing') return {damaged: false, clips: [], file}
		return {damaged: false, clips: state.value.clips, file}
	}
	const pub = (clip) => {
		const row = {id: clip.id, kind: clip.kind, at: clip.at, label: clip.label, where: clip.where, name: clip.name, preview: clip.preview}
		if (clip.cut) row.cut = true
		if (clip.bytes != null) row.bytes = clip.bytes
		if (clip.ref) {
			row.ref = {scope: clip.ref.scope, path: clip.ref.path, ...(clip.ref.id ? {id: clip.ref.id} : {}), ...(clip.ref.container ? {container: clip.ref.container} : {}), size: clip.ref.size ?? null, mtime: clip.ref.mtime ?? null}
			if (clip.ref.dir) {
				row.dir = true
				row.ref.dir = true
			}
			if (Array.isArray(clip.ref.items)) {
				row.ref.items = clip.ref.items.map((item) => ({
					path: item.path,
					size: item.size ?? null,
					mtime: item.mtime ?? null,
					...(item.dir ? {dir: true} : {}),
				}))
			}
		}
		return row
	}
	const usedBytes = (clips) => clips.reduce((n, clip) => n + (Number.isSafeInteger(clip.bytes) ? clip.bytes : 0), 0)

	async function addRow(who, row, blob) {
		return withBook(who.userId, async () => {
			const book = await load(who.userId)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			if (book.clips.length >= limits.max) throw new RpcError('CONFLICT', FULL)
			if (blob && usedBytes(book.clips) + blob.length > limits.budget) throw new RpcError('CONFLICT', 'The clip book has reached its size limit. Remove a clip first.')
			const dir = await ensure(who.userId)
			if (blob) {
				const path = join(dir, `${row.id}.blob`)
				await writeFile(path, blob, {mode: 0o600})
				await chmod(path, 0o600)
				try {
					await writeAtomic(book.file, JSON.stringify({clips: [...book.clips, row]}, null, '\t'))
				} catch (error) {
					await rm(path, {force: true}).catch(() => {})
					throw error
				}
			} else {
				await writeAtomic(book.file, JSON.stringify({clips: [...book.clips, row]}, null, '\t'))
			}
			return pub(row)
		})
	}

	function textRow(text, meta) {
		const where = meta?.where === 'desktop' ? 'desktop' : 'terminal'
		const label = cleanLabel(meta?.label, oneLine(text, 80))
		return {
			id: randomBytes(8).toString('hex'),
			kind: 'text',
			at: now(),
			label,
			...(meta?.cut === true || meta?.cut === '1' ? {cut: true} : {}),
			where,
			name: fileName(label, '.txt'),
			bytes: Buffer.byteLength(text),
			preview: oneLine(text),
		}
	}
	async function addTextBuffer(who, buf, meta) {
		if (buf.length > limits.text) throw new RpcError('BAD_REQUEST', 'That clip is too big.')
		const text = decodeText(buf)
		const row = textRow(text, meta)
		row.bytes = buf.length
		return addRow(who, row, buf)
	}

	async function addStats(input, ctx) {
		const who = actor(ctx.auth)
		const scope = input?.scope
		if (scope !== 'server' && scope !== 'machine' && scope !== 'swarm') throw new RpcError('BAD_REQUEST', 'Choose this server, a machine, or a computer')
		if (scope !== 'server') requireOwner(who)
		let found = {name: 'This server', stats: null}
		if (scope === 'server') found = {name: 'This server', stats: await readers.server?.()}
		else if (scope === 'machine') {
			found = await readers.machine?.(String(input?.id ?? ''))
			if (!found?.name) throw new RpcError('NOT_FOUND', 'That machine isn’t on this server')
		} else {
			found = await readers.swarm?.(String(input?.id ?? ''))
			if (!found?.name) throw new RpcError('NOT_FOUND', 'That computer isn’t in your swarm')
		}
		let body
		try {
			body = JSON.stringify(found.stats ?? {})
		} catch {
			throw new RpcError('BAD_REQUEST', 'That snapshot can’t be kept.')
		}
		const buf = Buffer.from(body)
		if (buf.length > limits.stats) throw new RpcError('BAD_REQUEST', 'That snapshot is too big to keep.')
		const preview = statsPreview(scope, found.name, found.stats)
		const label = cleanLabel(input?.label, preview)
		const row = {id: randomBytes(8).toString('hex'), kind: 'stats', at: now(), label, where: scope, name: fileName(label, '.json'), bytes: buf.length, preview}
		return addRow(who, row, buf)
	}

	function vmPath(path) {
		const text = String(path ?? '')
		if (!text || text.length > 1024 || /[\u0000-\u001f\u007f]/.test(text)) return null
		return text
	}
	function cutOf(input) {
		return input?.cut === true || input?.cut === '1' ? {cut: true} : {}
	}
	async function addFiles(who, input, paths) {
		const scope = input?.scope
		if (scope !== 'server' && scope !== 'swarm' && scope !== 'container') throw new RpcError('BAD_REQUEST', 'Choose a file on this server or a computer')
		if (paths.length > 40) throw new RpcError('BAD_REQUEST', 'Choose fewer files')
		if (scope === 'swarm' || scope === 'container') requireOwner(who)
		const id = String(input?.id ?? '')
		const items = []
		for (const path of paths) {
			if (scope === 'server') {
				const info = await files.inspect(path)
				items.push({path: info.path, size: info.dir ? 0 : info.size, mtime: info.mtimeMs, ...(info.dir ? {dir: true} : {})})
			} else if (scope === 'container') {
				if (!incus?.stat) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
				const info = await incus.stat({hostId: String(input?.id ?? ''), name: String(input?.container ?? ''), path})
				items.push({path, size: info.dir ? 0 : info.size ?? 0, mtime: 0, ...(info.dir ? {dir: true} : {})})
			} else {
				const info = await fleet.stat(id, path)
				if (!info) throw new RpcError('NOT_FOUND', 'That file isn’t in your home folder')
				const dir = !!info.dir
				if (!dir && (!Number.isSafeInteger(info.size) || info.size < 0)) throw new RpcError('BAD_GATEWAY', 'That computer didn’t say how big the file is')
				items.push({path, size: dir ? 0 : info.size, mtime: Number.isSafeInteger(info.mtime) ? info.mtime : 0, ...(dir ? {dir: true} : {})})
			}
		}
		const names = items.map((item) => item.path.split('/').filter(Boolean).at(-1) || 'file')
		const label = cleanLabel(input?.label, `${items.length} files`)
		const row = {
			id: randomBytes(8).toString('hex'),
			kind: 'file',
			at: now(),
			label,
			...cutOf(input),
			where: scope,
			name: fileName(names[0] || label),
			preview: oneLine(`${items.length} files · ${names.join(', ')}`),
			ref: {
				scope,
				path: items[0].path,
				...(scope === 'swarm' || scope === 'container' ? {id: scope === 'container' ? String(input?.id ?? '') : id} : {}),
				...(scope === 'container' ? {container: String(input?.container ?? '')} : {}),
				size: items.reduce((sum, item) => sum + (Number.isSafeInteger(item.size) ? item.size : 0), 0),
				mtime: items[0].mtime,
				items,
			},
		}
		return addRow(who, row, null)
	}
	async function addFile(input, ctx) {
		const who = actor(ctx.auth)
		const scope = input?.scope
		const many = Array.isArray(input?.paths) ? input.paths.map((path) => String(path)).filter((path) => path) : null
		if (many && many.length >= 2) return addFiles(who, input, many)
		if (scope === 'server') {
			const info = await files.inspect(String(input?.path ?? ''))
			const label = cleanLabel(input?.label, info.name)
			const row = {
				id: randomBytes(8).toString('hex'),
				kind: 'file',
				at: now(),
				label,
				...cutOf(input),
				where: 'server',
				name: fileName(info.name),
				preview: info.dir ? oneLine(`${info.name} · folder`) : oneLine(`${info.name} · ${info.size} bytes`),
				ref: {scope: 'server', path: info.path, size: info.dir ? 0 : info.size, mtime: info.mtimeMs, ...(info.dir ? {dir: true} : {})},
			}
			return addRow(who, row, null)
		}
		if (scope === 'swarm') {
			requireOwner(who)
			const id = String(input?.id ?? '')
			const path = String(input?.path ?? '')
			const info = await fleet.stat(id, path)
			const dir = !!info?.dir
			if (!dir && (!Number.isSafeInteger(info?.size) || info.size < 0)) throw new RpcError('BAD_GATEWAY', 'That computer didn’t say how big the file is')
			const label = cleanLabel(input?.label, info.name || 'file')
			const row = {
				id: randomBytes(8).toString('hex'),
				kind: 'file',
				at: now(),
				label,
				...cutOf(input),
				where: 'swarm',
				name: fileName(info.name || label),
				preview: dir ? oneLine(`${label} · folder`) : oneLine(`${label} on that computer · ${info.size} bytes`),
				ref: {scope: 'swarm', path, id, size: dir ? 0 : info.size, mtime: Number.isSafeInteger(info.mtime) ? info.mtime : 0, ...(dir ? {dir: true} : {})},
			}
			return addRow(who, row, null)
		}
		if (scope === 'container') {
			requireOwner(who)
			if (!incus?.stat) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
			const hostId = String(input?.id ?? '')
			const container = String(input?.container ?? '')
			const path = String(input?.path ?? '')
			const info = await incus.stat({hostId, name: container, path})
			const label = cleanLabel(input?.label, info.name || leafName(path))
			const row = {
				id: randomBytes(8).toString('hex'),
				kind: 'file',
				at: now(),
				label,
				...cutOf(input),
				where: 'container',
				name: fileName(info.name || label),
				preview: info.dir ? oneLine(`${label} · folder`) : oneLine(`${label} in ${container}`),
				ref: {scope: 'container', path, id: hostId, container, size: info.dir ? 0 : info.size ?? 0, mtime: 0, ...(info.dir ? {dir: true} : {})},
			}
			return addRow(who, row, null)
		}
		if (scope === 'machine') {
			requireOwner(who)
			const id = String(input?.id ?? '')
			const path = vmPath(input?.path)
			if (!path) throw new RpcError('BAD_REQUEST', 'Name the file on that machine')
			const found = await readers.machine?.(id)
			if (!found?.name) throw new RpcError('NOT_FOUND', 'That machine isn’t on this server')
			const base = path.split(/[/\\]/).filter(Boolean).at(-1) || 'file'
			const label = cleanLabel(input?.label, base)
			const row = {
				id: randomBytes(8).toString('hex'),
				kind: 'file',
				at: now(),
				label,
				where: 'machine',
				name: fileName(base),
				preview: oneLine(`${label} is still on ${found.name}`),
				ref: {scope: 'machine', path, id, size: null, mtime: null},
			}
			return addRow(who, row, null)
		}
		throw new RpcError('BAD_REQUEST', 'Choose a file on this server, a computer, or a container')
	}

	function fileFailure(error) {
		const code = error?.code
		const msg = String(error?.message ?? '')
		if (code === 'PRECONDITION_FAILED' || /offline/i.test(msg)) return 'offline'
		if (code === 'NOT_FOUND' && /swarm|isn’t on this server/i.test(msg)) return 'offline'
		if (code === 'NOT_FOUND' || MISSING_FILE.test(msg)) return 'missing'
		return 'offline'
	}
	async function blobThere(who, clip) {
		try {
			await blob(who, clip)
			return true
		} catch {
			return false
		}
	}
	function storedMachine(clip) {
		if (typeof clip.machine === 'string' && clip.machine) return clip.machine
		if (clip.kind === 'stats') {
			const name = String(clip.preview || '').split('·')[0].trim()
			return name || 'This server'
		}
		if (clip.where === 'desktop') return 'Desktop'
		return 'Terminal'
	}
	async function placeOf(who, clip) {
		if (clip.kind !== 'file') {
			const there = await blobThere(who, clip)
			return {machine: storedMachine(clip), availability: there ? 'available' : 'missing'}
		}
		const ref = clip.ref
		if (ref.scope === 'server') {
			try {
				const info = await files.inspect(ref.path)
				return {machine: 'This server', availability: 'available', dir: !!info.dir}
			} catch (error) {
				return {machine: 'This server', availability: fileFailure(error), dir: !!ref.dir}
			}
		}
		if (ref.scope === 'container') {
			const machine = ref.container || 'Container'
			if (!incus?.stat) return {machine, availability: 'offline', dir: !!ref.dir}
			try {
				const info = await incus.stat({hostId: ref.id, name: ref.container, path: ref.path})
				return {machine, availability: 'available', dir: !!info.dir}
			} catch (error) {
				return {machine, availability: fileFailure(error), dir: !!ref.dir}
			}
		}
		if (ref.scope === 'swarm') {
			let name = 'Another computer'
			const found = await readers.swarm?.(ref.id).catch(() => null)
			if (found?.name) name = found.name
			if (!found?.name || found.online === false) return {machine: name, availability: 'offline', dir: !!ref.dir}
			try {
				const info = await fleet.stat(ref.id, ref.path)
				if (!info) return {machine: name, availability: 'missing', dir: !!ref.dir}
				const dir = !!info.dir || !!ref.dir || !!ref.items?.some((item) => item.dir)
				return {machine: name, availability: 'available', dir}
			} catch (error) {
				return {machine: name, availability: fileFailure(error), dir: !!ref.dir}
			}
		}
		const found = await readers.machine?.(ref.id).catch(() => null)
		return {machine: found?.name || 'A virtual machine', availability: 'offline', dir: !!ref.dir}
	}
	async function annotate(who, clip) {
		const row = pub(clip)
		const place = await placeOf(who, clip)
		row.machine = place.machine
		row.availability = place.availability
		if (place.dir) row.dir = true
		return row
	}
	async function list(_input, ctx) {
		const who = actor(ctx.auth)
		const book = await load(who.userId)
		if (book.damaged) return {clips: [], damaged: true}
		const rows = []
		for (let i = book.clips.length - 1; i >= 0; i--) rows.push(await annotate(who, book.clips[i]))
		rows.sort((a, b) => b.at - a.at)
		return {clips: rows, damaged: false}
	}
	async function remove(input, ctx) {
		const who = actor(ctx.auth)
		return withBook(who.userId, async () => {
			const book = await load(who.userId)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const id = String(input?.id ?? '')
			if (!CLIP_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That clip isn’t in the book')
			if (!book.clips.some((clip) => clip.id === id)) throw new RpcError('NOT_FOUND', 'That clip isn’t in the book')
			await writeAtomic(book.file, JSON.stringify({clips: book.clips.filter((clip) => clip.id !== id)}, null, '\t'))
			await rm(join(bookDir(who.userId), `${id}.blob`), {force: true})
			return true
		})
	}

	async function take(who, id) {
		const book = await load(who.userId)
		if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
		if (!CLIP_ID.test(String(id ?? ''))) throw new RpcError('BAD_REQUEST', 'That clip isn’t in the book')
		const clip = book.clips.find((row) => row.id === id)
		if (!clip) throw new RpcError('NOT_FOUND', 'That clip isn’t in the book')
		return clip
	}
	async function blob(who, clip) {
		const path = join(bookDir(who.userId), `${clip.id}.blob`)
		const st = await stat(path).catch(() => null)
		if (!st?.isFile() || st.size !== clip.bytes) throw new RpcError('PRECONDITION_FAILED', 'That clip’s file is missing.')
		return path
	}
	async function textOf(who, clip) {
		if (clip.kind === 'stats') return clip.preview
		if (clip.kind !== 'text') throw new RpcError('BAD_REQUEST', clip.kind === 'image' ? 'Save that screenshot into a folder.' : 'Save that file into a folder.')
		if (clip.bytes > Math.min(PASTE_TEXT, limits.text)) throw new RpcError('BAD_REQUEST', 'That clip is too big to paste here. Save it into a folder.')
		return decodeText(await readFile(await blob(who, clip)))
	}

	// Several paths are one clip. Another computer receives the first file. The rest stay put.
	function firstFile(ref) {
		if (!Array.isArray(ref?.items) || !ref.items.length) return ref
		const item = ref.items[0]
		return {scope: ref.scope, path: item.path, id: ref.id, container: ref.container, size: item.size, mtime: item.mtime, dir: !!item.dir}
	}
	async function freshServer(ref) {
		if (Array.isArray(ref.items) && ref.items.length) {
			const infos = []
			for (const item of ref.items) infos.push(await freshServer({path: item.path, size: item.size, mtime: item.mtime, dir: item.dir}))
			return infos
		}
		const info = await files.inspect(ref.path)
		if (!!info.dir !== !!ref.dir) throw new RpcError('CONFLICT', CHANGED)
		if (info.dir) {
			if (info.mtimeMs !== ref.mtime) throw new RpcError('CONFLICT', CHANGED)
			return info
		}
		if (info.size !== ref.size || info.mtimeMs !== ref.mtime) throw new RpcError('CONFLICT', CHANGED)
		return info
	}
	async function freshSwarm(ref) {
		requireOwner({role: 'owner'})
		const lead = firstFile(ref)
		const info = await fleet.stat(ref.id, lead.path)
		const mtime = Number.isSafeInteger(info?.mtime) ? info.mtime : 0
		if (!!info?.dir !== !!lead.dir) throw new RpcError('CONFLICT', CHANGED)
		if (info?.dir) {
			if (mtime !== lead.mtime) throw new RpcError('CONFLICT', CHANGED)
			return info
		}
		if (info?.size !== lead.size || mtime !== lead.mtime) throw new RpcError('CONFLICT', CHANGED)
		return info
	}
	async function transferFile() {
		const root = join(dataDir, 'clips')
		const dir = join(root, '.transfer')
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(root, 0o700)
		await chmod(dir, 0o700)
		return join(dir, randomBytes(8).toString('hex'))
	}
	async function pullToTemp(ref) {
		const lead = firstFile(ref)
		const tmp = await transferFile()
		const out = createWriteStream(tmp, {flags: 'wx', mode: 0o600})
		try {
			const meta = await fleet.pull(ref.id, lead.path, async (buf) => {
				if (!out.write(buf)) await once(out, 'drain')
			})
			out.end()
			await finished(out)
			if (meta?.size !== lead.size) throw new RpcError('CONFLICT', CHANGED)
			return tmp
		} catch (error) {
			out.destroy()
			await rm(tmp, {force: true}).catch(() => {})
			throw error
		}
	}

	async function placeServer(path, folder, cut) {
		const op = cut ? files.move : files.copy
		return op({path, toDirectory: folder, collision: 'keep-both'})
	}
	// A cut leaves the source until the new copy is in place. A failed removal keeps the paste.
	async function dropCutSource(clip) {
		if (!clip?.cut || clip.kind !== 'file' || !clip.ref) return false
		const ref = clip.ref
		const paths = Array.isArray(ref.items) && ref.items.length ? ref.items.map((item) => item.path) : [ref.path]
		try {
			if (ref.scope === 'server') {
				if (typeof files.trash !== 'function') return true
				for (const path of paths) await files.trash({path})
				return false
			}
			if (ref.scope === 'swarm') {
				if (typeof fleet.remove !== 'function') return true
				for (const path of paths) await fleet.remove(ref.id, path)
				return false
			}
			return true
		} catch {
			return true
		}
	}
	function singleFolder(clip) {
		return clip?.kind === 'file' && clip.ref?.dir === true && !Array.isArray(clip.ref.items)
	}
	function leafName(path) {
		return String(path ?? '').split('/').filter(Boolean).at(-1) || 'folder'
	}
	function nests(source, destFolder) {
		const from = String(source ?? '').replace(/^\/+|\/+$/g, '')
		const dest = String(destFolder ?? '').replace(/^\/+|\/+$/g, '')
		if (!from) return false
		return dest === from || dest.startsWith(`${from}/`)
	}
	async function freeComputerName(id, folder, name) {
		const open = async (leaf) => {
			try {
				await fleet.stat(id, joinComputer(folder, leaf))
				return false
			} catch (error) {
				if (error?.code === 'NOT_FOUND' || /isn’t in your home folder|isn't in your home folder/i.test(error?.message ?? '')) return true
				throw error
			}
		}
		if (await open(name)) return name
		for (let n = 2; n < 100; n++) {
			const candidate = `${name} ${n}`
			if (await open(candidate)) return candidate
		}
		throw new RpcError('CONFLICT', 'That name is already there')
	}
	async function uniqueServerDir(parent, name) {
		const root = String(parent).replace(/\/+$/, '')
		for (let n = 1; n < 100; n++) {
			const leaf = n === 1 ? name : `${name} ${n}`
			const path = `${root}/${leaf}`
			try {
				await files.procedures['files.createDirectory'].run({path})
				return path
			} catch (error) {
				if (error?.code !== 'CONFLICT') throw error
			}
		}
		throw new RpcError('CONFLICT', 'That name is already there')
	}
	function spend(budget) {
		budget.n += 1
		if (budget.n > 5000) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
	}
	async function copyServerDir(computer, parent, virtualPath, preferredName, depth, budget, track = null) {
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
		spend(budget)
		const name = preferredName || (await files.inspect(virtualPath)).name
		const dest = joinComputer(parent, await freeComputerName(computer, parent, name))
		if (typeof fleet.mkdir !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t make a folder.')
		await fleet.mkdir(computer, dest)
		try {
			const listing = await files.procedures['files.list'].run({path: virtualPath})
			if (listing?.hasMore) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
			for (const entry of listing?.files ?? []) {
				if (entry.type === 'directory') await copyServerDir(computer, dest, entry.path, entry.name, depth + 1, budget, track)
				else {
					spend(budget)
					const opened = await files.openRead(entry.path)
					const streamed = streamedPush(chunker(opened.stream), opened.size, entry.name, track)
					try {
						await fleet.push(computer, joinComputer(dest, entry.name), opened.size, streamed.read)
						await streamed.finish()
					} finally {
						opened.stream.destroy()
					}
				}
			}
			return dest
		} catch (error) {
			if (typeof fleet.remove === 'function') await fleet.remove(computer, dest).catch(() => {})
			throw error
		}
	}
	async function computerEntries(id, source) {
		const entries = []
		let offset = 0
		for (;;) {
			const listing = await fleet.list(id, source, offset)
			entries.push(...(listing?.entries ?? []))
			const next = Number.isSafeInteger(listing?.next) ? listing.next : null
			if (!listing?.truncated) return entries
			if (next == null || next <= offset || entries.length > 5000) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
			offset = next
		}
	}
	async function copySwarmDir(fromId, source, computer, parent, preferredName, depth, budget, track = null) {
		if (fromId === computer && nests(source, parent)) throw new RpcError('BAD_REQUEST', 'That folder is inside itself')
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
		spend(budget)
		const info = await fleet.stat(fromId, source)
		if (!info?.dir) throw new RpcError('CONFLICT', CHANGED)
		const listing = {entries: await computerEntries(fromId, source)}
		const dest = joinComputer(parent, await freeComputerName(computer, parent, preferredName || info.name || leafName(source)))
		if (typeof fleet.mkdir !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t make a folder.')
		await fleet.mkdir(computer, dest)
		try {
			for (const entry of listing?.entries ?? []) {
				if (!entry?.name || entry.name.startsWith('.')) continue
				const child = source ? `${source}/${entry.name}` : entry.name
				if (entry.dir) await copySwarmDir(fromId, child, computer, dest, entry.name, depth + 1, budget, track)
				else {
					spend(budget)
					const file = await fleet.stat(fromId, child)
					const tmp = await pullToTemp({id: fromId, path: child, size: file.size, mtime: file.mtime})
					const stream = createReadStream(tmp)
					const streamed = streamedPush(chunker(stream), file.size, entry.name, track)
					try {
						await fleet.push(computer, joinComputer(dest, entry.name), file.size, streamed.read)
						await streamed.finish()
					} finally {
						stream.destroy()
						await rm(tmp, {force: true}).catch(() => {})
					}
				}
			}
			return dest
		} catch (error) {
			if (typeof fleet.remove === 'function') await fleet.remove(computer, dest).catch(() => {})
			throw error
		}
	}
	async function copySwarmDirToServer(id, source, serverDir, preferredName, depth, budget) {
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
		spend(budget)
		const info = await fleet.stat(id, source)
		if (!info?.dir) throw new RpcError('CONFLICT', CHANGED)
		const listing = {entries: await computerEntries(id, source)}
		const dest = await uniqueServerDir(serverDir, preferredName || info.name || leafName(source))
		try {
			for (const entry of listing?.entries ?? []) {
				if (!entry?.name || entry.name.startsWith('.')) continue
				const child = source ? `${source}/${entry.name}` : entry.name
				if (entry.dir) await copySwarmDirToServer(id, child, dest, entry.name, depth + 1, budget)
				else {
					spend(budget)
					const file = await fleet.stat(id, child)
					const tmp = await pullToTemp({id, path: child, size: file.size, mtime: file.mtime})
					try {
						await files.saveNew(dest, entry.name, createReadStream(tmp), 'keep-both')
					} finally {
						await rm(tmp, {force: true}).catch(() => {})
					}
				}
			}
			return dest
		} catch (error) {
			await files.trash?.({path: dest}).catch(() => {})
			throw error
		}
	}
	async function swarmBytes(id, source, depth, budget) {
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
		spend(budget)
		let total = 0
		for (const entry of await computerEntries(id, source)) {
			if (!entry?.name || entry.name.startsWith('.')) continue
			const child = source ? `${source}/${entry.name}` : entry.name
			if (entry.dir) total += await swarmBytes(id, child, depth + 1, budget)
			else {
				spend(budget)
				total += Number(entry.size) || 0
			}
		}
		return total
	}
	async function folderBytes(virtualPath, depth, budget) {
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
		spend(budget)
		const listing = await files.procedures['files.list'].run({path: virtualPath})
		if (listing?.hasMore) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
		let total = 0
		for (const entry of listing?.files ?? []) {
			if (entry.type === 'directory') total += await folderBytes(entry.path, depth + 1, budget)
			else {
				spend(budget)
				total += Number(entry.size) || 0
			}
		}
		return total
	}
	async function refuseIfDiskTooSmall(computer, bytes) {
		if (typeof capacity !== 'function' || !(bytes > 0)) return
		const limit = await capacity(computer).catch(() => null)
		if (!limit?.bytes || bytes <= limit.bytes) return
		throw new RpcError('PRECONDITION_FAILED', diskFitMessage(limit.name, limit.bytes, bytes))
	}
	async function pasteFolderOntoComputer(who, clip, computer, destFolder, report = null) {
		requireOwner(who)
		const ref = clip.ref
		if (ref.scope === 'machine') throw new RpcError('PRECONDITION_FAILED', STILL)
		if (ref.scope === 'server') {
			await freshServer(ref)
			const need = await folderBytes(ref.path, 0, {n: 0})
			await refuseIfDiskTooSmall(computer, need)
			const track = typeof report === 'function' && need > 0 ? trackBytes(need, report) : null
			const path = await copyServerDir(computer, destFolder, ref.path, null, 0, {n: 0}, track)
			return {path, kept: clip.cut ? await dropCutSource(clip) : false}
		}
		if (ref.scope === 'swarm') {
			await freshSwarm(ref)
			if (ref.id === computer && typeof fleet.copy === 'function') {
				if (nests(ref.path, destFolder)) throw new RpcError('BAD_REQUEST', 'That folder is inside itself')
				const op = clip.cut && typeof fleet.move === 'function' ? fleet.move : fleet.copy
				const placed = await op(computer, ref.path, destFolder)
				const path = typeof placed?.path === 'string' ? placed.path : joinComputer(destFolder, leafName(ref.path))
				const kept = op === fleet.copy && clip.cut ? await dropCutSource(clip) : false
				return {path, kept}
			}
			const need = typeof report === 'function' ? await swarmBytes(ref.id, ref.path, 0, {n: 0}) : 0
			const track = typeof report === 'function' && need > 0 ? trackBytes(need, report) : null
			const path = await copySwarmDir(ref.id, ref.path, computer, destFolder, null, 0, {n: 0}, track)
			return {path, kept: clip.cut ? await dropCutSource(clip) : false}
		}
		throw new RpcError('PRECONDITION_FAILED', STILL)
	}
	async function intoFolder(who, clip, folder) {
		if (typeof folder !== 'string' || !folder.startsWith('/')) throw new RpcError('BAD_REQUEST', 'Choose a folder')
		if (clip.kind === 'file' && clip.ref.scope === 'machine') throw new RpcError('PRECONDITION_FAILED', STILL)
		if (clip.kind === 'file' && clip.ref.scope === 'server') {
			await freshServer(clip.ref)
			if (Array.isArray(clip.ref.items) && clip.ref.items.length) {
				let saved = null
				for (const item of clip.ref.items) saved = await placeServer(item.path, folder, false)
				return {path: saved, kept: clip.cut ? await dropCutSource(clip) : false}
			}
			return {path: await placeServer(clip.ref.path, folder, !!clip.cut), kept: false}
		}
		if (clip.kind === 'file' && clip.ref.scope === 'container') {
			requireOwner(who)
			if (!incus?.copyOut) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
			const saved = await incus.copyOut(firstFile(clip.ref), folder)
			let kept = false
			if (clip.cut && incus.remove) {
				try {
					await incus.remove(firstFile(clip.ref))
				} catch {
					kept = true
				}
			}
			return {path: saved.path, kept}
		}
		if (clip.kind === 'file' && clip.ref.scope === 'swarm') {
			requireOwner(who)
			if (singleFolder(clip)) {
				await freshSwarm(clip.ref)
				const path = await copySwarmDirToServer(clip.ref.id, clip.ref.path, folder, null, 0, {n: 0})
				return {path, kept: clip.cut ? await dropCutSource(clip) : false}
			}
			if (clip.ref.dir || clip.ref.items?.some((item) => item.dir)) throw new RpcError('PRECONDITION_FAILED', FOLDER_FROM_COMPUTER)
			await freshSwarm(clip.ref)
			const tmp = await pullToTemp(clip.ref)
			try {
				const path = await files.saveNew(folder, clip.name, createReadStream(tmp), 'keep-both')
				// Several paths are one clip, and this paste writes one file. Leave the rest in place.
				const many = Array.isArray(clip.ref.items) && clip.ref.items.length > 1
				const kept = !clip.cut ? false : many ? true : await dropCutSource(clip)
				return {path, kept}
			} finally {
				await rm(tmp, {force: true}).catch(() => {})
			}
		}
		const path = await blob(who, clip)
		return {path: await files.saveNew(folder, clip.name, createReadStream(path), 'keep-both'), kept: false}
	}
	function joinComputer(folder, name) {
		const dir = String(folder ?? '').replace(/^\/+|\/+$/g, '')
		const base = String(name || 'clip').replace(/[/\\]/g, '_').replace(/^\.+/, '') || 'clip'
		return dir ? `${dir}/${base}` : base
	}
	async function ontoComputer(who, clip, computer, path, report = null) {
		requireOwner(who)
		if (clip.kind === 'file' && !singleFolder(clip) && (clip.ref.dir || clip.ref.items?.some((item) => item.dir))) {
			throw new RpcError('PRECONDITION_FAILED', FOLDER_TO_COMPUTER)
		}
		if (clip.kind === 'file' && clip.ref.scope === 'machine') throw new RpcError('PRECONDITION_FAILED', STILL)
		const dest = String(path ?? '')
		if (!dest) throw new RpcError('BAD_REQUEST', 'Name a file on that computer')
		let tmp = null
		try {
			let size
			let source
			if (clip.kind === 'file' && clip.ref.scope === 'server') {
				const lead = firstFile(clip.ref)
				const info = await freshServer(lead)
				size = info.size
				source = (await files.openRead(lead.path)).stream
			} else if (clip.kind === 'file' && clip.ref.scope === 'swarm') {
				const lead = firstFile(clip.ref)
				await freshSwarm(lead)
				tmp = await pullToTemp(lead)
				size = lead.size
				source = createReadStream(tmp)
			} else {
				const file = await blob(who, clip)
				size = clip.bytes
				source = createReadStream(file)
			}
			const track = typeof report === 'function' && size > 0 ? trackBytes(size, report) : null
			const streamed = streamedPush(chunker(source), size, clip.name, track)
			try {
				await refuseIfDiskTooSmall(computer, size)
				await fleet.push(computer, dest, size, streamed.read)
				await streamed.finish()
			} finally {
				source.destroy()
			}
			const samePlace = clip.kind === 'file' && clip.ref?.scope === 'swarm' && clip.ref.id === computer && (clip.ref.path === dest || clip.ref.items?.some((item) => item.path === dest))
			const many = clip.kind === 'file' && Array.isArray(clip.ref?.items) && clip.ref.items.length > 1
			const kept = !clip.cut || samePlace ? false : many ? true : await dropCutSource(clip)
			return {path: dest, kept}
		} finally {
			if (tmp) await rm(tmp, {force: true}).catch(() => {})
		}
	}

	async function pasteMany(who, ids, dest) {
		if (dest?.clipboard !== 'server') throw new RpcError('BAD_REQUEST', 'Choose where to paste it')
		const parts = []
		for (const id of ids) {
			const clip = await take(who, id)
			if (clip.kind !== 'text' && clip.kind !== 'stats') throw new RpcError('PRECONDITION_FAILED', 'Text and files go to different places.')
			parts.push((await textOf(who, clip)).trim())
		}
		const text = parts.filter((part) => part.length > 0).join('\n\n')
		if (typeof readers.writeClipboard !== 'function') throw new RpcError('PRECONDITION_FAILED', 'This server can’t take clipboard text right now')
		await readers.writeClipboard(text)
		return {text, count: ids.length}
	}
	async function pasteIntoContainer(who, clip, dest) {
		requireOwner(who)
		if (clip.kind !== 'file') throw new RpcError('PRECONDITION_FAILED', 'Paste that file on this server or in the container')
		const target = {hostId: dest.container, name: dest.containerName, folder: dest.folder}
		if (clip.ref.scope === 'container') {
			if (!incus?.carry) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
			const saved = await incus.carry(firstFile(clip.ref), target, {cut: !!clip.cut})
			return {path: saved.path, kept: false}
		}
		if (clip.ref.scope === 'server') {
			if (!incus?.pushServer) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
			await freshServer(firstFile(clip.ref))
			const saved = await incus.pushServer(firstFile(clip.ref).path, target)
			return {path: saved.path, kept: clip.cut ? await dropCutSource(clip) : false}
		}
		throw new RpcError('PRECONDITION_FAILED', 'Paste that file on this server or in the container')
	}
	async function paste(input, ctx) {
		const who = actor(ctx.auth)
		const dest = input?.dest
		const ids = Array.isArray(input?.ids) ? input.ids.map((id) => String(id)).filter(Boolean) : null
		if (ids && ids.length > 1) return pasteMany(who, ids, dest)
		const clip = await take(who, ids?.length === 1 ? ids[0] : input?.id)
		if (dest === 'text' || dest?.text === true) return {text: await textOf(who, clip)}
		if (dest?.clipboard === 'server') {
			const text = await textOf(who, clip)
			if (typeof readers.writeClipboard !== 'function') throw new RpcError('PRECONDITION_FAILED', 'This server can’t take clipboard text right now')
			await readers.writeClipboard(text)
			return {text}
		}
		const filled = (value) => typeof value === 'string' && value.trim()
		if (filled(dest?.container) && filled(dest?.containerName) && filled(dest?.folder)) {
			return pasteIntoContainer(who, clip, dest)
		}
		if (filled(dest?.computer) && filled(dest?.folder)) {
			if (singleFolder(clip)) return pasteFolderOntoComputer(who, clip, dest.computer, dest.folder, input?.report)
			return ontoComputer(who, clip, dest.computer, joinComputer(dest.folder, clip.name), input?.report)
		}
		if (filled(dest?.folder)) return intoFolder(who, clip, dest.folder)
		if (filled(dest?.computer)) return ontoComputer(who, clip, dest.computer, dest.path, input?.report)
		throw new RpcError('BAD_REQUEST', 'Choose where to paste it')
	}
	async function fleetList(input, ctx) {
		const who = actor(ctx.auth)
		requireOwner(who)
		return fleet.list(String(input?.id ?? ''), input?.path ?? '')
	}

	async function resetAll() {
		await rm(join(dataDir, 'clips'), {recursive: true, force: true})
	}
	// id is one machine that was just deleted. keepIds is every machine still on the server.
	// names are display names no remaining machine uses, taken from the chats that named them.
	async function forgetGuestMachines({id = '', name = '', names = [], keepIds = null} = {}) {
		let users = []
		try {
			users = await readdir(join(dataDir, 'clips'))
		} catch {
			return 0
		}
		let removed = 0
		for (const userId of users) {
			if (!USER_ID.test(userId)) continue
			await withBook(userId, async () => {
				const book = await load(userId)
				if (book.damaged || !book.clips) return
				const stay = []
				const drop = []
				for (const clip of book.clips) {
					if (clipIsGoneGuest(clip, {id, name, names, keepIds})) drop.push(clip)
					else stay.push(clip)
				}
				if (!drop.length) return
				removed += drop.length
				await writeAtomic(book.file, JSON.stringify({clips: stay}, null, '\t'))
				for (const clip of drop) await rm(join(bookDir(userId), `${clip.id}.blob`), {force: true})
			})
		}
		return removed
	}
	// name is one container that was just deleted. keepNames is every container and virtual machine
	// that is still here. names are container names no remaining guest uses.
	async function forgetGuestContainers({name = '', names = [], keepNames = null} = {}) {
		let users = []
		try {
			users = await readdir(join(dataDir, 'clips'))
		} catch {
			return 0
		}
		let removed = 0
		for (const userId of users) {
			if (!USER_ID.test(userId)) continue
			await withBook(userId, async () => {
				const book = await load(userId)
				if (book.damaged || !book.clips) return
				const stay = []
				const drop = []
				for (const clip of book.clips) {
					if (clipIsGoneContainer(clip, {name, names, keepNames})) drop.push(clip)
					else stay.push(clip)
				}
				if (!drop.length) return
				removed += drop.length
				await writeAtomic(book.file, JSON.stringify({clips: stay}, null, '\t'))
				for (const clip of drop) await rm(join(bookDir(userId), `${clip.id}.blob`), {force: true})
			})
		}
		return removed
	}

	function browser(req) {
		const auth = authenticate(req)
		if (!auth || auth.kind !== 'browser') return null
		return auth
	}
	async function httpText(req, res, url) {
		const auth = browser(req)
		if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
		try {
			const clip = await addTextBuffer(actor(auth), await readCapped(req, limits.text), Object.fromEntries(url.searchParams))
			return sendJson(res, 200, {ok: true, clip})
		} catch (error) {
			if (!res.headersSent) return sendError(res, error)
			res.destroy()
		}
	}
	async function httpImage(req, res, url) {
		const auth = browser(req)
		if (!auth) return sendJson(res, 401, {error: 'unauthorized'})
		try {
			const buf = await readCapped(req, limits.image)
			if (buf.length < PNG.length || !buf.subarray(0, PNG.length).equals(PNG)) throw new RpcError('BAD_REQUEST', 'That isn’t a PNG screenshot.')
			const label = cleanLabel(url.searchParams.get('label'), 'Screenshot')
			const row = {id: randomBytes(8).toString('hex'), kind: 'image', at: now(), label, where: 'desktop', name: fileName(label, '.png'), bytes: buf.length, preview: 'Screenshot'}
			const clip = await addRow(actor(auth), row, buf)
			return sendJson(res, 200, {ok: true, clip})
		} catch (error) {
			if (!res.headersSent) return sendError(res, error)
			res.destroy()
		}
	}
	const ZIP_FILES = 5000
	const ZIP_BYTES = 2 * 1024 * 1024 * 1024
	function archiveClip(clip) {
		if (clip?.kind !== 'file' || !clip.ref) return false
		if (clip.ref.dir === true) return true
		const items = clip.ref.items
		return Array.isArray(items) && (items.length > 1 || items.some((item) => item.dir))
	}
	function clipEntries(ref) {
		if (Array.isArray(ref.items) && ref.items.length) return ref.items.map((item) => ({path: item.path, dir: !!item.dir, size: item.size}))
		return [{path: ref.path, dir: !!ref.dir, size: ref.size}]
	}
	function zipLeaf(name, used) {
		const base = String(name || 'file').replace(/[/\\]/g, '_').replace(/^\.+/, '') || 'file'
		if (!used.has(base)) {
			used.add(base)
			return base
		}
		const dot = base.lastIndexOf('.')
		const stem = dot > 0 ? base.slice(0, dot) : base
		const ext = dot > 0 ? base.slice(dot) : ''
		for (let n = 2; n < 1000; n++) {
			const candidate = `${stem} (${n})${ext}`
			if (!used.has(candidate)) {
				used.add(candidate)
				return candidate
			}
		}
		throw new RpcError('CONFLICT', 'Too many items share that name')
	}
	function spendZip(budget, size) {
		const bytes = Number.isSafeInteger(size) && size > 0 ? size : 0
		budget.files += 1
		budget.bytes += bytes
		if (budget.files > ZIP_FILES || budget.bytes > ZIP_BYTES) throw new RpcError('PRECONDITION_FAILED', 'That download is too large')
	}
	function zipTooDeep(depth) {
		if (depth > 40) throw new RpcError('PRECONDITION_FAILED', TOO_DEEP)
	}
	function noted(track, name, size) {
		if (!track) return
		const n = Number.isSafeInteger(size) && size > 0 ? size : 0
		track.sent += n
		const total = track.total > 0 ? track.total : Math.max(track.sent, 1)
		void track.report?.(Math.min(track.sent, total), total, name)
	}
	async function addServerFile(zip, virtual, name, size, budget, streams, track) {
		spendZip(budget, size)
		const opened = await files.openRead(virtual)
		streams.push(opened.stream)
		zip.file(name, opened.stream)
		noted(track, name, size)
	}
	async function addServerNode(zip, virtual, inside, budget, depth, streams, track) {
		const info = await files.inspect(virtual)
		if (!info.dir) return addServerFile(zip, info.path, inside || info.name, info.size, budget, streams, track)
		zipTooDeep(depth)
		const listing = await files.procedures['files.list'].run({path: info.path})
		if (listing?.hasMore) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
		const prefix = inside || info.name || 'folder'
		const rows = listing?.files ?? []
		if (!rows.length) zip.folder(prefix)
		for (const entry of rows) {
			const child = `${prefix}/${entry.name}`
			if (entry.type === 'directory') await addServerNode(zip, entry.path, child, budget, depth + 1, streams, track)
			else await addServerFile(zip, entry.path, child, entry.size, budget, streams, track)
		}
	}
	async function listSwarm(id, rel) {
		if (typeof fleet.list !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That computer can’t be read from here')
		const entries = []
		let offset = 0
		const seen = new Set()
		for (;;) {
			const page = await fleet.list(id, rel, offset)
			for (const entry of page?.entries ?? []) {
				const name = String(entry?.name ?? '')
				if (!name || name === '.' || name === '..' || name.startsWith('.') || /[/\\\u0000]/.test(name)) continue
				entries.push(entry)
			}
			if (entries.length > ZIP_FILES) throw new RpcError('PRECONDITION_FAILED', 'That download is too large')
			const next = page?.next
			if (page?.truncated && next == null) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
			if (next == null || next === offset || seen.has(next)) break
			seen.add(next)
			offset = next
		}
		return entries
	}
	async function pullSwarmToTemp(id, rel) {
		const tmp = await transferFile()
		const out = createWriteStream(tmp, {flags: 'wx', mode: 0o600})
		try {
			await fleet.pull(id, rel, async (buf) => {
				if (!out.write(buf)) await once(out, 'drain')
			})
			out.end()
			await finished(out)
			return tmp
		} catch (error) {
			out.destroy()
			await rm(tmp, {force: true}).catch(() => {})
			throw error
		}
	}
	async function addSwarmFile(zip, id, rel, name, size, budget, temps, track) {
		spendZip(budget, size)
		const tmp = await pullSwarmToTemp(id, rel)
		temps.push(tmp)
		zip.file(name, createReadStream(tmp))
		noted(track, name, size)
	}
	async function addSwarmNode(zip, id, rel, inside, budget, depth, temps, track) {
		const info = await fleet.stat(id, rel)
		if (!info?.dir) return addSwarmFile(zip, id, rel, inside || info?.name || leafName(rel), info?.size, budget, temps, track)
		zipTooDeep(depth)
		const prefix = inside || info.name || leafName(rel)
		const rows = await listSwarm(id, rel)
		if (!rows.length) zip.folder(prefix)
		for (const entry of rows) {
			const child = rel ? `${String(rel).replace(/\/+$/, '')}/${entry.name}` : entry.name
			const nested = `${prefix}/${entry.name}`
			if (entry.dir) await addSwarmNode(zip, id, child, nested, budget, depth + 1, temps, track)
			else await addSwarmFile(zip, id, child, nested, entry.size, budget, temps, track)
		}
	}
	async function addDiskTree(zip, disk, inside, budget, depth, track) {
		const st = await stat(disk)
		if (st.isDirectory()) {
			zipTooDeep(depth)
			const names = (await readdir(disk)).filter((name) => name && !name.startsWith('.') && !name.includes('/') && !name.includes('\\'))
			if (!names.length) zip.folder(inside)
			for (const name of names) await addDiskTree(zip, join(disk, name), `${inside}/${name}`, budget, depth + 1, track)
			return
		}
		if (!st.isFile()) return
		spendZip(budget, st.size)
		zip.file(inside, createReadStream(disk))
		noted(track, inside, st.size)
	}
	function containerPlace(ref, item) {
		return {hostId: ref.id, name: ref.container, path: item.path}
	}
	function containerChildPath(parent, name) {
		const base = String(parent || '/')
		return base === '/' ? `/${name}` : `${base.replace(/\/+$/, '')}/${name}`
	}
	function listedContainerEntries(listed) {
		if (Array.isArray(listed)) return listed
		if (Array.isArray(listed?.entries)) return listed.entries
		return null
	}
	async function measureContainer(ref, item, budget, depth) {
		if (!incus?.stat) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		const info = await incus.stat(containerPlace(ref, item))
		if (!info?.dir) return spendZip(budget, info?.size)
		zipTooDeep(depth)
		if (typeof incus.list !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		const rows = listedContainerEntries(await incus.list(containerPlace(ref, item)))
		if (!rows) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		if (rows.length > ZIP_FILES) throw new RpcError('PRECONDITION_FAILED', 'That download is too large')
		for (const entry of rows) {
			const name = String(entry?.name ?? '')
			if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('\0')) continue
			const dir = entry.dir === true || entry.type === 'folder' || entry.type === 'directory'
			const child = {path: containerChildPath(item.path, name), dir}
			if (dir) await measureContainer(ref, child, budget, depth + 1)
			else if (!entry.type || entry.type === 'file') spendZip(budget, entry.size)
		}
	}
	async function addContainerNode(zip, ref, item, inside, budget, depth, temps, track) {
		if (!incus?.pull) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		await measureContainer(ref, item, {files: 0, bytes: 0}, depth)
		const tmp = await transferFile()
		temps.push(tmp)
		await incus.pull(containerPlace(ref, item), tmp, !!item.dir)
		const st = await stat(tmp).catch(() => null)
		if (!st) throw new RpcError('NOT_FOUND', 'That file isn’t there')
		if (st.isDirectory()) {
			if (track) {
				const extra = {files: 0, bytes: 0}
				await measureDisk(tmp, extra, depth)
				track.total = Math.max(track.total, track.sent + extra.bytes)
			}
			return addDiskTree(zip, tmp, inside || leafName(item.path), budget, depth, track)
		}
		if (!st.isFile()) throw new RpcError('BAD_REQUEST', 'That isn’t a regular file')
		spendZip(budget, st.size)
		if (track) track.total = Math.max(track.total, track.sent + st.size)
		zip.file(inside || leafName(item.path), createReadStream(tmp))
		noted(track, inside || leafName(item.path), st.size)
	}
	async function measureServer(virtual, budget, depth) {
		const info = await files.inspect(virtual)
		if (!info.dir) return spendZip(budget, info.size)
		zipTooDeep(depth)
		const listing = await files.procedures['files.list'].run({path: info.path})
		if (listing?.hasMore) throw new RpcError('PRECONDITION_FAILED', TOO_WIDE)
		for (const entry of listing?.files ?? []) {
			if (entry.type === 'directory') await measureServer(entry.path, budget, depth + 1)
			else spendZip(budget, entry.size)
		}
	}
	async function measureSwarm(id, rel, budget, depth) {
		const info = await fleet.stat(id, rel)
		if (!info?.dir) return spendZip(budget, info?.size)
		zipTooDeep(depth)
		for (const entry of await listSwarm(id, rel)) {
			const child = rel ? `${String(rel).replace(/\/+$/, '')}/${entry.name}` : entry.name
			if (entry.dir) await measureSwarm(id, child, budget, depth + 1)
			else spendZip(budget, entry.size)
		}
	}
	async function measureDisk(disk, budget, depth) {
		const st = await stat(disk)
		if (st.isDirectory()) {
			zipTooDeep(depth)
			const names = (await readdir(disk)).filter((name) => name && !name.startsWith('.') && !name.includes('/') && !name.includes('\\'))
			for (const name of names) await measureDisk(join(disk, name), budget, depth + 1)
			return
		}
		if (st.isFile()) spendZip(budget, st.size)
	}
	async function buildZip(who, clip, track) {
		if (clip.ref.scope === 'swarm' || clip.ref.scope === 'container') requireOwner(who)
		if (clip.ref.scope === 'machine') throw new RpcError('PRECONDITION_FAILED', STILL)
		const zip = new JSZip()
		const budget = {files: 0, bytes: 0}
		const streams = []
		const temps = []
		const used = new Set()
		const entries = clipEntries(clip.ref)
		const oneFolder = entries.length === 1 && entries[0].dir
		const rootName = oneFolder ? leafName(entries[0].path) : ''
		const downloadName = oneFolder ? fileName(rootName, '.zip') : fileName(clip.label || 'files', '.zip')
		try {
			if (clip.ref.scope === 'container') {
				const gate = {files: 0, bytes: 0}
				for (const item of entries) await measureContainer(clip.ref, item, gate, 0)
			}
			for (const item of entries) {
				const leaf = oneFolder ? rootName : zipLeaf(leafName(item.path), used)
				if (clip.ref.scope === 'server') await addServerNode(zip, item.path, leaf, budget, 0, streams, track)
				else if (clip.ref.scope === 'swarm') await addSwarmNode(zip, clip.ref.id, item.path, leaf, budget, 0, temps, track)
				else if (clip.ref.scope === 'container') await addContainerNode(zip, clip.ref, item, leaf, budget, 0, temps, track)
				else throw new RpcError('PRECONDITION_FAILED', STILL)
			}
		} catch (error) {
			await dropTemps(temps, streams)
			throw error
		}
		return {zip, streams, temps, downloadName}
	}
	async function dropTemps(temps, streams) {
		for (const stream of streams) stream.destroy()
		await Promise.all(temps.map((tmp) => rm(tmp, {recursive: true, force: true}).catch(() => {})))
	}
	async function serveClipZip(res, who, clip) {
		const {zip, streams, temps, downloadName} = await buildZip(who, clip, null)
		res.writeHead(200, {
			'content-type': 'application/zip',
			'content-disposition': disposition(downloadName, false),
			'x-content-type-options': 'nosniff',
			'cache-control': 'private, no-store',
		})
		const stream = zip.generateNodeStream({type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE'})
		let cleaned = false
		const cleanup = () => {
			if (cleaned) return
			cleaned = true
			void dropTemps(temps, streams)
		}
		res.on('close', () => {
			if (!res.writableFinished) {
				stream.destroy()
				cleanup()
			}
		})
		stream.on('error', () => {
			cleanup()
			res.destroy()
		})
		try {
			await pipeline(stream, res)
		} finally {
			cleanup()
		}
	}
	async function serveContainerFile(res, who, clip) {
		requireOwner(who)
		if (!incus?.pull) throw new RpcError('PRECONDITION_FAILED', 'That container can’t be read from here')
		const tmp = await transferFile()
		try {
			await incus.pull(containerPlace(clip.ref, {path: clip.ref.path}), tmp, false)
			const st = await stat(tmp)
			if (!st.isFile()) throw new RpcError('BAD_REQUEST', 'That isn’t a regular file')
			res.writeHead(200, {
				'content-type': 'application/octet-stream',
				'content-length': String(st.size),
				'content-disposition': disposition(clip.name, false),
				'x-content-type-options': 'nosniff',
				'cache-control': 'private, no-store',
			})
			const stream = createReadStream(tmp)
			res.on('close', () => {
				if (!res.writableFinished) stream.destroy()
			})
			stream.on('error', () => res.destroy())
			await pipeline(stream, res)
		} finally {
			await rm(tmp, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function httpItem(req, res, url) {
		const auth = urlUser(url.searchParams.get('token'), req)
		if (!auth?.userId) return sendJson(res, 401, {error: 'unauthorized'})
		try {
			const who = actor(auth)
			const clip = await take(who, url.searchParams.get('id'))
			const asDownload = url.searchParams.get('download') === '1'
			if (clip.kind === 'file' && clip.ref.scope === 'machine') throw new RpcError('PRECONDITION_FAILED', STILL)
			if (clip.kind === 'file' && archiveClip(clip)) return await serveClipZip(res, who, clip)
			if (clip.kind === 'file' && clip.ref.scope === 'container') return await serveContainerFile(res, who, clip)
			res.setHeader('X-Content-Type-Options', 'nosniff')
			res.setHeader('Cache-Control', 'private, no-store')
			// A finished GET also emits close. Stop the source only when the client left early.
			let clientLeft = false
			res.on('close', () => {
				if (!res.writableFinished) clientLeft = true
			})
			if (clip.kind === 'file' && clip.ref.scope === 'server') {
				const lead = firstFile(clip.ref)
				const info = await freshServer(lead)
				res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(info.size), 'content-disposition': disposition(clip.name, false)})
				const opened = await files.openRead(lead.path)
				res.on('close', () => {
					if (!res.writableFinished) opened.stream.destroy()
				})
				opened.stream.on('error', () => res.destroy())
				return opened.stream.pipe(res)
			}
			if (clip.kind === 'file' && clip.ref.scope === 'swarm') {
				requireOwner(who)
				const lead = firstFile(clip.ref)
				const info = await freshSwarm(lead)
				res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(info.size), 'content-disposition': disposition(clip.name, false)})
				let failed = false
				await fleet.pull(clip.ref.id, lead.path, async (buf) => {
					if (clientLeft || res.destroyed || req.destroyed) {
						failed = true
						throw new Error('closed')
					}
					if (!res.write(buf)) await once(res, 'drain')
				})
				if (!failed) res.end()
				return
			}
			const path = await blob(who, clip)
			let type = clip.kind === 'image' ? 'image/png' : clip.kind === 'stats' ? 'application/json' : 'text/plain; charset=utf-8'
			let name = clip.name
			let inline = clip.kind === 'image'
			if (asDownload && (clip.kind === 'text' || clip.kind === 'stats')) {
				type = 'text/plain; charset=utf-8'
				name = fileName(clip.label, '.txt')
			}
			if (asDownload && clip.kind === 'image') {
				inline = false
				name = fileName(clip.label, '.png')
			}
			res.writeHead(200, {'content-type': type, 'content-length': String(clip.bytes), 'content-disposition': disposition(name, inline)})
			const stream = createReadStream(path)
			res.on('close', () => {
				if (!res.writableFinished) stream.destroy()
			})
			stream.on('error', () => res.destroy())
			return stream.pipe(res)
		} catch (error) {
			if (!res.headersSent) return sendError(res, error)
			res.destroy()
		}
	}

	// The terminal’s shared clipboard is larger than an RPC body. This writes the book directly.
	async function keepText(userId, text, meta) {
		const buf = Buffer.from(String(text ?? ''), 'utf8')
		if (buf.length > limits.text) throw new RpcError('BAD_REQUEST', 'That clip is too big.')
		return addTextBuffer(actor({userId}), buf, meta ?? {})
	}

	async function packClip(auth, clipId, destFile, report) {
		const who = actor(auth)
		const clip = await take(who, clipId)
		if (clip.kind !== 'file' || !archiveClip(clip)) throw new RpcError('BAD_REQUEST', 'That clip downloads directly')
		const budget = {files: 0, bytes: 0}
		const entries = clipEntries(clip.ref)
		if (clip.ref.scope === 'server') {
			for (const item of entries) await measureServer(item.path, budget, 0)
		} else if (clip.ref.scope === 'swarm') {
			requireOwner(who)
			for (const item of entries) await measureSwarm(clip.ref.id, item.path, budget, 0)
		} else if (clip.ref.scope === 'container') {
			requireOwner(who)
			for (const item of entries) await measureContainer(clip.ref, item, budget, 0)
		} else throw new RpcError('PRECONDITION_FAILED', STILL)
		const track = {sent: 0, total: Math.max(budget.bytes, 1), report}
		const {zip, streams, temps} = await buildZip(who, clip, track)
		const dir = dirname(destFile)
		try {
			await mkdir(dir, {recursive: true, mode: 0o700})
			await chmod(dir, 0o700)
			await rm(destFile, {force: true})
			const stream = zip.generateNodeStream({type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE'})
			await pipeline(stream, createWriteStream(destFile, {flags: 'wx', mode: 0o600}))
			if (typeof report === 'function') report(track.total, track.total, clip.label || 'zip')
			return {size: (await stat(destFile)).size}
		} catch (error) {
			await rm(destFile, {force: true}).catch(() => {})
			throw error
		} finally {
			await dropTemps(temps, streams)
		}
	}

	const procedures = {
		'clips.list': {kind: 'query', run: list},
		'clips.addText': {kind: 'mutation', run: async (input, ctx) => {
			const buf = Buffer.from(String(input?.text ?? ''), 'utf8')
			if (buf.length > Math.min(RPC_TEXT, limits.text)) throw new RpcError('BAD_REQUEST', 'That clip is too big to send this way.')
			return addTextBuffer(actor(ctx.auth), buf, input ?? {})
		}},
		'clips.addStats': {kind: 'mutation', run: addStats},
		'clips.addFile': {kind: 'mutation', run: addFile},
		'clips.remove': {kind: 'mutation', run: remove},
		'clips.paste': {kind: 'mutation', run: paste},
		'clips.fleetList': {kind: 'query', run: fleetList},
	}

	return {procedures, keepText, resetAll, forgetGuestMachines, forgetGuestContainers, httpText, httpImage, httpItem, pack: packClip}
}
