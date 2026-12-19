// Files: every path stays inside Home or the Trash, symlinks included; trash and restore round-trip.
import assert from 'node:assert/strict'
import {chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {createFiles} from '../omarchyd/files.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

let root, home, outside, files
const call = (name, input) => files.procedures[name].run(input)
before(async () => {
	root = await realpath(await mkdtemp(join(os.tmpdir(), 'omarchy-files-')))
	home = join(root, 'home')
	outside = join(root, 'outside')
	await mkdir(join(home, 'Documents'), {recursive: true})
	await mkdir(outside, {recursive: true})
	await writeFile(join(home, 'Documents', 'notes.txt'), 'hello')
	await writeFile(join(outside, 'secret.txt'), 'not yours')
	await symlink(outside, join(home, 'escape')) // a folder link pointing out of Home
	await symlink(join(outside, 'secret.txt'), join(home, 'secret-link.txt'))
	await mkdir(join(root, 'data'))
	files = createFiles({home, dataDir: join(root, 'data')})
})
after(() => rm(root, {recursive: true, force: true}))

describe('files: paths', () => {
	test('lists Home', async () => {
		const l = await call('files.list', {path: '/Home/Documents'})
		assert.deepEqual(l.files.map((f) => f.name), ['notes.txt'])
	})

	test('refuses ../, ./, NUL, relative paths and unknown roots', async () => {
		for (const bad of ['/Home/../etc', '/Home/Documents/../../outside', '/Home/./Documents', '/Home/a\0b', 'Home/Documents', '/etc', '/', '']) {
			await assert.rejects(files.resolve(bad), (e) => ['BAD_REQUEST', 'NOT_FOUND'].includes(e.code), bad)
		}
	})

	test('a hidden parent segment is refused, and /Home/Documents/a.txt still opens', async () => {
		const key = join(home, '.ssh', 'id_ed25519')
		const nested = join(home, 'Documents', '.cache', 'note.txt')
		const doc = join(home, 'Documents', 'a.txt')
		const drivesDir = join(root, 'drives-visible')
		await mkdir(join(home, '.ssh'), {recursive: true})
		await mkdir(join(home, 'Documents', '.cache'), {recursive: true})
		await mkdir(join(home, '.local/share/Trash/files'), {recursive: true})
		await mkdir(join(drivesDir, 'Backup'), {recursive: true})
		await writeFile(key, 'secret-key')
		await writeFile(nested, 'hidden')
		await writeFile(doc, 'plain')
		await writeFile(join(drivesDir, 'Backup', 'a.txt'), 'drive')
		const ext = createFiles({home, dataDir: join(root, 'data'), drivesDir})
		try {
			for (const hidden of ['/Home/.ssh/id_ed25519', '/Home/Documents/.cache/note.txt']) {
				await assert.rejects(files.resolve(hidden), (e) => e instanceof RpcError && e.code === 'BAD_REQUEST' && e.message === '[invalid-path]', hidden)
				await assert.rejects(files.resolve(hidden, {mustExist: false}), (e) => e instanceof RpcError && e.code === 'BAD_REQUEST' && e.message === '[invalid-path]', hidden)
			}
			const opened = await files.resolve('/Home/Documents/a.txt')
			assert.equal(opened.real, doc)
			assert.equal(await readFile(opened.real, 'utf8'), 'plain')
			assert.equal((await files.resolve('/Home')).top, 'Home')
			assert.equal((await files.resolve('/Trash')).top, 'Trash')
			assert.equal((await ext.resolve('/External')).top, 'External')
			assert.equal((await ext.resolve('/External/Backup/a.txt')).real, join(drivesDir, 'Backup', 'a.txt'))
		} finally {
			await rm(join(home, '.ssh'), {recursive: true, force: true})
			await rm(join(home, 'Documents', '.cache'), {recursive: true, force: true})
			await rm(doc, {force: true})
			await rm(drivesDir, {recursive: true, force: true})
		}
	})

	test('a stored hidden favorite or recent is dropped, and the favorite can be removed', async () => {
		const data = join(root, 'data')
		const favFile = join(data, 'favorites.json')
		const openedFile = join(data, 'opened.json')
		const favBefore = await readFile(favFile, 'utf8').catch(() => null)
		const openedBefore = await readFile(openedFile, 'utf8').catch(() => null)
		const hidden = '/Home/Documents/.cache/note.txt'
		await mkdir(join(home, 'Documents', '.cache'), {recursive: true})
		await writeFile(join(home, 'Documents', '.cache', 'note.txt'), 'hidden')
		try {
			await writeFile(favFile, JSON.stringify([hidden, '/Home/Documents']))
			const listed = await call('files.favorites')
			assert.equal(listed.some((row) => row.path === hidden), false)
			assert.equal(listed.some((row) => row.path === '/Home/Documents'), true)
			assert.deepEqual(JSON.parse(await readFile(favFile, 'utf8')), ['/Home/Documents'])

			await writeFile(favFile, JSON.stringify([hidden, '/Home/Documents']))
			await call('files.removeFavorite', {path: hidden})
			assert.deepEqual(JSON.parse(await readFile(favFile, 'utf8')), ['/Home/Documents'])
			await assert.rejects(call('files.addFavorite', {path: hidden}), (error) => error.code === 'BAD_REQUEST' && error.message === '[invalid-path]')
			await assert.rejects(call('files.createDirectory', {path: '/Home/.ssh'}), (error) => error.code === 'BAD_REQUEST')

			await writeFile(openedFile, JSON.stringify([
				{path: hidden, directory: false},
				{path: '/Home/Documents', directory: true},
			]))
			const recent = await call('files.recents')
			assert.equal(recent.some((row) => row.path === hidden), false)
			assert.equal(recent.some((row) => row.path === '/Home/Documents'), true)
			const stored = JSON.parse(await readFile(openedFile, 'utf8'))
			assert.equal(stored.some((row) => row.path === hidden), false)
			assert.equal(stored.some((row) => row.path === '/Home/Documents'), true)
		} finally {
			if (favBefore == null) await rm(favFile, {force: true})
			else await writeFile(favFile, favBefore)
			if (openedBefore == null) await rm(openedFile, {force: true})
			else await writeFile(openedFile, openedBefore)
			await rm(join(home, 'Documents', '.cache'), {recursive: true, force: true})
		}
	})

	test('symlinks can’t lead out of Home: not to list, read, write or make folders', async () => {
		await assert.rejects(call('files.list', {path: '/Home/escape'}), (e) => e.code === 'FORBIDDEN')
		await assert.rejects(files.resolve('/Home/secret-link.txt'), (e) => e.code === 'FORBIDDEN')
		await assert.rejects(call('files.createDirectory', {path: '/Home/escape/new'}), (e) => e.code === 'FORBIDDEN')
		await assert.rejects(call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/escape'}), (e) => e.code === 'FORBIDDEN')
		assert.deepEqual(await readdir(outside), ['secret.txt'], 'nothing written outside Home')
	})

	test('names can’t contain a slash or be . or ..', async () => {
		for (const bad of ['a/b', '..', '.', '', 'x'.repeat(256)]) await assert.rejects(call('files.rename', {path: '/Home/Documents/notes.txt', newName: bad}), (e) => e.code === 'BAD_REQUEST', bad)
		await assert.rejects(call('files.createDirectory', {path: '/Home/..'}), (e) => e.code === 'BAD_REQUEST')
	})

	test("replace into the item's own folder leaves the item in place", async () => {
		const copied = await call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Documents', collision: 'replace'})
		assert.equal(copied, '/Home/Documents/notes.txt')
		assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
		const moved = await call('files.move', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Documents', collision: 'replace'})
		assert.equal(moved, '/Home/Documents/notes.txt')
		assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
		await mkdir(join(home, 'Other'))
		await writeFile(join(home, 'Other', 'notes.txt'), 'old')
		const replaced = await call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Other', collision: 'replace'})
		assert.equal(replaced, '/Home/Other/notes.txt')
		assert.equal(await readFile(join(home, 'Other', 'notes.txt'), 'utf8'), 'hello')
		assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
	})

	test("keep-both copy into the item's own folder creates a second file", async () => {
		const copied = await call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Documents', collision: 'keep-both'})
		assert.match(copied, /\(2\)/)
		const names = await readdir(join(home, 'Documents'))
		assert.ok(names.some((name) => name.includes('(2)')))
		assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
	})

	test("error into the item's own folder reports a conflict", async () => {
		await assert.rejects(
			call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Documents', collision: 'error'}),
			(e) => e.code === 'CONFLICT' && e.message === '[already-exists]',
		)
	})

	test('replace through a symlink to the parent leaves the source in place', async () => {
		const linkDir = join(home, 'DocumentsLink')
		await symlink(join(home, 'Documents'), linkDir)
		try {
			await call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/DocumentsLink', collision: 'replace'})
			assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
		} finally {
			await rm(linkDir, {force: true})
		}
	})

	test('replace overwrites a hard link with the same basename in another folder', async () => {
		const dir = join(home, 'Hard')
		await mkdir(dir)
		const src = join(home, 'Documents', 'notes.txt')
		const dest = join(dir, 'notes.txt')
		await link(src, dest)
		const before = await lstat(src)
		assert.equal((await lstat(dest)).ino, before.ino)
		const replaced = await call('files.copy', {path: '/Home/Documents/notes.txt', toDirectory: '/Home/Hard', collision: 'replace'})
		assert.equal(replaced, '/Home/Hard/notes.txt')
		assert.equal(await readFile(dest, 'utf8'), 'hello')
		assert.equal(await readFile(src, 'utf8'), 'hello')
		const afterSrc = await lstat(src)
		const afterDest = await lstat(dest)
		assert.notEqual(afterDest.ino, afterSrc.ino)
		assert.equal(afterSrc.nlink, before.nlink - 1)
	})

	test('an upload over an existing link replaces the link, never the file it points to', async () => {
		const server = http.createServer((req, res) => files.upload(req, res, new URL(req.url, 'http://x')))
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		try {
			await symlink(join(outside, 'secret.txt'), join(home, 'Documents', 'trap.txt'))
			const r = await fetch(`http://127.0.0.1:${server.address().port}/?path=${encodeURIComponent('/Home/Documents/trap.txt')}&collision=replace`, {method: 'POST', body: 'uploaded'})
			assert.equal(r.status, 200)
			assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'not yours')
			assert.equal(await readFile(join(home, 'Documents', 'trap.txt'), 'utf8'), 'uploaded')
			assert.ok(!(await lstat(join(home, 'Documents', 'trap.txt'))).isSymbolicLink())
		} finally {
			server.close()
		}
	})
})

describe('files: Trash', () => {
	test('trash and restore round-trip, the freedesktop way', async () => {
		const t = await call('files.trash', {path: '/Home/Documents/notes.txt'})
		assert.equal(t, '/Trash/notes.txt')
		const info = await readFile(join(home, '.local/share/Trash/info/notes.txt.trashinfo'), 'utf8')
		assert.match(info, new RegExp(`Path=${join(home, 'Documents', 'notes.txt')}`))
		assert.equal(await call('files.restore', {path: '/Trash/notes.txt'}), '/Home/Documents/notes.txt')
		assert.equal(await readFile(join(home, 'Documents', 'notes.txt'), 'utf8'), 'hello')
	})

	test('desktop trashinfo percent-encoding restores the original name inside its folder', async () => {
		const scratch = await realpath(await mkdtemp(join(os.tmpdir(), 'omarchy-trash-decode-')))
		const h = join(scratch, 'home')
		const outsideDir = join(scratch, 'outside')
		await mkdir(join(h, 'Documents'), {recursive: true})
		await mkdir(outsideDir, {recursive: true})
		await mkdir(join(scratch, 'data'))
		const f = createFiles({home: h, dataDir: join(scratch, 'data')})
		const run = (name, input) => f.procedures[name].run(input)
		// Freedesktop Path keeps "/" and percent-encodes the rest. decodeURI leaves & , + = # ; : @ encoded.
		const encodePath = (abs) => encodeURIComponent(abs).replace(/%2F/gi, '/')
		const name = 'Q&A, + = # ; : @.pdf'
		try {
			const trashFiles = join(h, '.local/share/Trash/files')
			const trashInfo = join(h, '.local/share/Trash/info')
			await mkdir(trashFiles, {recursive: true})
			await mkdir(trashInfo, {recursive: true})
			await writeFile(join(trashFiles, name), 'body')
			await writeFile(join(trashInfo, `${name}.trashinfo`), `[Trash Info]\nPath=${encodePath(join(h, 'Documents', name))}\nDeletionDate=2026-11-14T10:00:00\n`)
			assert.equal(await run('files.restore', {path: `/Trash/${name}`}), `/Home/Documents/${name}`)
			assert.equal(await readFile(join(h, 'Documents', name), 'utf8'), 'body')

			await writeFile(join(trashFiles, 'evil.txt'), 'nope')
			// %2e%2e is ".." after decodeURIComponent. Documents/../../outside must not be trusted.
			const climbed = `${encodePath(join(h, 'Documents'))}/%2e%2e/%2e%2e/outside/evil.txt`
			await writeFile(join(trashInfo, 'evil.txt.trashinfo'), `[Trash Info]\nPath=${climbed}\nDeletionDate=2026-11-14T10:00:00\n`)
			const restored = await run('files.restore', {path: '/Trash/evil.txt'})
			assert.equal(restored.startsWith('/Home/'), true)
			assert.equal(restored.includes('..'), false)
			assert.deepEqual(await readdir(outsideDir), [], 'decoded .. did not leave Home')
		} finally {
			await rm(scratch, {recursive: true, force: true})
		}
	})

	test('a .trashinfo pointing outside Home restores into Home instead', async () => {
		const trash = join(home, '.local/share/Trash')
		await mkdir(join(trash, 'files'), {recursive: true})
		await mkdir(join(trash, 'info'), {recursive: true})
		const cases = [
			['dots.txt', `${home}/../outside/dots.txt`], // starts with Home but climbs out
			['abs.txt', `${outside}/abs.txt`],
			['link.txt', `${home}/escape/link.txt`], // through a folder link
		]
		for (const [name, path] of cases) {
			await writeFile(join(trash, 'files', name), name)
			await writeFile(join(trash, 'info', `${name}.trashinfo`), `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=2026-11-14T10:00:00\n`)
			assert.equal(await call('files.restore', {path: `/Trash/${name}`}), `/Home/${name}`, name)
		}
		assert.deepEqual(await readdir(outside), ['secret.txt'], 'nothing restored outside Home')
	})

	test('a .trashinfo Path inside dataDir does not create a file there', async () => {
		const scratch = await realpath(await mkdtemp(join(os.tmpdir(), 'omarchy-trash-datadir-')))
		const h = join(scratch, 'home')
		const dataDir = join(h, '.local/share/omarchy-server')
		const assistant = join(dataDir, 'assistant')
		await mkdir(assistant, {recursive: true})
		await mkdir(join(h, 'Documents'), {recursive: true})
		await writeFile(join(dataDir, 'accounts.json'), '{"users":[]}', {mode: 0o600})
		await writeFile(join(assistant, 'keys.json'), '{"keys":[]}', {mode: 0o600})
		const f = createFiles({home: h, dataDir})
		const run = (name, input) => f.procedures[name].run(input)
		const trashFiles = join(h, '.local/share/Trash/files')
		const trashInfo = join(h, '.local/share/Trash/info')
		try {
			await mkdir(trashFiles, {recursive: true})
			await mkdir(trashInfo, {recursive: true})
			await writeFile(join(h, 'Documents', 'ok.txt'), 'ok')
			await run('files.trash', {path: '/Home/Documents/ok.txt'})
			assert.equal(await run('files.restore', {path: '/Trash/ok.txt'}), '/Home/Documents/ok.txt')
			assert.equal(await readFile(join(h, 'Documents', 'ok.txt'), 'utf8'), 'ok')

			const planted = join(dataDir, 'nested', 'pwned.txt')
			await writeFile(join(trashFiles, 'pwned.txt'), 'stolen')
			await writeFile(join(trashInfo, 'pwned.txt.trashinfo'), `[Trash Info]\nPath=${encodeURI(planted)}\nDeletionDate=2026-11-14T10:00:00\n`)
			assert.equal(await run('files.restore', {path: '/Trash/pwned.txt'}), '/Home/pwned.txt')
			assert.equal(await readFile(join(h, 'pwned.txt'), 'utf8'), 'stolen')
			await assert.rejects(() => stat(planted))
			await assert.rejects(() => stat(join(dataDir, 'nested')))

			await symlink(dataDir, join(h, 'Documents', 'store'))
			const via = join(h, 'Documents', 'store', 'via-link.txt')
			await writeFile(join(trashFiles, 'via-link.txt'), 'nope')
			await writeFile(join(trashInfo, 'via-link.txt.trashinfo'), `[Trash Info]\nPath=${encodeURI(via)}\nDeletionDate=2026-11-14T10:00:00\n`)
			assert.equal(await run('files.restore', {path: '/Trash/via-link.txt'}), '/Home/via-link.txt')
			assert.equal(await readFile(join(h, 'via-link.txt'), 'utf8'), 'nope')
			await assert.rejects(() => stat(join(dataDir, 'via-link.txt')))

			assert.equal(await readFile(join(dataDir, 'accounts.json'), 'utf8'), '{"users":[]}')
			assert.equal(await readFile(join(assistant, 'keys.json'), 'utf8'), '{"keys":[]}')
			assert.deepEqual((await readdir(dataDir)).sort(), ['accounts.json', 'assistant'])
		} finally {
			await rm(scratch, {recursive: true, force: true})
		}
	})

	test('only the Trash can be deleted from; Home itself can’t be trashed', async () => {
		await assert.rejects(call('files.delete', {path: '/Home/Documents/notes.txt'}), (e) => e.code === 'BAD_REQUEST')
		await assert.rejects(call('files.trash', {path: '/Home'}), (e) => e.code === 'BAD_REQUEST')
		await call('files.trash', {path: '/Home/Documents/notes.txt'})
		await call('files.delete', {path: '/Trash/notes.txt'})
		assert.deepEqual(await readdir(join(home, '.local/share/Trash/files')), [])
		assert.equal(await readlink(join(home, 'escape')), outside, 'links themselves left alone')
	})

	test('rename and move refuse the Home and Trash folders themselves', async () => {
		const scratch = await mkdtemp(join(os.tmpdir(), 'omarchy-roots-'))
		await mkdir(join(scratch, 'home'))
		const h = await realpath(join(scratch, 'home'))
		await mkdir(join(h, 'Documents'), {recursive: true})
		await mkdir(join(h, '.local/share/Trash/files'), {recursive: true})
		await mkdir(join(scratch, 'data'))
		await writeFile(join(h, 'Documents', 'notes.txt'), 'hello')
		const f = createFiles({home: h, dataDir: join(scratch, 'data')})
		const run = (name, input) => f.procedures[name].run(input)
		try {
			await assert.rejects(run('files.rename', {path: '/Home', newName: 'Renamed'}), (e) => e.code === 'BAD_REQUEST')
			await assert.rejects(run('files.move', {path: '/Home', toDirectory: '/Home/Documents'}), (e) => e.code === 'BAD_REQUEST')
			await assert.rejects(run('files.move', {path: '/Trash', toDirectory: '/Home/Documents'}), (e) => e.code === 'BAD_REQUEST')
			await assert.rejects(run('files.copy', {path: '/Trash', toDirectory: '/Home/Documents'}), (e) => e.code === 'BAD_REQUEST')
			const listed = await run('files.list', {path: '/Home/Documents'})
			assert.ok(listed.files.some((file) => file.name === 'notes.txt'))
			assert.equal(await readFile(join(h, 'Documents', 'notes.txt'), 'utf8'), 'hello')
		} finally {
			await rm(scratch, {recursive: true, force: true})
		}
	})

	test('a file inside a trashed folder does not use another item’s trashinfo', async () => {
		const scratch = await mkdtemp(join(os.tmpdir(), 'omarchy-trashinfo-'))
		await mkdir(join(scratch, 'home'))
		const h = await realpath(join(scratch, 'home'))
		const data = join(scratch, 'data')
		await mkdir(join(h, 'proj'), {recursive: true})
		await mkdir(join(h, 'other'), {recursive: true})
		await mkdir(data)
		await writeFile(join(h, 'proj', 'a.txt'), 'nested')
		await writeFile(join(h, 'other', 'a.txt'), 'top')
		const f = createFiles({home: h, dataDir: data})
		const run = (name, input) => f.procedures[name].run(input)
		const infoDir = join(h, '.local/share/Trash/info')
		try {
			await run('files.trash', {path: '/Home/proj'})
			await run('files.trash', {path: '/Home/other/a.txt'})
			const info = await readFile(join(infoDir, 'a.txt.trashinfo'), 'utf8')
			await run('files.delete', {path: '/Trash/proj/a.txt'})
			assert.equal(await readFile(join(infoDir, 'a.txt.trashinfo'), 'utf8'), info, 'deleting the nested file removed the other trashinfo')
			await writeFile(join(h, '.local/share/Trash/files/proj/b.txt'), 'second')
			const nested = await run('files.restore', {path: '/Trash/proj/b.txt'})
			assert.equal(nested, '/Home/b.txt')
			assert.equal(await readFile(join(h, 'b.txt'), 'utf8'), 'second')
			assert.equal(await readFile(join(infoDir, 'a.txt.trashinfo'), 'utf8'), info, 'restoring the nested file removed the other trashinfo')
			const top = await run('files.restore', {path: '/Trash/a.txt'})
			assert.equal(top, '/Home/other/a.txt')
			assert.equal(await readFile(join(h, 'other', 'a.txt'), 'utf8'), 'top')
		} finally {
			await rm(scratch, {recursive: true, force: true})
		}
	})
})

describe('files: list paging', () => {
	let paged
	before(async () => {
		paged = join(home, 'Paged')
		await mkdir(paged, {recursive: true})
		for (const n of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) await writeFile(join(paged, n), n)
	})

	test('limit returns a page after sort, with hasMore and the real total', async () => {
		const l = await call('files.list', {path: '/Home/Paged', limit: 3, sortBy: 'name'})
		assert.equal(l.files.length, 3)
		assert.equal(l.hasMore, true)
		assert.equal(l.totalFiles, 5)
		assert.deepEqual(l.files.map((f) => f.name), ['a.txt', 'b.txt', 'c.txt'])
		assert.ok(l.files.every((f) => f.path.startsWith('/Home/Paged/')))
		assert.ok(l.files.every((f) => !String(f.path).includes(outside) && !String(f.path).includes(root)))
	})

	test('omitted limit still returns everything', async () => {
		const l = await call('files.list', {path: '/Home/Paged', sortBy: 'name'})
		assert.equal(l.files.length, 5)
		assert.equal(l.hasMore, false)
		assert.equal(l.totalFiles, 5)
		assert.deepEqual(l.files.map((f) => f.name), ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'])
	})

	test('limit 0 or negative is ignored and lists all', async () => {
		for (const limit of [0, -1, -99]) {
			const l = await call('files.list', {path: '/Home/Paged', limit})
			assert.equal(l.files.length, 5, `limit ${limit}`)
			assert.equal(l.hasMore, false, `limit ${limit}`)
			assert.equal(l.totalFiles, 5, `limit ${limit}`)
		}
	})

	test('limit is applied after the requested sort', async () => {
		const {utimes} = await import('node:fs/promises')
		const t0 = new Date('2026-01-01T00:00:00Z')
		for (const [i, n] of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'].entries()) {
			await utimes(join(paged, n), t0, new Date(t0.getTime() + i * 60_000))
		}
		const newest = await call('files.list', {path: '/Home/Paged', sortBy: 'modified', sortOrder: 'descending', limit: 2})
		assert.deepEqual(newest.files.map((f) => f.name), ['e.txt', 'd.txt'])
		assert.equal(newest.hasMore, true)
		assert.equal(newest.totalFiles, 5)
		const first = await call('files.list', {path: '/Home/Paged', sortBy: 'name', sortOrder: 'descending', limit: 2})
		assert.deepEqual(first.files.map((f) => f.name), ['e.txt', 'd.txt'])
	})

	test('a broken symlink does not set hasMore when the whole folder fits the limit', async () => {
		const broken = join(paged, 'gone.txt')
		await symlink(join(paged, 'no-such-file'), broken)
		try {
			const all = await call('files.list', {path: '/Home/Paged', limit: 2000, sortBy: 'name'})
			assert.equal(all.hasMore, false)
			assert.equal(all.totalFiles, 6)
			assert.equal(all.files.length, 5)
			const page = await call('files.list', {path: '/Home/Paged', limit: 3, sortBy: 'name'})
			assert.equal(page.hasMore, true)
			assert.equal(page.totalFiles, 6)
		} finally {
			await rm(broken)
		}
	})

	test('a link to a folder sorts with the folders, as before', async () => {
		await mkdir(join(paged, 'zz-folder'), {recursive: true})
		await symlink(join(paged, 'zz-folder'), join(paged, 'zz-link'))
		try {
			const l = await call('files.list', {path: '/Home/Paged', sortBy: 'name'})
			assert.deepEqual(l.files.slice(0, 2).map((f) => f.name), ['zz-folder', 'zz-link'])
			assert.equal(l.files[1].type, 'directory')
		} finally {
			await rm(join(paged, 'zz-link'))
			await rm(join(paged, 'zz-folder'), {recursive: true})
		}
	})
})

describe('files: assistant store', () => {
	test('download and replace of assistant/keys.json are refused', async () => {
		const secretHome = join(root, 'secret-home')
		const dataDir = join(secretHome, '.local/share/omarchy-server/omarchyd')
		const assistant = join(dataDir, 'assistant')
		await mkdir(assistant, {recursive: true})
		const keys = join(assistant, 'keys.json')
		const accounts = join(dataDir, 'accounts.json')
		const secret = '{"keys":[{"apiKey":"super-secret"}]}'
		await writeFile(keys, secret, {mode: 0o600})
		await writeFile(accounts, '{"users":[]}', {mode: 0o600})
		await mkdir(join(secretHome, 'Documents'), {recursive: true})
		await symlink(keys, join(secretHome, 'Documents', 'alias.json'))
		const f = createFiles({home: secretHome, dataDir})
		const virtual = '/Home/.local/share/omarchy-server/omarchyd/assistant/keys.json'
		await assert.rejects(f.resolve(virtual), (e) => e.code === 'BAD_REQUEST' && e.message === '[invalid-path]')
		await assert.rejects(f.resolve('/Home/.local/share/omarchy-server/omarchyd/accounts.json'), (e) => e.code === 'BAD_REQUEST' && e.message === '[invalid-path]')
		await assert.rejects(f.resolve('/Home/Documents/alias.json'), (e) => e.code === 'FORBIDDEN')
		const server = http.createServer((req, res) => {
			const url = new URL(req.url, 'http://x')
			if (req.method === 'POST') return f.upload(req, res, url)
			return f.serveFile(req, res, url, 'download')
		})
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		try {
			const port = server.address().port
			const down = await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent(virtual)}`)
			assert.notEqual(down.status, 200)
			assert.equal((await down.text()).includes('super-secret'), false)
			const up = await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent(virtual)}&collision=replace`, {method: 'POST', body: 'pwned'})
			assert.notEqual(up.status, 200)
			assert.equal(await readFile(keys, 'utf8'), secret)
			assert.equal((await readFile(accounts, 'utf8')).includes('pwned'), false)
			assert.deepEqual(await readdir(assistant), ['keys.json'])
		} finally {
			await new Promise((r) => server.close(r))
		}
	})

	test('a visible name that points at a hidden file is not served', async () => {
		const secretHome = join(root, 'link-home')
		const dataDir = join(secretHome, '.local/share/omarchy-server/omarchyd')
		await mkdir(join(secretHome, '.ssh'), {recursive: true})
		await mkdir(join(secretHome, 'Documents', 'proj', '.git'), {recursive: true})
		await mkdir(join(secretHome, '.local/share/Trash/files'), {recursive: true})
		await mkdir(dataDir, {recursive: true})
		const key = 'PRIVATE-KEY-BYTES'
		await writeFile(join(secretHome, '.ssh', 'id_ed25519'), key, {mode: 0o600})
		await writeFile(join(secretHome, 'Documents', 'visible.txt'), 'hello-visible')
		await writeFile(join(secretHome, 'Documents', 'proj', '.git', 'config'), 'gitcfg')
		await writeFile(join(secretHome, '.local/share/Trash/files', 'note.txt'), 'trashed')
		await symlink(join(secretHome, '.ssh', 'id_ed25519'), join(secretHome, 'Documents', 'notes.txt'))
		await symlink(join(secretHome, 'Documents', 'visible.txt'), join(secretHome, 'Documents', 'alias.txt'))
		await symlink(join(secretHome, '.ssh', 'id_ed25519'), join(secretHome, 'Documents', 'proj', 'readme'))
		const f = createFiles({home: secretHome, dataDir})
		await assert.rejects(f.resolve('/Home/Documents/notes.txt'), (e) => e.code === 'FORBIDDEN' && e.message === '[outside-home]')
		const visible = await f.resolve('/Home/Documents/alias.txt')
		assert.match(visible.real, /alias\.txt$/)
		const git = await f.resolve('/Home/Documents/proj/.git/config', {allowHidden: true})
		assert.match(git.real, /\.git\/config$/)
		await assert.rejects(f.resolve('/Home/Documents/proj/readme', {allowHidden: true}), (e) => e.code === 'FORBIDDEN' && e.message === '[outside-home]')
		const trashed = await f.resolve('/Trash/note.txt')
		assert.match(trashed.real, /note\.txt$/)
		const server = http.createServer((req, res) => f.serveFile(req, res, new URL(req.url, 'http://x'), 'download'))
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		try {
			const port = server.address().port
			const hidden = await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent('/Home/Documents/notes.txt')}`)
			assert.notEqual(hidden.status, 200)
			assert.equal((await hidden.text()).includes(key), false)
			const ok = await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent('/Home/Documents/alias.txt')}`)
			assert.equal(ok.status, 200)
			assert.equal(await ok.text(), 'hello-visible')
			const trash = await fetch(`http://127.0.0.1:${port}/?path=${encodeURIComponent('/Trash/note.txt')}`)
			assert.equal(trash.status, 200)
			assert.equal(await trash.text(), 'trashed')
		} finally {
			await new Promise((r) => server.close(r))
		}
	})
})

describe('files: favorites', () => {
	async function captureErrors(fn) {
		const lines = []
		const orig = console.error
		console.error = (...args) => lines.push(args.map(String).join(' '))
		try {
			return await fn(lines)
		} finally {
			console.error = orig
		}
	}

	function assertSafeFavoritesError(err, dataDir, file) {
		assert.ok(err instanceof RpcError, `expected RpcError, got ${err?.constructor?.name}`)
		assert.equal(err.code, 'PRECONDITION_FAILED')
		assert.match(err.message, /favorites\.json/)
		assert.equal(err.message.includes(dataDir), false)
		assert.equal(err.message.includes(file), false)
		assert.equal(err.message.includes('secret-folder'), false)
	}

	test('missing favorites.json starts empty and round-trips addFavorite/removeFavorite', async () => {
		const dataDir = await mkdtemp(join(root, 'fav-ok-'))
		const f = createFiles({home, dataDir})
		await captureErrors(async (lines) => {
			assert.deepEqual(await f.procedures['files.favorites'].run(), [])
			assert.deepEqual(lines, [])
			await f.procedures['files.addFavorite'].run({path: '/Home/Documents'})
			assert.deepEqual((await f.procedures['files.favorites'].run()).map((e) => e.path), ['/Home/Documents'])
			await f.procedures['files.removeFavorite'].run({path: '/Home/Documents'})
			assert.deepEqual(await f.procedures['files.favorites'].run(), [])
			assert.deepEqual(lines, [])
		})
	})

	test('damaged or wrong-shaped favorites.json logs basename once and refuses overwrites', async () => {
		const cases = [
			['empty', ''],
			['truncated', '["/Home/secret-folder"'],
			['bom', '\uFEFF[]'],
			['null', 'null'],
			['object', '{}'],
			['string', '"hello"'],
			['number', '42'],
			['null item', '[null]'],
			['number item', '[123]'],
		]
		for (const [name, contents] of cases) {
			const dataDir = await mkdtemp(join(root, 'fav-bad-'))
			const file = join(dataDir, 'favorites.json')
			await writeFile(file, contents)
			const before = await readFile(file)
			const f = createFiles({home, dataDir})
			await captureErrors(async (lines) => {
				assert.deepEqual(await f.procedures['files.favorites'].run(), [], name)
				assert.deepEqual(await f.procedures['files.favorites'].run(), [], name)
				const notes = lines.filter((l) => l.includes('favorites.json'))
				assert.equal(notes.length, 1, `${name}: logged once (${JSON.stringify(lines)})`)
				assert.equal(notes[0].includes(dataDir), false, `${name}: no dataDir`)
				assert.equal(notes[0].includes(file), false, `${name}: no file path`)
				if (contents.length > 0) assert.equal(notes[0].includes(contents), false, `${name}: no contents`)
				assert.equal(notes[0].includes('secret-folder'), false, `${name}: no secret`)

				for (const attempt of [
					() => f.procedures['files.addFavorite'].run({path: '/Home/Documents'}),
					() => f.procedures['files.removeFavorite'].run({path: '/Home/Documents'}),
				]) {
					await assert.rejects(attempt, (err) => {
						assertSafeFavoritesError(err, dataDir, file)
						return true
					}, name)
				}
				assert.deepEqual(await readFile(file), before, `${name}: untouched after refused writes`)
			})
		}
	})

	test('EISDIR or EACCES on favorites.json logs basename once and refuses overwrites', async (t) => {
		const dirData = await mkdtemp(join(root, 'fav-dir-'))
		const dirFile = join(dirData, 'favorites.json')
		await mkdir(dirFile)
		const fDir = createFiles({home, dataDir: dirData})
		await captureErrors(async (lines) => {
			assert.deepEqual(await fDir.procedures['files.favorites'].run(), [])
			assert.deepEqual(await fDir.procedures['files.favorites'].run(), [])
			assert.equal(lines.length, 1)
			assert.match(lines[0], /favorites\.json/)
			assert.equal(lines[0].includes(dirData), false)
			await assert.rejects(
				() => fDir.procedures['files.addFavorite'].run({path: '/Home/Documents'}),
				(err) => {
					assertSafeFavoritesError(err, dirData, dirFile)
					return true
				},
			)
			assert.equal((await stat(dirFile)).isDirectory(), true)
		})

		if (process.getuid?.() === 0) return t.skip('root ignores file mode')
		const accData = await mkdtemp(join(root, 'fav-acc-'))
		const accFile = join(accData, 'favorites.json')
		await writeFile(accFile, '["/Home/Documents"]', {mode: 0o600})
		await chmod(accFile, 0o000)
		const fAcc = createFiles({home, dataDir: accData})
		try {
			await captureErrors(async (lines) => {
				assert.deepEqual(await fAcc.procedures['files.favorites'].run(), [])
				assert.equal(lines.length, 1)
				assert.match(lines[0], /favorites\.json/)
				assert.equal(lines[0].includes(accData), false)
				await assert.rejects(
					() => fAcc.procedures['files.addFavorite'].run({path: '/Home/Documents'}),
					(err) => {
						assertSafeFavoritesError(err, accData, accFile)
						return true
					},
				)
			})
		} finally {
			await chmod(accFile, 0o600)
		}
		assert.equal(await readFile(accFile, 'utf8'), '["/Home/Documents"]')
	})

	test('a computer file can be favorited without reading it from this server', async () => {
		const dataDir = await mkdtemp(join(root, 'fav-remote-'))
		const f = createFiles({home, dataDir})
		const path = '::computer/kitchen/Documents/notes.txt'
		await f.procedures['files.addFavorite'].run({path})
		const listed = await f.procedures['files.favorites'].run()
		assert.equal(listed.length, 1)
		assert.equal(listed[0].path, path)
		assert.equal(listed[0].name, 'notes.txt')
		assert.equal(listed[0].operations.includes('favorite'), true)
		await f.procedures['files.removeFavorite'].run({path})
		assert.deepEqual(await f.procedures['files.favorites'].run(), [])
		await assert.rejects(() => f.procedures['files.addFavorite'].run({path: '::computer/../secret'}), (err) => err instanceof RpcError)
		await assert.rejects(() => f.procedures['files.addFavorite'].run({path: '::computer/kitchen/../secret'}), (err) => err instanceof RpcError)
	})

	test('favorites recover automatically after a damaged favorites.json is removed or repaired', async () => {
		const dataDir = await mkdtemp(join(root, 'fav-rec-'))
		const file = join(dataDir, 'favorites.json')
		await writeFile(file, '{broken')
		const f = createFiles({home, dataDir})
		await captureErrors(async (lines) => {
			assert.deepEqual(await f.procedures['files.favorites'].run(), [])
			assert.equal(lines.length, 1)
			await rm(file)
			await f.procedures['files.addFavorite'].run({path: '/Home/Documents'})
			assert.deepEqual((await f.procedures['files.favorites'].run()).map((e) => e.path), ['/Home/Documents'])
			await writeFile(file, 'bad-again')
			assert.deepEqual(await f.procedures['files.favorites'].run(), [])
			assert.equal(lines.length, 2)
			await writeFile(file, '["/Home/Documents"]')
			assert.deepEqual((await f.procedures['files.favorites'].run()).map((e) => e.path), ['/Home/Documents'])
		})
	})
})
