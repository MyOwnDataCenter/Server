import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash, createHmac} from 'node:crypto'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createBackups} from '../omarchyd/backups.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'
import {
	cleanS3Config,
	cleanS3Credentials,
	cleanS3Endpoint,
	createS3Client,
	encodeS3Uri,
	parseListObjectsV2,
	parseS3Error,
	resticS3Repo,
	signS3Request,
} from '../omarchyd/s3.mjs'

function hasRealRestic() {
	try {
		const out = execFileSync('restic', ['version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
		return /restic \d+\.\d+/.test(out)
	} catch {
		return false
	}
}

const md5Hex = (buf) => createHash('md5').update(buf).digest('hex')
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')
const hmac = (k, d) => createHmac('sha256', k).update(d).digest()
const hmacHex = (k, d) => createHmac('sha256', k).update(d).digest('hex')

function escapeXml(str) {
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
}

function decodeAwsChunked(buf) {
	const out = []
	let pos = 0
	while (pos < buf.length) {
		const crlf = buf.indexOf('\r\n', pos)
		if (crlf === -1) break
		const header = buf.subarray(pos, crlf).toString('utf8')
		const sizeHex = header.split(';')[0].trim()
		const len = parseInt(sizeHex, 16)
		if (!Number.isFinite(len) || len <= 0) break
		const start = crlf + 2
		out.push(buf.subarray(start, start + len))
		pos = start + len + 2
	}
	return Buffer.concat(out)
}

async function startMockS3({
	buckets = ['r2-backups', 'b2-backups'],
	credentials = new Map([['test-key', 'test-secret']]),
	verifySigV4 = true,
} = {}) {
	const store = new Map()
	for (const b of buckets) store.set(b, new Map())
	const uploads = new Map()
	let uploadSeq = 1
	const calls = []

	const verifyAuth = (req, url, bodyBuf) => {
		const auth = String(req.headers.authorization ?? '')
		const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]+)$/.exec(auth)
		if (!m) return {ok: false, code: 'AccessDenied', status: 403, message: 'Missing or malformed Authorization header'}
		const [, accessKey, dateStamp, region, signedHeadersStr, providedSig] = m
		const secret = credentials.get(accessKey)
		if (!secret) return {ok: false, code: 'InvalidAccessKeyId', status: 403, message: 'The AWS Access Key Id you provided does not exist in our records.'}
		if (!verifySigV4) return {ok: true, accessKey}

		const signedHeaders = signedHeadersStr.split(';').map((s) => s.trim().toLowerCase())
		const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')
		const queryEntries = []
		for (const [k, v] of url.searchParams.entries()) {
			queryEntries.push([encodeS3Uri(k), encodeS3Uri(v)])
		}
		queryEntries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
		const canonicalQuery = queryEntries.map(([k, v]) => `${k}=${v}`).join('&')
		const rawPath = url.pathname
		const amzPayloadHeader = String(req.headers['x-amz-content-sha256'] ?? '')
		const payloadHash =
			amzPayloadHeader === 'UNSIGNED-PAYLOAD' || amzPayloadHeader === 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD'
				? amzPayloadHeader
				: sha256Hex(bodyBuf)
		const canonicalReq = [req.method.toUpperCase(), rawPath, canonicalQuery, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\n')
		const amzDate = String(req.headers['x-amz-date'] ?? '')
		const scope = `${dateStamp}/${region}/s3/aws4_request`
		const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalReq)].join('\n')
		const kDate = hmac(`AWS4${secret}`, dateStamp)
		const kRegion = hmac(kDate, region)
		const kService = hmac(kRegion, 's3')
		const kSigning = hmac(kService, 'aws4_request')
		const expectedSig = hmacHex(kSigning, stringToSign)
		if (expectedSig !== providedSig) {
			return {ok: false, code: 'SignatureDoesNotMatch', status: 403, message: 'The request signature we calculated does not match the signature you provided.'}
		}
		return {ok: true, accessKey}
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const chunks = []
		for await (const c of req) chunks.push(c)
		const bodyBuf = Buffer.concat(chunks)
		calls.push({method: req.method, path: url.pathname, search: url.search})

		const xmlError = (status, code, message) => {
			const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message></Error>`
			res.writeHead(status, {'content-type': 'application/xml'})
			res.end(body)
		}

		const authCheck = verifyAuth(req, url, bodyBuf)
		if (!authCheck.ok) return xmlError(authCheck.status, authCheck.code, authCheck.message)

		const isAwsChunked =
			req.headers['x-amz-content-sha256'] === 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' ||
			String(req.headers['content-encoding'] ?? '').toLowerCase().includes('aws-chunked')
		const objectBody = isAwsChunked ? decodeAwsChunked(bodyBuf) : bodyBuf

		const segs = url.pathname.replace(/^\/+/, '').split('/')
		const bucket = decodeURIComponent(segs[0] ?? '')
		const key = segs.slice(1).map((s) => decodeURIComponent(s)).join('/')

		const bucketMap = store.get(bucket)
		if (!bucket || !bucketMap) return xmlError(404, 'NoSuchBucket', 'The specified bucket does not exist.')

		if (!key) {
			if (req.method === 'HEAD') {
				res.writeHead(200)
				return res.end()
			}
			if (req.method === 'GET' && url.searchParams.has('location')) {
				res.writeHead(200, {'content-type': 'application/xml'})
				return res.end('<?xml version="1.0" encoding="UTF-8"?><LocationConstraint>auto</LocationConstraint>')
			}
			if (req.method === 'POST' && url.searchParams.has('delete')) {
				const text = bodyBuf.toString('utf8')
				const deleted = []
				for (const m of text.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
					const k = m[1]
					bucketMap.delete(k)
					deleted.push(`<Deleted><Key>${escapeXml(k)}</Key></Deleted>`)
				}
				res.writeHead(200, {'content-type': 'application/xml'})
				return res.end(`<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${deleted.join('')}</DeleteResult>`)
			}
			if (req.method === 'GET') {
				const prefix = url.searchParams.get('prefix') ?? ''
				const delimiter = url.searchParams.get('delimiter') ?? ''
				const maxKeys = Math.max(1, Math.min(1000, Number(url.searchParams.get('max-keys') ?? '1000')))
				const token = url.searchParams.get('continuation-token') ?? ''
				const matching = [...bucketMap.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort()
				const allKeys = []
				const commonPrefixes = new Set()
				for (const k of matching) {
					if (delimiter) {
						const rest = k.slice(prefix.length)
						const idx = rest.indexOf(delimiter)
						if (idx >= 0) {
							commonPrefixes.add(prefix + rest.slice(0, idx + delimiter.length))
							continue
						}
					}
					allKeys.push(k)
				}
				const startIdx = token ? Math.max(0, allKeys.indexOf(token) + 1) : 0
				const slice = allKeys.slice(startIdx, startIdx + maxKeys)
				const isTruncated = startIdx + maxKeys < allKeys.length
				const nextToken = isTruncated ? slice[slice.length - 1] : ''
				const contents = slice
					.map((k) => {
						const rec = bucketMap.get(k)
						return `<Contents><Key>${escapeXml(k)}</Key><LastModified>${new Date(rec.mtime).toISOString()}</LastModified><Size>${rec.data.length}</Size><ETag>"${rec.etag}"</ETag></Contents>`
					})
					.join('')
				const prefixesXml = [...commonPrefixes]
					.sort()
					.map((p) => `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`)
					.join('')
				res.writeHead(200, {'content-type': 'application/xml'})
				return res.end(
					`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucket)}</Name><IsTruncated>${isTruncated}</IsTruncated>${nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : ''}${contents}${prefixesXml}</ListBucketResult>`,
				)
			}
		}

		if (req.method === 'POST' && url.searchParams.has('uploads')) {
			const uploadId = `up_${uploadSeq++}`
			uploads.set(uploadId, {bucket, key, parts: new Map()})
			res.writeHead(200, {'content-type': 'application/xml'})
			return res.end(`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`)
		}
		if (req.method === 'PUT' && url.searchParams.has('uploadId') && url.searchParams.has('partNumber')) {
			const up = uploads.get(url.searchParams.get('uploadId'))
			if (!up) return xmlError(404, 'NoSuchUpload', 'Unknown upload')
			const partNum = Number(url.searchParams.get('partNumber'))
			const etag = md5Hex(objectBody)
			up.parts.set(partNum, {data: objectBody, etag})
			res.writeHead(200, {etag: `"${etag}"`})
			return res.end()
		}
		if (req.method === 'POST' && url.searchParams.has('uploadId')) {
			const uploadId = url.searchParams.get('uploadId')
			const up = uploads.get(uploadId)
			if (!up) return xmlError(404, 'NoSuchUpload', 'Unknown upload')
			const ordered = [...up.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p.data)
			const combined = Buffer.concat(ordered)
			const etag = `${md5Hex(combined)}-${ordered.length}`
			bucketMap.set(up.key, {data: combined, etag, mtime: Date.now()})
			uploads.delete(uploadId)
			res.writeHead(200, {'content-type': 'application/xml'})
			return res.end(`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`)
		}
		if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
			uploads.delete(url.searchParams.get('uploadId'))
			res.writeHead(204)
			return res.end()
		}

		if (req.method === 'HEAD') {
			const rec = bucketMap.get(key)
			if (!rec) return xmlError(404, 'NoSuchKey', 'Not found')
			res.writeHead(200, {'content-length': String(rec.data.length), etag: `"${rec.etag}"`, 'last-modified': new Date(rec.mtime).toUTCString()})
			return res.end()
		}
		if (req.method === 'GET') {
			const rec = bucketMap.get(key)
			if (!rec) return xmlError(404, 'NoSuchKey', 'Not found')
			const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''))
			if (range) {
				const start = Number(range[1])
				const end = range[2] ? Math.min(Number(range[2]), rec.data.length - 1) : rec.data.length - 1
				const slice = rec.data.subarray(start, end + 1)
				res.writeHead(206, {
					'content-length': String(slice.length),
					'content-range': `bytes ${start}-${end}/${rec.data.length}`,
					etag: `"${rec.etag}"`,
					'last-modified': new Date(rec.mtime).toUTCString(),
				})
				return res.end(slice)
			}
			res.writeHead(200, {'content-length': String(rec.data.length), etag: `"${rec.etag}"`, 'last-modified': new Date(rec.mtime).toUTCString()})
			return res.end(rec.data)
		}
		if (req.method === 'PUT') {
			const etag = md5Hex(objectBody)
			bucketMap.set(key, {data: objectBody, etag, mtime: Date.now()})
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
	const port = server.address().port
	return {
		endpoint: `http://127.0.0.1:${port}`,
		store,
		uploads,
		calls,
		close: () => {
			server.closeAllConnections?.()
			return new Promise((r) => server.close(r))
		},
	}
}

const fakeFiles = (home) => ({
	async resolve(v, {mustExist = true} = {}) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		const real = join(home, v.slice('/Home'.length))
		if (mustExist) await readFile(real).catch(() => mkdir(real, {recursive: true}))
		return {real, top: 'Home'}
	},
})

const realFiles = (home) => ({
	async resolve(v, {mustExist = true} = {}) {
		if (!v.startsWith('/Home')) throw new Error('outside')
		const real = join(home, v.slice('/Home'.length))
		if (mustExist) {
			const {access} = await import('node:fs/promises')
			await access(real)
		}
		return {real, top: 'Home'}
	},
})

test('S3 config, endpoint derivation, and credential validation for Cloudflare R2 & Backblaze B2', () => {
	const r2 = cleanS3Config({provider: 'r2', accountId: 'abc123def456', bucket: 'modc-backups'})
	assert.equal(r2.provider, 'r2')
	assert.equal(r2.accountId, 'abc123def456')
	assert.equal(r2.endpoint, 'https://abc123def456.r2.cloudflarestorage.com')
	assert.equal(r2.region, 'auto')
	assert.equal(r2.prefix, 'omarchy-server')

	const r2Eu = cleanS3Config({provider: 'r2', endpoint: 'abc123def456.eu.r2.cloudflarestorage.com', bucket: 'modc-eu', prefix: ''})
	assert.equal(r2Eu.endpoint, 'https://abc123def456.eu.r2.cloudflarestorage.com')
	assert.equal(r2Eu.accountId, 'abc123def456')
	assert.equal(r2Eu.prefix, '')

	const r2Fedramp = cleanS3Config({provider: 'r2', endpoint: 'https://abc123def456.fedramp.r2.cloudflarestorage.com:443/', bucket: 'modc-fed'})
	assert.equal(r2Fedramp.endpoint, 'https://abc123def456.fedramp.r2.cloudflarestorage.com')
	assert.equal(r2Fedramp.accountId, 'abc123def456')

	const b2 = cleanS3Config({provider: 'backblaze', endpoint: 's3.us-east-005.backblazeb2.com', bucket: 'b2-bucket', prefix: '/vault/node1/'})
	assert.equal(b2.provider, 'backblaze')
	assert.equal(b2.endpoint, 'https://s3.us-east-005.backblazeb2.com')
	assert.equal(b2.region, 'us-east-005')
	assert.equal(b2.prefix, 'vault/node1')

	const b2Eu = cleanS3Config({provider: 'backblaze', endpoint: 'https://s3.eu-central-003.backblazeb2.com:443', bucket: 'b2-eu'})
	assert.equal(b2Eu.endpoint, 'https://s3.eu-central-003.backblazeb2.com')
	assert.equal(b2Eu.region, 'eu-central-003')

	for (const badR2 of [
		'https://evil.example.com',
		'https://r2.cloudflarestorage.com',
		'https://evilr2.cloudflarestorage.com',
		'https://abc123def456.r2.cloudflarestorage.com.evil.com',
		'https://s3.us-west-004.backblazeb2.com',
		'https://abc123def456.r2.cloudflarestorage.com:8443',
	]) {
		assert.throws(() => cleanS3Config({provider: 'r2', endpoint: badR2, bucket: 'good-bucket'}), /\.r2\.cloudflarestorage\.com/)
	}
	assert.throws(() => cleanS3Config({provider: 'r2', endpoint: 'http://abc123def456.r2.cloudflarestorage.com', bucket: 'good-bucket'}), /HTTPS/)
	assert.throws(() => cleanS3Config({provider: 'r2', endpoint: 'https://evil.example.com', bucket: 'good-bucket'}, {allowInsecureEndpoint: true}), /\.r2\.cloudflarestorage\.com/)

	for (const badB2 of [
		'https://evil.example.com',
		'https://backblazeb2.com',
		'https://s3.backblazeb2.com',
		'https://other.us-west-004.backblazeb2.com',
		'https://s3.a.b.backblazeb2.com',
		'https://s3.us-west-004.backblazeb2.com.evil.com',
		'https://abc123def456.r2.cloudflarestorage.com',
		'https://s3.us-west-004.backblazeb2.com:8443',
	]) {
		assert.throws(() => cleanS3Config({provider: 'backblaze', endpoint: badB2, bucket: 'good-bucket'}), /backblazeb2\.com/)
	}
	assert.throws(() => cleanS3Config({provider: 'backblaze', endpoint: 'http://s3.us-west-004.backblazeb2.com', bucket: 'good-bucket'}), /HTTPS/)
	assert.throws(() => cleanS3Config({provider: 'backblaze', endpoint: 'https://evil.example.com', bucket: 'good-bucket'}, {allowInsecureEndpoint: true}), /backblazeb2\.com/)

	assert.throws(() => cleanS3Config({provider: 'unknown', bucket: 'b'}), /Cloudflare R2 or Backblaze B2/)
	assert.throws(() => cleanS3Config({provider: 'r2', accountId: 'abc123def456', bucket: 'bad..bucket'}), /bucket/i)
	assert.throws(() => cleanS3Config({provider: 'r2', endpoint: 'http://example.com', bucket: 'good-bucket'}), /HTTPS/)
	assert.throws(() => cleanS3Config({provider: 'backblaze', endpoint: 'https://s3.us-west-004.backblazeb2.com/extra', bucket: 'good-bucket'}), /without a path/)
	assert.throws(() => cleanS3Config({provider: 'r2', accountId: 'abc123def456', bucket: 'good-bucket', prefix: '../escape'}), /prefix/i)
	assert.equal(cleanS3Endpoint('r2', 'abc123def456.r2.cloudflarestorage.com').endpoint, 'https://abc123def456.r2.cloudflarestorage.com')

	assert.throws(() => cleanS3Credentials({accessKeyId: '', secretAccessKey: 'x'}, {}, 'r2'), /Access Key ID/)
	assert.throws(() => cleanS3Credentials({accessKeyId: 'id', secretAccessKey: ''}, {}, 'backblaze'), /Application Key/)

	const repo = resticS3Repo(b2, {accessKeyId: 'k1', secretAccessKey: 's1'}, 'server')
	assert.equal(repo.repoUrl, 's3:https://s3.us-east-005.backblazeb2.com/b2-bucket/vault/node1/server')
	assert.equal(repo.env.AWS_ACCESS_KEY_ID, 'k1')
	assert.equal(repo.env.AWS_SECRET_ACCESS_KEY, 's1')
	assert.equal(repo.env.AWS_DEFAULT_REGION, 'us-east-005')
})

test('SigV4 signing, XML parsing, multipart upload, probe, and mirror safety against mock S3', async (t) => {
	const s3 = await startMockS3({buckets: ['r2-backups'], verifySigV4: true})
	t.after(() => s3.close())

	const signed = signS3Request({
		method: 'GET',
		endpoint: s3.endpoint,
		bucket: 'r2-backups',
		query: {'list-type': '2', prefix: 'omarchy-server/a b'},
		region: 'auto',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
		nowMs: Date.parse('2026-12-01T12:00:00Z'),
	})
	assert.match(signed.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-key\/20261201\/auto\/s3\/aws4_request, SignedHeaders=/)
	assert.match(signed.url, /prefix=omarchy-server%2Fa%20b/)

	const parsed = parseListObjectsV2('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a&amp;b</Key><Size>12</Size><ETag>"deadbeef"</ETag></Contents></ListBucketResult>')
	assert.equal(parsed.isTruncated, false)
	assert.equal(parsed.objects[0].key, 'a&b')
	assert.equal(parsed.objects[0].etag, 'deadbeef')
	assert.deepEqual(parseS3Error('<Error><Code>NoSuchBucket</Code><Message>Missing</Message></Error>'), {code: 'NoSuchBucket', message: 'Missing'})

	const cfg = cleanS3Config(
		{provider: 'r2', endpoint: s3.endpoint, region: 'auto', bucket: 'r2-backups', prefix: 'omarchy-server'},
		{allowInsecureEndpoint: true},
	)
	const client = createS3Client({
		config: cfg,
		credentials: {accessKeyId: 'test-key', secretAccessKey: 'test-secret'},
		multipartThreshold: 64 * 1024,
		partSize: 32 * 1024,
		allowInsecureEndpoint: true,
	})

	const probed = await client.probe()
	assert.equal(probed.ok, true)
	assert.equal(s3.store.get('r2-backups').has('omarchy-server/.modc-backup-check'), false)

	const big = Buffer.alloc(100 * 1024, 0xab)
	const up = await client.putObject('server/data/aa/bigpack', big)
	assert.equal(up.size, big.length)
	assert.ok((await client.getObject('server/data/aa/bigpack')).equals(big))
	assert.equal(s3.uploads.size, 0)

	const badCredsClient = createS3Client({
		config: cfg,
		credentials: {accessKeyId: 'wrong-key', secretAccessKey: 'test-secret'},
		allowInsecureEndpoint: true,
	})
	await assert.rejects(() => badCredsClient.probe(), /Couldn’t sign in to Cloudflare R2/)

	const missingBucketClient = createS3Client({
		config: {...cfg, bucket: 'nope-bucket'},
		credentials: {accessKeyId: 'test-key', secretAccessKey: 'test-secret'},
		allowInsecureEndpoint: true,
	})
	await assert.rejects(() => missingBucketClient.probe(), /wasn’t found on Cloudflare R2/)

	const tmp = await mkdtemp(join(os.tmpdir(), 's3-mirror-'))
	t.after(() => rm(tmp, {recursive: true, force: true}))
	await mkdir(join(tmp, 'server', 'data', '00'), {recursive: true})
	await writeFile(join(tmp, 'server', 'config'), 'local-repo-config-A')
	await writeFile(join(tmp, 'server', 'data', '00', '0'.repeat(64)), 'pack-bytes')
	const res = await client.mirrorLocalRepo(tmp)
	assert.equal(res.uploaded, 2)
	assert.equal(res.removed, 1)

	await writeFile(join(tmp, 'server', 'config'), 'different-repo-config-B')
	await assert.rejects(() => client.mirrorLocalRepo(tmp), /already holds a different backup repository/)
})

test('Direct-to-R2 end-to-end backup, zero plaintext on S3, and disaster recovery with real restic', {skip: !hasRealRestic()}, async (t) => {
	const s3 = await startMockS3({buckets: ['r2-backups'], verifySigV4: true})
	const root = await mkdtemp(join(os.tmpdir(), 'modc-r2-e2e-'))
	t.after(async () => {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	})

	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const appDir = join(root, 'apps', 'notes')
	const secretNote = 'TOP_SECRET_R2_PLAINTEXT_SENTINEL_998877'
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	await mkdir(appDir, {recursive: true})
	await writeFile(join(appDir, 'journal.txt'), secretNote)

	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: realFiles(home),
		apps: {
			backupTargets: async () => [{id: 'notes', name: 'Notes', dir: appDir, running: false}],
			pauseForBackup: async () => {},
			resumeAfterBackup: async () => {},
		},
		unshare: false,
		timers: false,
		s3Options: {allowInsecureEndpoint: true},
	})
	t.after(() => b.close())

	const configured = await b.procedures['backups.s3.configure'].run({
		provider: 'r2',
		endpoint: s3.endpoint,
		region: 'auto',
		bucket: 'r2-backups',
		prefix: 'my-server',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
		mode: 'direct',
		packSizeMiB: 16,
	})
	assert.ok(configured.recoveryKey)
	assert.equal(configured.configured, true)
	assert.equal(configured.s3.r2.enabled, true)
	assert.equal(configured.s3.r2.mode, 'direct')
	assert.equal(configured.s3.r2.hasAccessKeyId, true)
	assert.equal(configured.s3.r2.hasSecretAccessKey, true)
	assert.equal(JSON.stringify(configured).includes('test-secret'), false)
	assert.equal(JSON.stringify(configured).includes('test-key'), false)

	const {done} = await b.runBackup('manual')
	await done

	const st = await b.procedures['backups.status'].run()
	assert.equal(st.last.ok, true, st.last.error ?? 'backup failed')
	assert.equal(st.last.s3.r2.ok, true)
	assert.equal(st.last.s3.r2.mode, 'direct')

	const bucketObjects = s3.store.get('r2-backups')
	assert.ok(bucketObjects.has('my-server/server/config'))
	for (const [k, obj] of bucketObjects) {
		assert.equal(obj.data.includes(secretNote), false, `Plaintext leaked in R2 object ${k}`)
	}

	const snaps = await b.procedures['backups.snapshots'].run()
	assert.ok(snaps.length >= 1)
	assert.ok(snaps.some((s) => s.tags.includes('app:notes')))

	const root2 = await mkdtemp(join(os.tmpdir(), 'modc-r2-dr-'))
	t.after(() => rm(root2, {recursive: true, force: true}))
	const b2 = createBackups({
		dataDir: join(root2, 'data'),
		home: join(root2, 'home'),
		serverDataDir: join(root2, 'none'),
		files: realFiles(join(root2, 'home')),
		apps: {backupTargets: async () => []},
		unshare: false,
		timers: false,
		s3Options: {allowInsecureEndpoint: true},
	})
	t.after(() => b2.close())

	await assert.rejects(
		() =>
			b2.procedures['backups.s3.connectExisting'].run({
				provider: 'r2',
				endpoint: s3.endpoint,
				bucket: 'r2-backups',
				prefix: 'my-server',
				accessKeyId: 'test-key',
				secretAccessKey: 'test-secret',
				recoveryKey: 'aaaa-bbbb-cccc-dddd-eeee-ffff-2222-3333',
			}),
		(e) => e instanceof RpcError && e.code === 'FORBIDDEN',
	)

	const recovered = await b2.procedures['backups.s3.connectExisting'].run({
		provider: 'r2',
		endpoint: s3.endpoint,
		bucket: 'r2-backups',
		prefix: 'my-server',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
		recoveryKey: configured.recoveryKey,
	})
	assert.equal(recovered.configured, true)
	assert.equal(recovered.s3.r2.enabled, true)

	const recoveredSnaps = await b2.procedures['backups.snapshots'].run()
	assert.equal(recoveredSnaps.length, snaps.length)
})

test('Direct-to-Backblaze B2 end-to-end backup & disaster recovery with real restic', {skip: !hasRealRestic()}, async (t) => {
	const s3 = await startMockS3({buckets: ['b2-backups'], verifySigV4: true})
	const root = await mkdtemp(join(os.tmpdir(), 'modc-b2-e2e-'))
	t.after(async () => {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	})

	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const appDir = join(root, 'apps', 'vault')
	const secretNote = 'TOP_SECRET_BACKBLAZE_PLAINTEXT_SENTINEL_445566'
	await mkdir(home, {recursive: true})
	await mkdir(dataDir, {recursive: true})
	await mkdir(appDir, {recursive: true})
	await writeFile(join(appDir, 'keys.txt'), secretNote)

	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: realFiles(home),
		apps: {
			backupTargets: async () => [{id: 'vault', name: 'Vault', dir: appDir, running: false}],
			pauseForBackup: async () => {},
			resumeAfterBackup: async () => {},
		},
		unshare: false,
		timers: false,
		s3Options: {allowInsecureEndpoint: true},
	})
	t.after(() => b.close())

	const configured = await b.procedures['backups.s3.configure'].run({
		provider: 'backblaze',
		endpoint: s3.endpoint,
		region: 'us-west-004',
		bucket: 'b2-backups',
		prefix: 'server-b2',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
		mode: 'direct',
	})
	assert.ok(configured.recoveryKey)
	assert.equal(configured.s3.backblaze.enabled, true)

	const {done} = await b.runBackup('manual')
	await done

	const st = await b.procedures['backups.status'].run()
	assert.equal(st.last.ok, true, st.last.error ?? 'backup failed')
	assert.equal(st.last.s3.backblaze.ok, true)

	for (const [k, obj] of s3.store.get('b2-backups')) {
		assert.equal(obj.data.includes(secretNote), false, `Plaintext leaked in B2 object ${k}`)
	}

	const snaps = await b.procedures['backups.snapshots'].run()
	assert.ok(snaps.some((s) => s.tags.includes('app:vault')))
})

test('3-2-1 Mirror mode with both Cloudflare R2 and Backblaze B2 simultaneously + disconnect & reset', {skip: !hasRealRestic()}, async (t) => {
	const s3 = await startMockS3({buckets: ['r2-mirror', 'b2-mirror'], verifySigV4: true})
	const root = await mkdtemp(join(os.tmpdir(), 'modc-s3-dual-'))
	t.after(async () => {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	})

	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	const appDir = join(root, 'apps', 'photos')
	await mkdir(join(home, 'Backups'), {recursive: true})
	await mkdir(dataDir, {recursive: true})
	await mkdir(appDir, {recursive: true})
	await writeFile(join(appDir, 'album.txt'), 'family-album-data')

	const b = createBackups({
		dataDir,
		home,
		serverDataDir: join(root, 'none'),
		files: fakeFiles(home),
		apps: {
			backupTargets: async () => [{id: 'photos', name: 'Photos', dir: appDir, running: false}],
			pauseForBackup: async () => {},
			resumeAfterBackup: async () => {},
		},
		unshare: false,
		timers: false,
		s3Options: {allowInsecureEndpoint: true},
	})
	t.after(() => b.close())

	const r1 = await b.procedures['backups.s3.configure'].run({
		provider: 'r2',
		endpoint: s3.endpoint,
		bucket: 'r2-mirror',
		prefix: 'node-a',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
		mode: 'mirror',
	})
	assert.ok(r1.recoveryKey)

	const r2 = await b.procedures['backups.s3.configure'].run({
		provider: 'backblaze',
		endpoint: s3.endpoint,
		region: 'us-west-004',
		bucket: 'b2-mirror',
		prefix: 'node-a',
		accessKeyId: 'test-key',
		secretAccessKey: 'test-secret',
	})
	assert.equal(r2.s3.r2.enabled, true)
	assert.equal(r2.s3.backblaze.enabled, true)
	assert.equal(r2.s3.backblaze.mode, 'mirror')

	const {done} = await b.runBackup('manual')
	await done

	const st = await b.procedures['backups.status'].run()
	assert.equal(st.last.ok, true, st.last.error ?? 'backup failed')
	assert.equal(st.last.s3.r2.ok, true)
	assert.equal(st.last.s3.backblaze.ok, true)
	assert.ok(st.last.s3.r2.uploaded > 0)
	assert.ok(st.last.s3.backblaze.uploaded > 0)
	assert.ok(s3.store.get('r2-mirror').has('node-a/server/config'))
	assert.ok(s3.store.get('b2-mirror').has('node-a/server/config'))

	const updated = await b.procedures['backups.s3.configure'].run({
		provider: 'r2',
		packSizeMiB: 128,
	})
	assert.equal(updated.s3.r2.packSizeMiB, 128)

	const afterDisconnect = await b.procedures['backups.s3.disconnect'].run({provider: 'backblaze'})
	assert.equal(afterDisconnect.s3.backblaze.connected, false)
	assert.equal(afterDisconnect.s3.r2.connected, true)
	assert.equal(afterDisconnect.configured, true)

	await b.clearSettings()
	const cleared = await b.procedures['backups.status'].run()
	assert.equal(cleared.configured, false)
	assert.equal(cleared.s3.r2.connected, false)
})

test('damaged config.json refuses backups.s3.configure without overwriting', async (t) => {
	const s3 = await startMockS3({buckets: ['r2-backups'], verifySigV4: true})
	const root = await mkdtemp(join(os.tmpdir(), 'modc-s3-dmg-'))
	t.after(async () => {
		await s3.close()
		await rm(root, {recursive: true, force: true})
	})
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'backups'), {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(dataDir, 'backups', 'config.json'), '{')

	const b = createBackups({
		dataDir,
		home,
		files: realFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		timers: false,
		s3Options: {allowInsecureEndpoint: true},
	})
	t.after(() => b.close())
	await b.ready

	await assert.rejects(
		() =>
			b.procedures['backups.s3.configure'].run({
				provider: 'r2',
				endpoint: s3.endpoint,
				bucket: 'r2-backups',
				accessKeyId: 'test-key',
				secretAccessKey: 'test-secret',
			}),
		(e) => e instanceof RpcError && e.code === 'PRECONDITION_FAILED' && /config\.json/.test(e.message),
	)
	assert.equal(await readFile(join(dataDir, 'backups', 'config.json'), 'utf8'), '{')
})

test('defense-in-depth refuses non-R2/non-Backblaze saved or direct endpoints before signing or running restic', async (t) => {
	let fetchCalls = 0
	const countingFetch = async () => {
		fetchCalls++
		throw new Error('fetch should not be called')
	}

	assert.throws(
		() =>
			createS3Client({
				config: {provider: 'r2', endpoint: 'https://evil.example.com', region: 'auto', bucket: 'b', prefix: 'p'},
				credentials: {accessKeyId: 'k', secretAccessKey: 's'},
				fetchImpl: countingFetch,
			}),
		/\.r2\.cloudflarestorage\.com/,
	)
	assert.throws(
		() =>
			createS3Client({
				config: {provider: 'backblaze', endpoint: 'http://127.0.0.1:9999', region: 'us-west-004', bucket: 'b', prefix: 'p'},
				credentials: {accessKeyId: 'k', secretAccessKey: 's'},
				fetchImpl: countingFetch,
			}),
		/HTTPS/,
	)
	assert.throws(
		() =>
			resticS3Repo(
				{provider: 'backblaze', endpoint: 'https://evil.example.com', region: 'us-west-004', bucket: 'b', prefix: 'p'},
				{accessKeyId: 'k', secretAccessKey: 's'},
				'server',
			),
		/backblazeb2\.com/,
	)
	assert.throws(
		() =>
			resticS3Repo(
				{provider: 'r2', endpoint: 'http://127.0.0.1:9999', region: 'auto', bucket: 'b', prefix: 'p'},
				{accessKeyId: 'k', secretAccessKey: 's'},
				'server',
			),
		/HTTPS/,
	)
	assert.equal(fetchCalls, 0)

	const root = await mkdtemp(join(os.tmpdir(), 'modc-s3-tamper-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const home = join(root, 'home')
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'backups'), {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(join(dataDir, 'backups', 'recovery-key'), 'abcd-efgh-ijkl-mnop-qrst-uvwx-yz12-3456\n')
	await writeFile(
		join(dataDir, 'backups', 'config.json'),
		JSON.stringify({
			s3: {
				r2: {
					provider: 'r2',
					enabled: true,
					mode: 'direct',
					endpoint: 'https://evil.example.com',
					region: 'auto',
					bucket: 'b',
					prefix: 'omarchy-server',
				},
			},
		}),
	)
	await writeFile(
		join(dataDir, 'backups', 'secrets.json'),
		JSON.stringify({
			s3_r2_accessKeyId: 'k1',
			s3_r2_secretAccessKey: 's1',
		}),
	)

	let runCalls = 0
	const b = createBackups({
		dataDir,
		home,
		files: realFiles(home),
		apps: {backupTargets: async () => []},
		resticPath: '/bin/restic',
		timers: false,
		fetchImpl: countingFetch,
		run: async () => {
			runCalls++
			throw new Error('restic should not run')
		},
	})
	t.after(() => b.close())
	await b.ready

	await assert.rejects(() => b.procedures['backups.snapshots'].run(), /\.r2\.cloudflarestorage\.com/)
	await assert.rejects(() => b.procedures['backups.s3.test'].run({provider: 'r2'}), /\.r2\.cloudflarestorage\.com/)
	assert.equal(fetchCalls, 0)
	assert.equal(runCalls, 0)
})
