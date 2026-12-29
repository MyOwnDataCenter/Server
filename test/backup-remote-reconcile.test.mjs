import assert from 'node:assert/strict'
import {createHash, createHmac, randomBytes} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'
import {pkceChallenge} from '../omarchyd/gdrive.mjs'
import {encodeS3Uri} from '../omarchyd/s3.mjs'
import {createTransfers} from '../omarchyd/transfers.mjs'

const FOLDER_MIME = 'application/vnd.google-apps.folder'

const fakeFiles = (home) => ({
	async resolve(v, {mustExist = true} = {}) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		const real = join(home, v.slice('/Home'.length))
		if (mustExist) await stat(real)
		return {real, top: 'Home'}
	},
})

function fakeRestic() {
	return async (cmd, args, opts = {}) => {
		if (cmd !== '/bin/restic' && cmd !== 'restic') return {stdout: '', stderr: ''}
		if (args[0] === 'version') return {stdout: 'restic 0.18.1 compiled with go1.25.1 on linux/amd64\n', stderr: ''}
		const repo = opts.env?.RESTIC_REPOSITORY
		if (args[0] === 'init' && repo) {
			await mkdir(join(repo, 'keys'), {recursive: true})
			await mkdir(join(repo, 'data'), {recursive: true})
			await writeFile(join(repo, 'config'), 'restic-config')
			return {stdout: '', stderr: ''}
		}
		if (args[0] === 'cat' && args[1] === 'config' && repo) {
			return {stdout: await readFile(join(repo, 'config'), 'utf8'), stderr: ''}
		}
		return {stdout: '', stderr: ''}
	}
}

function unquote(s) {
	return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s
}

function splitSmbLine(line) {
	const tokens = []
	const re = /"[^"]*"|\S+/g
	for (const m of line.matchAll(re)) tokens.push(unquote(m[0]))
	return tokens
}

function makeFakeNas(nasRoot, {shareName = 'backups', failDel = () => false, putChunk = 0, putDelayMs = 0, cutPut = () => false} = {}) {
	return async (args, opts = {}) => {
		if (args[0] === '-L') return {stdout: `Disk|${shareName}|Backups\n`, stderr: ''}
		const shareRoot = join(nasRoot, shareName)
		await mkdir(shareRoot, {recursive: true})
		let cwd = shareRoot
		let recurse = false
		let stdout = ''
		let stderr = ''
		const lines = String(opts.input ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
		async function listDir(dir, prefix) {
			const entries = await readdir(dir, {withFileTypes: true}).catch(() => [])
			for (const entry of entries) {
				const st = await stat(join(dir, entry.name))
				stdout += `  ${entry.name.padEnd(36)} ${entry.isDirectory() ? 'D' : 'A'} ${String(st.size).padStart(8)}  Thu Nov 19 14:48:56 2026\n`
			}
			if (!recurse) return
			for (const entry of entries) {
				if (!entry.isDirectory()) continue
				const next = prefix ? `${prefix}\\${entry.name}` : entry.name
				stdout += `\n\\${next}\n`
				await listDir(join(dir, entry.name), next)
			}
		}
		for (const raw of lines) {
			const [cmd, ...rest] = splitSmbLine(raw)
			if (cmd === 'recurse') recurse = rest[0]?.toUpperCase() === 'ON'
			else if (cmd === 'mkdir') await mkdir(join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean)), {recursive: true})
			else if (cmd === 'cd') {
				const target = join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean))
				const st = await stat(target).catch(() => null)
				if (!st?.isDirectory()) {
					stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
					break
				}
				cwd = target
			} else if (cmd === 'put') {
				const [localPath, remotePath] = rest
				const buf = await readFile(localPath)
				const dest = join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))
				await mkdir(dirname(dest), {recursive: true})
				if (cutPut(remotePath)) {
					// The link drops halfway: half the file is left on the share.
					await writeFile(dest, buf.subarray(0, Math.floor(buf.length / 2)))
					stderr += 'NT_STATUS_CONNECTION_RESET\n'
					break
				}
				if (putChunk > 0 && putDelayMs > 0 && buf.length > putChunk) {
					await writeFile(dest, Buffer.alloc(0))
					for (let offset = 0; offset < buf.length; offset += putChunk) {
						await writeFile(dest, buf.subarray(0, Math.min(buf.length, offset + putChunk)))
						await new Promise((r) => setTimeout(r, putDelayMs))
					}
				} else await writeFile(dest, buf)
			} else if (cmd === 'get') {
				const [remotePath, localPath] = rest
				const src = join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))
				const buf = await readFile(src).catch(() => null)
				if (!buf) stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
				else {
					await mkdir(dirname(localPath), {recursive: true})
					await writeFile(localPath, buf)
				}
			} else if (cmd === 'del') {
				if (failDel()) {
					stderr += 'NT_STATUS_ACCESS_DENIED\n'
					break
				}
				await rm(join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean)), {force: true, recursive: true})
			} else if (cmd === 'ls') {
				const rel = relative(shareRoot, cwd).split(sep).filter(Boolean).join('\\')
				await listDir(cwd, rel)
			}
		}
		return {stdout, stderr}
	}
}

async function listFiles(root) {
	const out = []
	async function walk(dir) {
		for (const name of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
			const path = join(dir, name.name)
			if (name.isDirectory()) await walk(path)
			else if (name.isFile()) out.push(relative(root, path).split(sep).join('/'))
		}
	}
	await walk(root)
	return out.sort()
}

async function until(fn, ms = 5000) {
	const end = Date.now() + ms
	for (;;) {
		const value = await fn()
		if (value) return value
		if (Date.now() > end) throw new Error('timed out')
		await new Promise((r) => setTimeout(r, 25))
	}
}

async function withTicker(create, fn) {
	const orig = globalThis.setInterval
	const ticks = []
	globalThis.setInterval = (cb, ms, ...rest) => {
		if (ms === 60_000) {
			ticks.push(cb)
			return {unref() {}}
		}
		return orig(cb, ms, ...rest)
	}
	let b
	try {
		b = await create()
		await b.ready
		await new Promise((r) => setImmediate(r))
		assert.equal(ticks.length, 1)
		return await fn(b, ticks[0])
	} finally {
		globalThis.setInterval = orig
		b?.close()
	}
}

async function writeVmBackup(home, id, {sourceId = 'box', createdAt = 1, bytes = 'disk-bytes'} = {}) {
	const backupDir = join(home, 'Backups', 'Machines', id)
	await mkdir(backupDir, {recursive: true})
	await writeFile(join(backupDir, 'machine.json'), JSON.stringify({format: 1, sourceId, createdAt, machine: {name: 'box'}}))
	await writeFile(join(backupDir, 'disk0.qcow2'), bytes)
	return backupDir
}

const md5Hex = (buf) => createHash('md5').update(buf).digest('hex')
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')
const hmac = (k, d) => createHmac('sha256', k).update(d).digest()
const hmacHex = (k, d) => createHmac('sha256', k).update(d).digest('hex')

function escapeXml(str) {
	return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function startMockS3() {
	const store = new Map([['r2-backups', new Map()]])
	const credentials = new Map([['test-key', 'test-secret']])
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const chunks = []
		for await (const c of req) chunks.push(c)
		const bodyBuf = Buffer.concat(chunks)
		const xmlError = (status, code, message) => {
			res.writeHead(status, {'content-type': 'application/xml'})
			res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`)
		}
		const auth = String(req.headers.authorization ?? '')
		const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/.exec(auth)
		if (!m) return xmlError(403, 'AccessDenied', 'Missing auth')
		const [, accessKey, dateStamp, region, signedHeadersStr, providedSig] = m
		const secret = credentials.get(accessKey)
		if (!secret) return xmlError(403, 'InvalidAccessKeyId', 'bad key')
		const signedHeaders = signedHeadersStr.split(';').map((s) => s.trim().toLowerCase())
		const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')
		const queryEntries = []
		for (const [k, v] of url.searchParams.entries()) queryEntries.push([encodeS3Uri(k), encodeS3Uri(v)])
		queryEntries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
		const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join('&')
		const payloadHash = sha256Hex(bodyBuf)
		const canonicalReq = [req.method.toUpperCase(), url.pathname, canonicalQuery, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\n')
		const amzDate = String(req.headers['x-amz-date'] ?? '')
		const stringToSign = ['AWS4-HMAC-SHA256', amzDate, `${dateStamp}/${region}/s3/aws4_request`, sha256Hex(canonicalReq)].join('\n')
		const kSigning = hmac(hmac(hmac(hmac(`AWS4${secret}`, dateStamp), region), 's3'), 'aws4_request')
		if (hmacHex(kSigning, stringToSign) !== providedSig) return xmlError(403, 'SignatureDoesNotMatch', 'bad sig')
		const segs = url.pathname.replace(/^\/+/, '').split('/')
		const bucket = decodeURIComponent(segs[0] ?? '')
		const key = segs.slice(1).map((s) => decodeURIComponent(s)).join('/')
		const bucketMap = store.get(bucket)
		if (!bucket || !bucketMap) return xmlError(404, 'NoSuchBucket', 'missing')
		if (!key && req.method === 'GET') {
			const prefix = url.searchParams.get('prefix') ?? ''
			const matching = [...bucketMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort()
			const contents = matching.map((k) => {
				const rec = bucketMap.get(k)
				return `<Contents><Key>${escapeXml(k)}</Key><Size>${rec.data.length}</Size><ETag>"${rec.etag}"</ETag></Contents>`
			}).join('')
			res.writeHead(200, {'content-type': 'application/xml'})
			return res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`)
		}
		if (req.method === 'HEAD') {
			const rec = bucketMap.get(key)
			if (!rec) return xmlError(404, 'NoSuchKey', 'Not found')
			res.writeHead(200, {'content-length': String(rec.data.length), etag: `"${rec.etag}"`})
			return res.end()
		}
		if (req.method === 'GET') {
			const rec = bucketMap.get(key)
			if (!rec) return xmlError(404, 'NoSuchKey', 'Not found')
			res.writeHead(200, {'content-length': String(rec.data.length), etag: `"${rec.etag}"`})
			return res.end(rec.data)
		}
		if (req.method === 'PUT') {
			const etag = md5Hex(bodyBuf)
			bucketMap.set(key, {data: bodyBuf, etag})
			res.writeHead(200, {etag: `"${etag}"`})
			return res.end()
		}
		if (req.method === 'DELETE') {
			bucketMap.delete(key)
			res.writeHead(204)
			return res.end()
		}
		res.writeHead(405)
		res.end()
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	return {
		endpoint: `http://127.0.0.1:${server.address().port}`,
		store,
		close: () => {
			server.closeAllConnections?.()
			return new Promise((r) => server.close(r))
		},
	}
}

async function startMockGoogleDrive() {
	let seq = 1
	const files = new Map()
	const sessions = new Map()
	const authCodes = new Map()
	const tokens = new Set(['acc_initial'])
	const refreshTokens = new Map()
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const json = (code, data) => {
			res.writeHead(code, {'content-type': 'application/json'})
			res.end(JSON.stringify(data))
		}
		const readBody = async () => {
			const chunks = []
			for await (const c of req) chunks.push(c)
			return Buffer.concat(chunks)
		}
		if (url.pathname === '/oauth/token' && req.method === 'POST') {
			const form = new URLSearchParams((await readBody()).toString('utf8'))
			if (form.get('grant_type') === 'authorization_code') {
				const rec = authCodes.get(form.get('code'))
				if (!rec) return json(400, {error: 'invalid_grant'})
				if (rec.codeChallenge && pkceChallenge(form.get('code_verifier') ?? '') !== rec.codeChallenge) return json(400, {error: 'invalid_grant'})
				authCodes.delete(form.get('code'))
				const access = `acc_${seq++}`
				const refresh = `ref_${seq++}`
				tokens.add(access)
				refreshTokens.set(refresh, true)
				return json(200, {access_token: access, refresh_token: refresh, expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file'})
			}
			if (form.get('grant_type') === 'refresh_token') {
				if (!refreshTokens.has(form.get('refresh_token'))) return json(400, {error: 'invalid_grant'})
				const access = `acc_${seq++}`
				tokens.add(access)
				return json(200, {access_token: access, expires_in: 3600})
			}
			return json(400, {error: 'unsupported_grant_type'})
		}
		const auth = String(req.headers.authorization ?? '')
		if (!auth.startsWith('Bearer ') || !tokens.has(auth.slice(7))) return json(401, {error: {code: 401, message: 'Invalid Credentials'}})
		if (url.pathname === '/drive/v3/about' && req.method === 'GET') {
			return json(200, {user: {emailAddress: 'owner@example.com', displayName: 'Test Owner'}, storageQuota: {limit: '1000000000', usage: '0'}})
		}
		if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
			const q = url.searchParams.get('q') ?? ''
			const parentMatch = /'([^']+)' in parents/.exec(q)
			const nameMatch = /name = '((?:\\'|[^'])*)'/.exec(q)
			const mimeMatch = /mimeType = '([^']+)'/.exec(q)
			const matched = [...files.values()].filter((f) => {
				if (q.includes('trashed = false') && f.trashed) return false
				if (parentMatch && !f.parents.includes(parentMatch[1])) return false
				if (nameMatch && f.name !== nameMatch[1].replace(/\\'/g, "'")) return false
				if (mimeMatch && f.mimeType !== mimeMatch[1]) return false
				return true
			}).map((f) => ({id: f.id, name: f.name, mimeType: f.mimeType, size: f.data ? String(f.data.length) : undefined}))
			return json(200, {files: matched})
		}
		if (url.pathname === '/drive/v3/files' && req.method === 'POST') {
			const meta = JSON.parse((await readBody()).toString('utf8'))
			const id = `id_${seq++}`
			files.set(id, {id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents ?? ['root'], data: null, trashed: false})
			return json(200, {id, name: meta.name})
		}
		const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
		if (fileMatch) {
			const f = files.get(decodeURIComponent(fileMatch[1]))
			if (!f || f.trashed) return json(404, {error: {code: 404, message: 'Not found'}})
			if (req.method === 'DELETE') {
				files.delete(f.id)
				res.writeHead(204)
				return res.end()
			}
			if (req.method === 'GET' && url.searchParams.get('alt') === 'media') {
				const buf = f.data ?? Buffer.alloc(0)
				res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': String(buf.length)})
				return res.end(buf)
			}
		}
		if (url.pathname.startsWith('/upload/drive/v3/files')) {
			const uploadType = url.searchParams.get('uploadType')
			const uploadId = url.searchParams.get('upload_id')
			if (uploadType === 'multipart') {
				const raw = await readBody()
				const ctype = String(req.headers['content-type'] ?? '')
				const bm = /boundary=([^\s;]+)/i.exec(ctype)
				const sepBuf = Buffer.from(`--${bm[1]}`)
				const parts = []
				let pos = raw.indexOf(sepBuf)
				while (pos !== -1) {
					const next = raw.indexOf(sepBuf, pos + sepBuf.length)
					if (next === -1) break
					const chunk = raw.subarray(pos + sepBuf.length + 2, next - 2)
					const hdrEnd = chunk.indexOf(Buffer.from('\r\n\r\n'))
					if (hdrEnd !== -1) parts.push(chunk.subarray(hdrEnd + 4))
					pos = next
				}
				const meta = JSON.parse(parts[0].toString('utf8'))
				const body = parts[1]
				const existingMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
				const id = existingMatch ? decodeURIComponent(existingMatch[1]) : `id_${seq++}`
				files.set(id, {id, name: meta.name, mimeType: 'application/octet-stream', parents: meta.parents ?? ['root'], data: body, trashed: false})
				return json(200, {id, name: meta.name, size: String(body.length)})
			}
			if (uploadType === 'resumable' && !uploadId) {
				const meta = JSON.parse((await readBody()).toString('utf8'))
				const sid = `up_${seq++}`
				sessions.set(sid, {parentId: meta.parents?.[0] ?? 'root', name: meta.name, parts: [], received: 0})
				res.writeHead(200, {location: `http://127.0.0.1:${server.address().port}/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}`})
				return res.end()
			}
			if (uploadId && req.method === 'PUT') {
				const s = sessions.get(uploadId)
				if (!s) return json(404, {error: {code: 404, message: 'Upload session not found'}})
				const chunk = await readBody()
				const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range'] ?? ''))
				if (!cr) return json(400, {error: {code: 400, message: 'Missing Content-Range'}})
				s.parts.push({start: Number(cr[1]), data: chunk})
				s.received = Number(cr[2]) + 1
				if (s.received < Number(cr[3])) {
					res.writeHead(308, {range: `bytes=0-${Number(cr[2])}`})
					return res.end()
				}
				const full = Buffer.alloc(Number(cr[3]))
				for (const p of s.parts) p.data.copy(full, p.start)
				const id = `id_${seq++}`
				files.set(id, {id, name: s.name, mimeType: 'application/octet-stream', parents: [s.parentId], data: full, trashed: false})
				sessions.delete(uploadId)
				return json(200, {id, name: s.name, size: String(full.length)})
			}
		}
		return json(404, {error: {code: 404, message: `Unhandled ${req.method} ${url.pathname}`}})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const baseUrl = `http://127.0.0.1:${server.address().port}`
	return {
		gdriveOptions: {
			authUrl: `${baseUrl}/oauth/auth`,
			tokenUrl: `${baseUrl}/oauth/token`,
			apiBase: `${baseUrl}/drive/v3`,
			uploadBase: `${baseUrl}/upload/drive/v3`,
		},
		files,
		issueCode(authUrl) {
			const u = new URL(authUrl)
			const code = `4/0A_${randomBytes(8).toString('hex')}`
			authCodes.set(code, {codeChallenge: u.searchParams.get('code_challenge')})
			return {callbackUrl: `${u.searchParams.get('redirect_uri')}?state=${encodeURIComponent(u.searchParams.get('state'))}&code=${encodeURIComponent(code)}`}
		},
		payloadNamed(name) {
			return [...files.values()].find((f) => f.mimeType !== FOLDER_MIME && f.name === name)?.data ?? null
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	}
}

test('a periodic check copies an existing virtual machine backup to the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-vm-nas-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await writeVmBackup(home, '100-box-20261220')
			await tick()
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('guest/machines/100-box-20261220/machine.json'), true)
			assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest/machines/100-box-20261220/disk0.qcow2'), 'utf8'), 'disk-bytes')
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check copies an existing container backup to the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-ct-nas-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			const file = 'web--20261220T120000Z.tar.gz'
			await mkdir(join(dataDir, 'container-backups'), {recursive: true})
			await writeFile(join(dataDir, 'container-backups', file), 'container-bytes')
			await writeFile(join(dataDir, 'container-backups', `${file}.sha256`), `${createHash('sha256').update('container-bytes').digest('hex')}\n`)
			await tick()
			assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest/containers', file), 'utf8'), 'container-bytes')
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('connecting a NAS copies backups that were already on this server', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-connect-nas-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		unshare: false,
		timers: false,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({keepOnServer: true})
		await writeVmBackup(home, '100-box-20261220')
		await b.procedures['backups.configure'].run({
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		await until(async () => {
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			return remote.includes('guest/machines/100-box-20261220/disk0.qcow2') && remote.includes('guest/machines/100-box-20261220/machine.json')
		})
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest/machines/100-box-20261220/disk0.qcow2'), 'utf8'), 'disk-bytes')
	} finally {
		b.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check copies the local encrypted store to the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-repo-nas-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await tick()
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('server/config'), true)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check keeps only the local guest copies the policy allows', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-keep-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				localRetention: true,
				localKeep: 2,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await writeVmBackup(home, '100-box-1', {createdAt: 1, bytes: 'one'})
			await writeVmBackup(home, '100-box-2', {createdAt: 2, bytes: 'two'})
			await writeVmBackup(home, '100-box-3', {createdAt: 3, bytes: 'three'})
			await tick()
			assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-1')).then(() => true, () => false), false)
			assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-2')).then(() => true, () => false), true)
			assert.equal(await stat(join(home, 'Backups', 'Machines', '100-box-3')).then(() => true, () => false), true)
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('guest/machines/100-box-1/disk0.qcow2'), true)
			assert.equal(remote.includes('guest/machines/100-box-3/disk0.qcow2'), true)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an upload that stops halfway does not let the only full local copy go', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-partial-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let cut = true
	const nas = makeFakeNas(nasRoot, {cutPut: (remote) => cut && /100-box-1\/disk0\.qcow2$/.test(remote)})
	const restic = fakeRestic()
	const local = (id) => stat(join(home, 'Backups', 'Machines', id)).then(() => true, () => false)
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				localRetention: true,
				localKeep: 1,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await writeVmBackup(home, '100-box-1', {createdAt: 1, bytes: 'the older full disk'})
			await writeVmBackup(home, '100-box-2', {createdAt: 2, bytes: 'the newer disk'})
			await tick()
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('guest/machines/100-box-1/disk0.qcow2'), true, 'half the older disk reached the NAS, so its name is listed')
			assert.equal(await local('100-box-1'), true, 'so the older local copy stays')
			assert.equal(await local('100-box-2'), true)
			cut = false
			await tick()
			assert.equal(await local('100-box-1'), false, 'once the NAS holds it whole, the policy lets it go')
			const disk = await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'machines', '100-box-1', 'disk0.qcow2'), 'utf8')
			assert.equal(disk, 'the older full disk')
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a backup fetched back just before its delete is gone afterwards, here and on the NAS', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-race-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				localRetention: true,
				localKeep: 2,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			const backupDir = await writeVmBackup(home, '100-box-20261222')
			await b.storeGuestBackup({kind: 'vm', id: '100-box-20261222', path: backupDir})
			// Deleting removes the local copy first, then asks for the remote one. A check that runs in
			// between sees a remote-only backup and fetches it back.
			await rm(backupDir, {recursive: true, force: true})
			await tick()
			assert.equal(await stat(backupDir).then(() => true, () => false), true, 'the check fetched it back')
			assert.equal((await b.deleteGuestBackup({kind: 'vm', id: '100-box-20261222'})).deleted, true)
			assert.equal(await stat(backupDir).then(() => true, () => false), false, 'the fetched copy goes too')
			await tick()
			assert.equal(await stat(backupDir).then(() => true, () => false), false)
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.some((rel) => rel.includes('100-box-20261222')), false)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check finishes a guest delete that the NAS missed', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-del-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	let denyDel = false
	const nas = makeFakeNas(nasRoot, {failDel: () => denyDel})
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			const backupDir = await writeVmBackup(home, '100-box-20261220')
			await b.storeGuestBackup({kind: 'vm', id: '100-box-20261220', path: backupDir})
			denyDel = true
			const deleted = await b.deleteGuestBackup({kind: 'vm', id: '100-box-20261220'})
			assert.equal(deleted.pending, true)
			await rm(backupDir, {recursive: true, force: true})
			denyDel = false
			await tick()
			const remote = await listFiles(join(nasRoot, 'backups', 'Omarchy Server'))
			assert.equal(remote.includes('guest/machines/100-box-20261220/disk0.qcow2'), false)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check records the remote guest copy on Machines Transfers', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-xfer-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot)
	const restic = fakeRestic()
	const jobs = []
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			transfers: {
				begin: async (input) => {
					const job = {id: `job-${jobs.length + 1}`, ...input}
					jobs.push(job)
					return job
				},
				progress: async () => {},
				finish: async ({id, ok}) => {
					const job = jobs.find((row) => row.id === id)
					if (job) job.ok = ok
				},
			},
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await writeVmBackup(home, '100-box-20261220')
			await tick()
			assert.equal(jobs.some((job) => job.kind === 'backup' && job.name === '100-box-20261220' && job.scope === 'machines' && job.ok === true), true)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check copies an existing virtual machine backup to S3', async () => {
	const s3 = await startMockS3()
	const root = await mkdtemp(join(os.tmpdir(), 'recon-vm-s3-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			s3Options: {allowInsecureEndpoint: true},
			run: restic,
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({keepOnServer: true})
			await b.procedures['backups.s3.configure'].run({
				provider: 'r2',
				endpoint: s3.endpoint,
				region: 'auto',
				bucket: 'r2-backups',
				prefix: 'omarchy-server',
				accessKeyId: 'test-key',
				secretAccessKey: 'test-secret',
				mode: 'mirror',
			})
			await writeVmBackup(home, '100-box-20261220')
			await tick()
			const objects = s3.store.get('r2-backups')
			assert.equal(objects.has('omarchy-server/guest/machines/100-box-20261220/disk0.qcow2'), true)
			assert.equal(objects.get('omarchy-server/guest/machines/100-box-20261220/disk0.qcow2').data.toString('utf8'), 'disk-bytes')
		})
	} finally {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a periodic check copies an existing virtual machine backup to Google Drive', async () => {
	const mock = await startMockGoogleDrive()
	const root = await mkdtemp(join(os.tmpdir(), 'recon-vm-drive-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const restic = fakeRestic()
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			gdriveOptions: mock.gdriveOptions,
			run: restic,
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({keepOnServer: true})
			const start = await b.procedures['backups.gdrive.authStart'].run({
				clientId: '999-real.apps.googleusercontent.com',
				redirectUri: 'http://127.0.0.1',
				folderName: 'MODC Reconcile',
			})
			const issued = mock.issueCode(start.authUrl)
			await b.procedures['backups.gdrive.authFinish'].run({code: issued.callbackUrl})
			await b.procedures['backups.gdrive.configure'].run({enabled: true, mode: 'mirror'})
			await writeVmBackup(home, '100-box-20261220')
			await tick()
			assert.equal(mock.payloadNamed('disk0.qcow2')?.toString('utf8'), 'disk-bytes')
		})
	} finally {
		await mock.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a NAS guest copy reports transfer progress while the file is sending', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'recon-nas-progress-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot, {putChunk: 32 * 1024, putDelayMs: 40})
	const restic = fakeRestic()
	const owner = {userId: 'owner', role: 'owner'}
	const transfers = createTransfers({
		dataDir,
		paste: async () => {
			throw new Error('backup transfers do not paste')
		},
	})
	// About 1.3 s of sending through the fake NAS, so a slow runner still sees it mid-way.
	const disk = Buffer.alloc(1024 * 1024, 7)
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			transfers: {
				begin: (...a) => transfers.procedures['transfers.begin'].run(...a),
				progress: (...a) => transfers.procedures['transfers.progress'].run(...a),
				finish: (...a) => transfers.procedures['transfers.finish'].run(...a),
			},
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			const backupDir = await writeVmBackup(home, '100-box-20261220', {bytes: disk})
			const total = (await stat(join(backupDir, 'machine.json'))).size + disk.length
			const running = tick()
			const mid = await until(async () => {
				const jobs = await transfers.procedures['transfers.list'].run({}, {auth: owner})
				return jobs.find((job) => job.kind === 'backup' && job.name === '100-box-20261220' && job.state === 'running' && job.progress.done > 0 && job.progress.done < job.progress.total) ?? null
			}, 8000)
			assert.equal(mid.progress.total, total)
			assert.equal(mid.progress.current, 'Sending')
			await running
			const finished = (await transfers.procedures['transfers.list'].run({}, {auth: owner})).find((job) => job.name === '100-box-20261220')
			assert.equal(finished.state, 'done')
			assert.equal(finished.progress.done, total)
			assert.equal(finished.progress.total, total)
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('with a NAS and S3, progress counts one copy for each and reaches 100% only at the end', async () => {
	const s3 = await startMockS3()
	const root = await mkdtemp(join(os.tmpdir(), 'recon-two-places-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const nas = makeFakeNas(nasRoot, {putChunk: 32 * 1024, putDelayMs: 40})
	const restic = fakeRestic()
	const owner = {userId: 'owner', role: 'owner'}
	const transfers = createTransfers({
		dataDir,
		paste: async () => {
			throw new Error('backup transfers do not paste')
		},
	})
	// About 1.3 s of sending through the fake NAS, so a slow runner still sees it mid-way.
	const disk = Buffer.alloc(1024 * 1024, 7)
	try {
		await withTicker(async () => createBackups({
			dataDir,
			home,
			serverDataDir: join(root, 'none'),
			files: fakeFiles(home),
			apps: {backupTargets: async () => []},
			resticPath: '/bin/restic',
			unshare: false,
			timers: true,
			s3Options: {allowInsecureEndpoint: true},
			transfers: {
				begin: (...a) => transfers.procedures['transfers.begin'].run(...a),
				progress: (...a) => transfers.procedures['transfers.progress'].run(...a),
				finish: (...a) => transfers.procedures['transfers.finish'].run(...a),
			},
			run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
		}), async (b, tick) => {
			await b.procedures['backups.configure'].run({
				keepOnServer: true,
				nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
			})
			await b.procedures['backups.s3.configure'].run({provider: 'r2', endpoint: s3.endpoint, region: 'auto', bucket: 'r2-backups', prefix: 'omarchy-server', accessKeyId: 'test-key', secretAccessKey: 'test-secret', mode: 'mirror'})
			const backupDir = await writeVmBackup(home, '100-box-20261222', {bytes: disk})
			const copy = (await stat(join(backupDir, 'machine.json'))).size + disk.length
			const seen = []
			const running = tick()
			let finished = false
			running.then(() => (finished = true))
			while (!finished) {
				const job = (await transfers.procedures['transfers.list'].run({}, {auth: owner})).find((row) => row.kind === 'backup' && row.name === '100-box-20261222')
				const inS3 = s3.store.get('r2-backups').has('omarchy-server/guest/machines/100-box-20261222/disk0.qcow2')
				if (job?.state === 'running') seen.push({...job.progress, inS3})
				await new Promise((r) => setTimeout(r, 15))
			}
			await running
			const mid = seen.filter((p) => p.done > 0)
			assert.ok(mid.length > 0, 'progress was seen while sending')
			for (const p of mid) assert.equal(p.total, copy * 2, 'one copy for the NAS and one for S3')
			assert.equal(mid.some((p) => p.done >= p.total && !p.inS3), false, 'never 100% while the S3 copy is still to come')
			assert.ok(mid.some((p) => !p.inS3 && p.done > 0 && p.done <= copy), 'while the NAS copy goes, it shows at most half')
			const done = (await transfers.procedures['transfers.list'].run({}, {auth: owner})).find((row) => row.name === '100-box-20261222')
			assert.equal(done.state, 'done')
			assert.equal(done.progress.done, copy * 2)
			assert.equal(s3.store.get('r2-backups').has('omarchy-server/guest/machines/100-box-20261222/disk0.qcow2'), true)
		})
	} finally {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	}
})
