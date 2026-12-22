import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createFileTransfer} from '../omarchyd/file-transfer.mjs'
import {createFiles} from '../omarchyd/files.mjs'

function fakeFleet() {
	const pushed = new Map()
	const dirs = []
	return {
		pushed,
		dirs,
		mkdir: async (_id, rel) => void dirs.push(rel),
		push: async (_id, rel, size, readChunk) => {
			const parts = []
			let got = 0
			while (got < size) {
				const chunk = await readChunk(size - got)
				parts.push(chunk)
				got += chunk.length
			}
			pushed.set(rel, Buffer.concat(parts).toString())
		},
		remove: async () => true,
	}
}

test('moving a folder to a computer carries its hidden files and keeps them until they arrive', async () => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'xfer-hidden-')))
	try {
		const home = join(root, 'home')
		await mkdir(join(home, 'proj', '.git'), {recursive: true})
		await mkdir(join(root, 'data'))
		await writeFile(join(home, 'proj', 'a.txt'), 'visible')
		await writeFile(join(home, 'proj', '.env'), 'secret')
		await writeFile(join(home, 'proj', '.git', 'config'), 'cfg')
		const fleet = fakeFleet()
		const transfer = createFileTransfer({files: createFiles({home, dataDir: join(root, 'data')}), fleet})
		await transfer.transfer({path: '/Home/proj', toDirectory: '::computer/kitchen/Docs', mode: 'move'})
		assert.deepEqual([...fleet.pushed.keys()].sort(), ['Docs/proj/.env', 'Docs/proj/.git/config', 'Docs/proj/a.txt'])
		assert.equal(fleet.pushed.get('Docs/proj/.env'), 'secret')
		assert.equal(await stat(join(home, 'proj')).then(() => false, () => true), true, 'the original goes after the copy')
	} finally {
		await rm(root, {recursive: true, force: true})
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
		mkdir: async () => {},
	}
}

test('a folder copied onto this server keeps the hidden files inside it', async () => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'xfer-hidden-in-')))
	try {
		const home = join(root, 'home')
		await mkdir(join(home, 'Docs'), {recursive: true})
		await mkdir(join(root, 'data'))
		const nodes = new Map([
			['proj', {dir: true}],
			['proj/a.txt', {body: 'visible'}],
			['proj/.env', {body: 'secret'}],
			['proj/.git', {dir: true}],
			['proj/.git/config', {body: 'cfg'}],
		])
		const transfer = createFileTransfer({files: createFiles({home, dataDir: join(root, 'data')}), fleet: fleetOf(nodes)})
		await transfer.transfer({path: '::computer/kitchen/proj', toDirectory: '/Home/Docs', mode: 'copy'})
		assert.equal(await readFile(join(home, 'Docs', 'proj', 'a.txt'), 'utf8'), 'visible')
		assert.equal(await readFile(join(home, 'Docs', 'proj', '.env'), 'utf8'), 'secret')
		assert.equal(await readFile(join(home, 'Docs', 'proj', '.git', 'config'), 'utf8'), 'cfg')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('naming a hidden path on this server is refused before anything is copied', async () => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'xfer-hidden-direct-')))
	try {
		const home = join(root, 'home')
		await mkdir(join(home, 'proj'), {recursive: true})
		await mkdir(join(root, 'data'))
		await writeFile(join(home, 'proj', '.env'), 'secret')
		const fleet = fakeFleet()
		const transfer = createFileTransfer({files: createFiles({home, dataDir: join(root, 'data')}), fleet})
		await assert.rejects(
			transfer.transfer({path: '/Home/proj/.env', toDirectory: '::computer/kitchen/Docs', mode: 'copy'}),
			(error) => error.code === 'BAD_REQUEST' && error.message === '[invalid-path]',
		)
		await assert.rejects(
			transfer.transfer({path: '/Home/proj/.env', toDirectory: '/Home', mode: 'copy'}),
			(error) => error.code === 'BAD_REQUEST' && error.message === '[invalid-path]',
		)
		assert.equal(fleet.pushed.size, 0)
		assert.equal(await readFile(join(home, 'proj', '.env'), 'utf8'), 'secret')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
