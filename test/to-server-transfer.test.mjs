import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createFileTransfer} from '../omarchyd/file-transfer.mjs'
import {createFiles} from '../omarchyd/files.mjs'
import {createToasts} from '../omarchyd/toasts.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const owner = {userId: 'owner', role: 'owner'}

async function boot() {
	const root = await mkdtemp(join(tmpdir(), 'to-server-'))
	const toasts = createToasts({dataDir: root, now: () => 5_000})
	const transfers = createTransfers({dataDir: root, toasts, paste: async () => { throw new Error('clips are not files') }, now: () => 5_000})
	return {root, transfers, toasts, ctx: {auth: owner}}
}

async function until(fn) {
	for (let i = 0; i < 80; i++) {
		const value = await fn()
		if (value) return value
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error('timed out')
}

test('to server is one file job for the selection and stays listed while it copies', async () => {
	const moved = []
	let release = () => {}
	const b = await boot()
	try {
		b.transfers.useMover((_auth, input) => {
			moved.push(input)
			return new Promise((resolve) => {
				release = () => resolve({path: `${input.toDirectory}/landed`, size: 1})
			})
		})
		const started = await b.transfers.procedures['transfers.toServer'].run(
			{machine: 'Kitchen', paths: ['::computer/kitchen/report.pdf', '::computer/kitchen/Photos']},
			b.ctx,
		)
		assert.equal(started.kind, 'file')
		assert.equal(started.mode, 'copy')
		assert.equal(started.dest.folder, '/Home/Downloads/From Kitchen')
		assert.deepEqual(started.items.map((item) => item.source), ['::computer/kitchen/report.pdf', '::computer/kitchen/Photos'])
		await until(() => moved.length === 1)
		const mid = (await b.transfers.procedures['transfers.list'].run({}, b.ctx)).find((job) => job.id === started.id)
		assert.equal(mid.state, 'running')
		assert.equal(mid.items.length, 2)
		assert.equal(moved[0].toDirectory, '/Home/Downloads/From Kitchen')
		assert.equal(moved[0].mode, 'copy')
		assert.equal(moved[0].collision, 'copy')
		assert.equal(moved[0].path, '::computer/kitchen/report.pdf')
		release()
		await until(() => moved.length === 2)
		assert.equal(moved[1].path, '::computer/kitchen/Photos')
		assert.equal(moved[1].collision, 'copy')
		release()
		const done = await until(async () => {
			const row = (await b.transfers.procedures['transfers.list'].run({}, b.ctx)).find((job) => job.id === started.id)
			return row?.state === 'done' ? row : null
		})
		assert.deepEqual(done.items.map((item) => item.state), ['done', 'done'])
		const notes = await until(async () => {
			const rows = await b.toasts.procedures['toasts.list'].run({}, b.ctx)
			return rows.some((row) => row.text === 'Copied to From Kitchen') ? rows : null
		})
		assert.deepEqual(notes.map((row) => row.text), ['Copying to From Kitchen', 'Copied to From Kitchen'])
		assert.equal(notes.every((row) => row.href === `#/transfer/${started.id}` && row.level === 'note' && row.expireAt != null), true)
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a file already on this server is not a To Server transfer', async () => {
	const b = await boot()
	try {
		await assert.rejects(
			() => b.transfers.procedures['transfers.toServer'].run({machine: 'Kitchen', paths: ['/Home/report.pdf']}, b.ctx),
			(error) => error.code === 'BAD_REQUEST',
		)
		assert.deepEqual(await b.transfers.procedures['transfers.list'].run({}, b.ctx), [])
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

test('a slash in the machine name still lands in one Downloads folder', async () => {
	const b = await boot()
	try {
		b.transfers.useMover(async () => ({path: '/Home/Downloads/From a_b/report.pdf', size: 1}))
		const started = await b.transfers.procedures['transfers.toServer'].run({machine: 'a/b', paths: ['::computer/box/report.pdf']}, b.ctx)
		assert.equal(started.dest.folder, '/Home/Downloads/From a_b')
		await until(async () => ((await b.transfers.procedures['transfers.list'].run({}, b.ctx)).find((job) => job.id === started.id)?.state === 'done' ? true : null))
	} finally {
		await rm(b.root, {recursive: true, force: true})
	}
})

function fleetOf(nodes) {
	return {
		stat: async (_id, rel) => {
			const node = nodes.get(rel)
			if (!node) throw new Error(`missing ${rel}`)
			return {dir: !!node.dir, name: rel.split('/').pop(), size: node.body ? Buffer.byteLength(node.body) : 0}
		},
		list: async (_id, rel) => {
			const prefix = rel ? `${rel}/` : ''
			const entries = []
			for (const [path, node] of nodes) {
				if (!path.startsWith(prefix)) continue
				const rest = path.slice(prefix.length)
				if (!rest || rest.includes('/')) continue
				entries.push({name: rest, dir: !!node.dir, size: node.body ? Buffer.byteLength(node.body) : 0})
			}
			return {entries}
		},
		pull: async (_id, rel, write) => {
			const body = Buffer.from(nodes.get(rel).body)
			await write(body)
			return {size: body.length}
		},
	}
}

test('the copy keeps the first name and uses name (copy 1) without overwriting', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'to-server-copy-')))
	try {
		const home = join(root, 'home')
		await mkdir(home)
		await mkdir(join(root, 'data'))
		const files = createFiles({home, dataDir: join(root, 'data')})
		const nodes = new Map([
			['report.pdf', {body: 'one'}],
			['Photos', {dir: true}],
			['Photos/old.txt', {body: 'old'}],
		])
		const transfer = createFileTransfer({files, fleet: fleetOf(nodes)})
		const dest = '/Home/Downloads/From Kitchen'
		const copy = (path) => transfer.transfer({path, toDirectory: dest, mode: 'copy', collision: 'copy'})
		await copy('::computer/kitchen/report.pdf')
		await copy('::computer/kitchen/report.pdf')
		const folder = join(home, 'Downloads', 'From Kitchen')
		assert.equal(await readFile(join(folder, 'report.pdf'), 'utf8'), 'one')
		assert.equal(await readFile(join(folder, 'report (copy 1).pdf'), 'utf8'), 'one')
		assert.equal((await readdir(folder)).includes('report (2).pdf'), false)
		await copy('::computer/kitchen/Photos')
		await writeFile(join(folder, 'Photos', 'keep.txt'), 'stay')
		await copy('::computer/kitchen/Photos')
		assert.equal(await readFile(join(folder, 'Photos', 'keep.txt'), 'utf8'), 'stay')
		assert.equal(await readFile(join(folder, 'Photos', 'old.txt'), 'utf8'), 'old')
		assert.equal(await readFile(join(folder, 'Photos (copy 1)', 'old.txt'), 'utf8'), 'old')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
