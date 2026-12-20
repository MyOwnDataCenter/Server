// Zero-dependency S3-compatible client (AWS Signature Version 4) for Cloudflare R2 & Backblaze B2.
//
// Security & scale design:
// - All backup data is encrypted locally by restic (AES-256-CTR + Poly1305) BEFORE leaving this server.
//   Cloudflare R2 and Backblaze B2 only ever receive opaque content-addressed encrypted blobs.
// - Supports both Direct-to-S3 mode (via restic's native `s3:` backend, zero duplicate local disk)
//   and 3-2-1 Mirror mode (syncs the local encrypted repository tree to R2 / B2 over HTTPS).
// - Uses path-style S3 requests signed with AWS SigV4 using Node's built-in `node:crypto`,
//   S3 Multipart Upload for large pack files, and retry/backoff on 429/5xx/network errors.
import {createHash, createHmac} from 'node:crypto'
import {open, readFile, readdir, stat} from 'node:fs/promises'
import {join} from 'node:path'

import {isNetworkError} from './fetch-error.mjs'
import {RpcError} from './rpc.mjs'

export const S3_PROVIDERS = ['r2', 'backblaze']

export const S3_PROVIDER_INFO = {
	r2: {
		id: 'r2',
		label: 'Cloudflare R2',
		shortLabel: 'R2',
		defaultRegion: 'auto',
		defaultPrefix: 'omarchy-server',
	},
	backblaze: {
		id: 'backblaze',
		label: 'Backblaze B2',
		shortLabel: 'Backblaze B2',
		defaultRegion: 'us-west-004',
		defaultPrefix: 'omarchy-server',
	},
}

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const BUCKET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,61}[a-zA-Z0-9]$/
const ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{4,61}[a-zA-Z0-9]$/
const REGION_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const PREFIX_SEG_RE = /^[^\\:*?"<>|\x00-\x1f]{1,100}$/
const R2_ENDPOINT_RE = new RegExp(`^https:\\/\\/(${DNS_LABEL})(?:\\.${DNS_LABEL})*\\.r2\\.cloudflarestorage\\.com$`, 'i')
const B2_ENDPOINT_RE = new RegExp(`^https:\\/\\/s3\\.(${DNS_LABEL})\\.backblazeb2\\.com$`, 'i')

const clampInt = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d)
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()
const hmacHex = (key, data) => createHmac('sha256', key).update(data).digest('hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function cleanS3Provider(provider) {
	const clean = String(provider ?? '').trim().toLowerCase()
	if (clean === 'r2' || clean === 'backblaze') return clean
	throw new RpcError('BAD_REQUEST', 'Choose Cloudflare R2 or Backblaze B2')
}

export function s3ProviderLabel(provider) {
	return S3_PROVIDER_INFO[cleanS3Provider(provider)].label
}

function keyLabelsFor(provider) {
	return provider === 'backblaze' ? 'Application Key ID and Application Key' : 'Access Key ID and Secret Access Key'
}

export function cleanS3Prefix(raw, fallback = 'omarchy-server') {
	if (raw === undefined || raw === null) return fallback
	const trimmed = String(raw).trim().replace(/^\/+|\/+$/g, '')
	if (!trimmed) return ''
	const parts = trimmed.split('/')
	if (parts.length > 6 || parts.some((p) => !p || p === '.' || p === '..' || !PREFIX_SEG_RE.test(p))) {
		throw new RpcError('BAD_REQUEST', 'Use a simple folder prefix like omarchy-server (up to 6 levels, no special characters)')
	}
	return parts.join('/')
}

export function cleanS3Endpoint(provider, rawEndpoint, {allowInsecureEndpoint = false} = {}) {
	const p = cleanS3Provider(provider)
	const label = S3_PROVIDER_INFO[p].label
	let raw = String(rawEndpoint ?? '').trim().replace(/\/+$/, '')
	if (!raw) throw new RpcError('BAD_REQUEST', `Enter a valid ${label} endpoint URL`)
	if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
	if (/[\s\x00-\x1f]/.test(raw)) {
		throw new RpcError('BAD_REQUEST', `Enter a valid ${label} endpoint URL`)
	}

	let u
	try {
		u = new URL(raw)
	} catch {
		throw new RpcError('BAD_REQUEST', `Enter a valid ${label} endpoint URL`)
	}

	const isLocalHttp = allowInsecureEndpoint && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
	if (u.protocol !== 'https:' && !isLocalHttp) {
		throw new RpcError('BAD_REQUEST', `The ${label} endpoint must use HTTPS`)
	}
	if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
		throw new RpcError('BAD_REQUEST', `Enter just the ${label} endpoint host (without a path or query string)`)
	}
	const endpoint = `${u.protocol}//${u.host}`
	if (isLocalHttp) return {endpoint, accountId: '', region: ''}
	if (u.port) {
		throw new RpcError('BAD_REQUEST', p === 'r2' ? 'Use a Cloudflare R2 endpoint ending in .r2.cloudflarestorage.com' : 'Use a Backblaze B2 S3 endpoint like s3.us-west-004.backblazeb2.com')
	}

	if (p === 'r2') {
		const m = R2_ENDPOINT_RE.exec(endpoint)
		if (!m) {
			throw new RpcError('BAD_REQUEST', 'Use a Cloudflare R2 endpoint ending in .r2.cloudflarestorage.com')
		}
		return {endpoint, accountId: m[1], region: ''}
	}

	const m = B2_ENDPOINT_RE.exec(endpoint)
	if (!m) {
		throw new RpcError('BAD_REQUEST', 'Use a Backblaze B2 S3 endpoint like s3.us-west-004.backblazeb2.com')
	}
	return {endpoint, accountId: '', region: m[1].toLowerCase()}
}

export function cleanS3Config(input = {}, {allowInsecureEndpoint = false} = {}) {
	const provider = cleanS3Provider(input.provider)
	const info = S3_PROVIDER_INFO[provider]
	const label = info.label

	let accountId = String(input.accountId ?? '').trim()
	if (accountId && !ACCOUNT_ID_RE.test(accountId)) {
		throw new RpcError('BAD_REQUEST', 'Enter a valid Cloudflare Account ID')
	}

	let rawEndpoint = String(input.endpoint ?? '').trim().replace(/\/+$/, '')
	if (!rawEndpoint) {
		if (provider === 'r2') {
			if (!accountId) throw new RpcError('BAD_REQUEST', 'Enter your Cloudflare Account ID or R2 S3 endpoint')
			rawEndpoint = `https://${accountId}.r2.cloudflarestorage.com`
		} else {
			const r = String(input.region ?? '').trim().toLowerCase()
			if (!r) throw new RpcError('BAD_REQUEST', 'Enter your Backblaze B2 S3 endpoint (e.g. s3.us-west-004.backblazeb2.com)')
			if (!REGION_RE.test(r)) throw new RpcError('BAD_REQUEST', 'Enter a valid Backblaze B2 region')
			rawEndpoint = `https://s3.${r}.backblazeb2.com`
		}
	}

	const checked = cleanS3Endpoint(provider, rawEndpoint, {allowInsecureEndpoint})
	const endpoint = checked.endpoint
	if (provider === 'r2' && !accountId && checked.accountId) accountId = checked.accountId

	let region = String(input.region ?? '').trim().toLowerCase()
	if (!region) {
		region = provider === 'backblaze' && checked.region ? checked.region : info.defaultRegion
	}
	if (!REGION_RE.test(region)) {
		throw new RpcError('BAD_REQUEST', `Enter a valid ${label} region`)
	}

	const bucket = String(input.bucket ?? '').trim()
	if (!BUCKET_RE.test(bucket) || bucket.includes('..')) {
		throw new RpcError('BAD_REQUEST', `Enter a valid ${label} bucket name`)
	}

	const prefix = cleanS3Prefix(input.prefix, info.defaultPrefix)
	const packSizeMiB = input.packSizeMiB !== undefined ? clampInt(Number(input.packSizeMiB), 16, 128, 64) : 64
	const mode = input.mode === 'mirror' || input.mode === 'direct' ? input.mode : undefined

	return {
		provider,
		...(accountId ? {accountId} : {}),
		endpoint,
		region,
		bucket,
		prefix,
		packSizeMiB,
		...(mode ? {mode} : {}),
	}
}

export function cleanS3Credentials(input = {}, fallback = {}, provider = 'r2') {
	const p = cleanS3Provider(provider)
	const idLabel = p === 'backblaze' ? 'Application Key ID' : 'Access Key ID'
	const secLabel = p === 'backblaze' ? 'Application Key' : 'Secret Access Key'

	const accessKeyId = input.accessKeyId !== undefined && String(input.accessKeyId).trim() !== ''
		? String(input.accessKeyId).trim()
		: String(fallback.accessKeyId ?? '').trim()
	if (!accessKeyId) throw new RpcError('BAD_REQUEST', `Enter your ${s3ProviderLabel(p)} ${idLabel}`)
	if (accessKeyId.length > 256 || /[\s\x00-\x1f]/.test(accessKeyId)) {
		throw new RpcError('BAD_REQUEST', `That ${idLabel} isn’t valid`)
	}

	const secretAccessKey = input.secretAccessKey !== undefined && String(input.secretAccessKey).trim() !== ''
		? String(input.secretAccessKey).trim()
		: String(fallback.secretAccessKey ?? '').trim()
	if (!secretAccessKey) throw new RpcError('BAD_REQUEST', `Enter your ${s3ProviderLabel(p)} ${secLabel}`)
	if (secretAccessKey.length > 512 || /[\r\n\x00-\x1f]/.test(secretAccessKey)) {
		throw new RpcError('BAD_REQUEST', `That ${secLabel} isn’t valid`)
	}

	return {accessKeyId, secretAccessKey}
}

export function resticS3Repo(cfg, creds, subPrefix = 'server', {allowInsecureEndpoint = false} = {}) {
	const {endpoint} = cleanS3Endpoint(cfg?.provider, cfg?.endpoint, {allowInsecureEndpoint})
	const fullPrefix = [cfg.prefix, subPrefix].filter(Boolean).join('/')
	const repoUrl = fullPrefix ? `s3:${endpoint}/${cfg.bucket}/${fullPrefix}` : `s3:${endpoint}/${cfg.bucket}`
	const env = {
		AWS_ACCESS_KEY_ID: creds.accessKeyId,
		AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
		AWS_DEFAULT_REGION: cfg.region,
	}
	return {repoUrl, env}
}

// RFC 3986 percent-encoding required by AWS Signature Version 4.
export function encodeS3Uri(str) {
	return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function formatAmzDate(ms) {
	const iso = new Date(ms).toISOString()
	const dateStamp = iso.slice(0, 10).replace(/-/g, '')
	const amzDate = `${dateStamp}T${iso.slice(11, 19).replace(/:/g, '')}Z`
	return {dateStamp, amzDate}
}

export function signS3Request({
	method,
	endpoint,
	bucket,
	key = '',
	query = {},
	headers = {},
	body = null,
	region = 'auto',
	accessKeyId,
	secretAccessKey,
	nowMs = Date.now(),
}) {
	const u = new URL(endpoint)
	const cleanKey = String(key ?? '').replace(/^\/+/, '')
	const encodedKey = cleanKey ? cleanKey.split('/').map(encodeS3Uri).join('/') : ''
	const canonicalUri = encodedKey ? `/${encodeS3Uri(bucket)}/${encodedKey}` : `/${encodeS3Uri(bucket)}`

	const queryEntries = []
	for (const [k, v] of Object.entries(query)) {
		if (v === undefined || v === null) continue
		queryEntries.push([encodeS3Uri(k), encodeS3Uri(String(v))])
	}
	queryEntries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
	const canonicalQueryString = queryEntries.map(([k, v]) => `${k}=${v}`).join('&')

	const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body)
	const payloadHash = bodyBuf && bodyBuf.length > 0 ? sha256Hex(bodyBuf) : EMPTY_SHA256
	const {dateStamp, amzDate} = formatAmzDate(nowMs)

	const normalizedHeaders = new Map()
	for (const [k, v] of Object.entries(headers)) {
		if (v === undefined || v === null) continue
		normalizedHeaders.set(k.toLowerCase(), String(v).trim().replace(/\s+/g, ' '))
	}
	normalizedHeaders.set('host', u.host)
	normalizedHeaders.set('x-amz-content-sha256', payloadHash)
	normalizedHeaders.set('x-amz-date', amzDate)

	const headerKeys = [...normalizedHeaders.keys()].sort()
	const canonicalHeaders = headerKeys.map((k) => `${k}:${normalizedHeaders.get(k)}\n`).join('')
	const signedHeaders = headerKeys.join(';')

	const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQueryString, canonicalHeaders, signedHeaders, payloadHash].join('\n')
	const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
	const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n')

	const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp)
	const kRegion = hmac(kDate, region)
	const kService = hmac(kRegion, 's3')
	const kSigning = hmac(kService, 'aws4_request')
	const signature = hmacHex(kSigning, stringToSign)

	const outHeaders = {}
	for (const k of headerKeys) outHeaders[k] = normalizedHeaders.get(k)
	outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

	const url = `${endpoint}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`
	return {url, headers: outHeaders, body: bodyBuf}
}

export function unescapeXml(str) {
	return String(str ?? '')
		.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')
}

export function escapeXml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;')
}

function xmlTag(xml, tag) {
	const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`).exec(xml)
	return m ? unescapeXml(m[1]) : ''
}

export function parseListObjectsV2(xml) {
	const text = String(xml ?? '')
	const isTruncated = xmlTag(text, 'IsTruncated').trim().toLowerCase() === 'true'
	const nextToken = xmlTag(text, 'NextContinuationToken').trim() || null
	const objects = []
	for (const m of text.matchAll(/<Contents\b[^>]*>([\s\S]*?)<\/Contents>/g)) {
		const block = m[1]
		const key = xmlTag(block, 'Key')
		if (!key) continue
		const size = Number(xmlTag(block, 'Size')) || 0
		const etag = xmlTag(block, 'ETag').trim().replace(/^"+|"+$/g, '')
		objects.push({key, size, etag})
	}
	return {isTruncated, nextToken, objects}
}

export function parseS3Error(xml) {
	const text = String(xml ?? '')
	const code = xmlTag(text, 'Code').trim()
	const message = xmlTag(text, 'Message').trim()
	return {code, message}
}

function friendlyS3Error(status, bodyText, {provider, bucket}) {
	const label = s3ProviderLabel(provider)
	const {code, message} = parseS3Error(bodyText)
	if (code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch' || code === 'InvalidToken' || code === 'UnauthorizedAccess' || status === 401) {
		return new RpcError('PRECONDITION_FAILED', `Couldn’t sign in to ${label}. Check your ${keyLabelsFor(provider)}.`)
	}
	if (code === 'NoSuchBucket') {
		return new RpcError('PRECONDITION_FAILED', `The bucket “${bucket}” wasn’t found on ${label}. Create the bucket first, or check its name.`)
	}
	if (code === 'AccessDenied' || status === 403) {
		return new RpcError('PRECONDITION_FAILED', `This ${label} key doesn’t have permission to read, write, and delete in “${bucket}”.`)
	}
	if (code === 'AuthorizationHeaderMalformed' || code === 'PermanentRedirect' || code === 'IllegalLocationConstraintException') {
		return new RpcError('PRECONDITION_FAILED', `The ${label} endpoint or region doesn’t match bucket “${bucket}”. Check the endpoint URL and region.`)
	}
	const detail = message || code || `HTTP ${status}`
	const err = new RpcError('PRECONDITION_FAILED', `${label} error (${status}): ${detail}`)
	err.s3Code = code
	err.status = status
	err.retryable = status === 429 || (status >= 500 && status <= 599) || code === 'SlowDown' || code === 'InternalError'
	return err
}

const ORDER = ['data', 'keys', 'index', 'snapshots', 'config']
const partOf = (p) => {
	const parts = p.split('/')
	return parts[0] === 'server' ? parts[1] : parts[0] === 'computers' ? parts[2] : parts[0]
}
const rankOf = (p) => ORDER.indexOf(partOf(p))
async function heldComputerIds(localRoot) {
	const held = new Set()
	for (const name of await readdir(join(localRoot, 'computers')).catch(() => [])) {
		const mark = await stat(join(localRoot, 'computers', name, '.remote')).catch(() => null)
		const cfg = await stat(join(localRoot, 'computers', name, 'config')).catch(() => null)
		if (mark?.isFile() && !cfg) held.add(name)
	}
	return held
}
const heldRemoteStore = (path, held) => {
	const m = /^computers\/([^/]+)\//.exec(path)
	return !!(m && held.has(m[1]))
}

async function walkLocalFiles(root) {
	const out = new Map()
	const walk = async (dir, prefix = '') => {
		// A folder that is gone is empty. One that cannot be read must abort so remote data is never deleted.
		const entries = await readdir(dir, {withFileTypes: true}).catch((error) => {
			if (error?.code === 'ENOENT') return []
			throw new RpcError('PRECONDITION_FAILED', `Couldn’t read the backup folder ${prefix || '.'}, so the remote copy wasn’t changed (${error?.code ?? error?.message}).`)
		})
		for (const ent of entries) {
			const rel = prefix ? `${prefix}/${ent.name}` : ent.name
			const full = join(dir, ent.name)
			if (ent.isDirectory()) await walk(full, rel)
			else if (ent.isFile() && !ent.name.endsWith('.tmp')) {
				const st = await stat(full).catch(() => null)
				if (st) out.set(rel, st.size)
			}
		}
	}
	await walk(root)
	return out
}

export function createS3Client({
	config,
	credentials,
	fetchImpl = globalThis.fetch,
	now = () => Date.now(),
	multipartThreshold = 32 * 1024 * 1024,
	partSize = 16 * 1024 * 1024,
	allowInsecureEndpoint = false,
} = {}) {
	const provider = cleanS3Provider(config?.provider)
	const {endpoint} = cleanS3Endpoint(provider, config?.endpoint, {allowInsecureEndpoint})
	const label = s3ProviderLabel(provider)
	const prefix = String(config?.prefix ?? '').replace(/^\/+|\/+$/g, '')

	const fullKey = (relPath) => {
		const clean = String(relPath ?? '').replace(/^\/+/, '')
		if (!prefix) return clean
		return clean ? `${prefix}/${clean}` : prefix
	}

	const stripPrefix = (key) => {
		if (!prefix) return key
		if (key === prefix) return ''
		return key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : null
	}

	async function s3Fetch(
		{method, key = '', query = {}, headers = {}, body = null},
		{timeoutMs = 120_000, expectStatus = [200], retries = 3} = {},
	) {
		const maxAttempts = retries + 1
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const signed = signS3Request({
				method,
				endpoint,
				bucket: config.bucket,
				key,
				query,
				headers,
				body,
				region: config.region,
				accessKeyId: credentials.accessKeyId,
				secretAccessKey: credentials.secretAccessKey,
				nowMs: now(),
			})
			let res
			try {
				res = await fetchImpl(signed.url, {
					method: method.toUpperCase(),
					headers: signed.headers,
					redirect: 'manual',
					...(signed.body !== null ? {body: signed.body} : {}),
					signal: AbortSignal.timeout(timeoutMs),
				})
			} catch (err) {
				if (attempt < maxAttempts && isNetworkError(err)) {
					await sleep(Math.min(8000, 300 * 2 ** (attempt - 1)))
					continue
				}
				throw new RpcError('PRECONDITION_FAILED', `Couldn’t reach ${label} (${endpoint}): ${err?.message || 'network error'}`)
			}
			if (expectStatus.includes(res.status)) return res
			const text = await res.text().catch(() => '')
			const err = friendlyS3Error(res.status, text, {provider, bucket: config.bucket})
			if (attempt < maxAttempts && err.retryable) {
				await sleep(Math.min(8000, 400 * 2 ** (attempt - 1)))
				continue
			}
			throw err
		}
	}

	async function headObject(relPath) {
		const res = await s3Fetch(
			{method: 'HEAD', key: fullKey(relPath)},
			{timeoutMs: 30_000, expectStatus: [200, 404]},
		)
		await res.arrayBuffer().catch(() => {})
		if (res.status === 404) return {exists: false}
		return {
			exists: true,
			size: Number(res.headers.get('content-length') ?? 0),
			etag: String(res.headers.get('etag') ?? '').replace(/^"+|"+$/g, ''),
		}
	}

	async function existsObject(relPath) {
		return (await headObject(relPath)).exists
	}

	async function getObject(relPath) {
		const res = await s3Fetch(
			{method: 'GET', key: fullKey(relPath)},
			{timeoutMs: 10 * 60_000, expectStatus: [200]},
		)
		return Buffer.from(await res.arrayBuffer())
	}

	async function uploadMultipart(key, source, totalSize, onBytes) {
		const initRes = await s3Fetch(
			{method: 'POST', key, query: {uploads: ''}},
			{timeoutMs: 60_000, expectStatus: [200]},
		)
		const initXml = await initRes.text()
		const uploadId = xmlTag(initXml, 'UploadId').trim()
		if (!uploadId) throw new RpcError('PRECONDITION_FAILED', `${label} didn’t return an upload ID`)

		const parts = []
		let fh = null
		try {
			if (typeof source === 'string') fh = await open(source, 'r')
			let offset = 0
			let partNumber = 1
			while (offset < totalSize) {
				const len = Math.min(partSize, totalSize - offset)
				let slice
				if (fh) {
					slice = Buffer.allocUnsafe(len)
					let readTotal = 0
					while (readTotal < len) {
						const {bytesRead} = await fh.read(slice, readTotal, len - readTotal, offset + readTotal)
						if (bytesRead <= 0) break
						readTotal += bytesRead
					}
					if (readTotal !== len) slice = slice.subarray(0, readTotal)
				} else {
					slice = source.subarray(offset, offset + len)
				}
				const partRes = await s3Fetch(
					{
						method: 'PUT',
						key,
						query: {partNumber: String(partNumber), uploadId},
						headers: {'content-type': 'application/octet-stream', 'content-length': String(slice.length)},
						body: slice,
					},
					{timeoutMs: 180_000, expectStatus: [200]},
				)
				await partRes.arrayBuffer().catch(() => {})
				const etag = String(partRes.headers.get('etag') ?? '').trim()
				if (!etag) throw new RpcError('PRECONDITION_FAILED', `${label} didn’t confirm part ${partNumber}`)
				parts.push({partNumber, etag})
				offset += slice.length
				partNumber++
				if (onBytes) onBytes(slice.length)
			}
			const completeBody = `<CompleteMultipartUpload>${parts
				.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
				.join('')}</CompleteMultipartUpload>`
			const doneRes = await s3Fetch(
				{
					method: 'POST',
					key,
					query: {uploadId},
					headers: {'content-type': 'application/xml'},
					body: completeBody,
				},
				{timeoutMs: 60_000, expectStatus: [200]},
			)
			const doneXml = await doneRes.text()
			const etag = xmlTag(doneXml, 'ETag').trim().replace(/^"+|"+$/g, '')
			return {size: totalSize, etag}
		} catch (err) {
			await s3Fetch({method: 'DELETE', key, query: {uploadId}}, {timeoutMs: 15_000, expectStatus: [200, 204, 404], retries: 0}).catch(() => {})
			throw err
		} finally {
			await fh?.close().catch(() => {})
		}
	}

	async function putObject(relPath, source, {size = null, onBytes = null} = {}) {
		const key = fullKey(relPath)
		const totalSize = size ?? (typeof source === 'string' ? (await stat(source)).size : source.length)
		if (totalSize > multipartThreshold) {
			return uploadMultipart(key, source, totalSize, onBytes)
		}
		const buf = typeof source === 'string' ? await readFile(source) : Buffer.isBuffer(source) ? source : Buffer.from(source)
		const res = await s3Fetch(
			{
				method: 'PUT',
				key,
				headers: {'content-type': 'application/octet-stream', 'content-length': String(buf.length)},
				body: buf,
			},
			{timeoutMs: 180_000, expectStatus: [200, 201]},
		)
		await res.arrayBuffer().catch(() => {})
		if (onBytes) onBytes(buf.length)
		const etag = String(res.headers.get('etag') ?? '').replace(/^"+|"+$/g, '')
		return {size: buf.length, etag}
	}

	async function deleteObject(relPath) {
		const res = await s3Fetch(
			{method: 'DELETE', key: fullKey(relPath)},
			{timeoutMs: 30_000, expectStatus: [200, 204, 404]},
		)
		await res.arrayBuffer().catch(() => {})
		return res.status !== 404
	}

	async function listObjects(subPrefix = '') {
		const out = new Map()
		const cleanSub = String(subPrefix ?? '').replace(/^\/+|\/+$/g, '')
		const listPrefix = fullKey(cleanSub)
		let token = null
		for (;;) {
			const query = {
				'list-type': '2',
				'max-keys': '1000',
				...(listPrefix ? {prefix: listPrefix} : {}),
				...(token ? {'continuation-token': token} : {}),
			}
			const res = await s3Fetch({method: 'GET', query}, {timeoutMs: 60_000, expectStatus: [200]})
			const xml = await res.text()
			const page = parseListObjectsV2(xml)
			for (const obj of page.objects) {
				const rel = stripPrefix(obj.key)
				if (rel !== null) out.set(rel, {size: obj.size, etag: obj.etag})
			}
			if (!page.isTruncated || !page.nextToken) break
			token = page.nextToken
		}
		return out
	}

	async function probe() {
		const probePath = '.modc-backup-check'
		const payload = Buffer.from(`My Own Data Center backup check ${now()}\n`)
		await putObject(probePath, payload)
		try {
			const back = await getObject(probePath)
			if (!back.equals(payload)) {
				throw new RpcError('PRECONDITION_FAILED', `${label} check file didn’t match when read back`)
			}
		} finally {
			await deleteObject(probePath).catch(() => {})
		}
		return {ok: true, provider, bucket: config.bucket, endpoint: config.endpoint, region: config.region}
	}

	async function mirrorLocalRepo(localRoot, {onProgress = () => {}, concurrency = 4, prefix: subPrefix = ''} = {}) {
		const cleanSub = String(subPrefix ?? '').replace(/^\/+|\/+$/g, '')
		const local = await walkLocalFiles(localRoot)
		for (const k of [...local.keys()]) {
			if (!ORDER.includes(partOf(k)) || (cleanSub && !k.startsWith(`${cleanSub}/`))) local.delete(k)
		}
		const remote = await listObjects(cleanSub)
		if (!cleanSub && !local.has('server/config') && remote.has('server/config')) {
			throw new RpcError('PRECONDITION_FAILED', `The local backup store is missing, so the ${label} copy wasn’t touched.`)
		}
		for (const [remoteKey, remoteRec] of remote) {
			const matchPrefix = !cleanSub || remoteKey.startsWith(`${cleanSub}/`)
			const isConfig = remoteKey === 'server/config' || /^computers\/[^/]+\/config$/.test(remoteKey)
			if (!matchPrefix || !isConfig) continue
			if (!local.has(remoteKey)) {
				if (cleanSub) {
					throw new RpcError('PRECONDITION_FAILED', `Local store ${remoteKey} is missing, so the ${label} copy wasn’t touched.`)
				}
				continue
			}
			const localBuf = await readFile(join(localRoot, remoteKey))
			const localMd5 = createHash('md5').update(localBuf).digest('hex')
			if (/^[0-9a-f]{32}$/i.test(remoteRec.etag)) {
				if (remoteRec.etag.toLowerCase() !== localMd5) {
					throw new RpcError('PRECONDITION_FAILED', `That ${label} bucket prefix already holds a different backup repository (${remoteKey} mismatch). Refusing to overwrite it.`)
				}
			} else {
				const remoteBuf = await getObject(remoteKey)
				if (!remoteBuf.equals(localBuf)) {
					throw new RpcError('PRECONDITION_FAILED', `That ${label} bucket prefix already holds a different backup repository (${remoteKey} mismatch). Refusing to overwrite it.`)
				}
			}
		}

		const send = [...local]
			.filter(([p, sz]) => remote.get(p)?.size !== sz)
			.sort((a, b) => rankOf(a[0]) - rankOf(b[0]))
		const held = await heldComputerIds(localRoot)
		const drop = [...remote.keys()]
			.filter((p) => (!cleanSub || p.startsWith(`${cleanSub}/`)) && !local.has(p) && ORDER.includes(partOf(p)) && !heldRemoteStore(p, held))
			.sort((a, b) => rankOf(b) - rankOf(a))

		const totalBytes = send.reduce((t, [, sz]) => t + sz, 0) || 1
		let sentBytes = 0
		let uploadedCount = 0

		for (const stage of ORDER) {
			const stageItems = send.filter(([p]) => partOf(p) === stage)
			if (!stageItems.length) continue
			let cursor = 0
			const worker = async () => {
				for (;;) {
					const i = cursor++
					if (i >= stageItems.length) break
					const [rel, sz] = stageItems[i]
					await putObject(rel, join(localRoot, rel), {
						size: sz,
						onBytes: (n) => {
							sentBytes += n
							onProgress(Math.min(0.95, sentBytes / totalBytes))
						},
					})
					uploadedCount++
				}
			}
			await Promise.all(Array.from({length: Math.min(concurrency, stageItems.length)}, () => worker()))
		}

		let removedCount = 0
		for (const rel of drop) {
			await deleteObject(rel)
			removedCount++
		}
		onProgress(1)
		return {uploaded: uploadedCount, uploadedBytes: sentBytes, removed: removedCount}
	}

	return {
		provider,
		fullKey,
		headObject,
		existsObject,
		getObject,
		putObject,
		deleteObject,
		listObjects,
		probe,
		mirrorLocalRepo,
	}
}
