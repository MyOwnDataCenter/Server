import assert from 'node:assert/strict'
import {createHash, randomBytes} from 'node:crypto'
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {dirname, join, relative, sep} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'
import {pkceChallenge} from '../omarchyd/gdrive.mjs'

const FOLDER_MIME = 'application/vnd.google-apps.folder'

function fakeFiles(home) {
	return {
		async resolve(v, {mustExist = true} = {}) {
			if (!v.startsWith('/Home')) throw new Error('outside')
			const real = join(home, v.slice('/Home'.length))
			if (mustExist) await stat(real)
			return {real, top: 'Home'}
		},
	}
}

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
		if (args[0] === 'cat' && args[1] === 'config' && repo) return {stdout: await readFile(join(repo, 'config'), 'utf8'), stderr: ''}
		return {stdout: '', stderr: ''}
	}
}

function unquote(s) {
	return s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s
}

function splitSmbLine(line) {
	const tokens = []
	for (const m of line.matchAll(/"[^"]*"|\S+/g)) tokens.push(unquote(m[0]))
	return tokens
}

function makeFakeNas(nasRoot, {shareName = 'backups'} = {}) {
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
				const dest = join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))
				await mkdir(dirname(dest), {recursive: true})
				await writeFile(dest, await readFile(localPath))
			} else if (cmd === 'get') {
				const [remotePath, localPath] = rest
				const buf = await readFile(join(cwd, ...remotePath.split(/[\\/]/).filter(Boolean))).catch(() => null)
				if (!buf) stderr += 'NT_STATUS_OBJECT_NAME_NOT_FOUND\n'
				else {
					await mkdir(dirname(localPath), {recursive: true})
					await writeFile(localPath, buf)
				}
			} else if (cmd === 'del') await rm(join(cwd, ...rest[0].split(/[\\/]/).filter(Boolean)), {force: true})
			else if (cmd === 'ls') {
				const rel = relative(shareRoot, cwd).split(sep).filter(Boolean).join('\\')
				await listDir(cwd, rel)
			}
		}
		return {stdout, stderr}
	}
}

async function startMockGoogleDrive() {
	let seq = 1
	const files = new Map()
	const sessions = new Map()
	const authCodes = new Map()
	const tokens = new Set(['acc_initial'])
	const refreshTokens = new Map()
	let failMedia = false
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
				if (!rec || pkceChallenge(form.get('code_verifier') ?? '') !== rec.codeChallenge) return json(400, {error: 'invalid_grant'})
				authCodes.delete(form.get('code'))
				const access = `acc_${seq++}`
				const refresh = `ref_${seq++}`
				tokens.add(access)
				refreshTokens.set(refresh, true)
				return json(200, {access_token: access, refresh_token: refresh, expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file'})
			}
			if (form.get('grant_type') === 'refresh_token' && refreshTokens.has(form.get('refresh_token'))) {
				const access = `acc_${seq++}`
				tokens.add(access)
				return json(200, {access_token: access, expires_in: 3600})
			}
			return json(400, {error: 'unsupported_grant_type'})
		}
		const auth = String(req.headers.authorization ?? '')
		if (!auth.startsWith('Bearer ') || !tokens.has(auth.slice(7))) return json(401, {error: {code: 401, message: 'Invalid Credentials'}})
		if (url.pathname === '/drive/v3/about' && req.method === 'GET') {
			return json(200, {user: {emailAddress: 'owner@example.com', displayName: 'Owner'}, storageQuota: {limit: '1000000000', usage: '0'}})
		}
		if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
			const q = url.searchParams.get('q') ?? ''
			const parent = /'([^']+)' in parents/.exec(q)?.[1]
			const name = /name = '((?:\\'|[^'])*)'/.exec(q)?.[1]
			const mime = /mimeType = '([^']+)'/.exec(q)?.[1]
			const matched = [...files.values()].filter((f) => !f.trashed && (!parent || f.parents.includes(parent)) && (!name || f.name === name) && (!mime || f.mimeType === mime)).map((f) => ({
				id: f.id, name: f.name, mimeType: f.mimeType, size: f.data ? String(f.data.length) : undefined,
			}))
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
				if (failMedia) return json(500, {error: {code: 500, message: 'Drive read failed'}})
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
				const boundary = /boundary=([^\s;]+)/i.exec(String(req.headers['content-type'] ?? ''))?.[1]
				const sepBuf = Buffer.from(`--${boundary}`)
				const parts = []
				let pos = raw.indexOf(sepBuf)
				while (pos !== -1) {
					const next = raw.indexOf(sepBuf, pos + sepBuf.length)
					if (next === -1) break
					const piece = raw.subarray(pos + sepBuf.length + 2, next - 2)
					const hdrEnd = piece.indexOf(Buffer.from('\r\n\r\n'))
					if (hdrEnd !== -1) parts.push(piece.subarray(hdrEnd + 4))
					pos = next
				}
				const meta = JSON.parse(parts[0].toString('utf8'))
				const existing = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
				const id = existing ? decodeURIComponent(existing[1]) : `id_${seq++}`
				const prev = files.get(id)
				files.set(id, {id, name: meta.name ?? prev?.name ?? 'file', mimeType: 'application/octet-stream', parents: meta.parents ?? prev?.parents ?? ['root'], data: parts[1], trashed: false})
				return json(200, {id, name: files.get(id).name, size: String(parts[1].length)})
			}
			if (uploadType === 'resumable' && !uploadId) {
				const meta = JSON.parse((await readBody()).toString('utf8'))
				const existing = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
				const sid = `up_${seq++}`
				sessions.set(sid, {parentId: meta.parents?.[0] ?? 'root', name: meta.name, existingId: existing ? decodeURIComponent(existing[1]) : null, parts: [], received: 0})
				res.writeHead(200, {location: `http://127.0.0.1:${server.address().port}/upload/drive/v3/files?uploadType=resumable&upload_id=${sid}`})
				return res.end()
			}
			if (uploadId && req.method === 'PUT') {
				const s = sessions.get(uploadId)
				const chunk = await readBody()
				const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range'] ?? ''))
				s.parts.push({start: Number(cr[1]), data: chunk})
				s.received = Number(cr[2]) + 1
				if (s.received < Number(cr[3])) {
					res.writeHead(308, {range: `bytes=0-${Number(cr[2])}`})
					return res.end()
				}
				const full = Buffer.alloc(Number(cr[3]))
				for (const p of s.parts) p.data.copy(full, p.start)
				const id = s.existingId ?? `id_${seq++}`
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
		files,
		failMedia(on) { failMedia = !!on },
		gdriveOptions: {authUrl: `${baseUrl}/oauth/auth`, tokenUrl: `${baseUrl}/oauth/token`, apiBase: `${baseUrl}/drive/v3`, uploadBase: `${baseUrl}/upload/drive/v3`},
		issueCode(authUrl) {
			const u = new URL(authUrl)
			const code = `4/0A_${randomBytes(8).toString('hex')}`
			authCodes.set(code, {codeChallenge: u.searchParams.get('code_challenge'), redirectUri: u.searchParams.get('redirect_uri')})
			return {callbackUrl: `${u.searchParams.get('redirect_uri')}?state=${encodeURIComponent(u.searchParams.get('state'))}&code=${encodeURIComponent(code)}`}
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	}
}

function sidecarFor(bytes) {
	return `${createHash('sha256').update(bytes).digest('hex')}\n`
}

test('a same-size sidecar on Google Drive is repaired even when the NAS sidecar already matches', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sidecar-store-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const mock = await startMockGoogleDrive()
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
		gdriveOptions: mock.gdriveOptions,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const start = await b.procedures['backups.gdrive.authStart'].run({clientId: '123-test.apps.googleusercontent.com', redirectUri: 'http://127.0.0.1', folderName: 'MODC'})
		await b.procedures['backups.gdrive.authFinish'].run({code: mock.issueCode(start.authUrl).callbackUrl})
		await b.procedures['backups.gdrive.configure'].run({enabled: true, mode: 'mirror'})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		const body = 'container-bytes-complete'
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, body)
		await writeFile(`${backupFile}.sha256`, sidecarFor(body))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		const side = [...mock.files.values()].find((item) => item.name === `${file}.sha256`)
		assert.ok(side?.data, 'Drive should have the sidecar after the first copy')
		const wrong = Buffer.from(`${'0'.repeat(64)}\n`)
		assert.equal(wrong.length, side.data.length)
		side.data = wrong
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		const repaired = [...mock.files.values()].find((item) => item.name === `${file}.sha256`)
		assert.equal(repaired.data.toString('utf8'), sidecarFor(body))
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', `${file}.sha256`), 'utf8'), sidecarFor(body))
	} finally {
		b.close()
		await mock.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a Drive sidecar read error does not abort the store', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'sidecar-drive-read-'))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const nasRoot = join(root, 'nas')
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	const mock = await startMockGoogleDrive()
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
		gdriveOptions: mock.gdriveOptions,
		run: async (cmd, args, opts) => (cmd === 'smbclient' ? nas(args, opts) : restic(cmd, args, opts)),
	})
	try {
		await b.procedures['backups.configure'].run({
			keepOnServer: true,
			nas: {host: 'nas.local', share: 'backups', folder: 'Omarchy Server', username: 'u', password: 'p'},
		})
		const start = await b.procedures['backups.gdrive.authStart'].run({clientId: '123-test.apps.googleusercontent.com', redirectUri: 'http://127.0.0.1', folderName: 'MODC'})
		await b.procedures['backups.gdrive.authFinish'].run({code: mock.issueCode(start.authUrl).callbackUrl})
		await b.procedures['backups.gdrive.configure'].run({enabled: true, mode: 'mirror'})
		const file = 'web--20261220T120000Z.tar.gz'
		const backupFile = join(dataDir, 'container-backups', file)
		const body = 'container-bytes-complete'
		await mkdir(join(dataDir, 'container-backups'), {recursive: true})
		await writeFile(backupFile, body)
		await writeFile(`${backupFile}.sha256`, sidecarFor(body))
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		const side = [...mock.files.values()].find((item) => item.name === `${file}.sha256`)
		assert.ok(side?.data, 'Drive should have the sidecar after the first copy')
		const wrong = Buffer.from(`${'0'.repeat(64)}\n`)
		assert.equal(wrong.length, side.data.length)
		side.data = wrong
		mock.failMedia(true)
		await b.storeGuestBackup({kind: 'container', id: file, path: backupFile})
		assert.equal(await readFile(join(nasRoot, 'backups', 'Omarchy Server', 'guest', 'containers', `${file}.sha256`), 'utf8'), sidecarFor(body))
	} finally {
		b.close()
		await mock.close()
		await rm(root, {recursive: true, force: true})
	}
})
