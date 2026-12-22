import {AsyncLocalStorage} from 'node:async_hooks'
import {constants} from 'node:fs'
import {lstat, mkdir, open, readdir, realpath, rm} from 'node:fs/promises'
import {randomBytes} from 'node:crypto'
import {basename, join} from 'node:path'

import {removeAtomic, writeAtomic} from '../atomic.mjs'
import {scrubConversation} from '../guest-traces.mjs'
import {RpcError} from '../rpc.mjs'

const clipTitle = (s) => [...String(s ?? '').replace(/\s+/g, ' ').trim()].slice(0, 48).join('') || 'Chat'
const ID = () => 'c_' + randomBytes(6).toString('hex')
const AID = () => 'a_' + randomBytes(6).toString('hex')
const CHAT_ID = /^c_[0-9a-f]{12}$/
const ACTION_ID = /^a_[0-9a-f]{12}$/
const missingChat = () => new RpcError('NOT_FOUND', 'That chat isn’t here')
const missingStep = () => new RpcError('NOT_FOUND', 'That step isn’t here')
const INTERRUPTED = 'Interrupted by a restart'

const locks = new Map()
const held = new AsyncLocalStorage()
function withLock(id, fn) {
	const owned = held.getStore()
	if (owned?.has(id)) return fn()
	const prev = locks.get(id) ?? Promise.resolve()
	const run = prev.then(
		() => {
			const next = new Set(owned)
			next.add(id)
			return held.run(next, fn)
		},
		() => {
			const next = new Set(owned)
			next.add(id)
			return held.run(next, fn)
		},
	)
	const settled = run.then(() => {}, () => {})
	locks.set(id, settled)
	settled.then(() => locks.get(id) === settled && locks.delete(id))
	return run
}

function canReplace(current, next) {
	const from = current?.status
	const to = next?.status
	if (from === to) return true
	if (from === 'pending' && (to === 'running' || to === 'rejected' || to === 'error' || to === 'done')) return true
	if (from === 'running' && (to === 'done' || to === 'error')) return true
	return false
}

export function createConversations({dataDir, now = () => Date.now(), recoverRunning = false}) {
	const dir = join(dataDir, 'assistant', 'conversations')
	const loaded = mkdir(dir, {recursive: true, mode: 0o700})
	let epoch = 0
	const writing = new Set()
	let dirReal = null
	let recovering = null
	const root = async () => {
		await loaded
		dirReal ??= await realpath(dir)
		if (recoverRunning) {
			recovering ??= recoverInterrupted(dirReal)
			await recovering
		}
		return dirReal
	}
	async function readText(file) {
		let fh
		try {
			fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
		} catch {
			throw missingChat()
		}
		try {
			return await fh.readFile({encoding: 'utf8'})
		} finally {
			await fh.close()
		}
	}
	async function fileAt(base, id) {
		if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
		const file = join(base, `${id}.json`)
		if ((await realpath(join(file, '..'))) !== base) throw missingChat()
		try {
			const st = await lstat(file)
			if (!st.isFile()) throw missingChat()
		} catch (error) {
			if (error instanceof RpcError) throw error
			if (error.code !== 'ENOENT') throw missingChat()
		}
		return file
	}
	async function fileFor(id) {
		return fileAt(await root(), id)
	}
	async function recoverInterrupted(base) {
		const names = await readdir(base).catch(() => [])
		for (const name of names) {
			if (!name.endsWith('.json')) continue
			const id = name.slice(0, -5)
			if (!CHAT_ID.test(id)) continue
			await withLock(id, async () => {
				let file
				let row
				try {
					file = await fileAt(base, id)
					row = JSON.parse(await readText(file))
				} catch {
					return
				}
				if (!row || typeof row !== 'object' || Array.isArray(row) || !Array.isArray(row.actions)) return
				if (!row.actions.some((a) => a && a.status === 'running')) return
				if (!Array.isArray(row.messages)) row.messages = []
				const t = now()
				row.id = id
				row.actions = row.actions.map((a) => {
					if (!a || typeof a !== 'object') return a
					if (a.status !== 'running') return {...a, conversationId: id}
					if (a.toolCallId && !row.messages.some((m) => m?.role === 'tool' && m.toolCallId === a.toolCallId)) {
						row.messages.push({
							role: 'tool',
							toolCallId: a.toolCallId,
							name: a.toolName,
							content: INTERRUPTED,
							at: t,
						})
					}
					return {...a, status: 'error', error: INTERRUPTED, resolvedAt: t, conversationId: id}
				})
				row.updatedAt = t
				const seen = epoch
				writing.add(file)
				try {
					await writeAtomic(file, () => (seen !== epoch ? null : JSON.stringify(row, null, '\t')), {mode: 0o600})
				} finally {
					writing.delete(file)
				}
			})
		}
	}
	async function readOwned(userId, id) {
		const file = await fileFor(id)
		let row
		try {
			row = JSON.parse(await readText(file))
		} catch (error) {
			if (error instanceof RpcError) throw error
			throw missingChat()
		}
		if (!row || typeof row !== 'object' || Array.isArray(row) || row.userId !== userId) throw missingChat()
		row.id = id
		if (!Array.isArray(row.messages)) row.messages = []
		if (!Array.isArray(row.actions)) row.actions = []
		for (const action of row.actions) if (action && typeof action === 'object') action.conversationId = id
		return row
	}
	async function writeRow(id, row) {
		return withLock(id, async () => {
			const seen = epoch
			const file = await fileFor(id)
			row.id = id
			writing.add(file)
			try {
				await writeAtomic(file, () => (seen !== epoch ? null : JSON.stringify(row, null, '\t')), {mode: 0o600})
			} finally {
				writing.delete(file)
			}
		})
	}
	async function findAction(userId, actionId) {
		if (typeof actionId !== 'string' || !ACTION_ID.test(actionId)) throw missingStep()
		const base = await root()
		for (const name of await readdir(base).catch(() => [])) {
			if (!name.endsWith('.json')) continue
			const id = name.slice(0, -5)
			if (!CHAT_ID.test(id)) continue
			const row = await readOwned(userId, id).catch(() => null)
			if (!row) continue
			const action = row.actions.find((x) => x && x.id === actionId)
			if (action) return {row, action}
		}
		throw missingStep()
	}

	return {
		async reset() {
			epoch++
			const base = await root()
			const files = new Set(writing)
			for (const name of await readdir(base).catch(() => [])) {
				if (name.endsWith('.json')) files.add(join(base, name))
			}
			for (const file of files) {
				const id = basename(file).slice(0, -5)
				const drop = () => removeAtomic(file)
				if (CHAT_ID.test(id)) await withLock(id, drop)
				else await drop()
			}
		},
		async scrubGuests({liveIds, liveNames, liveContainers, liveVmIds, onlyContainers} = {}) {
			const haveVms = liveIds instanceof Set
			const haveContainers = liveContainers instanceof Set || onlyContainers instanceof Set
			if (!haveVms && !haveContainers) return {files: 0, names: [], containers: []}
			const keptNames = liveNames instanceof Set ? liveNames : new Set()
			const base = await root()
			const ids = []
			for (const fileName of await readdir(base).catch(() => [])) {
				if (!fileName.endsWith('.json')) continue
				const id = fileName.slice(0, -5)
				if (CHAT_ID.test(id)) ids.push(id)
			}
			const foundNames = new Set()
			const foundIds = new Set()
			const foundContainers = new Set()
			const pass = {liveIds: haveVms ? liveIds : undefined, liveNames: keptNames, liveContainers, liveVmIds, onlyContainers}
			for (const id of ids) {
				let row
				try {
					row = JSON.parse(await readText(await fileAt(base, id)))
				} catch {
					continue
				}
				if (!row || typeof row !== 'object' || Array.isArray(row)) continue
				const result = scrubConversation(structuredClone(row), pass)
				for (const label of result.names) foundNames.add(label)
				for (const guestId of result.ids) foundIds.add(guestId)
				for (const label of result.containers ?? []) foundContainers.add(label)
			}
			const extraNames = [...foundNames]
			const extraContainers = [...foundContainers]
			let files = 0
			for (const id of ids) {
				const wrote = await withLock(id, async () => {
					let file
					let row
					try {
						file = await fileAt(base, id)
						row = JSON.parse(await readText(file))
					} catch {
						return false
					}
					if (!row || typeof row !== 'object' || Array.isArray(row)) return false
					const result = scrubConversation(row, {...pass, extraIds: foundIds, extraNames, extraContainers})
					if (!result.changed) return false
					row.id = id
					const seen = epoch
					writing.add(file)
					try {
						await writeAtomic(file, () => (seen !== epoch ? null : JSON.stringify(row, null, '\t')), {mode: 0o600})
					} finally {
						writing.delete(file)
					}
					return true
				})
				if (wrote) files++
			}
			return {files, names: extraNames, containers: extraContainers}
		},
		async list(userId) {
			const base = await root()
			const names = (await readdir(base).catch(() => [])).filter((n) => n.endsWith('.json'))
			const rows = []
			for (const name of names) {
				const id = name.slice(0, -5)
				if (!CHAT_ID.test(id)) continue
				const row = await readOwned(userId, id).catch(() => null)
				if (row) rows.push({id: row.id, title: row.title, updatedAt: row.updatedAt})
			}
			return rows.sort((a, b) => b.updatedAt - a.updatedAt)
		},
		async get(userId, id) {
			return readOwned(userId, id)
		},
		async create(userId, {keyId, title} = {}) {
			const t = now()
			const row = {id: ID(), userId, keyId: keyId ?? null, title: clipTitle(title), createdAt: t, updatedAt: t, messages: [], actions: []}
			await writeRow(row.id, row)
			return row
		},
		async append(userId, id, message) {
			if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
			return withLock(id, async () => {
				const row = await readOwned(userId, id)
				row.messages.push(message)
				row.updatedAt = now()
				await writeRow(id, row)
				return row
			})
		},
		async setSummary(userId, id, {text, upTo}) {
			if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
			return withLock(id, async () => {
				const row = await readOwned(userId, id)
				const current = Number.isInteger(row.summary?.upTo) ? row.summary.upTo : 0
				if (!Number.isInteger(upTo) || upTo <= current || upTo > row.messages.length || typeof text !== 'string' || !text.trim()) return row
				row.summary = {text, upTo, at: now()}
				await writeRow(id, row)
				return row
			})
		},
		async setKey(userId, id, keyId) {
			if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
			return withLock(id, async () => {
				const row = await readOwned(userId, id)
				row.keyId = keyId
				row.updatedAt = now()
				await writeRow(id, row)
				return row
			})
		},
		async putAction(userId, id, action) {
			if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
			const requested = action && typeof action.id === 'string' ? action.id : ''
			const aid = requested || AID()
			if (!ACTION_ID.test(aid)) throw new RpcError('BAD_REQUEST', 'Missing action')
			return withLock(id, async () => {
				const row = await readOwned(userId, id)
				const a = {status: 'pending', ...(action && typeof action === 'object' ? action : {}), id: aid, conversationId: id, userId, createdAt: now()}
				row.actions.push(a)
				row.messages.push({role: 'action', actionId: a.id, at: a.createdAt})
				row.updatedAt = now()
				await writeRow(id, row)
				return a
			})
		},
		async getAction(userId, actionId) {
			return findAction(userId, actionId)
		},
		async saveAction(userId, action) {
			if (!action || typeof action.id !== 'string' || !ACTION_ID.test(action.id)) throw missingStep()
			const found = await findAction(userId, action.id)
			return withLock(found.row.id, async () => {
				const row = await readOwned(userId, found.row.id)
				const current = row.actions.find((x) => x && x.id === action.id)
				if (!current) throw missingStep()
				if (!canReplace(current, action)) return current
				const next = {...current, ...action, id: current.id, conversationId: row.id, userId: row.userId}
				row.actions = row.actions.map((x) => (x && x.id === action.id ? next : x))
				row.updatedAt = now()
				await writeRow(row.id, row)
				return next
			})
		},
		async remove(userId, id) {
			if (typeof id !== 'string' || !CHAT_ID.test(id)) throw missingChat()
			return withLock(id, async () => {
				await readOwned(userId, id)
				await rm(await fileFor(id), {force: true})
				return true
			})
		},
	}
}
