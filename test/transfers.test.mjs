import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Writable} from 'node:stream'
import {test} from 'node:test'

import {RpcError} from '../omarchyd/rpc.mjs'
import {createToasts} from '../omarchyd/toasts.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'
import {jobToast, TOAST_LIFE_MS} from '../omarchyd/transferRules.mjs'
import {arrangeTransfers, downloadReady, transferPercent} from '../web/src/transfers/counts.ts'

const owner = {userId: 'owner', role: 'owner'}
const member = {userId: 'sam', role: 'member'}
const modeOf = async (p) => (await stat(p)).mode & 0o777

async function boot(paste, stat = async () => null, now = () => 5_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), pack = null) {
	const root = await mkdtemp(join(tmpdir(), 'transfers-'))
	const toasts = createToasts({dataDir: root, now})
	const transfers = createTransfers({dataDir: root, toasts, paste, stat, now, sleep, pack})
	return {root, toasts, transfers, ctx: {auth: owner}, member: {auth: member}, now}
}

const clip = (id, name) => ({id, name})
const startInput = (clips, name = 'This server') => ({name, dest: {folder: '/Home'}, clips})

async function until(fn) {
	for (let i = 0; i < 80; i++) {
		const value = await fn()
		if (value) return value
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error('timed out')
}

function jobsOf(b) {
	return b.transfers.procedures['transfers.list'].run({}, b.ctx)
}

test('three clips run one at a time and each is landed only after paste returns', async () => {
	let active = 0
	let max = 0
	const marks = []
	const order = []
	const b = await boot(async (_auth, id) => {
		active += 1
		max = Math.max(max, active)
		order.push(id)
		const mid = await jobsOf(b)
		marks.push(mid[0].items.find((item) => item.clipId === id).state)
		await new Promise((resolve) => setTimeout(resolve, 15))
		active -= 1
		return {path: `/Home/${id}`, size: 2}
	})
	try {
		await b.transfers.procedures['transfers.start'].run(startInput([clip('a', 'Notes'), clip('b', 'Photo'), clip('c', 'Plan')]), b.ctx)
		const done = await until(async () => {
			const rows = await jobsOf(b)
			return rows[0]?.state === 'done' ? rows[0] : null
		})
		assert.equal(max, 1)
		assert.deepEqual(order, ['a', 'b', 'c'])
		assert.deepEqual(marks, ['sending', 'sending', 'sending'])
		assert.deepEqual(done.items.map((item) => item.state), ['done', 'done', 'done'])
		assert.equal(done.progress.done, 3)
		assert.deepEqual(await b.transfers.procedures['transfers.list'].run({}, b.member), [])
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a short drop pauses after three tries, and resume sends only what is left', async () => {
	const calls = []
	let drops = 0
	const b = await boot(async (_auth, id) => {
		calls.push(id)
		if (id === 'drop') {
			drops += 1
			if (drops <= 3) throw new RpcError('PRECONDITION_FAILED', 'The machine is offline')
		}
		return {path: `/Home/${id}`, size: 1}
	})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('landed', 'Notes'), clip('drop', 'Photo'), clip('later', 'Plan')]), b.ctx)
		const paused = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'paused' ? row : null
		})
		assert.equal(paused.canResume, true)
		assert.deepEqual(calls, ['landed', 'drop', 'drop', 'drop'])
		calls.length = 0
		await b.transfers.procedures['transfers.resume'].run({id: started.id}, b.ctx)
		const resumed = await b.toasts.procedures['toasts.list'].run({}, b.ctx)
		assert.equal(resumed.some((row) => row.text === 'Sending to This server' && row.href === `#/transfer/${started.id}`), true)
		assert.equal(resumed.some((row) => String(row.text).includes('undefined') || String(row.href).includes('undefined')), false)
		const done = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.deepEqual(calls, ['drop', 'later'])
		assert.equal(done.items.find((item) => item.clipId === 'landed').state, 'done')
		assert.equal(done.canResume, false)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a computer that drops its connection keeps the transfer going', async () => {
	let drops = 0
	const b = await boot(async () => {
		drops += 1
		if (drops <= 5) throw new RpcError('BAD_GATEWAY', 'The computer went offline')
		return {path: '/Home/photo', size: 1}
	}, async () => null, () => 5_000, async () => {})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('photo', 'Photo')]), b.ctx)
		const done = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.equal(drops, 6)
		assert.equal(done.items[0].error, null)
		assert.equal(done.canResume, false)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a computer that stays away pauses the transfer and says so', async () => {
	let clock = 0
	let calls = 0
	const b = await boot(async () => {
		calls += 1
		throw new RpcError('BAD_GATEWAY', 'The computer went offline')
	}, async () => null, () => clock, async () => { clock += 2 * 60_000 })
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('photo', 'Photo')]), b.ctx)
		const paused = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'paused' ? row : null
		})
		assert.equal(calls, 2)
		assert.match(paused.items[0].error, /went offline/)
		assert.equal(paused.canResume, true)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a computer that is out of space pauses without another try', async () => {
	let calls = 0
	const b = await boot(async () => {
		calls += 1
		throw new RpcError('PRECONDITION_FAILED', 'ubuntu-1 is out of space for this. Its disk is 8 GB and the copy needs 12 GB.')
	})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('models', 'models')], 'ubuntu-1'), b.ctx)
		const paused = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'paused' ? row : null
		})
		assert.equal(calls, 1)
		assert.equal(paused.items[0].reason, 'space')
		assert.equal(paused.canResume, true)
		assert.match(paused.items[0].error, /out of space/)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a folder reports bytes while that one item is still sending', async () => {
	let seen = null
	const b = await boot(async (_auth, _id, _dest, report) => {
		await report(4 * 1024 ** 3, 11 * 1024 ** 3, 'model.gguf')
		seen = (await jobsOf(b))[0].progress
		return {path: 'models', size: 11 * 1024 ** 3}
	})
	try {
		await b.transfers.procedures['transfers.start'].run(startInput([clip('models', 'models')], 'ubuntu-1'), b.ctx)
		const done = await until(async () => {
			const row = (await jobsOf(b))[0]
			return row?.state === 'done' ? row : null
		})
		assert.equal(seen.total, 1)
		assert.equal(seen.current, 'model.gguf')
		assert.equal(transferPercent(seen.done, seen.total), 36)
		assert.equal(done.progress.done, 1)
		assert.equal(done.progress.total, 1)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a gone clip stays failed and the next clip still runs', async () => {
	const calls = []
	const b = await boot(async (_auth, id) => {
		calls.push(id)
		if (id === 'gone') throw new RpcError('NOT_FOUND', 'That clip isn’t in the book')
		if (id === 'nope') throw new RpcError('PRECONDITION_FAILED', 'A folder can be saved on this server. Another computer can’t take a whole folder yet.')
		return {path: `/Home/${id}`, size: 1}
	})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('gone', 'Old'), clip('nope', 'Folder'), clip('keep', 'Notes')]), b.ctx)
		const done = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.deepEqual(calls, ['gone', 'nope', 'keep'])
		assert.equal(done.items.find((item) => item.clipId === 'gone').reason, 'gone')
		assert.equal(done.items.find((item) => item.clipId === 'nope').reason, 'refused')
		assert.equal(done.items.find((item) => item.clipId === 'keep').state, 'done')
		assert.equal(done.canResume, false)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a file the other computer says is gone does not pause the transfer', async () => {
	const calls = []
	const b = await boot(async (_auth, id) => {
		calls.push(id)
		if (id === 'gone') throw new RpcError('BAD_GATEWAY', 'That file isn’t in your home folder')
		return {path: `/Home/${id}`, size: 1}
	})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('gone', 'Old'), clip('keep', 'Notes')]), b.ctx)
		assert.equal(Object.hasOwn(started, 'auth'), false)
		assert.equal(JSON.stringify(started).includes('"auth"'), false)
		assert.equal(await modeOf(join(b.root, 'transfers')), 0o700)
		assert.equal(await modeOf(join(b.root, 'transfers', 'owner.json')), 0o600)
		await assert.rejects(() => b.transfers.procedures['transfers.start'].run(startInput([clip('x', 'X')]), {auth: {userId: '../owner', role: 'owner'}}), /account/)
		await assert.rejects(() => b.transfers.procedures['transfers.start'].run(startInput([clip('x', 'X')]), {auth: {userId: 'a'.repeat(65), role: 'owner'}}), /account/)
		const done = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.deepEqual(calls, ['gone', 'keep'])
		assert.equal(done.items.find((item) => item.clipId === 'gone').reason, 'gone')
		assert.equal(done.items.find((item) => item.clipId === 'keep').state, 'done')
		assert.equal(done.state, 'done')
		assert.equal(done.canResume, false)
		assert.equal(Object.hasOwn(done, 'auth'), false)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a second transfer waits, and the same clip is not queued twice', async () => {
	const calls = []
	let release
	const b = await boot((_auth, id) => {
		calls.push(id)
		if (id === 'slow') return new Promise((resolve) => {
			release = () => resolve({path: '/Home/slow', size: 1})
		})
		return Promise.resolve({path: `/Home/${id}`, size: 1})
	})
	try {
		await b.transfers.procedures['transfers.start'].run(startInput([clip('slow', 'Big')]), b.ctx)
		await until(() => calls.includes('slow'))
		await b.transfers.procedures['transfers.start'].run(startInput([clip('other', 'Other')]), b.ctx)
		await b.transfers.procedures['transfers.start'].run(startInput([clip('slow', 'Big')]), b.ctx)
		const waiting = await jobsOf(b)
		assert.equal(waiting.length, 2)
		assert.deepEqual(calls, ['slow'])
		release()
		await until(async () => {
			const rows = await jobsOf(b)
			return rows.length === 2 && rows.every((job) => job.state === 'done')
		})
		assert.deepEqual(calls, ['slow', 'other'])
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('cancel leaves what landed and does not send the rest', async () => {
	const calls = []
	let release
	const b = await boot((_auth, id) => {
		calls.push(id)
		if (id === 'a') return new Promise((resolve) => {
			release = () => resolve({path: '/Home/a', size: 3})
		})
		return Promise.resolve({path: `/Home/${id}`, size: 3})
	})
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('a', 'A'), clip('b', 'B'), clip('c', 'C')]), b.ctx)
		await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.items.find((item) => item.clipId === 'a')?.state === 'sending'
		})
		await b.transfers.procedures['transfers.cancel'].run({id: started.id}, b.ctx)
		release()
		const stopped = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'cancelled' ? row : null
		})
		assert.deepEqual(calls, ['a'])
		assert.equal(stopped.items.find((item) => item.clipId === 'a').state, 'done')
		assert.equal(stopped.canResume, false)
		await assert.rejects(() => b.transfers.procedures['transfers.resume'].run({id: started.id}, b.ctx), (error) => error.code === 'PRECONDITION_FAILED')
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a restart does not count a clip as landed until paste returns, and a saved path with the same size is skipped', async () => {
	let release
	const b = await boot(() => new Promise((resolve) => {
		release = resolve
	}))
	try {
		const started = await b.transfers.procedures['transfers.start'].run(startInput([clip('move', 'Notes')]), b.ctx)
		await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.items[0]?.state === 'sending'
		})
		const marks = []
		const second = createTransfers({
			dataDir: b.root,
			toasts: b.toasts,
			now: b.now,
			stat: async () => null,
			paste: async () => {
				const mid = await second.procedures['transfers.list'].run({}, b.ctx)
				marks.push(mid[0].items[0].state)
				return {path: '/Home/Notes', size: 5}
			},
		})
		await second.kick()
		const done = await until(async () => {
			const row = (await second.procedures['transfers.list'].run({}, b.ctx)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.deepEqual(marks, ['sending'])
		assert.equal(done.items[0].state, 'done')
		release?.({path: '/Home/ignored', size: 1})

		const root = await mkdtemp(join(tmpdir(), 'transfers-skip-'))
		try {
			const id = 'a'.repeat(16)
			await mkdir(join(root, 'transfers'), {recursive: true})
			await writeFile(join(root, 'transfers', 'owner.json'), JSON.stringify({
				jobs: [{
					id,
					at: 1,
					state: 'running',
					name: 'This server',
					dest: {folder: '/Home'},
					auth: owner,
					cancel: false,
					items: [{clipId: 'file', name: 'Notes', state: 'sending', reason: null, tries: 1, error: null, path: '/Home/Notes', size: 9}],
				}],
			}))
			let pasted = false
			const skipped = createTransfers({
				dataDir: root,
				toasts: createToasts({dataDir: root, now: () => 5_000}),
				now: () => 5_000,
				stat: async (path) => (path === '/Home/Notes' ? {size: 9} : null),
				paste: async () => {
					pasted = true
					return {path: '/Home/Notes', size: 9}
				},
			})
			await skipped.kick()
			const row = await until(async () => {
				const listed = await skipped.procedures['transfers.list'].run({}, b.ctx)
				return listed[0]?.state === 'done' ? listed[0] : null
			})
			assert.equal(pasted, false)
			assert.equal(row.items[0].state, 'done')
		} finally {
			await rm(root, {recursive: true, force: true})
		}
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('started, finished, and problem toasts are written on the account', async () => {
	const now = () => 5_000
	const clean = await boot(async () => ({path: '/Home/a', size: 1}), async () => null, now)
	try {
		const startedJob = await clean.transfers.procedures['transfers.start'].run(startInput([clip('a', 'Notes')]), clean.ctx)
		const href = `#/transfer/${startedJob.id}`
		const started = jobToast('started', 'This server')
		const finished = jobToast('finished', 'This server')
		const notes = await until(async () => {
			if ((await jobsOf(clean))[0]?.state !== 'done') return null
			const rows = await clean.toasts.procedures['toasts.list'].run({}, clean.ctx)
			const hasStarted = rows.some((row) => row.text === started.text && row.level === 'note' && row.href === href && row.expireAt === now() + TOAST_LIFE_MS)
			const hasFinished = rows.some((row) => row.text === finished.text && row.level === 'note' && row.href === href && row.expireAt === now() + TOAST_LIFE_MS)
			return hasStarted && hasFinished ? rows : null
		})
		assert.equal(notes.some((row) => row.text === started.text), true)
		assert.equal(notes.some((row) => row.text === finished.text), true)
	} finally {
		await rm(clean.root, {recursive: true, force: true})
	}

	const problem = await boot(async () => {
		throw new RpcError('PRECONDITION_FAILED', 'offline')
	}, async () => null, now)
	try {
		const problemJob = await problem.transfers.procedures['transfers.start'].run(startInput([clip('a', 'Notes')]), problem.ctx)
		const expected = jobToast('problem', 'This server')
		const notes = await until(async () => {
			if ((await jobsOf(problem))[0]?.state !== 'paused') return null
			const rows = await problem.toasts.procedures['toasts.list'].run({}, problem.ctx)
			return rows.some((row) => row.text === expected.text && row.level === 'problem' && row.href === `#/transfer/${problemJob.id}` && row.expireAt == null) ? rows : null
		})
		assert.equal(notes.some((row) => row.text === expected.text && row.expireAt == null), true)
	} finally {
		await rm(problem.root, {recursive: true, force: true})
	}
})

test('the saved book is readable', async () => {
	const b = await boot(async () => ({path: '/Home/a', size: 1}))
	try {
		await b.transfers.procedures['transfers.start'].run(startInput([clip('a', 'Notes')]), b.ctx)
		await until(async () => ((await jobsOf(b))[0]?.state === 'done' ? true : null))
		const raw = await readFile(join(b.root, 'transfers', 'owner.json'), 'utf8')
		assert.match(raw, /"state": "done"/)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a toast that cannot be saved does not stop the transfer', async () => {
	const b = await boot(async () => ({path: '/Home/a', size: 1}))
	b.toasts.procedures['toasts.add'].run = async () => {
		throw new Error('disk full')
	}
	const errors = []
	const onError = (error) => errors.push(error)
	process.on('unhandledRejection', onError)
	try {
		await b.transfers.procedures['transfers.start'].run(startInput([clip('a', 'Notes')]), b.ctx)
		assert.equal(await until(async () => ((await jobsOf(b))[0]?.state === 'done' ? true : null)), true)
		await new Promise((resolve) => setTimeout(resolve, 40))
		assert.deepEqual(errors, [])
	} finally {
		process.off('unhandledRejection', onError)
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a file copy runs through the mover and a guest move does not wait for it', async () => {
	const moved = []
	let release
	const b = await boot(async () => {
		throw new Error('clips are not files')
	})
	try {
		b.transfers.useMover((_auth, input) => {
			moved.push(input.path)
			return new Promise((resolve) => {
				release = () => resolve('/Home/Docs/a.txt')
			})
		})
		const guest = await b.transfers.procedures['transfers.begin'].run({kind: 'guest', name: 'Windows'}, b.ctx)
		assert.equal(guest.kind, 'guest')
		assert.equal(guest.canCancel, false)
		assert.equal(guest.canResume, false)
		const file = await b.transfers.procedures['transfers.startFile'].run({name: 'Docs', mode: 'copy', to: '/Home/Docs', paths: ['/Home/a.txt']}, b.ctx)
		assert.equal(file.kind, 'file')
		await until(async () => (moved.length === 1 ? true : null))
		const mid = await jobsOf(b)
		assert.equal(mid.find((job) => job.id === guest.id).state, 'running')
		assert.equal(mid.find((job) => job.id === file.id).state, 'running')
		release()
		await until(async () => ((await jobsOf(b)).find((job) => job.id === file.id)?.state === 'done' ? true : null))
		const failed = await b.transfers.procedures['transfers.finish'].run({id: guest.id, ok: false, error: 'The other computer refused it'}, b.ctx)
		assert.equal(failed.state, 'failed')
		const told = await b.toasts.procedures['toasts.list'].run({}, b.ctx)
		assert.equal(told.some((row) => row.text === 'Moving Windows' && row.expireAt === b.now() + TOAST_LIFE_MS && row.href === `#/transfer/${guest.id}`), true)
		assert.equal(told.some((row) => row.text === 'Couldn’t move Windows. It’s still on the computer it started on.' && row.level === 'problem' && row.expireAt == null), true)
		assert.equal(failed.canResume, false)
		assert.equal(failed.canDismiss, true)
		assert.equal(moved.length, 1)
		await assert.rejects(() => b.transfers.procedures['transfers.cancel'].run({id: guest.id}, b.ctx), (error) => error.code === 'PRECONDITION_FAILED')
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a backup transfer reports its byte rate, then Complete', async () => {
	let clock = 5_000
	const b = await boot(async () => ({path: '/Home/a', size: 1}), async () => null, () => clock)
	try {
		const job = await b.transfers.procedures['transfers.begin'].run({kind: 'backup', name: 'disk', mode: 'move'}, b.ctx)
		await b.transfers.procedures['transfers.progress'].run({id: job.id, done: 0, total: 2_000_000, step: 'Sending'}, b.ctx)
		clock = 6_000
		const mid = await b.transfers.procedures['transfers.progress'].run({id: job.id, done: 1_000_000, total: 2_000_000, step: 'Sending'}, b.ctx)
		assert.equal(mid.progress.done, 1_000_000)
		assert.equal(mid.progress.current, 'Sending')
		assert.equal(mid.progress.rate > 900_000 && mid.progress.rate < 1_100_000, true)
		const finished = await b.transfers.procedures['transfers.finish'].run({id: job.id, ok: true}, b.ctx)
		assert.equal(finished.state, 'done')
		assert.equal(finished.progress.current, 'Complete')
		assert.equal(finished.progress.rate, 0)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a failed backup transfer keeps the error and does not say Complete', async () => {
	const b = await boot(async () => ({path: '/Home/a', size: 1}))
	try {
		const job = await b.transfers.procedures['transfers.begin'].run({kind: 'backup', name: 'disk', mode: 'move'}, b.ctx)
		await b.transfers.procedures['transfers.progress'].run({id: job.id, done: 10, total: 20, step: 'Verifying'}, b.ctx)
		const failed = await b.transfers.procedures['transfers.finish'].run({id: job.id, ok: false, error: 'That backup’s hash does not match'}, b.ctx)
		assert.equal(failed.state, 'failed')
		assert.equal(failed.progress.current, 'Verifying')
		assert.equal(failed.error, 'That backup’s hash does not match')
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a guest move left running is failed when the server starts again', async () => {
	const b = await boot(async () => ({path: '/Home/a', size: 1}))
	try {
		const guest = await b.transfers.procedures['transfers.begin'].run({kind: 'guest', name: 'Windows'}, b.ctx)
		const second = createTransfers({dataDir: b.root, toasts: b.toasts, paste: async () => ({path: '/Home/a', size: 1}), now: b.now})
		await second.kick()
		const row = (await second.procedures['transfers.list'].run({}, b.ctx)).find((job) => job.id === guest.id)
		assert.equal(row.state, 'failed')
		assert.match(row.error, /restarted/)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

function grabResponse() {
	const chunks = []
	const res = new Writable({
		write(chunk, _enc, cb) {
			chunks.push(Buffer.from(chunk))
			cb()
		},
	})
	res.headersSent = false
	res.writeHead = (code, headers) => {
		res.statusCode = code
		res.headers = headers
		res.headersSent = true
	}
	return {res, body: () => Buffer.concat(chunks)}
}

test('a folder download waits on the transfer list, then the zip is only for that account', async () => {
	let release = () => {}
	const gate = new Promise((resolve) => {
		release = resolve
	})
	const seen = []
	const b = await boot(
		async () => {
			throw new Error('paste')
		},
		async () => null,
		() => 5_000,
		async () => {},
		async (auth, clipId, file, report) => {
			assert.equal(auth.userId, 'owner')
			assert.equal(clipId, 'abcdabcdabcdabcd')
			await gate
			await writeFile(file, 'PK')
			report(4, 8, 'note.txt')
			report(8, 8, 'more.txt')
			seen.push(file)
			return {size: 2}
		},
	)
	try {
		const clipId = 'abcdabcdabcdabcd'
		const started = await b.transfers.procedures['transfers.startDownload'].run({id: clipId, name: 'Pack'}, b.ctx)
		assert.equal(started.kind, 'download')
		assert.equal(started.state, 'queued')
		assert.equal(JSON.stringify(started).includes(b.root), false)
		const again = await b.transfers.procedures['transfers.startDownload'].run({id: clipId, name: 'Pack'}, b.ctx)
		assert.equal(again.id, started.id)
		await until(async () => {
			const told = await b.toasts.procedures['toasts.list'].run({}, b.ctx)
			return told.some((row) => row.text.includes('You can leave')) ? true : null
		})
		release()
		const done = await until(async () => {
			const rows = await jobsOf(b)
			return rows[0]?.state === 'done' ? rows[0] : null
		})
		assert.equal(done.items[0].path, null)
		assert.equal(done.items[0].size, 2)
		assert.equal(done.dest, null)
		const told = await until(async () => {
			const rows = await b.toasts.procedures['toasts.list'].run({}, b.ctx)
			return rows.some((row) => row.text.includes('The download is starting.')) ? rows : null
		})
		assert.equal(told.some((row) => row.text.includes('The download is starting.')), true)
		assert.deepEqual(await b.transfers.procedures['transfers.list'].run({}, b.member), [])
		const zipDir = join(b.root, 'transfers', 'zips', 'owner')
		const names = await readdir(zipDir)
		assert.deepEqual(names, [`${done.id}.zip`])
		assert.equal(await readFile(join(zipDir, names[0]), 'utf8'), 'PK')
		const saved = grabResponse()
		await b.transfers.httpDownload({}, saved.res, owner, done.id)
		assert.equal(saved.res.statusCode, 200)
		assert.match(String(saved.res.headers['content-type']), /^application\/zip/)
		assert.match(String(saved.res.headers['content-disposition']), /Pack\.zip/)
		assert.equal(saved.body().toString(), 'PK')
		const refused = grabResponse()
		await b.transfers.httpDownload({}, refused.res, member, done.id)
		assert.equal(refused.res.statusCode, 404)
		await b.transfers.procedures['transfers.dismiss'].run({id: done.id}, b.ctx)
		assert.deepEqual(await readdir(zipDir), [])
		assert.equal(seen.length, 1)
	} finally {
		release()
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a folder download keeps the percent it reached when that computer drops', async () => {
	let calls = 0
	const samples = []
	const percent = (row) => transferPercent(row.progress.done, row.progress.total)
	const b = await boot(
		async () => {
			throw new Error('paste')
		},
		async () => null,
		() => 5_000,
		async () => {},
		async (_auth, _id, file, report) => {
			calls += 1
			const row = (await jobsOf(b))[0]
			samples.push(percent(row))
			if (calls < 3) {
				if (calls === 1) await report(40, 100, 'lesson.mp4')
				else await report(4, 10_000, 'lesson.mp4')
				samples.push(percent((await jobsOf(b))[0]))
				throw new RpcError('PRECONDITION_FAILED', 'That computer is offline right now')
			}
			await writeFile(file, 'PK')
			await report(100, 100, 'lesson.mp4')
			return {size: 2}
		},
	)
	try {
		await b.transfers.procedures['transfers.startDownload'].run({id: 'abcdabcdabcdabcd', name: 'lessons'}, b.ctx)
		await until(async () => ((await jobsOf(b))[0]?.state === 'done' ? true : null))
		assert.equal(samples[0], 0)
		assert.equal(samples[1], 40)
		assert.equal(samples[2], 40)
		assert.equal(samples[3], 40)
		assert.equal(calls, 3)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('download again resumes a paused download', async () => {
	let calls = 0
	const b = await boot(
		async () => {
			throw new Error('paste')
		},
		async () => null,
		() => 5_000,
		async () => {},
		async (_auth, _id, file) => {
			calls += 1
			if (calls === 1) throw new Error('out of space')
			await writeFile(file, 'PK')
			return {size: 2}
		},
	)
	try {
		const started = await b.transfers.procedures['transfers.startDownload'].run({id: 'abcdabcdabcdabcd', name: 'Pack'}, b.ctx)
		const paused = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'paused' ? row : null
		})
		assert.equal(paused.canResume, true)
		const again = await b.transfers.procedures['transfers.startDownload'].run({id: 'abcdabcdabcdabcd', name: 'Pack'}, b.ctx)
		assert.equal(again.id, started.id)
		assert.notEqual(again.state, 'paused')
		const done = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.equal(done.items[0].state, 'done')
		assert.equal(calls, 2)
		assert.equal(downloadReady(done), true)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a failed pack is not a ready download', async () => {
	const b = await boot(
		async () => {
			throw new Error('paste')
		},
		async () => null,
		() => 5_000,
		async () => {},
		async () => {
			throw new RpcError('NOT_FOUND', 'That file isn’t there')
		},
	)
	try {
		const started = await b.transfers.procedures['transfers.startDownload'].run({id: 'abcdabcdabcdabcd', name: 'Pack'}, b.ctx)
		const row = await until(async () => {
			const job = (await jobsOf(b)).find((item) => item.id === started.id)
			return job && job.state !== 'queued' && job.state !== 'running' ? job : null
		})
		assert.equal(row.state, 'failed')
		assert.equal(row.items[0].state, 'failed')
		assert.equal(downloadReady(row), false)
		assert.equal(downloadReady({kind: 'download', state: 'done', items: [{state: 'failed'}]}), false)
		assert.equal(downloadReady({kind: 'download', state: 'done', items: [{state: 'done'}]}), true)
		await assert.rejects(() => stat(join(b.root, 'transfers', 'zips', 'owner', `${started.id}.zip`)))
		const saved = grabResponse()
		await b.transfers.httpDownload({}, saved.res, owner, started.id)
		assert.equal(saved.res.statusCode, 404)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a finished download zip stays until it has been saved', async () => {
	let clock = 0
	const b = await boot(
		async () => ({path: '/Home/x', size: 1}),
		async () => null,
		() => ++clock,
		async () => {},
		async (_auth, _id, file) => {
			await writeFile(file, 'PK')
			return {size: 2}
		},
	)
	try {
		const started = await b.transfers.procedures['transfers.startDownload'].run({id: 'abcdabcdabcdabcd', name: 'Pack'}, b.ctx)
		const ready = await until(async () => {
			const row = (await jobsOf(b)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		const zip = join(b.root, 'transfers', 'zips', 'owner', `${ready.id}.zip`)
		assert.equal(await readFile(zip, 'utf8'), 'PK')
		for (let i = 0; i < 9; i++) {
			const id = `clip${i}clipclip`
			await b.transfers.procedures['transfers.start'].run(startInput([clip(id, `Note ${i}`)]), b.ctx)
			await until(async () => ((await jobsOf(b)).some((job) => job.items.some((item) => item.clipId === id) && job.state === 'done') ? true : null))
		}
		const rows = await jobsOf(b)
		const waiting = rows.find((job) => job.id === ready.id)
		assert.equal(waiting.saved, false)
		assert.equal(await readFile(zip, 'utf8'), 'PK')
		assert.equal(rows.filter((job) => job.kind !== 'download').length, 8)
		const shown = arrangeTransfers(rows)
		assert.equal(shown.some((job) => job.id === ready.id), true)
		assert.equal(shown.filter((job) => job.kind !== 'download').length, 8)
		const saved = grabResponse()
		await b.transfers.httpDownload({}, saved.res, owner, ready.id)
		assert.equal(saved.res.statusCode, 200)
		assert.equal(saved.body().toString(), 'PK')
		const after = await jobsOf(b)
		assert.equal(after.some((job) => job.id === ready.id), false)
		await assert.rejects(() => stat(zip))
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})
