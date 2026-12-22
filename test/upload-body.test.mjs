import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import {test} from 'node:test'

import {UPLOAD_BODY_MS, allowUploadBody} from '../omarchyd/upload-body.mjs'

function start() {
	return new Promise((resolve) => {
		const server = http.createServer({connectionsCheckingInterval: 40, requestTimeout: 200, headersTimeout: 100}, (req, res) => {
			if (req.url.startsWith('/upload')) allowUploadBody(req)
			req.on('data', () => {})
			req.on('end', () => {
				if (!res.writableEnded) res.end('done')
			})
		})
		server.listen(0, '127.0.0.1', () => resolve(server))
	})
}

function post(port, path, bodyDelay) {
	return new Promise((resolve) => {
		const sock = net.connect(port, '127.0.0.1', () => {
			sock.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\n`)
			setTimeout(() => sock.write('abcd'), bodyDelay)
		})
		let buf = ''
		const timer = setTimeout(() => {
			sock.destroy()
			resolve({status: 0, body: buf})
		}, 2000)
		sock.on('data', (d) => {
			buf += d
			const m = buf.match(/HTTP\/1\.1 (\d+)/)
			if (m && (buf.includes('done') || m[1] === '408')) {
				clearTimeout(timer)
				sock.end()
				resolve({status: Number(m[1]), body: buf})
			}
		})
		sock.on('error', () => {
			clearTimeout(timer)
			resolve({status: 0, body: buf})
		})
	})
}

test('a slow upload body is allowed 12 hours, and any other slow body is still cut off', async () => {
	const server = await start()
	try {
		assert.equal(server.requestTimeout, 200)
		assert.equal(server.headersTimeout, 100)
		const refused = await post(server.address().port, '/other', 500)
		assert.equal(refused.status, 408)
		assert.equal(server.requestTimeout, 200, 'a request that is not an upload leaves the limit alone')

		const kept = await post(server.address().port, '/upload', 500)
		assert.equal(kept.status, 200)
		assert.equal(server.requestTimeout, 200, 'the 5 minute limit returns when the upload body finishes')

		const refusedAgain = await post(server.address().port, '/other', 500)
		assert.equal(refusedAgain.status, 408)
	} finally {
		await new Promise((resolve) => server.close(resolve))
	}
})

test('two overlapping uploads keep the longer limit until both bodies have finished', async () => {
	const server = await start()
	const port = server.address().port
	try {
		const first = post(port, '/upload', 700)
		await new Promise((r) => setTimeout(r, 80))
		assert.equal(server.requestTimeout, UPLOAD_BODY_MS)
		assert.equal(server.headersTimeout, 100, 'headers keep their own limit')
		const second = post(port, '/upload', 400)
		await new Promise((r) => setTimeout(r, 200))
		assert.equal(server.requestTimeout, UPLOAD_BODY_MS, 'the first upload is still arriving')
		assert.equal((await second).status, 200)
		assert.equal(server.requestTimeout, UPLOAD_BODY_MS, 'one upload is still arriving')
		assert.equal((await first).status, 200)
		assert.equal(server.requestTimeout, 200)
	} finally {
		await new Promise((resolve) => server.close(resolve))
	}
})

test('the web server does not turn the limit off for every request', async () => {
	const {readFile} = await import('node:fs/promises')
	const cli = await readFile(new URL('../server/cli.mjs', import.meta.url), 'utf8')
	assert.doesNotMatch(cli, /requestTimeout\s*=\s*0/)
})
