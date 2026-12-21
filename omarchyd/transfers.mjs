// One account-owned transfer. The server keeps a file or clip job running after the browser closes.
// File and clip jobs share one queue. A guest move, an upload, or a backup transfer is the same record and does not wait on that queue.
import {createReadStream} from 'node:fs'
import {chmod, mkdir, readdir, rm, stat as fileStat} from 'node:fs/promises'
import {randomBytes} from 'node:crypto'
import {join, resolve} from 'node:path'
import {pipeline} from 'node:stream/promises'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {parseContainerPath} from './incus-files.mjs'
import {RpcError, sendError, sendJson} from './rpc.mjs'
import {fromMachineFolder} from './toServerName.mjs'
import {afterFailure, canResume, FOLDER_FROM_COMPUTER, FOLDER_TO_COMPUTER, isLinkDrop, jobToast, keepsTrying, MISSING_FILE, resumeIds, TOAST_LIFE_MS, transferProgress} from './transferRules.mjs'

const USER_ID = /^[A-Za-z0-9_-]{1,64}$/
const JOB_ID = /^[0-9a-f]{16}$/
const CLIP_ID = /^[A-Za-z0-9_-]{1,64}$/
const DAMAGED = 'Transfers are damaged and were left unchanged.'
const LIVE = new Set(['queued', 'running', 'paused'])
const KEPT = 8
const callerDriven = (kind) => kind === 'guest' || kind === 'upload' || kind === 'backup'
const driven = (job) => !callerDriven(job.kind)

function publicKind(job) {
	if (job.kind === 'file' || job.kind === 'guest' || job.kind === 'upload' || job.kind === 'download' || job.kind === 'backup') return job.kind
	return 'clip'
}

function sameItem(item, step) {
	if (step.clipId && item.clipId === step.clipId) return true
	return !!(step.source && item.source === step.source)
}

function downloadHeld(job) {
	return job.kind === 'download' && job.state === 'done' && !job.saved
}

function retain(jobs) {
	const finished = jobs.filter((job) => job.state === 'done' || job.state === 'cancelled')
	const held = new Set(finished.filter(downloadHeld).map((job) => job.id))
	const trimmable = finished.filter((job) => !held.has(job.id)).sort((a, b) => b.at - a.at)
	const kept = new Set(trimmable.slice(0, KEPT).map((job) => job.id))
	for (const id of held) kept.add(id)
	return jobs.filter((job) => (job.state !== 'done' && job.state !== 'cancelled') || kept.has(job.id))
}

const valid = (value) => !!value && Array.isArray(value.jobs) && value.jobs.every((job) => job && typeof job.id === 'string' && Array.isArray(job.items))

function reasonOf(error) {
	const code = error?.code
	const message = String(error?.message ?? '')
	if (code === 'CONFLICT' || /changed/i.test(message)) return 'changed'
	if (code === 'NOT_FOUND' || /gone|isn’t in the book|isn't in the book/i.test(message) || MISSING_FILE.test(message)) return 'gone'
	if (message.includes(FOLDER_TO_COMPUTER) || message.includes(FOLDER_FROM_COMPUTER)) return 'refused'
	if (/out of space/i.test(message)) return 'space'
	if (isLinkDrop(message)) return 'link'
	return 'transient'
}

function pick(job) {
	return job.items.find((item) => keepsTrying(item)) ?? null
}

// A file or a folder is one item, so counting finished items stays at 0% until that item is saved.
// Bytes already pushed fill the step. The last percent waits until the item itself is finished.
function shownProgress(job) {
	const kind = publicKind(job)
	const rate = job.state === 'running' ? Number(job.rate) || 0 : 0
	if (kind === 'guest' || kind === 'upload' || kind === 'backup') return {done: Number(job.done) || 0, total: Number(job.total) || 0, current: job.step || null, rate}
	const items = transferProgress(job.items)
	const totalBytes = Number(job.itemBytes)
	const sent = Number(job.sent) || 0
	if (job.state === 'running' && totalBytes > 0 && sent > 0) {
		return {done: items.done + Math.min(sent / totalBytes, 0.994), total: items.total, current: job.step || items.current, rate}
	}
	return {...items, rate}
}

function noteRate(job, done, at) {
	const n = Number(done) || 0
	const prevAt = Number(job.rateAt) || 0
	const prevDone = Number(job.rateDone) || 0
	if (prevAt > 0 && at > prevAt && n >= prevDone) {
		const instant = (n - prevDone) / ((at - prevAt) / 1000)
		const prev = Number(job.rate) || 0
		job.rate = prev > 0 ? prev * 0.5 + instant * 0.5 : instant
	}
	job.rateAt = at
	job.rateDone = n
}

export function createTransfers({dataDir, paste, pack = null, stat = async () => null, toasts, now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))} = {}) {
	let moveFile = async () => {
		throw new RpcError('BAD_REQUEST', 'File transfers aren’t available')
	}
	let retryBackup = null
	const tails = new Map()
	const pumps = new Map()
	const withFile = (userId, fn) => {
		const prev = tails.get(userId) ?? Promise.resolve()
		const run = prev.catch(() => {}).then(fn)
		const tail = run.catch(() => {})
		tails.set(userId, tail)
		tail.then(() => {
			if (tails.get(userId) === tail) tails.delete(userId)
		})
		return run
	}
	const fileOf = (userId) => join(dataDir, 'transfers', `${userId}.json`)
	const actor = (auth) => {
		const userId = String(auth?.userId ?? '')
		if (!USER_ID.test(userId)) throw new RpcError('FORBIDDEN', 'That account can’t keep transfers')
		return userId
	}
	async function load(userId) {
		const state = await readJsonState(fileOf(userId), {validate: valid, label: 'omarchyd'})
		if (state.damaged) return {damaged: true, jobs: null}
		if (state.status === 'missing') return {damaged: false, jobs: []}
		return {damaged: false, jobs: state.value.jobs}
	}
	function zipOwned(userId, file) {
		const dir = resolve(join(dataDir, 'transfers', 'zips', userId))
		const target = resolve(String(file ?? ''))
		return target.startsWith(`${dir}/`) && target.endsWith('.zip')
	}
	function downloadFileName(name) {
		const base = String(name || 'files').replace(/[^\w. -]/g, '_').replace(/^\.+/, '').trim().slice(0, 80) || 'files'
		return base.toLowerCase().endsWith('.zip') ? base : `${base}.zip`
	}
	async function save(userId, jobs) {
		const kept = retain(jobs)
		if (kept.length !== jobs.length) {
			const ids = new Set(kept.map((job) => job.id))
			for (const job of jobs) {
				if (!ids.has(job.id) && job.zip && !downloadHeld(job)) await rm(job.zip, {force: true}).catch(() => {})
			}
			jobs.splice(0, jobs.length, ...kept)
		}
		const dir = join(dataDir, 'transfers')
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(dir, 0o700)
		await writeAtomic(fileOf(userId), JSON.stringify({jobs}, null, '\t'))
	}
	function byteReporter(userId, jobId) {
		let lastPct = -1
		let writing = Promise.resolve()
		return (sent, total, step) => {
			const n = Number(sent)
			const bytes = Number(total)
			if (!Number.isFinite(n) || n < 0 || !Number.isFinite(bytes) || bytes <= 0) return writing
			const pct = Math.floor((Math.min(n, bytes) / bytes) * 100)
			if (pct === lastPct && n < bytes) return writing
			lastPct = pct
			const label = typeof step === 'string' ? step.trim().slice(0, 200) : ''
			writing = writing.then(() => withFile(userId, async () => {
				const book = await load(userId)
				const job = book.jobs?.find((row) => row.id === jobId)
				if (!job || job.state !== 'running') return
				// A retry starts its count over. A smaller sample must not wipe the percent already shown.
				const current = Number(job.sent) || 0
				if (n < current) return
				job.sent = n
				job.itemBytes = bytes
				if (label) job.step = label
				noteRate(job, n, now())
				await save(userId, book.jobs)
			})).catch((error) => {
				console.error('[omarchyd] transfer progress:', error instanceof Error ? error.message : error)
			})
			return writing
		}
	}
	function publish(job) {
		const kind = publicKind(job)
		const external = callerDriven(kind)
		return {
			id: job.id,
			at: job.at,
			state: job.state,
			kind,
			...(kind === 'download' ? {saved: job.saved === true} : {}),
			mode: job.mode === 'move' ? 'move' : job.mode === 'copy' ? 'copy' : null,
			...(kind === 'backup' ? {scope: job.scope === 'files' ? 'files' : 'machines'} : {}),
			name: job.name,
			dest: job.dest ?? null,
			error: job.error ?? null,
			canResume: canResume(job.state, job.items, kind),
			canCancel: !external && (job.state === 'running' || job.state === 'queued'),
			canDismiss: job.state === 'done' || job.state === 'cancelled' || job.state === 'paused' || job.state === 'failed',
			progress: shownProgress(job),
			items: job.items.map((item) => ({
				clipId: item.clipId ?? null,
				source: item.source ?? null,
				name: item.name,
				state: item.state,
				reason: item.reason ?? null,
				tries: item.tries ?? 0,
				error: item.error ?? null,
				path: item.path ?? null,
				size: item.size ?? null,
			})),
		}
	}
	function messageFor(phase, job) {
		const href = `#/transfer/${job.id}`
		const kind = publicKind(job)
		if (kind === 'clip') return {...jobToast(phase, job.name), href}
		if (kind === 'download') {
			if (phase === 'started') return {text: `Preparing ${job.name}. You can leave. The download starts when the zip is ready.`, level: 'note', untilDismiss: false, href}
			if (phase === 'finished') return {text: `${job.name} is ready. The download is starting.`, level: 'note', untilDismiss: false, href}
			return {text: `Couldn’t prepare ${job.name}.`, level: 'problem', untilDismiss: true, href}
		}
		if (kind === 'guest') {
			if (phase === 'started') return {text: `Moving ${job.name}`, level: 'note', untilDismiss: false, href}
			if (phase === 'finished') return {text: `Moved ${job.name}`, level: 'note', untilDismiss: false, href}
			return {text: `Couldn’t move ${job.name}. It’s still on the computer it started on.`, level: 'problem', untilDismiss: true, href}
		}
		if (kind === 'backup') {
			const copying = job.mode === 'copy'
			if (phase === 'started') return {text: `${copying ? 'Copying' : 'Moving'} ${job.name}`, level: 'note', untilDismiss: false, href}
			if (phase === 'finished') return {text: `${copying ? 'Copied' : 'Moved'} ${job.name}`, level: 'note', untilDismiss: false, href}
			return {text: `Couldn’t ${copying ? 'copy' : 'move'} ${job.name}.`, level: 'problem', untilDismiss: true, href}
		}
		if (kind === 'upload') {
			if (phase === 'started') return {text: `Uploading to ${job.name}`, level: 'note', untilDismiss: false, href}
			if (phase === 'finished') return {text: `Uploaded to ${job.name}`, level: 'note', untilDismiss: false, href}
			return {text: job.error || `Something didn’t upload to ${job.name}. It’s in Files.`, level: 'problem', untilDismiss: true, href}
		}
		const moving = job.mode === 'move'
		if (phase === 'started') return {text: moving ? `Moving to ${job.name}` : `Copying to ${job.name}`, level: 'note', untilDismiss: false, href}
		if (phase === 'finished') return {text: moving ? `Moved to ${job.name}` : `Copied to ${job.name}`, level: 'note', untilDismiss: false, href}
		return {text: moving ? `Something didn’t move to ${job.name}. It’s in Files.` : `Something didn’t copy to ${job.name}. It’s in Files.`, level: 'problem', untilDismiss: true, href}
	}
	async function writeToast(auth, phase, job) {
		if (!toasts?.procedures?.['toasts.add']) return
		const toast = messageFor(phase, job)
		const expireAt = toast.untilDismiss ? null : now() + TOAST_LIFE_MS
		await toasts.procedures['toasts.add'].run({text: toast.text, href: toast.href, level: toast.level, expireAt}, {auth})
	}
	async function work(userId) {
		for (;;) {
			const step = await withFile(userId, async () => {
				const book = await load(userId)
				if (book.damaged) return {kind: 'idle'}
				const job = book.jobs.find((row) => driven(row) && row.state === 'running') ?? book.jobs.find((row) => driven(row) && row.state === 'queued')
				if (!job) return {kind: 'idle'}
				if (job.state === 'queued') {
					if (job.cancel) {
						job.state = 'cancelled'
						await save(userId, book.jobs)
						return {kind: 'continue'}
					}
					job.state = 'running'
					await save(userId, book.jobs)
					return {kind: 'toast', phase: 'started', id: job.id, name: job.name, jobKind: job.kind || 'clip', mode: job.mode || null, auth: job.auth}
				}
				if (job.cancel) {
					job.state = 'cancelled'
					await save(userId, book.jobs)
					return {kind: 'continue'}
				}
				const item = pick(job)
				if (!item) {
					const failed = job.items.some((row) => row.state === 'failed')
					const packFailed = job.kind === 'download' && failed
					job.state = packFailed ? 'failed' : 'done'
					if (packFailed && job.zip) await rm(job.zip, {force: true}).catch(() => {})
					await save(userId, book.jobs)
					return {kind: 'toast', phase: failed ? 'problem' : 'finished', id: job.id, name: job.name, jobKind: job.kind || 'clip', mode: job.mode || null, auth: job.auth}
				}
				if (item.state === 'sending' && item.path && item.size != null) return {kind: 'check', id: job.id, clipId: item.clipId, source: item.source, path: item.path, size: item.size}
				item.state = 'sending'
				// The same file tried again keeps the percent it had reached. A different file starts over.
				const mark = item.clipId || item.source || item.name
				if (mark !== job.byteItem) {
					job.sent = 0
					job.itemBytes = 0
					job.step = null
					job.byteItem = mark
				}
				await save(userId, book.jobs)
				if (job.kind === 'download') return {kind: 'pack', id: job.id, clipId: item.clipId, file: job.zip, auth: job.auth}
				if (item.source && !item.clipId) return {kind: 'file', id: job.id, source: item.source, toDirectory: job.dest?.folder, mode: job.mode === 'move' ? 'move' : 'copy', collision: job.naming === 'copy' ? 'copy' : 'keep-both', auth: job.auth}
				return {kind: 'paste', id: job.id, clipId: item.clipId, dest: job.dest, auth: job.auth}
			})
			if (step.kind === 'idle') return
			if (step.kind === 'continue') continue
			if (step.kind === 'toast') {
				// The job is already saved. A toast that cannot be written must not reject the worker.
				try {
					await writeToast(step.auth, step.phase, {id: step.id, name: step.name, kind: step.jobKind, mode: step.mode})
				} catch (error) {
					console.error('[omarchyd] transfer toast:', error instanceof Error ? error.message : error)
				}
				continue
			}
			if (step.kind === 'check') {
				const found = await stat(step.path).catch(() => null)
				await withFile(userId, async () => {
					const book = await load(userId)
					const job = book.jobs?.find((row) => row.id === step.id)
					const item = job?.items.find((row) => sameItem(row, step))
					if (!job || !item) return
					if (found && found.size === step.size) {
						item.state = 'done'
						item.reason = null
						item.error = null
						item.linkSince = null
					} else {
						item.path = null
						item.size = null
						item.state = 'waiting'
						item.linkSince = null
					}
					await save(userId, book.jobs)
				})
				continue
			}
			let result = null
			let error = null
			const report = byteReporter(userId, step.id)
			try {
				if (step.kind === 'pack' && (typeof pack !== 'function' || !zipOwned(userId, step.file))) throw new RpcError('BAD_REQUEST', 'That download isn’t available')
				result = step.kind === 'file' ? await moveFile(step.auth, {path: step.source, toDirectory: step.toDirectory, mode: step.mode, collision: step.collision || 'keep-both', report}) : step.kind === 'pack' ? await pack(step.auth, step.clipId, step.file, report) : await paste(step.auth, step.clipId, step.dest, report)
			} catch (caught) {
				error = caught
				if (step.kind === 'pack' && step.file) await rm(step.file, {force: true}).catch(() => {})
			}
			if (!error && step.kind === 'pack') {
				const zip = await fileStat(step.file).catch(() => null)
				if (!zip?.isFile()) error = new RpcError('BAD_REQUEST', 'That download isn’t ready')
			}
			if (typeof result === 'string') result = {path: result}
			let size = Number.isFinite(Number(result?.size)) ? Number(result.size) : null
			if (!error && size == null && result?.path) {
				const found = await stat(result.path).catch(() => null)
				size = found?.size ?? null
			}
			const outcome = await withFile(userId, async () => {
				const book = await load(userId)
				const job = book.jobs?.find((row) => row.id === step.id)
				const item = job?.items.find((row) => sameItem(row, step))
				if (!job || !item) return {pause: false, wait: 0}
				if (error) {
					const next = afterFailure(item, reasonOf(error), String(error.message ?? 'That file didn’t send'), undefined, now())
					Object.assign(item, next.item, {path: null, size: null})
					if (next.pause) job.state = 'paused'
					await save(userId, book.jobs)
					return {pause: next.pause, wait: next.wait || 0}
				}
				if (step.kind === 'pack') {
					item.path = null
					item.size = size
					item.state = 'done'
					item.reason = null
					item.error = null
					item.linkSince = null
					const drop = job.cancel ? job.zip || null : null
					if (job.cancel) job.state = 'cancelled'
					await save(userId, book.jobs)
					return {pause: false, wait: 0, drop}
				}
				item.path = result?.path ?? null
				item.size = size
				item.state = 'sending'
				await save(userId, book.jobs)
				item.state = 'done'
				item.reason = null
				item.error = null
				item.linkSince = null
				if (job.cancel) job.state = 'cancelled'
				await save(userId, book.jobs)
				return {pause: false, wait: 0}
			})
			if (outcome.drop) await rm(outcome.drop, {force: true}).catch(() => {})
			if (outcome.wait) await sleep(outcome.wait)
			if (outcome.pause) {
				try {
					const book = await load(userId)
					const job = book.jobs?.find((row) => row.id === step.id)
					if (job) await writeToast(job.auth, 'problem', job)
				} catch (error) {
					console.error('[omarchyd] transfer toast:', error instanceof Error ? error.message : error)
				}
			}
		}
	}
	function pump(userId) {
		const existing = pumps.get(userId)
		if (existing) return existing
		const run = work(userId).finally(() => {
			if (pumps.get(userId) === run) pumps.delete(userId)
		})
		pumps.set(userId, run)
		return run
	}
	async function list(_input, ctx) {
		const who = actor(ctx.auth)
		const book = await load(who)
		if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
		return book.jobs
			.slice()
			.sort((a, b) => b.at - a.at)
			.map(publish)
	}
	async function start(input, ctx) {
		const who = actor(ctx.auth)
		const name = String(input?.name ?? '').trim()
		if (!name) throw new RpcError('BAD_REQUEST', 'That transfer needs a destination')
		if (!input?.dest || typeof input.dest !== 'object') throw new RpcError('BAD_REQUEST', 'That transfer needs a folder')
		const clips = Array.isArray(input?.clips) ? input.clips : []
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const busy = new Set()
			for (const row of book.jobs) {
				if (!LIVE.has(row.state) || row.kind === 'download') continue
				for (const item of row.items) busy.add(item.clipId)
			}
			const fresh = []
			for (const clip of clips) {
				const id = String(clip?.id ?? '')
				const label = String(clip?.name ?? '').trim()
				if (!CLIP_ID.test(id) || !label) throw new RpcError('BAD_REQUEST', 'That clip can’t be sent')
				if (busy.has(id) || fresh.some((item) => item.clipId === id)) continue
				fresh.push({clipId: id, name: label, state: 'waiting', reason: null, tries: 0, error: null, path: null, size: null})
			}
			if (!fresh.length) return book.jobs.find((row) => LIVE.has(row.state) && row.items.some((item) => clips.some((clip) => String(clip?.id) === item.clipId))) ?? null
			const row = {
				id: randomBytes(8).toString('hex'),
				at: now(),
				state: 'queued',
				kind: 'clip',
				name,
				dest: input.dest,
				auth: {userId: who, role: ctx.auth?.role},
				cancel: false,
				items: fresh,
			}
			book.jobs.push(row)
			await save(who, book.jobs)
			return row
		})
		void pump(who)
		return job ? publish(job) : null
	}
	async function startDownload(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		const name = String(input?.name ?? '').trim().slice(0, 200)
		if (!CLIP_ID.test(id) || !name) throw new RpcError('BAD_REQUEST', 'That clip can’t be downloaded')
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const live = book.jobs.find((row) => row.kind === 'download' && LIVE.has(row.state) && row.items.some((item) => item.clipId === id))
			if (live) {
				if (live.state === 'paused') {
					live.state = 'running'
					live.cancel = false
					for (const item of live.items) item.linkSince = null
					await save(who, book.jobs)
				}
				return live
			}
			const row = {
				id: randomBytes(8).toString('hex'),
				at: now(),
				state: 'queued',
				kind: 'download',
				name,
				dest: null,
				auth: {userId: who, role: ctx.auth?.role},
				cancel: false,
				items: [{clipId: id, name, state: 'waiting', reason: null, tries: 0, error: null, path: null, size: null}],
			}
			const dir = join(dataDir, 'transfers', 'zips', who)
			await mkdir(dir, {recursive: true, mode: 0o700})
			await chmod(dir, 0o700)
			row.zip = join(dir, `${row.id}.zip`)
			book.jobs.push(row)
			await save(who, book.jobs)
			return row
		})
		void pump(who)
		return publish(job)
	}
	async function resume(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		if (!JOB_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That transfer isn’t there')
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const row = book.jobs.find((item) => item.id === id)
			if (!row) throw new RpcError('NOT_FOUND', 'That transfer isn’t there')
			if (!canResume(row.state, row.items, row.kind)) throw new RpcError('PRECONDITION_FAILED', 'That transfer can’t be resumed')
			if (row.kind === 'backup' && typeof retryBackup !== 'function') throw new RpcError('PRECONDITION_FAILED', 'That backup transfer can’t be retried yet')
			row.state = 'running'
			row.cancel = false
			if (row.kind === 'backup') {
				row.error = null
				row.done = 0
				for (const item of row.items) {
					item.state = 'sending'
					item.error = null
					item.linkSince = null
				}
			} else {
				for (const item of row.items) item.linkSince = null
			}
			await save(who, book.jobs)
			return row
		})
		await writeToast(job.auth, 'started', job)
		if (job.kind === 'backup') {
			void Promise.resolve()
				.then(() => retryBackup(job))
				.catch(async (error) => {
					await withFile(who, async () => {
						const book = await load(who)
						if (book.damaged || !book.jobs) return
						const row = book.jobs.find((item) => item.id === id)
						if (!row || row.state !== 'running') return
						row.state = 'failed'
						row.error = String(error?.message ?? 'That transfer didn’t finish').slice(0, 300)
						for (const item of row.items) {
							item.state = 'failed'
							item.error = row.error
						}
						await save(who, book.jobs)
					})
				})
			return publish(job)
		}
		void pump(who)
		return publish(job)
	}
	async function cancel(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		if (!JOB_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That transfer isn’t there')
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const row = book.jobs.find((item) => item.id === id)
			if (!row) throw new RpcError('NOT_FOUND', 'That transfer isn’t there')
			if (callerDriven(row.kind)) throw new RpcError('PRECONDITION_FAILED', 'That transfer can’t be cancelled')
			if (row.state === 'done' || row.state === 'cancelled') return row
			row.cancel = true
			if (row.state === 'queued' || row.state === 'paused') row.state = 'cancelled'
			await save(who, book.jobs)
			return row
		})
		void pump(who)
		return publish(job)
	}
	async function dismiss(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		if (!JOB_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That transfer isn’t there')
		await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const row = book.jobs.find((item) => item.id === id)
			if (!row) throw new RpcError('NOT_FOUND', 'That transfer isn’t there')
			if (row.state === 'running' || row.state === 'queued') throw new RpcError('PRECONDITION_FAILED', 'That transfer is still running')
			if (row.zip) await rm(row.zip, {force: true}).catch(() => {})
			await save(who, book.jobs.filter((item) => item.id !== id))
		})
		return true
	}
	function onAnotherComputer(source) {
		if (!source.startsWith('::computer/')) return false
		const rest = source.slice('::computer/'.length)
		const slash = rest.indexOf('/')
		return slash > 0 && slash < rest.length - 1
	}
	async function enqueueFile(input, ctx, naming) {
		const who = actor(ctx.auth)
		const name = String(input?.name ?? '').trim()
		if (!name) throw new RpcError('BAD_REQUEST', 'That transfer needs a destination')
		const to = String(input?.to ?? input?.toDirectory ?? '').trim()
		if (!to || to.length > 4096 || to.includes('\0')) throw new RpcError('BAD_REQUEST', 'That transfer needs a folder')
		const mode = input?.mode === 'move' ? 'move' : 'copy'
		const paths = Array.isArray(input?.paths) ? input.paths : []
		if (!paths.length) throw new RpcError('BAD_REQUEST', 'Choose a file')
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const busy = new Set()
			for (const row of book.jobs) {
				if (!LIVE.has(row.state)) continue
				for (const item of row.items) if (item.source) busy.add(item.source)
			}
			const fresh = []
			for (const value of paths) {
				const source = String(value ?? '')
				const label = source.split('/').filter(Boolean).pop() || source
				if (!source || source.length > 4096 || source.includes('\0') || !label) throw new RpcError('BAD_REQUEST', 'That file can’t be moved')
				if (busy.has(source) || fresh.some((item) => item.source === source)) continue
				fresh.push({source, name: label, state: 'waiting', reason: null, tries: 0, error: null, path: null, size: null})
			}
			if (!fresh.length) return book.jobs.find((row) => LIVE.has(row.state) && row.items.some((item) => paths.some((value) => String(value) === item.source))) ?? null
			const row = {
				id: randomBytes(8).toString('hex'),
				at: now(),
				state: 'queued',
				kind: 'file',
				mode,
				name,
				dest: {folder: to},
				auth: {userId: who, role: ctx.auth?.role},
				cancel: false,
				items: fresh,
			}
			if (naming === 'copy') row.naming = 'copy'
			book.jobs.push(row)
			await save(who, book.jobs)
			return row
		})
		void pump(who)
		return job ? publish(job) : null
	}
	async function startFile(input, ctx) {
		return enqueueFile(input, ctx, null)
	}
	function containerSource(source) {
		const box = parseContainerPath(source)
		if (!box || box.path === '/') return null
		return box
	}
	async function startToServer(input, ctx) {
		const paths = Array.isArray(input?.paths) ? input.paths.map((value) => String(value ?? '')) : []
		if (!paths.length) throw new RpcError('BAD_REQUEST', 'Choose a file')
		const computers = paths.every((source) => source.startsWith('::computer/'))
		const containers = paths.every((source) => source.startsWith('::container/'))
		if (!computers && !containers) throw new RpcError('BAD_REQUEST', 'That file is already on this server')
		if (computers) {
			for (const source of paths) if (!onAnotherComputer(source)) throw new RpcError('BAD_REQUEST', 'Choose a file')
		} else {
			const boxes = paths.map(containerSource)
			if (boxes.some((box) => !box)) throw new RpcError('BAD_REQUEST', 'Choose a file')
			const head = boxes[0]
			if (boxes.some((box) => box.hostId !== head.hostId || box.name !== head.name)) throw new RpcError('BAD_REQUEST', 'Choose files from one container')
		}
		const folder = fromMachineFolder(input?.machine)
		return enqueueFile({name: folder.split('/').pop(), to: folder, mode: 'copy', paths}, ctx, 'copy')
	}
	async function begin(input, ctx) {
		const who = actor(ctx.auth)
		const kind = callerDriven(input?.kind) ? input.kind : null
		if (!kind) throw new RpcError('BAD_REQUEST', 'That transfer needs a kind')
		const name = String(input?.name ?? '').trim()
		if (!name) throw new RpcError('BAD_REQUEST', 'That transfer needs a name')
		const total = Number(input?.total)
		const row = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const job = {
				id: randomBytes(8).toString('hex'),
				at: now(),
				state: 'running',
				kind,
				...(kind === 'backup' ? {mode: input?.mode === 'copy' ? 'copy' : 'move', scope: input?.scope === 'files' ? 'files' : 'machines'} : {}),
				name,
				dest: null,
				auth: {userId: who, role: ctx.auth?.role},
				cancel: false,
				done: 0,
				total: Number.isFinite(total) && total >= 0 ? total : 0,
				step: null,
				error: null,
				items: [{name, state: 'sending', reason: null, tries: 0, error: null, path: null, size: null}],
			}
			book.jobs.push(job)
			await save(who, book.jobs)
			return job
		})
		try {
			await writeToast(row.auth, 'started', row)
		} catch (error) {
			console.error('[omarchyd] transfer toast:', error instanceof Error ? error.message : error)
		}
		return publish(row)
	}
	async function progress(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		if (!JOB_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That transfer isn’t there')
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const row = book.jobs.find((item) => item.id === id)
			if (!row) throw new RpcError('NOT_FOUND', 'That transfer isn’t there')
			if (!callerDriven(row.kind)) throw new RpcError('PRECONDITION_FAILED', 'That transfer updates itself')
			if (row.state !== 'running') return row
			const done = Number(input?.done)
			const total = Number(input?.total)
			const nextStep = typeof input?.step === 'string' && input.step.trim() ? input.step.trim().slice(0, 200) : ''
			const phaseChanged = !!(nextStep && nextStep !== row.step)
			if (phaseChanged) {
				row.rate = 0
				row.rateAt = 0
				row.rateDone = 0
			}
			// A new phase may restart the count. A retry of the same phase must not wipe the percent already shown.
			if (Number.isFinite(done) && (phaseChanged || done >= (Number(row.done) || 0))) row.done = done
			// A later step that does not know the size passes 0. That must not wipe a byte count.
			if (Number.isFinite(total) && (phaseChanged || total > 0 || !(Number(row.total) > 0))) row.total = total
			if (nextStep) row.step = nextStep
			noteRate(row, Number(row.done) || 0, now())
			await save(who, book.jobs)
			return row
		})
		return publish(job)
	}
	async function finish(input, ctx) {
		const who = actor(ctx.auth)
		const id = String(input?.id ?? '')
		if (!JOB_ID.test(id)) throw new RpcError('BAD_REQUEST', 'That transfer isn’t there')
		let tell = false
		const job = await withFile(who, async () => {
			const book = await load(who)
			if (book.damaged) throw new RpcError('PRECONDITION_FAILED', DAMAGED)
			const row = book.jobs.find((item) => item.id === id)
			if (!row) throw new RpcError('NOT_FOUND', 'That transfer isn’t there')
			if (!callerDriven(row.kind)) throw new RpcError('PRECONDITION_FAILED', 'That transfer finishes on its own')
			if (row.state !== 'running' && row.state !== 'queued') return row
			tell = true
			const ok = input?.ok !== false
			row.state = ok ? 'done' : 'failed'
			row.error = ok ? null : String(input?.error ?? 'That transfer didn’t finish').slice(0, 300)
			row.rate = 0
			if (ok) {
				row.done = Number(row.total) || Number(row.done) || 1
				row.step = 'Complete'
			}
			if (ok && !Number(row.total)) row.total = row.done
			for (const item of row.items) {
				item.state = ok ? 'done' : 'failed'
				item.error = row.error
			}
			await save(who, book.jobs)
			return row
		})
		if (tell) {
			try {
				await writeToast(job.auth, job.state === 'failed' ? 'problem' : 'finished', job)
			} catch (error) {
				console.error('[omarchyd] transfer toast:', error instanceof Error ? error.message : error)
			}
		}
		return publish(job)
	}
	async function recover(userId) {
		await withFile(userId, async () => {
			const book = await load(userId)
			if (!book.jobs) return
			let changed = false
			for (const job of book.jobs) {
				if (callerDriven(job.kind) && (job.state === 'running' || job.state === 'queued')) {
					job.state = 'failed'
					job.error = 'That transfer stopped when the server restarted'
					for (const item of job.items) {
						if (item.state === 'sending' || item.state === 'waiting') {
							item.state = 'failed'
							item.error = job.error
						}
					}
					changed = true
				}
			}
			if (changed) await save(userId, book.jobs)
		})
	}
	async function kick() {
		let names = []
		try {
			names = await readdir(join(dataDir, 'transfers'))
		} catch {
			return
		}
		const runs = []
		for (const name of names) {
			if (!name.endsWith('.json')) continue
			const userId = name.slice(0, -5)
			if (!USER_ID.test(userId)) continue
			await recover(userId)
			runs.push(pump(userId))
		}
		await Promise.all(runs)
	}
	async function resetAll() {
		await rm(join(dataDir, 'transfers'), {recursive: true, force: true})
	}
	// A finished guest move keeps the machine's name. A running move is left alone.
	async function forgetGuest(name) {
		const label = String(name ?? '')
		if (!label) return 0
		let files = []
		try {
			files = await readdir(join(dataDir, 'transfers'))
		} catch {
			return 0
		}
		let removed = 0
		for (const file of files) {
			if (!file.endsWith('.json')) continue
			const userId = file.slice(0, -5)
			if (!USER_ID.test(userId)) continue
			await withFile(userId, async () => {
				const book = await load(userId)
				if (!book.jobs) return
				const next = book.jobs.filter((job) => !(job.kind === 'guest' && job.name === label && job.state !== 'running' && job.state !== 'queued'))
				if (next.length === book.jobs.length) return
				removed += book.jobs.length - next.length
				await save(userId, next)
			})
		}
		return removed
	}
	async function httpDownload(req, res, auth, id) {
		try {
			const who = actor(auth)
			const jobId = String(id ?? '')
			if (!JOB_ID.test(jobId)) return sendJson(res, 400, {error: 'That transfer isn’t there'})
			const book = await load(who)
			if (book.damaged) return sendJson(res, 412, {error: DAMAGED})
			const job = book.jobs?.find((row) => row.id === jobId)
			const ready = job && job.kind === 'download' && job.state === 'done' && !job.items?.some((item) => item.state !== 'done') && zipOwned(who, job.zip)
			if (!ready) return sendJson(res, 404, {error: 'That download isn’t ready'})
			const st = await fileStat(job.zip).catch(() => null)
			if (!st?.isFile()) return sendJson(res, 404, {error: 'That download isn’t ready'})
			const name = downloadFileName(job.name)
			res.writeHead(200, {
				'content-type': 'application/zip',
				'content-length': String(st.size),
				'content-disposition': `attachment; filename="${name}"`,
				'x-content-type-options': 'nosniff',
				'cache-control': 'private, no-store',
			})
			const stream = createReadStream(job.zip)
			res.on('close', () => {
				if (!res.writableFinished) stream.destroy()
			})
			stream.on('error', () => res.destroy())
			await pipeline(stream, res)
			if (!res.writableFinished) return
			await withFile(who, async () => {
				const fresh = await load(who)
				const row = fresh.jobs?.find((item) => item.id === jobId)
				if (!row || row.saved) return
				row.saved = true
				await save(who, fresh.jobs)
			})
		} catch (error) {
			if (!res.headersSent) return sendError(res, error)
			res.destroy()
		}
	}
	return {
		procedures: {
			'transfers.list': {kind: 'query', run: list},
			'transfers.start': {kind: 'mutation', run: start},
			'transfers.startDownload': {kind: 'mutation', run: startDownload},
			'transfers.startFile': {kind: 'mutation', run: startFile},
			'transfers.toServer': {kind: 'mutation', run: startToServer},
			'transfers.begin': {kind: 'mutation', run: begin},
			'transfers.progress': {kind: 'mutation', run: progress},
			'transfers.finish': {kind: 'mutation', run: finish},
			'transfers.resume': {kind: 'mutation', run: resume},
			'transfers.cancel': {kind: 'mutation', run: cancel},
			'transfers.dismiss': {kind: 'mutation', run: dismiss},
		},
		useMover(fn) {
			if (typeof fn === 'function') moveFile = fn
		},
		useBackupRetry(fn) {
			if (typeof fn === 'function') retryBackup = fn
		},
		kick,
		resetAll,
		forgetGuest,
		httpDownload,
	}
}
