// netboot.xyz's live images, kept on this server after their first download (omarchyd/netboot-keep.mjs),
// and the menu pointing live images at this server.
import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdtemp, readFile, readdir, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {createKept, keptPath, passOn} from '../omarchyd/netboot-keep.mjs'
import {bootScript} from '../omarchyd/netboot.mjs'

const withDir = async (fn) => {
	const d = await mkdtemp(join(tmpdir(), 'nb-keep-'))
	try {
		return await fn(d)
	} finally {
		await rm(d, {recursive: true, force: true})
	}
}

test('only GitHub release files of netbootxyz are kept, and other paths are handed on', () => {
	assert.deepEqual(keptPath('/nbx/omarchy-squash/releases/download/3.2.0-abc/airootfs.sfs'), {
		project: 'omarchy-squash',
		tag: '3.2.0-abc',
		file: 'airootfs.sfs',
		upstream: 'https://github.com/netbootxyz/omarchy-squash/releases/download/3.2.0-abc/airootfs.sfs',
	})
	for (const bad of ['/nbx/../releases/download/a/b', '/nbx/x/releases/download/../b', '/nbx/x/releases/download/a/..', '/nbx/x/releases/download/a/b?c', '/nbx/x/releases/download/a/.hidden', '/loader/vmlinuz', '/nbx/x/releases/download/a/b/c'])
		assert.equal(keptPath(bad), null, bad)
	assert.equal(passOn('/nbx/asset-mirror/raw/main/x.ipxe'), 'https://github.com/netbootxyz/asset-mirror/raw/main/x.ipxe')
	for (const bad of ['/nbx/../evil', '/nbx/a/../../b', '/nbx/a//b', '/nbx/a/b?x=1', '/nbx/http:/evil.com', '/nbx/']) assert.equal(passOn(bad), null, bad)
})

test('the menu points live images at this server, only at a plain address', () => {
	const menu = bootScript({liveEndpoint: 'http://192.168.25.80:8069/nbx'})
	const lines = menu.split('\n')
	const cfg = lines.findIndex((l) => l.includes('${modc_nbx}/boot.cfg'))
	assert.equal(lines[cfg + 1], 'set live_endpoint http://192.168.25.80:8069/nbx', 'after netboot.xyz’s settings, which set it to GitHub')
	assert.doesNotMatch(bootScript({}), /live_endpoint/)
	for (const bad of ['http://evil.com/nbx', 'http://192.168.25.80:8069/nbx; shell', 'https://192.168.25.80:8069/nbx']) assert.doesNotMatch(bootScript({liveEndpoint: bad}), /live_endpoint/)
	assert.match(bootScript({pick: 'live-omarchy', liveEndpoint: 'http://10.0.0.2:8069/nbx'}), /set live_endpoint http:\/\/10\.0\.0\.2:8069\/nbx\nset modc_pick live-omarchy/)
})

test('a live image downloads once: sent on as it arrives, kept, then sent from this server', async () => {
	await withDir(async (root) => {
		const big = Buffer.alloc(3 * 1024 * 1024 + 17)
		for (let i = 0; i < big.length; i++) big[i] = i % 251
		const asked = []
		let cut = false
		const fetchImpl = async (url) => {
			asked.push(url)
			if (url.endsWith('/gone.sfs')) return new Response('no', {status: 404})
			let sent = 0
			const stream = new ReadableStream({
				pull(c) {
					if (sent >= big.length) return c.close()
					if (cut && sent > big.length / 2) return c.error(new Error('connection reset'))
					const n = Math.min(65536, big.length - sent)
					c.enqueue(big.subarray(sent, sent + n))
					sent += n
				},
			})
			return new Response(stream, {headers: {'content-length': String(big.length)}})
		}
		const kept = createKept({dir: join(root, 'netboot', 'kept'), fetchImpl, spareBytes: 0})
		const server = http.createServer(async (req, res) => {
			if (!(await kept.handle(req, res))) res.writeHead(418).end()
		})
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		const base = `http://127.0.0.1:${server.address().port}`
		const get = async (path, opts) => {
			const r = await fetch(base + path, {redirect: 'manual', ...opts})
			return {status: r.status, location: r.headers.get('location'), body: Buffer.from(await r.arrayBuffer())}
		}
		try {
			const path = '/nbx/omarchy-squash/releases/download/3.2/airootfs.sfs'
			const first = await get(path)
			assert.equal(first.status, 200)
			assert.ok(first.body.equals(big), 'sent on whole as it arrived')
			await kept.settled()
			const file = join(root, 'netboot', 'kept', 'omarchy-squash', '3.2', 'airootfs.sfs')
			assert.equal((await stat(file)).size, big.length)
			const second = await get(path)
			assert.ok(second.body.equals(big))
			assert.equal(asked.length, 1, 'the second start came from this server')
			assert.deepEqual(await kept.status(), {files: 1, bytes: big.length, downloading: 0})
			// A broken download isn't kept.
			cut = true
			await get('/nbx/omarchy-squash/releases/download/3.2/other.sfs').catch(() => null)
			await kept.settled()
			assert.deepEqual(await readdir(join(root, 'netboot', 'kept', 'omarchy-squash', '3.2')), ['airootfs.sfs'], 'no half file, no .part')
			cut = false
			// Upstream missing: 404 on; a path of another shape goes to GitHub; nothing else.
			assert.equal((await get('/nbx/omarchy-squash/releases/download/3.2/gone.sfs')).status, 404)
			const other = await get('/nbx/asset-mirror/raw/main/menu.ipxe')
			assert.deepEqual([other.status, other.location], [302, 'https://github.com/netbootxyz/asset-mirror/raw/main/menu.ipxe'])
			const raw = (path) =>
				new Promise((resolve, reject) => {
					http.get({host: '127.0.0.1', port: server.address().port, path}, (r) => (r.resume(), resolve(r.statusCode))).on('error', reject)
				})
			assert.equal(await raw('/nbx/../../etc/passwd'), 404)
			assert.equal(await raw('/nbx/x/releases/download/..%2F../passwd'), 404)
			assert.equal((await get(path, {method: 'POST'})).status, 405)
			assert.equal((await get('/loader/vmlinuz')).status, 418, 'not ours')
			assert.ok(asked.every((u) => u.startsWith('https://github.com/netbootxyz/')), 'only GitHub’s netbootxyz is asked')
			// A computer that stops listening doesn't stop the copy kept here.
			const ac = new AbortController()
			const r = await fetch(base + '/nbx/omarchy-squash/releases/download/3.2/third.sfs', {signal: ac.signal})
			const reader = r.body.getReader()
			await reader.read()
			ac.abort()
			await kept.settled()
			assert.equal((await stat(join(root, 'netboot', 'kept', 'omarchy-squash', '3.2', 'third.sfs'))).size, big.length)
			// Clear.
			assert.deepEqual(await kept.clear(), {files: 0, bytes: 0, downloading: 0})
		} finally {
			server.closeAllConnections()
			await new Promise((r) => server.close(r))
		}
	})
})

test('what’s kept stays under its limit, least used first', async () => {
	await withDir(async (root) => {
		const body = (n) => Buffer.alloc(n, 1)
		const fetchImpl = async (url) => {
			const n = Number(url.split('/').pop().split('.')[0])
			return new Response(body(n), {headers: {'content-length': String(n)}})
		}
		let t = 1_800_000_000_000
		const kept = createKept({dir: join(root, 'netboot', 'kept'), fetchImpl, maxBytes: 2500, spareBytes: 0, now: () => (t += 1000)})
		const server = http.createServer(async (req, res) => void (await kept.handle(req, res)))
		await new Promise((r) => server.listen(0, '127.0.0.1', r))
		const get = (f) => fetch(`http://127.0.0.1:${server.address().port}/nbx/p/releases/download/t/${f}`).then((r) => r.arrayBuffer())
		try {
			await get('1000.a')
			await kept.settled()
			await get('1001.b')
			await kept.settled()
			await new Promise((r) => setTimeout(r, 20))
			await get('1000.a') // used again: newer than b
			await get('1002.c')
			await kept.settled()
			const left = (await readdir(join(root, 'netboot', 'kept', 'p', 't'))).sort()
			assert.deepEqual(left, ['1000.a', '1002.c'])
			await get('3000.big') // bigger than the limit: sent on, not kept
			await kept.settled()
			assert.deepEqual((await readdir(join(root, 'netboot', 'kept', 'p', 't'))).sort(), ['1000.a', '1002.c'])
		} finally {
			server.closeAllConnections()
			await new Promise((r) => server.close(r))
		}
	})
})

test('the network boot page shows what’s kept and saves a computer as a machine', async () => {
	const page = await readFile(new URL('../web/src/screens/NetBoot.tsx', import.meta.url), 'utf8')
	assert.match(page, /title="Kept on this server"/)
	assert.match(page, /runImages\('netboot\.clearKept'/)
	assert.match(page, /runImages\('netboot\.saveDisk', \{mac: saveAs\.d\.mac, imageId: saveAs\.d\.imageId, name: saveName\.trim\(\)\}\)/)
	assert.match(page, /Shut \$\{saveAs\.label\} down first/)
})
