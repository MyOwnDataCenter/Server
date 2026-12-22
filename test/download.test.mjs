import assert from 'node:assert/strict'
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {checkLink, fileNameFor, listDownloads, startDownload} from '../omarchyd/download.mjs'

async function waitDownload(jobs, name) {
	for (let i = 0; i < 100; i++) {
		const job = jobs.get(name)
		if (!job) return null
		if (job.error) return job
		await new Promise((r) => setTimeout(r, 20))
	}
	throw new Error(`timed out waiting for ${name}`)
}

function lanIpv4() {
	for (const entries of Object.values(os.networkInterfaces())) {
		for (const entry of entries ?? []) {
			if (entry.family !== 'IPv4' || entry.internal) continue
			const [a, b] = entry.address.split('.').map(Number)
			if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return entry.address
		}
	}
	return null
}

test('a link must be http(s) and must not point at this server itself', async () => {
	await assert.rejects(checkLink('ftp://example.com/a.iso'), /https/)
	await assert.rejects(checkLink('not a link'), /full link/)
	await assert.rejects(checkLink('http://127.0.0.1:2021/rpc'), /this server itself/)
	await assert.rejects(checkLink('http://localhost:7780/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[::1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://169.254.169.254/latest'), /this server itself/)
	await assert.rejects(checkLink('https://user:pw@example.com/a.iso'), /user name or password/)
	assert.equal((await checkLink('http://192.168.1.20/isos/debian.iso')).hostname, '192.168.1.20', 'a NAS on your network is fine')
	assert.equal((await checkLink('http://10.1.2.3/a.iso')).hostname, '10.1.2.3')
	assert.equal((await checkLink('http://172.31.255.255/a.iso')).hostname, '172.31.255.255')
	assert.equal((await checkLink('http://[2001:db8::1]/a.iso')).hostname, '[2001:db8::1]')
	await assert.rejects(checkLink('http://[::ffff:127.0.0.1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[::ffff:7f00:1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[::ffff:169.254.169.254]/latest'), /this server itself/)
	await assert.rejects(checkLink('http://[::ffff:0.0.0.0]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[fc00::1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[fd12:3456:789a::1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[fe80::1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[febf::1]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://[::]/a.iso'), /this server itself/)
	await assert.rejects(checkLink('http://2130706433/a.iso'), /this server itself/)
	assert.equal((await checkLink('http://[::ffff:192.168.1.20]/a.iso')).hostname, '[::ffff:c0a8:114]', 'mapped LAN is still your NAS')
})

test('a name is rejected when any address it resolves to is blocked', async () => {
	const lookupImpl = async () => [{address: '8.8.8.8', family: 4}, {address: '127.0.0.1', family: 4}]
	await assert.rejects(checkLink('http://example.com/a.iso', {lookupImpl}), /this server itself/)
	await assert.rejects(checkLink('http://example.com/a.iso', {lookupImpl: async () => [{address: 'fd00::1', family: 6}]}), /this server itself/)
	await assert.rejects(checkLink('http://example.com/a.iso', {lookupImpl: async () => [{address: '::ffff:7f00:1', family: 6}]}), /this server itself/)
	await assert.rejects(checkLink('http://example.com/a.iso', {lookupImpl: async () => []}), /find/)
	await assert.rejects(checkLink('http://example.com/a.iso', {lookupImpl: async () => { throw new Error('nxdomain') }}), /find/)
	assert.equal((await checkLink('http://nas.home/a.iso', {lookupImpl: async () => [{address: '192.168.1.20', family: 4}]})).hostname, 'nas.home')
	assert.equal((await checkLink('http://nas.home/a.iso', {lookupImpl: async () => [{address: '::ffff:c0a8:114', family: 6}]})).hostname, 'nas.home')
	let called = false
	await checkLink('http://10.2.2.2/a.iso', {lookupImpl: async () => { called = true; return [{address: '127.0.0.1', family: 4}] }})
	assert.equal(called, false, 'an address written as digits is not looked up again')
})

test('the file name comes from the link and must have the right ending', () => {
	assert.equal(fileNameFor(new URL('https://x.org/a/debian-13.1.0-amd64-netinst.iso'), /\.iso$/i), 'debian-13.1.0-amd64-netinst.iso')
	assert.equal(fileNameFor(new URL('https://x.org/a/download?id=3'), /\.iso$/i), null)
	assert.equal(fileNameFor(new URL('https://x.org/..%2F..%2Fetc%2Fpasswd.iso'), /\.iso$/i).includes('/'), false)
})

test('a download is written as .part and renamed when complete; progress is listed meanwhile', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'dl-'))
	try {
		const jobs = new Map()
		let release
		const body = new ReadableStream({
			start(ctl) {
				ctl.enqueue(new Uint8Array(1024))
				release = () => (ctl.enqueue(new Uint8Array(1024)), ctl.close())
			},
		})
		const fetchImpl = async () => new Response(body, {headers: {'content-length': '2048'}})
		await startDownload({url: new URL('http://192.168.1.20/x.iso'), dir, name: 'x.iso', jobs, fetchImpl})
		await new Promise((r) => setTimeout(r, 30))
		assert.deepEqual(await readdir(dir), ['x.iso.part'])
		assert.equal(listDownloads(jobs)[0].total, 2048)
		release()
		await new Promise((r) => setTimeout(r, 50))
		assert.deepEqual(await readdir(dir), ['x.iso'])
		assert.equal((await readFile(join(dir, 'x.iso'))).length, 2048)
		assert.deepEqual(listDownloads(jobs), [])
		await assert.rejects(startDownload({url: new URL('http://192.168.1.20/x.iso'), dir, name: 'x.iso', jobs, fetchImpl}), /already in that folder/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('a redirect is checked before it is requested, and a blocked hop is never fetched', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'dl-'))
	try {
		const jobs = new Map()
		const requested = []
		const fetchImpl = async (href, opts) => {
			requested.push({href, redirect: opts?.redirect, credentials: opts?.credentials, cookie: opts?.headers?.cookie})
			if (href === 'http://192.168.1.20/start.iso') return new Response(null, {status: 302, headers: {location: 'http://127.0.0.1/secret.iso'}})
			return new Response(new Uint8Array([1]), {headers: {'content-length': '1'}})
		}
		await startDownload({url: new URL('http://192.168.1.20/start.iso'), dir, name: 'start.iso', jobs, fetchImpl})
		const job = await waitDownload(jobs, 'start.iso')
		assert.match(job.error, /this server itself/)
		assert.deepEqual(requested.map((r) => r.href), ['http://192.168.1.20/start.iso'])
		assert.equal(requested[0].redirect, 'manual')
		assert.equal(requested[0].credentials, 'omit')
		assert.equal(requested[0].cookie, undefined)
		assert.deepEqual(await readdir(dir), [])

		const chain = []
		const jobs2 = new Map()
		const fetchChain = async (href, opts) => {
			chain.push({href, redirect: opts?.redirect, credentials: opts?.credentials})
			if (href === 'http://192.168.1.20/a.iso') return new Response(null, {status: 302, headers: {location: '/b.iso'}})
			if (href === 'http://192.168.1.20/b.iso') return new Response(null, {status: 302, headers: {location: 'http://10.0.0.5/c.iso'}})
			return new Response(new Uint8Array([9, 9, 9]), {headers: {'content-length': '3'}})
		}
		await startDownload({url: new URL('http://192.168.1.20/a.iso'), dir, name: 'a.iso', jobs: jobs2, fetchImpl: fetchChain})
		assert.equal(await waitDownload(jobs2, 'a.iso'), null)
		assert.deepEqual(chain.map((r) => r.href), ['http://192.168.1.20/a.iso', 'http://192.168.1.20/b.iso', 'http://10.0.0.5/c.iso'])
		assert.ok(chain.every((r) => r.redirect === 'manual' && r.credentials === 'omit'))
		assert.equal((await readFile(join(dir, 'a.iso'))).length, 3)

		const hops = []
		const jobs3 = new Map()
		const fetchHops = async (href) => {
			hops.push(href)
			const n = hops.length
			return new Response(null, {status: 302, headers: {location: `http://192.168.1.20/${n}.iso`}})
		}
		await startDownload({url: new URL('http://192.168.1.20/0.iso'), dir, name: 'many.iso', jobs: jobs3, fetchImpl: fetchHops})
		const many = await waitDownload(jobs3, 'many.iso')
		assert.match(many.error, /too many times/)
		assert.equal(hops.length, 6, 'the original request plus five redirects; the next hop is not requested')

		const events = []
		const jobs4 = new Map()
		const lookupImpl = async (host) => {
			events.push(`lookup ${host}`)
			if (host === 'bad.example') return [{address: '127.0.0.1', family: 4}]
			return [{address: '192.168.1.50', family: 4}]
		}
		const fetchNamed = async (href) => {
			events.push(`fetch ${href}`)
			if (href.startsWith('http://ok.example/')) return new Response(null, {status: 302, headers: {location: 'http://bad.example/x.iso'}})
			return new Response(new Uint8Array([1]), {headers: {'content-length': '1'}})
		}
		await startDownload({url: new URL('http://ok.example/a.iso'), dir, name: 'named.iso', jobs: jobs4, fetchImpl: fetchNamed, lookupImpl})
		const named = await waitDownload(jobs4, 'named.iso')
		assert.match(named.error, /this server itself/)
		assert.deepEqual(events, ['lookup ok.example', 'fetch http://ok.example/a.iso', 'lookup bad.example'])

		const creds = []
		const jobs5 = new Map()
		const fetchCreds = async (href) => {
			creds.push(href)
			return new Response(null, {status: 302, headers: {location: 'http://user:pw@192.168.1.20/a.iso'}})
		}
		await startDownload({url: new URL('http://192.168.1.20/cred.iso'), dir, name: 'cred.iso', jobs: jobs5, fetchImpl: fetchCreds})
		assert.match((await waitDownload(jobs5, 'cred.iso')).error, /user name or password/)
		assert.deepEqual(creds, ['http://192.168.1.20/cred.iso'])

		const files = []
		const jobs6 = new Map()
		const fetchFile = async (href) => {
			files.push(href)
			return new Response(null, {status: 302, headers: {location: 'file:///etc/passwd'}})
		}
		await startDownload({url: new URL('http://192.168.1.20/file.iso'), dir, name: 'file.iso', jobs: jobs6, fetchImpl: fetchFile})
		assert.match((await waitDownload(jobs6, 'file.iso')).error, /https/)
		assert.deepEqual(files, ['http://192.168.1.20/file.iso'])
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('the real download connects to the addresses it just allowed, not a second lookup', async (t) => {
	const lan = lanIpv4()
	if (!lan) return t.skip('no LAN address to bind')
	const events = []
	const server = http.createServer((req, res) => {
		events.push(`request ${req.url}`)
		assert.equal(req.headers.cookie, undefined)
		if (req.url === '/start.iso') {
			res.writeHead(302, {location: `http://hop.invalid:${server.address().port}/file.iso`})
			res.end()
			return
		}
		res.writeHead(200, {'content-length': '4'})
		res.end('isos')
	})
	try {
		await new Promise((resolve, reject) => {
			const onError = (error) => reject(error)
			server.once('error', onError)
			server.listen(0, lan, () => {
				server.off('error', onError)
				resolve()
			})
		})
	} catch {
		server.close()
		return t.skip('could not bind a LAN address')
	}
	const port = server.address().port
	const dir = await mkdtemp(join(os.tmpdir(), 'dl-'))
	try {
		const lookupImpl = async (host) => {
			events.push(`lookup ${host}`)
			return [{address: lan, family: 4}]
		}
		const jobs = new Map()
		await startDownload({url: new URL(`http://pin.invalid:${port}/start.iso`), dir, name: 'pin.iso', jobs, lookupImpl})
		assert.equal(await waitDownload(jobs, 'pin.iso'), null)
		assert.equal((await readFile(join(dir, 'pin.iso'))).toString(), 'isos')
		assert.deepEqual(events, ['lookup pin.invalid', 'request /start.iso', 'lookup hop.invalid', 'request /file.iso'])
	} finally {
		await new Promise((resolve) => server.close(resolve))
		await rm(dir, {recursive: true, force: true})
	}
})

test('a status the download client cannot turn into a response fails the job', async (t) => {
	const lan = lanIpv4()
	if (!lan) return t.skip('no LAN address to bind')
	const server = http.createServer((_req, res) => {
		res.writeHead(600, {'content-length': '4'})
		res.end('nope')
	})
	try {
		await new Promise((resolve, reject) => {
			const onError = (error) => reject(error)
			server.once('error', onError)
			server.listen(0, lan, () => {
				server.off('error', onError)
				resolve()
			})
		})
	} catch {
		server.close()
		return t.skip('could not bind a LAN address')
	}
	const port = server.address().port
	const dir = await mkdtemp(join(os.tmpdir(), 'dl-bad-'))
	try {
		const jobs = new Map()
		await startDownload({
			url: new URL(`http://pin.invalid:${port}/bad.iso`),
			dir,
			name: 'bad.iso',
			jobs,
			lookupImpl: async () => [{address: lan, family: 4}],
		})
		const job = await waitDownload(jobs, 'bad.iso')
		assert.match(job.error, /answered 600/)
		assert.equal((await readdir(dir)).includes('bad.iso'), false)
	} finally {
		await new Promise((resolve) => server.close(resolve))
		await rm(dir, {recursive: true, force: true})
	}
})
