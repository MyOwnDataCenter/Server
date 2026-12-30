import {spawn} from 'node:child_process'
import {accountNotice, noticeOwner} from './toasts.mjs'
import {TOAST_LIFE_MS} from './transferRules.mjs'
import {createHash, randomBytes} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {access, chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {basename, dirname, join, relative, sep} from 'node:path'

import {Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'

import {removeAtomic, writeAtomic} from './atomic.mjs'
import {fetchErrorMessage, httpDownloadErrorMessage} from './fetch-error.mjs'
import {
	GDRIVE_SCOPE,
	GdriveAuthError,
	GdriveQuotaError,
	buildGdriveAuthUrl,
	cleanClientId,
	cleanFolderName,
	createGdriveClient,
	parseAuthCodeInput,
	pkceChallenge,
} from './gdrive.mjs'
import {
	S3_PROVIDERS,
	cleanS3Config,
	cleanS3Credentials,
	cleanS3Provider,
	createS3Client,
	resticS3Repo,
	s3ProviderLabel,
} from './s3.mjs'
import {joinedLinuxDestination} from './backupDest.mjs'
import {RpcError} from './rpc.mjs'
import {stoppedMessage} from './exec-error.mjs'

// Backups can be off for a joined computer two ways: it wasn't allowed when it joined (Change permissions
// grants it), or it's allowed and switched off (the switch under Manage › Allowed here turns it on).
const backupsOffMessage = (a) =>
	a.allowed
		? `Backups are switched off for ${a.name}. Switch them on in Machines: open that computer, then Manage › Allowed here.`
		: `Backups aren’t allowed for ${a.name}. Allow them in Machines: open that computer, then Manage › Change permissions.`

export const RESTIC_VERSION = '0.18.1'
export const RESTIC_SHA256 = {
	amd64: '680838f19d67151adba227e1570cdd8af12c19cf1735783ed1ba928bc41f363d',
	arm64: '87f53fddde38764095e9c058a3b31834052c37e5826d2acf34e18923c006bd45',
}
const resticUrl = (arch) => `https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_${arch}.bz2`

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*|\d{1,3}(?:\.\d{1,3}){3})$/
const NAME = /^[^\\/:*?"<>|\x00-\x1f]{1,80}$/
const USER = /^[^\x00-\x1f"]{1,128}$/
const SNAPSHOT = /^[0-9a-f]{8,64}$/
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

const DEFAULTS = {
	nas: null,
	gdrive: null,
	s3: {},
	repo: '/Home/Backups/Omarchy Server',
	include: {apps: true, settings: true, machineBackups: false},
	customPaths: [],
	pauseApps: true,
	schedule: {frequency: 'daily', hour: 3, weekday: 0},
	keep: {daily: 7, weekly: 4, monthly: 6},
	keepOnServer: false,
	localRetention: false,
	localKeep: 2,
	joinedKeepLocal: true,
	keySaved: false,
	lastCheckAt: 0,
}

const exists = (p) => access(p).then(() => true, () => false)
const clampInt = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d)

export function recoveryKey(bytes = randomBytes(20)) {
	const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
	let out = ''
	let acc = 0n
	for (const b of bytes) acc = (acc << 8n) | BigInt(b)
	for (let i = 0; i < 32; i++) {
		out += alphabet[Number(acc % BigInt(alphabet.length))]
		acc /= BigInt(alphabet.length)
	}
	return out.match(/.{4}/g).join('-')
}

function slotAt(schedule, from, forward) {
	if (!schedule || schedule.frequency === 'off') return null
	const base = new Date(from)
	const y = base.getFullYear()
	const m = base.getMonth()
	const d = base.getDate()
	const step = schedule.frequency === 'weekly' ? 7 : 1
	let offset =
		schedule.frequency === 'weekly'
			? forward
				? (schedule.weekday - base.getDay() + 7) % 7
				: -((base.getDay() - schedule.weekday + 7) % 7)
			: 0
	let t = new Date(y, m, d + offset, schedule.hour, 0, 0, 0).getTime()
	while (forward ? t <= from : t > from) {
		offset += forward ? step : -step
		t = new Date(y, m, d + offset, schedule.hour, 0, 0, 0).getTime()
	}
	return t
}

export const nextRun = (schedule, from = Date.now()) => slotAt(schedule, from, true)

export const latestSlot = (schedule, at = Date.now()) => slotAt(schedule, at, false)

export function unescapeAvahi(text) {
	return String(text ?? '').replace(/(?:\\(?:25[0-5]|2[0-4]\d|[01]\d\d))+/g, (seq) => {
		const bytes = []
		for (let i = 0; i < seq.length; i += 4) bytes.push(Number(seq.slice(i + 1, i + 4)))
		return Buffer.from(bytes).toString('utf8')
	})
}

export function parseSmbListing(text, base = '') {
	const files = new Map()
	const root = base ? `\\${base.split('/').join('\\')}` : ''
	let dir = ''
	for (const line of String(text).split('\n')) {
		const head = /^\\(.*)$/.exec(line)
		if (head) {
			const full = `\\${head[1]}`
			dir = root && (full === root || full.startsWith(root + '\\')) ? full.slice(root.length).replace(/^\\/, '').split('\\').join('/') : head[1].split('\\').join('/')
			continue
		}
		const m = /^ {2}(\S+)\s+([A-Z]*)\s+(\d+)\s+\w{3} \w{3}\s+\d+ [\d:]+ \d{4}\s*$/.exec(line)
		if (!m || m[1] === '.' || m[1] === '..' || m[2].includes('D')) continue
		files.set(dir ? `${dir}/${m[1]}` : m[1], Number(m[3]))
	}
	return files
}

function smbErrors(text) {
	return [...String(text).matchAll(/NT_STATUS_[A-Z_]+/g)].map((m) => m[0]).filter((s) => s !== 'NT_STATUS_OBJECT_NAME_COLLISION')
}

function smbMessage(errors) {
	const e = errors[0] ?? ''
	if (/LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_RESTRICTION/.test(e)) return 'The NAS didn’t accept that username and password.'
	if (/ACCESS_DENIED/.test(e)) return 'The NAS account can’t write to that share. Give it write access on the NAS.'
	if (/BAD_NETWORK_NAME/.test(e)) return 'That share doesn’t exist on the NAS.'
	if (/HOST_UNREACHABLE|CONNECTION_REFUSED|IO_TIMEOUT|NETWORK_UNREACHABLE|BAD_NETWORK_PATH|INVALID_ADDRESS|NOT_FOUND$/.test(e) && !/OBJECT_(NAME|PATH)_NOT_FOUND/.test(e)) return `Couldn’t reach the NAS. Check its name or address, and that it’s on. (${e})`
	if (/OBJECT_(NAME|PATH)_NOT_FOUND/.test(e)) return `A folder on the NAS couldn’t be made or found (${e}).`
	if (/DISK_FULL/.test(e)) return 'The NAS share is full.'
	return `The NAS said ${e || 'no'}.`
}

export function defaultSpawn(cmd, args, {env, input, onLine, onChild, timeout = 6 * 60 * 60_000, split = /\n/} = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {env, stdio: ['pipe', 'pipe', 'pipe']})
		onChild?.(child)
		child.stdout.setEncoding('utf8')
		child.stderr.setEncoding('utf8')
		let out = ''
		let err = ''
		let buf = ''
		let timedOut = false
		const timer = setTimeout(() => ((timedOut = true), child.kill('SIGTERM')), timeout)
		child.stdout.on('data', (s) => {
			out += s
			if (out.length > 64 * 1024 * 1024) out = out.slice(-32 * 1024 * 1024)
			if (onLine) {
				buf += s
				const lines = buf.split(split)
				buf = lines.pop()
				for (const l of lines) onLine(l)
			}
		})
		child.stderr.on('data', (d) => (err = (err + d).slice(-64 * 1024)))
		child.on('error', (e) => (clearTimeout(timer), reject(e)))
		child.on('close', (code) => {
			clearTimeout(timer)
			if (code === 0) return resolve({stdout: out, stderr: err})
			const e = new Error(timedOut ? stoppedMessage(cmd, {killed: true}, timeout) : `${cmd}: ${(err || out).trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`)
			e.code = code
			e.stdout = out
			e.stderr = err
			reject(e)
		})
		child.stdin.on('error', () => {})
		child.stdin.end(input ?? '')
	})
}

export function createBackups({dataDir, home = os.homedir(), serverDataDir = join(home, '.config', 'omarchy-server'), files, apps, swarm = null, run = defaultSpawn, fetchImpl = globalThis.fetch, arch = os.arch() === 'arm64' ? 'arm64' : 'amd64', resticPath = null, unshare = true, now = () => Date.now(), timers = true, gdriveOptions = {}, s3Options = {}, transfers = null}) {
	const backupNotice = (auth, name, ok, error) => {
		const lead = ok ? (name ? `Backup of ${name} finished` : 'Backup finished') : (name ? `Backup of ${name} didn’t finish` : 'Backup didn’t finish')
		const detail = !ok && error ? String(error).replace(/\s+/g, ' ').trim().slice(0, 160) : ''
		return accountNotice(auth, {
			text: detail ? `${lead}. ${detail}` : lead,
			href: '#/machines',
			level: ok ? 'note' : 'problem',
			expireAt: ok ? now() + TOAST_LIFE_MS : null,
		})
	}
	const dir = join(dataDir, 'backups')
	const configFile = join(dir, 'config.json')
	const secretFile = join(dir, 'secrets.json')
	const historyFile = join(dir, 'history.json')
	const pausedFile = join(dir, 'paused-apps.json')
	const keyFile = join(dir, 'recovery-key')
	const gdriveIndexFile = join(dir, 'gdrive-index.json')
	const gdriveCacheDir = join(dir, 'gdrive-cache')
	const binDir = join(dir, 'bin')
	let config = structuredClone(DEFAULTS)
	let secrets = {}
	const pendingOAuth = new Map()
	let history = []
	const pausedApps = new Set()
	let job = null
	let engine = null
	let engineInstall = null
	let timer = null
	let startedAt = 0

	const gdrive = createGdriveClient({
		indexFile: gdriveIndexFile,
		cacheDir: gdriveCacheDir,
		fetchImpl,
		now,
		getCredentials: async () => ({
			clientId: secrets.gdriveClientId ?? '',
			clientSecret: secrets.gdriveClientSecret ?? '',
			refreshToken: secrets.gdriveRefreshToken ?? '',
			folderId: config.gdrive?.folderId ?? null,
			folderName: config.gdrive?.folderName ?? 'My Own Data Center Backups',
		}),
		...gdriveOptions,
	})
	const hasNas = () => !!config.nas
	const hasGdrive = () => !!(config.gdrive?.enabled && config.gdrive?.folderId && secrets.gdriveRefreshToken)
	const s3Config = (provider) => (plainObject(config.s3) ? (config.s3[provider] ?? null) : null)
	const s3Creds = (provider) => ({
		accessKeyId: String(secrets[`s3_${provider}_accessKeyId`] ?? ''),
		secretAccessKey: String(secrets[`s3_${provider}_secretAccessKey`] ?? ''),
	})
	const hasS3 = (provider) => {
		const cfg = s3Config(provider)
		const creds = s3Creds(provider)
		return !!(cfg?.enabled && cfg.endpoint && cfg.bucket && creds.accessKeyId && creds.secretAccessKey)
	}
	const activeS3Providers = () => S3_PROVIDERS.filter((p) => hasS3(p))
	const hasAnyS3 = () => activeS3Providers().length > 0
	const hasTarget = () => hasNas() || hasGdrive() || hasAnyS3()
	const keepOnServer = () => config.keepOnServer === true
	const hasStore = () => hasTarget() || keepOnServer()
	const targetCount = () => (hasNas() ? 1 : 0) + (hasGdrive() ? 1 : 0) + activeS3Providers().length
	const isDirectDrive = () => hasGdrive() && config.gdrive.mode === 'direct' && targetCount() === 1
	const directS3Provider = () => {
		const active = activeS3Providers()
		return active.length === 1 && targetCount() === 1 && s3Config(active[0])?.mode === 'direct' ? active[0] : null
	}
	const isDirectCloud = () => isDirectDrive() || !!directS3Provider()
	const packSizeArgs = () => {
		const dS3 = directS3Provider()
		if (dS3) return ['--pack-size', String(clampInt(s3Config(dS3)?.packSizeMiB, 16, 128, 64))]
		if (isDirectDrive()) return ['--pack-size', String(clampInt(config.gdrive?.packSizeMiB, 16, 128, 64))]
		const sizes = []
		if (hasGdrive()) sizes.push(clampInt(config.gdrive?.packSizeMiB, 16, 128, 64))
		for (const p of activeS3Providers()) sizes.push(clampInt(s3Config(p)?.packSizeMiB, 16, 128, 64))
		return sizes.length ? ['--pack-size', String(Math.max(...sizes))] : []
	}
	const allowInsecureS3 = s3Options.allowInsecureEndpoint === true
	const makeS3Client = (provider, cfgOverride = null, credsOverride = null) =>
		createS3Client({
			config: {...(cfgOverride ?? s3Config(provider)), provider},
			credentials: credsOverride ?? s3Creds(provider),
			fetchImpl,
			now,
			...s3Options,
		})
	async function withServerRepo(fn, {forceDirect = false, forceS3Provider = null} = {}) {
		const s3Provider = forceS3Provider ?? (!forceDirect ? directS3Provider() : null)
		if (s3Provider) {
			const cfg = s3Config(s3Provider)
			const creds = s3Creds(s3Provider)
			if (!cfg?.endpoint || !cfg?.bucket || !creds.accessKeyId || !creds.secretAccessKey) {
				throw new RpcError('PRECONDITION_FAILED', `Connect ${s3ProviderLabel(s3Provider)} first`)
			}
			const {repoUrl, env} = resticS3Repo({...cfg, provider: s3Provider}, creds, 'server', {allowInsecureEndpoint: allowInsecureS3})
			return await fn(repoUrl, null, env)
		}
		if (forceDirect || isDirectDrive()) {
			if (!config.gdrive?.folderId || !secrets.gdriveRefreshToken) throw new RpcError('PRECONDITION_FAILED', 'Connect Google Drive first')
			const bridge = await gdrive.startResticBridge(config.gdrive.folderId, {repoPrefix: 'server'})
			try {
				return await fn(bridge.repoUrl, bridge, null)
			} finally {
				await bridge.close()
			}
		}
		return fn(await serverRepo(), null, null)
	}

	const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
	const damagedFiles = new Set()
	const noteDamaged = (file) => {
		if (file === configFile || file === secretFile || file === historyFile) damagedFiles.add(file)
		console.error('[omarchyd] backups: damaged file', file)
	}
	const readBackupFile = async (file, fallback, accept) => {
		let text
		try {
			text = await readFile(file, 'utf8')
		} catch (error) {
			if (error?.code === 'ENOENT') return fallback
			noteDamaged(file)
			return fallback
		}
		try {
			const value = JSON.parse(text)
			if (accept(value)) return value
		} catch {
		}
		noteDamaged(file)
		return fallback
	}
	const refuseDamaged = (file) => {
		if (damagedFiles.has(file)) throw new RpcError('PRECONDITION_FAILED', `${basename(file)} is damaged and was left unchanged.`)
	}

	const ready = (async () => {
		startedAt = now()
		await mkdir(dir, {recursive: true, mode: 0o700})
		await chmod(dir, 0o700).catch(() => {})
		for (const name of await readdir(dir).catch(() => [])) {
			if (name.startsWith('smb-auth-')) await removeAtomic(join(dir, name))
		}
		config = {...structuredClone(DEFAULTS), ...(await readBackupFile(configFile, {}, plainObject))}
		secrets = await readBackupFile(secretFile, {}, plainObject)
		history = await readBackupFile(historyFile, [], Array.isArray)
		for (const h of history) if (h && typeof h === 'object' && !h.endedAt) Object.assign(h, {endedAt: h.startedAt, ok: false, error: 'Stopped when the server restarted'})
		const leftover = await readBackupFile(pausedFile, null, Array.isArray)
		if (leftover) {
			for (const id of leftover) {
				if (typeof id === 'string' && APP_ID.test(id)) {
					await apps?.resumeAfterBackup?.(id).catch((e) => console.error('[omarchyd] backups: resume paused app', id, e.message))
				}
			}
			await removeAtomic(pausedFile)
		}
	})()

	let epoch = 0
	const passwordWrites = new Map()
	const isPasswordFile = (file) => {
		if (file === keyFile) return true
		const rel = relative(dir, file)
		if (rel.startsWith(`smb-auth-`) && !rel.includes(sep)) return true
		const parts = rel.split(sep)
		return parts.length === 2 && parts[0] === 'computers' && parts[1].endsWith('.key')
	}
	const trackPassword = (file) => passwordWrites.set(file, (passwordWrites.get(file) ?? 0) + 1)
	const untrackPassword = (file) => {
		const n = (passwordWrites.get(file) ?? 1) - 1
		if (n <= 0) passwordWrites.delete(file)
		else passwordWrites.set(file, n)
	}
	const remember = (file) => {
		if (isPasswordFile(file)) trackPassword(file)
		return epoch
	}
	const privateText = (file, seen, text) => {
		if (seen !== epoch && (isPasswordFile(file) || file === configFile || file === secretFile)) return null
		return typeof text === 'function' ? text() : text
	}
	const writePrivate = (file, text) => writeAtomic(file, ((seen) => () => privateText(file, seen, text))(remember(file)), {mode: 0o600}).finally(() => {
		if (isPasswordFile(file)) untrackPassword(file)
	})
	const saveConfig = () => (refuseDamaged(configFile), writePrivate(configFile, () => JSON.stringify(config, null, '\t')))
	const saveSecrets = () => (refuseDamaged(secretFile), writePrivate(secretFile, () => JSON.stringify(secrets)))
	const trimHistory = (list, perSource = 20) => {
		const counts = new Map()
		const out = []
		for (const h of list) {
			if (!h || typeof h !== 'object') continue
			const key = h.computer ? `c:${h.computer}` : 'server'
			const n = counts.get(key) ?? 0
			if (n >= perSource) continue
			counts.set(key, n + 1)
			out.push(h)
		}
		return out
	}
	const saveHistory = () => {
		refuseDamaged(historyFile)
		history = trimHistory(history, 20)
		return writePrivate(historyFile, () => JSON.stringify(history, null, '\t'))
	}
	const savePaused = () => (pausedApps.size ? writePrivate(pausedFile, () => JSON.stringify([...pausedApps])) : removeAtomic(pausedFile))
	const markPaused = (id) => (pausedApps.add(id), savePaused())
	const unmarkPaused = (id) => (pausedApps.delete(id), savePaused())
	const hasKey = () => exists(keyFile)

	async function versionOf(bin) {
		try {
			const {stdout} = await run(bin, ['version'], {env: baseEnv(), timeout: 20_000})
			const m = /restic (\d+)\.(\d+)\.(\d+)/.exec(stdout)
			return m ? {major: +m[1], minor: +m[2], text: `${m[1]}.${m[2]}.${m[3]}`} : null
		} catch {
			return null
		}
	}
	async function ensureEngine() {
		if (engine) return engine
		engineInstall ??= (async () => {
			if (resticPath) {
				const v = await versionOf(resticPath)
				if (!v) throw new RpcError('PRECONDITION_FAILED', 'The backup engine (restic) didn’t start.')
				return (engine = {path: resticPath, version: v.text})
			}
			const system = await versionOf('restic')
			if (system && (system.major > 0 || system.minor >= 16)) return (engine = {path: 'restic', version: system.text})
			const bin = join(binDir, `restic-${RESTIC_VERSION}`)
			const have = await versionOf(bin)
			if (have) return (engine = {path: bin, version: have.text})
			await mkdir(binDir, {recursive: true, mode: 0o700})
			let res
			let packed
			try {
				res = await fetchImpl(resticUrl(arch), {redirect: 'follow', signal: AbortSignal.timeout(120_000)})
				if (!res.ok) throw new RpcError('PRECONDITION_FAILED', httpDownloadErrorMessage('the backup program (restic)', res.status))
				packed = Buffer.from(await res.arrayBuffer())
			} catch (error) {
				if (error instanceof RpcError) throw error
				throw new RpcError('PRECONDITION_FAILED', fetchErrorMessage('the backup program (restic)', error))
			}
			const sum = createHash('sha256').update(packed).digest('hex')
			if (sum !== RESTIC_SHA256[arch]) throw new RpcError('PRECONDITION_FAILED', 'The downloaded backup engine didn’t match its published checksum, so it wasn’t used.')
			const tmp = `${bin}-${process.pid}`
			await writeFile(`${tmp}.bz2`, packed, {mode: 0o600})
			await run('bzip2', ['-df', `${tmp}.bz2`], {env: baseEnv(), timeout: 120_000})
			await chmod(tmp, 0o700)
			await rename(tmp, bin)
			const v = await versionOf(bin)
			if (!v) throw new RpcError('PRECONDITION_FAILED', 'The backup engine (restic) didn’t start.')
			return (engine = {path: bin, version: v.text})
		})().finally(() => (engineInstall = null))
		return engineInstall
	}

	function baseEnv() {
		const keep = ['PATH', 'HOME', 'USER', 'LANG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'CONTAINERS_CONF', 'TMPDIR']
		const env = {LC_ALL: 'C'}
		for (const k of keep) if (process.env[k]) env[k] = process.env[k]
		env.HOME ??= home
		return env
	}
	async function repoReal({create = true} = {}) {
		if (!create) return (await files.resolve(config.repo, {mustExist: false})).real
		const {real} = await files.resolve(config.repo, {mustExist: false}).catch(async (e) => {
			const parts = config.repo.split('/').filter(Boolean)
			for (let i = 2; i < parts.length; i++) {
				const level = await files.resolve(`/${parts.slice(0, i).join('/')}`, {mustExist: false})
				if (!(await exists(level.real))) await mkdir(level.real, {mode: 0o700})
			}
			return files.resolve(config.repo, {mustExist: false}).catch(() => {
				throw e
			})
		})
		return real
	}
	const serverRepo = async () => join(await repoReal(), 'server')
	const computerRepo = async (id) => join(await repoReal(), 'computers', id)
	const computerKey = (id) => join(dir, 'computers', `${id}.key`)
	const REMOTE_MARK = '.remote'
	async function restic(args, {inside = false, onLine, timeout, repo = null, passwordFile = keyFile, extraEnv = null} = {}) {
		const {path} = await ensureEngine()
		const env = {...baseEnv(), ...(extraEnv ?? {}), RESTIC_REPOSITORY: repo ?? (await serverRepo()), RESTIC_PASSWORD_FILE: passwordFile, RESTIC_CACHE_DIR: join(dir, 'cache'), RESTIC_PROGRESS_FPS: '0.5'}
		if (inside && unshare) return run('podman', ['unshare', path, ...args], {env, onLine, timeout})
		return run(path, args, {env, onLine, timeout})
	}

	function cleanNas(input = {}, {needShare = true} = {}) {
		let host = String(input.host ?? '').trim().replace(/^smb:\/\//i, '').replace(/^\\\\/, '').replace(/[\\/].*$/, '')
		let port = input.port == null || input.port === '' ? null : Number(input.port)
		const hp = /^(.+):(\d{1,5})$/.exec(host)
		if (hp) [host, port] = [hp[1], Number(hp[2])]
		if (!HOST.test(host)) throw new RpcError('BAD_REQUEST', 'Enter the NAS’s name or address, like nas.local or 192.168.1.20')
		if (port != null && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new RpcError('BAD_REQUEST', 'That port isn’t valid')
		const username = String(input.username ?? '').trim()
		if (!USER.test(username)) throw new RpcError('BAD_REQUEST', 'Enter the NAS account’s username')
		const domain = String(input.domain ?? '').trim()
		if (domain && !USER.test(domain)) throw new RpcError('BAD_REQUEST', 'That workgroup isn’t valid')
		const share = String(input.share ?? '').trim()
		if (needShare && !NAME.test(share)) throw new RpcError('BAD_REQUEST', 'Choose a share on the NAS')
		const folder = String(input.folder ?? 'Omarchy Server')
			.split('/')
			.map((p) => p.trim())
			.filter(Boolean)
		if (needShare && (!folder.length || folder.length > 6 || folder.some((p) => !NAME.test(p) || p === '.' || p === '..'))) throw new RpcError('BAD_REQUEST', 'Name the folder with letters, numbers and spaces')
		return {host, ...(port ? {port} : {}), share, folder: folder.join('/'), username, ...(domain ? {domain} : {})}
	}
	async function smb(nas, password, {share = nas.share, lines = [], list = false, timeout = 6 * 60 * 60_000} = {}) {
		if (typeof password !== 'string' || /[\r\n]/.test(password)) throw new RpcError('BAD_REQUEST', 'That password isn’t valid')
		const auth = join(dir, `smb-auth-${randomBytes(6).toString('hex')}`)
		await writePrivate(auth, `username=${nas.username}\npassword=${password}\n${nas.domain ? `domain=${nas.domain}\n` : ''}`)
		if (!(await exists(auth))) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
		try {
			const args = list ? ['-L', `//${nas.host}`, '-g'] : [`//${nas.host}/${share}`]
			args.push('-A', auth, '-m', 'SMB3', '-t', '60')
			if (nas.port) args.push('-p', String(nas.port))
			let out
			try {
				out = await run('smbclient', args, {env: baseEnv(), input: lines.map((l) => `${l}\n`).join(''), timeout})
			} catch (e) {
				out = {stdout: e.stdout ?? '', stderr: e.stderr ?? e.message}
				if (e.code === 'ENOENT') throw new RpcError('PRECONDITION_FAILED', 'smbclient isn’t installed on this server. Run the installer once more.')
			}
			const text = `${out.stdout}\n${out.stderr}`
			return {text, errors: smbErrors(text)}
		} finally {
			await removeAtomic(auth)
		}
	}
	const q = (s) => `"${s}"`
	const intoFolder = (folder) => folder.split('/').flatMap((p) => [`mkdir ${q(p)}`, `cd ${q(p)}`])

	async function remoteFiles(nas, password) {
		const r = await smb(nas, password, {lines: [...intoFolder(nas.folder), 'recurse ON', 'ls']})
		const bad = r.errors.filter((e) => e !== 'NT_STATUS_NO_SUCH_FILE')
		if (bad.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(bad))
		return parseSmbListing(r.text, nas.folder)
	}

	async function smbGetFile(nas, password, remotePath) {
		const tmp = join(dir, `nas-get-${randomBytes(4).toString('hex')}`)
		try {
			const r = await smb(nas, password, {lines: [...intoFolder(nas.folder), `get ${q(remotePath)} ${q(tmp)}`], timeout: 60_000})
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
			return await readFile(tmp).catch(() => {
				throw new RpcError('PRECONDITION_FAILED', 'Couldn’t read the backup details from the NAS')
			})
		} finally {
			await rm(tmp, {force: true})
		}
	}

	const remoteComputerConfigs = (remote) => [...remote.keys()].filter((p) => /^computers\/[^/]+\/config$/.test(p))
	const hasRemoteStore = (remote) => remote.has('server/config') || remote.has('config') || remoteComputerConfigs(remote).length > 0
	const localConfigBytes = (root) => readFile(join(root, 'server', 'config')).catch(() => readFile(join(root, 'config')).catch(() => null))
	async function nasMatchesLocal(nas, password, remote, root) {
		const localCfg = root ? await localConfigBytes(root) : null
		if (!localCfg) return false
		if (remote.has('server/config')) return (await smbGetFile(nas, password, 'server/config')).equals(localCfg)
		if (remote.has('config')) return (await smbGetFile(nas, password, 'config')).equals(localCfg)
		for (const p of remoteComputerConfigs(remote)) {
			const localComp = await readFile(join(root, p)).catch(() => null)
			if (!localComp || !(await smbGetFile(nas, password, p)).equals(localComp)) return false
		}
		return true
	}

	async function localFiles(root) {
		const out = new Map()
		async function walk(d) {
			const entries = await readdir(d, {withFileTypes: true}).catch((error) => {
				if (error?.code === 'ENOENT') return []
				throw new RpcError('PRECONDITION_FAILED', `Couldn’t read the backup folder ${relative(root, d) || '.'}, so the NAS copy wasn’t changed (${error?.code ?? error?.message}).`)
			})
			for (const e of entries) {
				const p = join(d, e.name)
				if (e.isDirectory()) await walk(p)
				else if (e.isFile() && !e.name.endsWith('.tmp')) {
					const st = await stat(p).catch(() => null)
					if (st) out.set(relative(root, p).split(sep).join('/'), st.size)
				}
			}
		}
		await walk(root)
		return out
	}

	const ORDER = ['config', 'keys', 'data', 'index', 'snapshots']
	const part = (p) => {
		const seg = p.split('/')
		return seg[0] === 'server' ? seg[1] : seg[0] === 'computers' ? seg[2] : null
	}
	const rank = (p) => {
		const i = ORDER.indexOf(part(p))
		return i < 0 ? ORDER.length : i
	}
	async function mirror(onProgress = () => {}) {
		const nas = config.nas
		const root = await repoReal({create: false}).catch(() => null)
		const local = root ? await localFiles(root) : new Map()
		for (const k of [...local.keys()]) if (!ORDER.includes(part(k))) local.delete(k)
		const remote = await remoteFiles(nas, secrets.nasPassword)
		if (hasRemoteStore(remote) && !local.has('server/config')) {
			throw new RpcError('PRECONDITION_FAILED', 'The local backup store is missing, so the NAS copy wasn’t touched.')
		}
		if (hasRemoteStore(remote) && !(await nasMatchesLocal(nas, secrets.nasPassword, remote, root))) {
			throw new RpcError('PRECONDITION_FAILED', 'That NAS folder holds a different backup. Choose another folder or use “Restore from an existing backup”.')
		}
		const send = [...local].filter(([p, size]) => remote.get(p) !== size).sort((a, b) => rank(a[0]) - rank(b[0]))
		const held = await heldComputerStores(root)
		const drop = [...remote.keys()].filter((p) => !local.has(p) && ORDER.includes(part(p)) && !heldRemoteStore(p, held)).sort((a, b) => rank(b) - rank(a))
		const total = send.reduce((t, [, s]) => t + s, 0) || 1
		let sent = 0
		const dirs = [...new Set(send.map(([p]) => dirname(p)).filter((d) => d !== '.'))]
		const mk = []
		for (const d of dirs.sort()) {
			const parts = d.split('/')
			for (let i = 1; i <= parts.length; i++) mk.push(`mkdir ${q(parts.slice(0, i).join('/'))}`)
		}
		const batches = []
		for (let i = 0; i < send.length; i += 200) batches.push(send.slice(i, i + 200))
		let first = true
		for (const batch of batches) {
			const r = await smb(nas, secrets.nasPassword, {lines: [...intoFolder(nas.folder), ...(first ? [...new Set(mk)] : []), ...batch.map(([p]) => `put ${q(join(root, p))} ${q(p)}`)]})
			first = false
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
			sent += batch.reduce((t, [, s]) => t + s, 0)
			onProgress(sent / total)
		}
		for (let i = 0; i < drop.length; i += 200) {
			const r = await smb(nas, secrets.nasPassword, {lines: [...intoFolder(nas.folder), ...drop.slice(i, i + 200).map((p) => `del ${q(p)}`)]})
			const bad = r.errors.filter((e) => e !== 'NT_STATUS_NO_SUCH_FILE' && e !== 'NT_STATUS_OBJECT_NAME_NOT_FOUND')
			if (bad.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(bad))
		}
		const current = root ? await localFiles(root) : new Map()
		const after = await remoteFiles(nas, secrets.nasPassword)
		const missing = [...local].filter(([p, size]) => current.get(p) === size && after.get(p) !== size)
		if (missing.length) throw new RpcError('PRECONDITION_FAILED', `${missing.length} file${missing.length === 1 ? '' : 's'} didn’t reach the NAS`)
		return {uploaded: send.length, uploadedBytes: send.reduce((t, [, s]) => t + s, 0), removed: drop.length}
	}

	const settingsExcludes = () => [
		join(dataDir, 'apps', 'installed'),
		join(dataDir, 'apps', 'stores'),
		join(dataDir, 'backups'),
		join(dataDir, 'connect'),
		join(dataDir, 'tls'),
		join(dataDir, 'assistant'),
		join(dataDir, 'machines', '**', '*.qcow2'),
		join(dataDir, 'machines', '**', '*.img'),
		join(dataDir, 'machines', '**', '*.iso'),
		join(dataDir, 'machines', '**', '*.raw'),
		join(dataDir, '**', '*.sock'),
		join(dataDir, '**', 'cache'),
	]

	function progressLine(base, span, step) {
		return (line) => {
			try {
				const m = JSON.parse(line)
				if (m.message_type === 'status' && typeof m.percent_done === 'number') job = {...job, step, progress: Math.min(1, base + span * m.percent_done)}
			} catch {
			}
		}
	}
	async function backupOne(paths, tags, extra, step, base, span, {repo = null, extraEnv = null} = {}) {
		job = {...job, step, progress: base}
		const args = ['backup', ...packSizeArgs(), '--json', '--host', 'omarchy-server', ...tags.flatMap((t) => ['--tag', t]), ...extra, ...paths]
		let stdout = ''
		let warning
		try {
			stdout = (await restic(args, {inside: tags.some((t) => t.startsWith('app:')), repo, extraEnv, onLine: progressLine(base, span, step)})).stdout
		} catch (e) {
			if (e?.code !== 3) throw e
			stdout = e.stdout ?? ''
			warning = 'Saved, but some files couldn’t be read'
		}
		const summary = stdout
			.split('\n')
			.map((l) => {
				try {
					return JSON.parse(l)
				} catch {
					return null
				}
			})
			.find((m) => m?.message_type === 'summary')
		return {added: summary?.data_added ?? 0, files: summary?.total_files_processed ?? 0, ...(warning ? {warning} : {})}
	}

	async function runBackup(reason = 'manual', auth = null) {
		await ready
		if (job) throw new RpcError('CONFLICT', 'A backup is already running')
		job = {step: 'Getting ready', progress: 0, startedAt: now()}
		const entry = {id: randomBytes(4).toString('hex'), reason, startedAt: job.startedAt, endedAt: null, ok: false, error: null, items: [], added: 0, nas: null, gdrive: null, s3: null}
		try {
			if (!hasStore() || !(await hasKey())) throw new RpcError('PRECONDITION_FAILED', 'Set up backups first')
			history.unshift(entry)
			await saveHistory()
		} catch (error) {
			job = null
			throw error
		}
		const done = (async () => {
			try {
				const directS3 = directS3Provider()
				const directDrive = isDirectDrive()
				const direct = directDrive || !!directS3
				const s3Targets = activeS3Providers()
				const runCore = async (repoUrl, bridge, extraEnv = null) => {
					if (!direct) await ensureRepo({allowInit: false})
					const targets = config.include.apps ? await apps.backupTargets() : []
					const customPaths = Array.isArray(config.customPaths) ? config.customPaths : []
					const steps = targets.length + (config.include.settings ? 1 : 0) + (config.include.machineBackups ? 1 : 0) + customPaths.length
					const span = (direct ? 0.85 : 0.7) / Math.max(1, steps)
					let n = 0
					for (const app of targets) {
						if (!(await exists(app.dir))) continue
						const pause = config.pauseApps && app.running
						if (pause) {
							await markPaused(app.id)
							await apps.pauseForBackup(app.id).catch(() => {})
						}
						try {
							const r = await backupOne([app.dir], [`app:${app.id}`], [], `Saving ${app.name}`, n * span, span, {repo: repoUrl, extraEnv})
							entry.items.push({kind: 'app', id: app.id, name: app.name, ok: true, added: r.added, ...(r.warning ? {warning: r.warning} : {})})
							entry.added += r.added
						} catch (e) {
							entry.items.push({kind: 'app', id: app.id, name: app.name, ok: false, error: e.message})
						} finally {
							if (pause) {
								await apps.resumeAfterBackup(app.id).catch((e) => entry.items.push({kind: 'app', id: app.id, name: app.name, ok: false, error: `Didn’t start again: ${e.message}`}))
								await unmarkPaused(app.id).catch(() => {})
							}
						}
						n++
					}
					if (config.include.settings) {
						try {
							const paths = [dataDir, ...((await exists(serverDataDir)) ? [serverDataDir] : [])]
							const r = await backupOne(paths, ['settings'], settingsExcludes().flatMap((x) => ['--exclude', x]), 'Saving server settings', n * span, span, {repo: repoUrl, extraEnv})
							entry.items.push({kind: 'settings', name: 'Server settings', ok: true, added: r.added, ...(r.warning ? {warning: r.warning} : {})})
							entry.added += r.added
						} catch (e) {
							entry.items.push({kind: 'settings', name: 'Server settings', ok: false, error: e.message})
						}
						n++
					}
					if (config.include.machineBackups) {
						try {
							const {real} = await files.resolve('/Home/Backups/Machines', {mustExist: false})
							if (await exists(real)) {
								const r = await backupOne([real], ['machines'], [], 'Saving VM backups', n * span, span, {repo: repoUrl, extraEnv})
								entry.items.push({kind: 'machines', name: 'VM backups', ok: true, added: r.added, ...(r.warning ? {warning: r.warning} : {})})
								entry.added += r.added
							}
						} catch (e) {
							entry.items.push({kind: 'machines', name: 'VM backups', ok: false, error: e.message})
						}
						n++
					}
					for (const vp of customPaths) {
						const label = basename(vp) || vp
						try {
							const {real} = await files.resolve(vp, {mustExist: true})
							const r = await backupOne([real], [`folder:${encodeURIComponent(vp)}`], [], `Saving ${label}`, n * span, span, {repo: repoUrl, extraEnv})
							entry.items.push({kind: 'folder', id: vp, name: label, ok: true, added: r.added, ...(r.warning ? {warning: r.warning} : {})})
							entry.added += r.added
						} catch (e) {
							entry.items.push({kind: 'folder', id: vp, name: label, ok: false, error: e.message})
						}
						n++
					}
					const bridgeStats = bridge?.stats?.()
					if (bridgeStats?.quotaError) throw bridgeStats.quotaError
					if (bridgeStats?.authError) throw bridgeStats.authError
					job = {...job, step: 'Tidying old backups', progress: direct ? 0.9 : 0.72}
					const k = config.keep
					await restic(['forget', ...packSizeArgs(), '--group-by', 'host,tags', '--keep-daily', String(k.daily), '--keep-weekly', String(k.weekly), '--keep-monthly', String(k.monthly), '--keep-last', '1', '--prune'], {inside: !direct, repo: repoUrl, extraEnv})
					if (now() - (config.lastCheckAt ?? 0) > 7 * 86400_000) {
						job = {...job, step: 'Checking the backups', progress: direct ? 0.94 : 0.76}
						await restic(['check', direct ? '--read-data-subset=1%' : '--read-data-subset=2%'], {inside: !direct, repo: repoUrl, extraEnv})
						config.lastCheckAt = now()
						await saveConfig()
					}
					if (directDrive && bridge) {
						const st = bridge.stats()
						if (st.quotaError) throw st.quotaError
						if (st.authError) throw st.authError
						entry.gdrive = {ok: true, mode: 'direct', uploaded: st.uploadedFiles, uploadedBytes: st.uploadedBytes}
						if (config.gdrive.quotaPausedUntil) {
							config.gdrive.quotaPausedUntil = 0
							await saveConfig().catch(() => {})
						}
					}
					if (directS3) {
						entry.s3 = {[directS3]: {ok: true, mode: 'direct', uploadedBytes: entry.added}}
					}
				}
				if (directS3) {
					try {
						await withServerRepo(runCore, {forceS3Provider: directS3})
					} catch (e) {
						entry.s3 = {[directS3]: {ok: false, mode: 'direct', error: e.message}}
						throw e
					}
				} else if (directDrive) {
					try {
						await withServerRepo(runCore, {forceDirect: true})
					} catch (e) {
						if (e instanceof GdriveQuotaError) {
							config.gdrive.quotaPausedUntil = now() + e.retryAfterMs
							await saveConfig().catch(() => {})
							entry.gdrive = {ok: false, mode: 'direct', quotaPaused: true, error: e.message}
						} else {
							entry.gdrive = {ok: false, mode: 'direct', error: e.message}
							throw e
						}
					}
				} else {
					await runCore(await serverRepo(), null, null)
					const mirrorCount = (config.nas ? 1 : 0) + (hasGdrive() ? 1 : 0) + s3Targets.length
					const slice = 0.2 / Math.max(1, mirrorCount)
					let mirrorIdx = 0
					if (config.nas) {
						const baseP = 0.8 + mirrorIdx++ * slice
						job = {...job, step: 'Copying to the NAS', progress: baseP}
						try {
							const m = await mirrorOnce((f) => (job = {...job, progress: baseP + slice * f}))
							entry.nas = {ok: true, ...m}
						} catch (e) {
							entry.nas = {ok: false, error: e.message}
						}
					}
					if (hasGdrive()) {
						const baseP = 0.8 + mirrorIdx++ * slice
						job = {...job, step: 'Uploading encrypted backup to Google Drive', progress: baseP}
						try {
							const m = await mirrorGdriveOnce((f) => (job = {...job, progress: baseP + slice * f}))
							entry.gdrive = {ok: true, mode: 'mirror', ...m}
							if (config.gdrive.quotaPausedUntil) {
								config.gdrive.quotaPausedUntil = 0
								await saveConfig().catch(() => {})
							}
						} catch (e) {
							if (e instanceof GdriveQuotaError) {
								config.gdrive.quotaPausedUntil = now() + e.retryAfterMs
								await saveConfig().catch(() => {})
								entry.gdrive = {ok: false, mode: 'mirror', quotaPaused: true, error: e.message}
							} else {
								entry.gdrive = {ok: false, mode: 'mirror', error: e.message}
							}
						}
					}
					for (const provider of s3Targets) {
						const baseP = 0.8 + mirrorIdx++ * slice
						job = {...job, step: `Uploading encrypted backup to ${s3ProviderLabel(provider)}`, progress: baseP}
						try {
							const m = await mirrorS3Once(provider, (f) => (job = {...job, progress: baseP + slice * f}))
							entry.s3 = {...(entry.s3 ?? {}), [provider]: {ok: true, mode: 'mirror', ...m}}
						} catch (e) {
							entry.s3 = {...(entry.s3 ?? {}), [provider]: {ok: false, mode: 'mirror', error: e.message}}
						}
					}
				}
				const failed = entry.items.filter((i) => !i.ok)
				const nasOk = !config.nas || !!entry.nas?.ok
				const driveOk = !hasGdrive() || !!entry.gdrive?.ok
				const failedS3 = s3Targets.find((p) => !entry.s3?.[p]?.ok)
				entry.ok = !failed.length && nasOk && driveOk && !failedS3
				entry.error = failed.length
					? `${failed.map((i) => i.name).join(', ')}: ${failed[0].error}`
					: !nasOk
						? `Saved on this server, but not copied to the NAS: ${entry.nas?.error}`
						: !driveOk
							? entry.gdrive?.quotaPaused
								? entry.gdrive.error
								: `Saved on this server, but Google Drive upload failed: ${entry.gdrive?.error}`
							: failedS3
								? `Saved on this server, but ${s3ProviderLabel(failedS3)} upload failed: ${entry.s3?.[failedS3]?.error}`
								: null
			} catch (e) {
				entry.ok = false
				entry.error = e.message
			} finally {
				entry.endedAt = now()
				job = null
				await saveHistory().catch(() => {})
			}
		})()
		void done.then(() => backupNotice(auth, null, !!entry.ok, entry.error))
		return {id: entry.id, done}
	}

	const LEGACY_ENTRIES = ['keys', 'data', 'index', 'snapshots', 'locks', 'config']
	async function migrateLegacyRepo(real) {
		if (!real || !(await exists(join(real, 'config'))) || !(await exists(join(real, 'keys'))) || (await exists(join(real, 'server', 'config')))) return false
		const server = join(real, 'server')
		await mkdir(server, {recursive: true, mode: 0o700})
		for (const name of LEGACY_ENTRIES) {
			const src = join(real, name)
			const dst = join(server, name)
			if ((await exists(src)) && !(await exists(dst))) await rename(src, dst)
		}
		return true
	}

	async function ensureRepo({allowInit = true} = {}) {
		if (!allowInit) {
			const real = await repoReal({create: false}).catch(() => null)
			if (real) await migrateLegacyRepo(real)
			if (!real || !(await exists(join(real, 'server', 'config')))) throw new RpcError('PRECONDITION_FAILED', 'The backup folder is empty or missing. Is the drive connected?')
			return
		}
		const real = await repoReal()
		await migrateLegacyRepo(real)
		const repo = join(real, 'server')
		if (await exists(join(repo, 'config'))) return
		await mkdir(real, {recursive: true, mode: 0o700})
		if ((await readdir(real)).some((n) => n !== 'server' && n !== 'computers')) throw new RpcError('PRECONDITION_FAILED', `${config.repo} isn’t empty. Choose an empty folder for the backups.`)
		await mkdir(repo, {recursive: true, mode: 0o700})
		await restic(['init'], {repo})
	}
	async function ensureComputerRepo(id, {allowInit = true} = {}) {
		if (!allowInit) {
			const real = await repoReal({create: false}).catch(() => null)
			if (!real || (!isDirectCloud() && !(await exists(join(real, 'server', 'config')))) || !(await exists(join(real, 'computers', id, 'config')))) {
				throw new RpcError('PRECONDITION_FAILED', 'The backup folder is empty or missing. Is the drive connected?')
			}
		}
		const repo = await computerRepo(id)
		if ((await exists(join(repo, 'config'))) && (await exists(computerKey(id)))) return repo
		await mkdir(join(dir, 'computers'), {recursive: true, mode: 0o700})
		const fresh = !(await exists(computerKey(id)))
		if (fresh) await writePrivate(computerKey(id), `${randomBytes(24).toString('base64url')}\n`)
		if (!(await exists(join(repo, 'config')))) {
			await mkdir(repo, {recursive: true, mode: 0o700})
			await restic(['init'], {repo, passwordFile: computerKey(id)})
			await restic(['key', 'add', '--new-password-file', keyFile, '--host', 'omarchy-server'], {repo, passwordFile: computerKey(id)})
		} else if (fresh) {
			await restic(['key', 'add', '--new-password-file', computerKey(id), '--host', 'omarchy-server'], {repo, passwordFile: keyFile})
		}
		return repo
	}

	const FOLDER = /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[^\x00-\x1f/][^\x00-\x1f]{0,199}$/
	const computerJobs = new Map()
	function pollComputerProgress(id, apply) {
		const baselineCall = swarm?.progress?.(id)?.call ?? null
		const poll = setInterval(() => {
			const job = computerJobs.get(id)
			const p = swarm?.progress?.(id)
			if (!job || !p || p.call == null || p.call === baselineCall) return
			if (!(now() - p.at < 30_000)) return
			apply(job, p)
		}, 1000)
		poll.unref?.()
		return poll
	}
	function lastView(last) {
		if (!last?.endedAt) return null
		const item = last.items?.find((i) => i?.kind === 'computer')
		return {
			at: last.endedAt,
			ok: last.ok,
			error: last.error,
			added: last.added,
			skipped: Array.isArray(item?.skipped) ? item.skipped : [],
			unreadable: item?.unreadable === true,
			files: Number(item?.files) || 0,
		}
	}
	let mirrorChain = Promise.resolve()
	const mirrorOnce = (onProgress) => (mirrorChain = mirrorChain.catch(() => {}).then(() => mirror(onProgress)))
	let gdriveMirrorChain = Promise.resolve()
	const mirrorGdriveOnce = (onProgress, {prefix = ''} = {}) =>
		(gdriveMirrorChain = gdriveMirrorChain.catch(() => {}).then(async () => {
			if (!hasGdrive()) throw new RpcError('PRECONDITION_FAILED', 'Google Drive isn’t connected')
			const root = await repoReal({create: false})
			return gdrive.mirrorLocalRepo(config.gdrive.folderId, root, {onProgress, prefix})
		}))
	const s3MirrorChains = new Map()
	const mirrorS3Once = (provider, onProgress, {prefix = ''} = {}) => {
		const prev = s3MirrorChains.get(provider) ?? Promise.resolve()
		const next = prev.catch(() => {}).then(async () => {
			if (!hasS3(provider)) throw new RpcError('PRECONDITION_FAILED', `${s3ProviderLabel(provider)} isn’t connected`)
			const root = await repoReal({create: false})
			return makeS3Client(provider).mirrorLocalRepo(root, {onProgress, prefix})
		})
		s3MirrorChains.set(provider, next)
		return next
	}
	const DEFAULT_COMPUTER = {enabled: false, folders: [], schedule: {frequency: 'daily', hour: 1, weekday: 0}, lastSuccessAt: 0, lastAttemptAt: 0, failures: 0, failedSlot: 0, place: 'system', dest: 'system'}
	const computerConfig = (id) => ({...structuredClone(DEFAULT_COMPUTER), ...(config.computers?.[id] ?? {})})
	const COMPUTER_RETRY_DELAYS = [0, 30 * 60_000, 2 * 60 * 60_000]
	function computerDue(c, slot, at) {
		if (!slot || c.lastSuccessAt >= slot) return false
		const fails = c.failedSlot === slot ? c.failures || 0 : 0
		if (fails >= COMPUTER_RETRY_DELAYS.length) return false
		if (fails === 0) return c.lastAttemptAt === 0 || at - c.lastAttemptAt >= 30 * 60_000
		return at - c.lastAttemptAt >= COMPUTER_RETRY_DELAYS[fails]
	}

	function cleanFolders(list) {
		if (!Array.isArray(list) || list.length > 32) throw new RpcError('BAD_REQUEST', 'Choose up to 32 folders')
		const out = [...new Set(list.map((f) => String(f).trim().replace(/\/+$/, '')))]
		for (const f of out) if (!FOLDER.test(f)) throw new RpcError('BAD_REQUEST', `“${f.slice(0, 60)}” isn’t a folder in the home folder`)
		return out
	}

	async function removedComputers(liveIds) {
		let root
		try {
			root = await repoReal({create: false})
		} catch {
			return []
		}
		const names = await readdir(join(root, 'computers'), {withFileTypes: true}).catch(() => [])
		const out = []
		for (const ent of names) {
			if (!ent.isDirectory()) continue
			const id = ent.name
			if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || liveIds.has(id)) continue
			const held = (await exists(join(root, 'computers', id, REMOTE_MARK))) && !(await exists(join(root, 'computers', id, 'config')))
			if (!(await exists(join(root, 'computers', id, 'config'))) && !held) continue
			const c = computerConfig(id)
			const last = history.find((h) => h?.computer === id && h.endedAt)
			out.push({
				id,
				name: history.find((h) => h?.computer === id && h.name)?.name || id,
				online: false,
				allowed: true,
				on: false,
				removed: true,
				enabled: true,
				folders: c.folders,
				schedule: c.schedule,
				running: computerJobs.get(id) ?? null,
				last: lastView(last),
				nextRunAt: null,
				lastRestore: c.lastRestore ?? null,
			})
		}
		return out
	}

	async function computers() {
		await ready
		await flushComputerDeletes().catch(() => {})
		if (!swarm) return []
		const agents = await swarm.agents()
		const live = agents.map((a) => {
			const c = computerConfig(a.id)
			const last = history.find((h) => h.computer === a.id && h.endedAt)
			const sc = c.schedule
			return {
				id: a.id,
				name: a.name,
				online: a.online,
				allowed: a.allowed,
				on: a.on,
				enabled: c.enabled,
				folders: c.folders,
				schedule: sc,
				place: c.place === 'other' ? 'other' : 'system',
				dest: c.place === 'other' ? c.dest || null : 'system',
				running: computerJobs.get(a.id) ?? null,
				last: lastView(last),
				nextRunAt: c.enabled && sc.frequency !== 'off' ? nextRun(sc, Math.max(now(), c.lastSuccessAt)) : null,
				lastRestore: c.lastRestore ?? null,
				guestOf: a.guestOf || '',
				containerOf: a.containerOf || '',
				containerHost: a.containerHost || '',
			}
		})
		return [...live, ...(await removedComputers(new Set(agents.map((a) => a.id))))]
	}

	async function agentOf(id) {
		const a = (await swarm?.agents())?.find((x) => x.id === String(id ?? ''))
		if (!a) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		return a
	}

	async function computerTarget(id) {
		const clean = String(id ?? '')
		const agents = (await swarm?.agents().catch(() => [])) ?? []
		const a = agents.find((x) => x.id === clean)
		if (a) return a
		const removed = (await removedComputers(new Set(agents.map((x) => x.id)))).find((x) => x.id === clean)
		if (removed) return removed
		throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
	}

	async function computerFolders(input = {}) {
		await ready
		const a = await agentOf(input.id)
		if (!a.on) throw new RpcError('FORBIDDEN', backupsOffMessage(a))
		if (!a.online) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		return swarm.call(a.id, 'backup-folders', {}, 30_000)
	}

	async function removeComputerBackups(id) {
		await ready
		const clean = String(id ?? '')
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(clean)) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		const agents = (await swarm?.agents().catch(() => [])) ?? []
		const live = agents.find((a) => a.id === clean)
		if (live) throw new RpcError('CONFLICT', `${live.name} is still joined to this server`)
		const stored = await removedComputers(new Set(agents.map((a) => a.id)))
		const hasConfig = !!config.computers?.[clean]
		const hasKey = await exists(computerKey(clean))
		const rootHint = await repoReal({create: false}).catch(() => null)
		const hasPlaceholder = !!(rootHint && (await exists(join(rootHint, 'computers', clean, REMOTE_MARK))))
		if (!stored.some((c) => c.id === clean) && !hasConfig && !hasKey && !hasPlaceholder) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		if (computerJobs.has(clean)) throw new RpcError('CONFLICT', 'That computer is busy')
		if (hasConfig) {
			const next = {...config.computers}
			delete next[clean]
			config.computers = next
			await saveConfig()
		}
		const root = await repoReal({create: false}).catch(() => null)
		if (root) await rm(join(root, 'computers', clean), {recursive: true, force: true})
		await rm(computerKey(clean), {force: true})
		await deleteComputerBackup(clean)
		return true
	}
	async function remoteComputerFiles(id) {
		const prefix = `computers/${id}/`
		const files = new Set()
		if (hasNas()) {
			const remote = await remoteFiles(config.nas, secrets.nasPassword)
			for (const rel of remote.keys()) if (rel.startsWith(prefix)) files.add(rel)
		}
		if (hasGdrive()) {
			const root = await gdrive.findFolderReadOnly(config.gdrive.folderId, `computers/${id}`)
			if (root) {
				const walk = async (folderId, relPrefix) => {
					for (const item of await gdrive.listFolderChildren(folderId)) {
						const rel = `${relPrefix}/${item.name}`
						if (item.mimeType === 'application/vnd.google-apps.folder') await walk(item.id, rel)
						else files.add(rel)
					}
				}
				await walk(root, `computers/${id}`)
			}
		}
		for (const provider of activeS3Providers()) {
			const remote = await makeS3Client(provider).listObjects(`computers/${id}`)
			for (const rel of remote.keys()) files.add(rel)
		}
		return [...files]
	}
	async function deleteComputerRemote(id) {
		const wanted = await remoteComputerFiles(id)
		if (!wanted.length) return
		if (hasNas()) {
			for (let i = 0; i < wanted.length; i += 200) {
				const r = await smb(config.nas, secrets.nasPassword, {lines: [...intoFolder(config.nas.folder), ...wanted.slice(i, i + 200).map((p) => `del ${q(p)}`)]})
				const bad = r.errors.filter((e) => e !== 'NT_STATUS_NO_SUCH_FILE' && e !== 'NT_STATUS_OBJECT_NAME_NOT_FOUND')
				if (bad.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(bad))
			}
		}
		if (hasGdrive()) {
			for (const rel of wanted) await gdrive.deleteObject(config.gdrive.folderId, rel)
		}
		for (const provider of activeS3Providers()) {
			const client = makeS3Client(provider)
			for (const rel of wanted) await client.deleteObject(rel)
		}
	}
	const computerDeletesFile = join(dir, 'computer-deletes.json')
	async function readComputerDeletes() {
		try {
			const rows = JSON.parse(await readFile(computerDeletesFile, 'utf8'))
			return Array.isArray(rows) ? rows.filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) : []
		} catch (error) {
			if (error?.code === 'ENOENT') return []
			throw error
		}
	}
	async function writeComputerDeletes(ids) {
		await writeAtomic(computerDeletesFile, `${JSON.stringify(ids, null, '\t')}\n`)
	}
	async function flushComputerDeletes() {
		const ids = await readComputerDeletes()
		if (!ids.length) return
		const left = []
		for (const id of ids) {
			try {
				await deleteComputerRemote(id)
			} catch {
				left.push(id)
			}
		}
		await writeComputerDeletes(left)
	}
	async function deleteComputerBackup(id) {
		if (!hasTarget()) return
		try {
			await deleteComputerRemote(id)
			const left = (await readComputerDeletes()).filter((row) => row !== id)
			await writeComputerDeletes(left)
		} catch {
			const ids = await readComputerDeletes()
			if (!ids.includes(id)) ids.push(id)
			await writeComputerDeletes(ids)
		}
	}

	async function setComputer(input = {}) {
		await ready
		if (input?.remove === true) return removeComputerBackups(input.id)
		const a = await agentOf(input.id)
		if (!hasStore() || !(await hasKey())) throw new RpcError('PRECONDITION_FAILED', 'Set up backups for this server first')
		const c = computerConfig(a.id)
		if (input.folders !== undefined) c.folders = cleanFolders(input.folders)
		if (input.schedule) c.schedule = cleanOptions({schedule: input.schedule}).schedule
		if (input.place === 'system' || input.place === 'other') {
			c.place = input.place
			c.dest = input.place === 'other' ? String(input.dest ?? '').trim() : 'system'
			if (c.place === 'other') {
				if (!c.dest || c.dest === a.id || c.dest === 'system' || c.dest === 'server') throw new RpcError('BAD_REQUEST', 'Choose another computer as the destination')
				const dest = (await swarm?.agents())?.find((x) => x.id === c.dest)
				if (!dest) throw new RpcError('BAD_REQUEST', 'Choose another Linux computer as the destination')
				if (!joinedLinuxDestination(dest)) throw new RpcError('BAD_REQUEST', dest.online === false ? `${dest.name} is offline right now` : 'Choose another Linux computer as the destination')
				if (dest.on === false) throw new RpcError('FORBIDDEN', `Backups aren’t switched on for ${dest.name}`)
			}
		}
		if (input.enabled !== undefined) {
			if (input.enabled === true && !a.on) throw new RpcError('FORBIDDEN', backupsOffMessage(a))
			c.enabled = input.enabled === true
		}
		if (c.enabled && !c.folders.length) throw new RpcError('BAD_REQUEST', 'Choose at least one folder to back up')
		if (c.enabled) {
			if (c.place === 'other' && c.dest) await fetchComputerStoreFromDest(a.id, c.dest).catch(() => {})
			await ensureComputerRepo(a.id)
		}
		if (input.folders !== undefined || input.schedule || input.enabled === true) {
			c.lastAttemptAt = 0
			c.failures = 0
			c.failedSlot = 0
		}
		config.computers = {...(config.computers ?? {}), [a.id]: c}
		await saveConfig()
		return (await computers()).find((x) => x.id === a.id)
	}

	async function runComputer(id, reason = 'manual', auth = null) {
		await ready
		const a = await agentOf(id)
		const c = computerConfig(a.id)
		if (computerJobs.has(a.id)) throw new RpcError('CONFLICT', `${a.name} is already backing up`)
		if (!c.enabled || !c.folders.length) throw new RpcError('PRECONDITION_FAILED', `Choose ${a.name}’s folders first`)
		if (!a.on) throw new RpcError('FORBIDDEN', `Backups aren’t switched on for ${a.name}`)
		if (!a.online) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		if (c.place === 'other') {
			const dest = (await swarm?.agents())?.find((x) => x.id === c.dest)
			if (!joinedLinuxDestination(dest)) throw new RpcError('PRECONDITION_FAILED', dest?.online === false ? `${dest.name} is offline right now` : 'Choose another Linux computer as the destination')
			if (dest.on === false) throw new RpcError('FORBIDDEN', `Backups aren’t switched on for ${dest.name}`)
		}
		const entry = {id: randomBytes(4).toString('hex'), computer: a.id, name: a.name, reason, startedAt: now(), endedAt: null, ok: false, error: null, items: [], added: 0, nas: null, s3: null}
		computerJobs.set(a.id, {step: 'Getting ready', progress: 0, startedAt: entry.startedAt})
		try {
			history.unshift(entry)
			c.lastAttemptAt = now()
			config.computers = {...(config.computers ?? {}), [a.id]: c}
			await saveConfig()
			await saveHistory()
		} catch (error) {
			computerJobs.delete(a.id)
			throw error
		}
		const poll = pollComputerProgress(a.id, (job, p) => {
			computerJobs.set(a.id, {...job, step: p.step || 'Backing up', progress: 0.85 * p.percent})
		})
		const done = (async () => {
			const transfer = await noteStoreTransfer(a.name, 'files', auth)
			try {
				await fetchComputerStore(a.id)
				if (c.place === 'other' && c.dest) await fetchComputerStoreFromDest(a.id, c.dest)
				const repo = await ensureComputerRepo(a.id, {allowInit: false})
				const password = (await readFile(computerKey(a.id), 'utf8')).trim()
				computerJobs.set(a.id, {...computerJobs.get(a.id), step: 'Backing up'})
				const r = await swarm.call(a.id, 'backup-run', {password, folders: c.folders}, 12 * 60 * 60_000)
				entry.added = Number(r?.added) || 0
				entry.items.push({
					kind: 'computer',
					id: a.id,
					name: a.name,
					ok: true,
					added: entry.added,
					files: Number(r?.files) || 0,
					skipped: Array.isArray(r?.skipped) ? r.skipped.slice(0, 20).map(String) : [],
					unreadable: r?.unreadable === true,
				})
				clearInterval(poll)
				computerJobs.set(a.id, {...computerJobs.get(a.id), step: 'Tidying old backups', progress: 0.88})
				const k = config.keep
				await restic(['forget', '--group-by', 'host,paths', '--keep-daily', String(k.daily), '--keep-weekly', String(k.weekly), '--keep-monthly', String(k.monthly), '--keep-last', '1', '--prune'], {repo, passwordFile: computerKey(a.id)})
				if (c.place === 'other') {
					computerJobs.set(a.id, {...computerJobs.get(a.id), step: 'Copying to the other computer', progress: 0.9})
					await copyComputerStore(a.id, c.dest)
					await rm(await computerRepo(a.id), {recursive: true, force: true})
				}
				if (config.nas) {
					computerJobs.set(a.id, {...computerJobs.get(a.id), step: 'Copying to the NAS', progress: 0.92})
					try {
						entry.nas = {ok: true, ...(await mirrorOnce())}
					} catch (e) {
						entry.nas = {ok: false, error: e.message}
					}
				}
				if (hasGdrive()) {
					computerJobs.set(a.id, {...computerJobs.get(a.id), step: 'Uploading encrypted backup to Google Drive', progress: 0.95})
					try {
						entry.gdrive = {ok: true, ...(await mirrorGdriveOnce(undefined, {prefix: isDirectDrive() ? 'computers/' : ''}))}
					} catch (e) {
						if (e instanceof GdriveQuotaError) {
							config.gdrive.quotaPausedUntil = now() + e.retryAfterMs
							await saveConfig().catch(() => {})
							entry.gdrive = {ok: false, quotaPaused: true, error: e.message}
						} else {
							entry.gdrive = {ok: false, error: e.message}
						}
					}
				}
				const s3Targets = activeS3Providers()
				for (const provider of s3Targets) {
					computerJobs.set(a.id, {...computerJobs.get(a.id), step: `Uploading encrypted backup to ${s3ProviderLabel(provider)}`, progress: 0.96})
					try {
						const m = await mirrorS3Once(provider, undefined, {prefix: directS3Provider() === provider ? 'computers/' : ''})
						entry.s3 = {...(entry.s3 ?? {}), [provider]: {ok: true, ...m}}
					} catch (e) {
						entry.s3 = {...(entry.s3 ?? {}), [provider]: {ok: false, error: e.message}}
					}
				}
				const nasOk = !config.nas || !!entry.nas?.ok
				const driveOk = !hasGdrive() || !!entry.gdrive?.ok
				const failedS3 = s3Targets.find((p) => !entry.s3?.[p]?.ok)
				entry.ok = nasOk && driveOk && !failedS3
				entry.error = !nasOk
					? `Saved on this server, but not copied to the NAS: ${entry.nas?.error}`
					: !driveOk
						? `Saved on this server, but Google Drive upload failed: ${entry.gdrive?.error}`
						: failedS3
							? `Saved on this server, but ${s3ProviderLabel(failedS3)} upload failed: ${entry.s3?.[failedS3]?.error}`
							: null
				const cc = computerConfig(a.id)
				cc.lastSuccessAt = entry.startedAt
				cc.failures = 0
				cc.failedSlot = 0
				config.computers = {...(config.computers ?? {}), [a.id]: cc}
				await saveConfig()
			} catch (e) {
				entry.ok = false
				entry.error = e.message
				if (reason === 'scheduled') {
					const cc = computerConfig(a.id)
					const slot = latestSlot(cc.schedule, entry.startedAt) ?? 0
					cc.failures = cc.failedSlot === slot ? (cc.failures || 0) + 1 : 1
					cc.failedSlot = slot
					config.computers = {...(config.computers ?? {}), [a.id]: cc}
					await saveConfig().catch(() => {})
				}
			} finally {
				clearInterval(poll)
				entry.endedAt = now()
				computerJobs.delete(a.id)
				if (!entry.ok && entry.error) {
					const prev = history.find((h) => h !== entry && h.computer === a.id && h.endedAt)
					if (prev && !prev.ok && prev.error === entry.error && prev.reason === entry.reason) {
						entry.attempts = (prev.attempts ?? 1) + 1
						const idx = history.indexOf(prev)
						if (idx >= 0) history.splice(idx, 1)
					}
				}
				await saveHistory().catch(() => {})
				await finishStoreTransfer(transfer, !!entry.ok, entry.error, auth)
				if (entry.ok) failedComputerBackups.delete(a.name)
				else failedComputerBackups.set(a.name, {id: a.id, reason, auth})
			}
		})()
		void done.then(() => backupNotice(auth, a.name, !!entry.ok, entry.error))
		return {id: entry.id, done}
	}

	async function heldComputerStores(root) {
		const held = new Set()
		if (!root) return held
		for (const ent of await readdir(join(root, 'computers'), {withFileTypes: true}).catch(() => [])) {
			if (!ent.isDirectory()) continue
			if (await exists(join(root, 'computers', ent.name, REMOTE_MARK))) held.add(ent.name)
		}
		return held
	}
	const heldRemoteStore = (path, held) => {
		const m = /^computers\/([^/]+)\//.exec(path)
		return !!(m && held.has(m[1]))
	}

	async function fetchComputerStore(id) {
		if ((await readComputerDeletes()).includes(id)) {
			await flushComputerDeletes().catch(() => {})
			return
		}
		const repo = await computerRepo(id)
		if (await exists(join(repo, 'config'))) {
			await rm(join(repo, REMOTE_MARK), {force: true})
			return
		}
		if (!config.nas) return
		const remote = await remoteFiles(config.nas, secrets.nasPassword)
		const prefix = `computers/${id}/`
		const wanted = [...remote.keys()].filter((p) => p.startsWith(prefix))
		if (!wanted.length) return
		for (const remotePath of wanted) {
			const buf = await smbGetFile(config.nas, secrets.nasPassword, remotePath)
			const dest = join(await repoReal(), remotePath)
			await mkdir(dirname(dest), {recursive: true, mode: 0o700})
			await writeFile(dest, buf)
		}
		if (await exists(join(repo, 'config'))) await rm(join(repo, REMOTE_MARK), {force: true})
	}

	function oldBackupChannel(error) {
		return /doesn’t allow the that|doesn’t know|Unknown action|isn’t switched on/.test(String(error?.message ?? error))
	}
	async function pullComputerFile(destId, sourceId, path, dest) {
		if (typeof swarm?.pull !== 'function') return false
		await mkdir(dirname(dest), {recursive: true, mode: 0o700})
		await writeFile(dest, Buffer.alloc(0))
		const fh = await open(dest, 'r+')
		let offset = 0
		try {
			await swarm.pull(destId, {store: 'computer', source: sourceId, path}, async (buf) => {
				await fh.write(buf, 0, buf.length, offset)
				offset += buf.length
			})
			return true
		} catch (error) {
			if (!oldBackupChannel(error)) throw error
			return false
		} finally {
			await fh.close()
		}
	}
	async function pushComputerFile(destId, sourceId, path, filePath) {
		if (typeof swarm?.push !== 'function') return false
		const size = (await stat(filePath)).size
		const fh = await open(filePath, 'r')
		let offset = 0
		try {
			await swarm.push(destId, {store: 'computer', source: sourceId, path}, size, async (n) => {
				const buf = Buffer.alloc(n)
				const {bytesRead} = await fh.read(buf, 0, n, offset)
				offset += bytesRead
				return buf.subarray(0, bytesRead)
			})
			return true
		} catch (error) {
			if (!oldBackupChannel(error)) throw error
			return false
		} finally {
			await fh.close()
		}
	}
	async function fetchComputerStoreFromDest(sourceId, destId) {
		const repo = await computerRepo(sourceId)
		if (await exists(join(repo, 'config'))) return
		const listed = await swarm.call(destId, 'computer-store-list', {source: sourceId}, 60_000)
		const files = Array.isArray(listed?.files) ? listed.files.map(String) : []
		if (!files.length) return
		const chunkSize = 256 * 1024
		for (const path of files) {
			const parts = String(path).split('/').filter(Boolean)
			if (!parts.length || parts.some((part) => part === '.' || part === '..')) continue
			const dest = join(repo, ...parts)
			if (await pullComputerFile(destId, sourceId, path, dest)) continue
			const chunks = []
			let offset = 0
			for (;;) {
				const chunk = await swarm.call(destId, 'computer-store-get', {source: sourceId, path, offset, length: chunkSize}, 60_000)
				const buf = Buffer.from(String(chunk?.data ?? ''), 'base64')
				chunks.push(buf)
				offset += buf.length
				const size = Number(chunk?.size)
				if (!buf.length || (Number.isFinite(size) && offset >= size) || buf.length < chunkSize) break
			}
			await mkdir(dirname(dest), {recursive: true, mode: 0o700})
			await writeFile(dest, Buffer.concat(chunks))
		}
	}

	async function copyComputerStore(sourceId, destId) {
		const repo = await computerRepo(sourceId)
		const files = []
		async function walk(dir, prefix) {
			for (const ent of await readdir(dir, {withFileTypes: true})) {
				const rel = prefix ? `${prefix}/${ent.name}` : ent.name
				if (ent.isDirectory()) await walk(join(dir, ent.name), rel)
				else if (ent.isFile() && !rel.startsWith('locks/')) files.push(rel)
			}
		}
		await walk(repo, '')
		if (!files.length) throw new RpcError('PRECONDITION_FAILED', 'The backup store is empty')
		const chunkSize = 256 * 1024
		for (const path of files) {
			if (await pushComputerFile(destId, sourceId, path, join(repo, path))) continue
			const buf = await readFile(join(repo, path))
			if (!buf.length) {
				await swarm.call(destId, 'computer-store-put', {source: sourceId, path, offset: 0, data: ''}, 60_000)
				continue
			}
			for (let offset = 0; offset < buf.length; offset += chunkSize) {
				await swarm.call(destId, 'computer-store-put', {source: sourceId, path, offset, data: buf.subarray(offset, offset + chunkSize).toString('base64')}, 60_000)
			}
		}
		const listed = await swarm.call(destId, 'computer-store-list', {source: sourceId}, 60_000).catch(() => null)
		const keep = new Set(files)
		for (const path of Array.isArray(listed?.files) ? listed.files : []) {
			if (!keep.has(String(path))) await swarm.call(destId, 'computer-store-delete', {source: sourceId, path}, 60_000)
		}
	}

	async function computerSnapshots(input = {}) {
		await ready
		const a = await computerTarget(input.id)
		const c = computerConfig(a.id)
		if (c.place === 'other' && c.dest) await fetchComputerStoreFromDest(a.id, c.dest).catch(() => {})
		else await fetchComputerStore(a.id).catch(() => {})
		const repo = await computerRepo(a.id)
		if (!(await exists(join(repo, 'config'))) || !(await exists(computerKey(a.id)))) return []
		const {stdout} = await restic(['snapshots', '--json'], {repo, passwordFile: computerKey(a.id), timeout: 120_000})
		return JSON.parse(stdout || '[]')
			.map((sn) => ({id: sn.id, shortId: sn.short_id ?? sn.id.slice(0, 8), time: Date.parse(sn.time), paths: sn.paths ?? [], size: sn.summary?.total_bytes_processed ?? null}))
			.sort((x, y) => y.time - x.time)
	}

	async function restoreRemovedComputer(a, snapshotId) {
		if (!(await exists(computerKey(a.id)))) throw new RpcError('PRECONDITION_FAILED', 'The key for those backups is missing, so they can’t be opened')
		computerJobs.set(a.id, {step: 'Restoring', progress: 0, startedAt: now()})
		const done = (async () => {
			const c = computerConfig(a.id)
			try {
				const safe = String(a.name || a.id).replace(/[\\/]/g, ' ').replace(/\.\./g, '').trim().slice(0, 48) || a.id
				const folder = `Restored/${safe}`
				const {real} = await files.resolve(`/Home/${folder}`, {mustExist: false})
				await mkdir(real, {recursive: true, mode: 0o700})
				await restic(['restore', snapshotId, '--target', real], {repo: await computerRepo(a.id), passwordFile: computerKey(a.id), timeout: 12 * 60 * 60_000})
				c.lastRestore = {at: now(), ok: true, folder}
			} catch (e) {
				c.lastRestore = {at: now(), ok: false, error: e.message}
			} finally {
				computerJobs.delete(a.id)
				config.computers = {...(config.computers ?? {}), [a.id]: {...computerConfig(a.id), lastRestore: c.lastRestore}}
				await saveConfig().catch(() => {})
			}
		})()
		return {started: true, done}
	}

	async function restoreComputer(input = {}) {
		await ready
		const a = await computerTarget(input.id)
		const snapshotId = String(input.snapshotId ?? '')
		if (!SNAPSHOT.test(snapshotId)) throw new RpcError('BAD_REQUEST', 'Bad restore')
		if (!(await computerSnapshots({id: a.id})).some((x) => x.id === snapshotId)) throw new RpcError('NOT_FOUND', 'That backup isn’t there')
		if (computerJobs.has(a.id)) throw new RpcError('CONFLICT', `${a.name} is busy`)
		if (a.removed) return restoreRemovedComputer(a, snapshotId)
		if (!a.online) throw new RpcError('PRECONDITION_FAILED', `${a.name} is offline right now`)
		computerJobs.set(a.id, {step: 'Restoring', progress: 0, startedAt: now()})
		const poll = pollComputerProgress(a.id, (job, p) => {
			computerJobs.set(a.id, {...job, step: 'Restoring', progress: p.percent})
		})
		const done = (async () => {
			const c = computerConfig(a.id)
			try {
				const password = (await readFile(computerKey(a.id), 'utf8')).trim()
				const r = await swarm.call(a.id, 'backup-restore', {password, snapshot: snapshotId}, 12 * 60 * 60_000)
				c.lastRestore = {at: now(), ok: true, folder: String(r?.folder ?? '').slice(0, 300)}
			} catch (e) {
				c.lastRestore = {at: now(), ok: false, error: e.message}
			} finally {
				clearInterval(poll)
				computerJobs.delete(a.id)
				config.computers = {...(config.computers ?? {}), [a.id]: {...computerConfig(a.id), lastRestore: c.lastRestore}}
				await saveConfig().catch(() => {})
			}
		})()
		return {started: true, done}
	}

	const TYPES = new Set(['data', 'keys', 'locks', 'snapshots', 'index'])
	const OBJECT = /^[0-9a-f]{64}$/
	const MAX_OBJECT = 1024 * 1024 * 1024
	async function handleUpload(req, res, agentId, sub) {
		const send = (code, body = '', type = 'text/plain') => {
			res.writeHead(code, {'content-type': type, 'cache-control': 'no-store'})
			res.end(body)
		}
		const repo = await computerRepo(agentId)
		if (!(await exists(join(repo, 'config')))) return send(404, 'No backup store for this computer yet')
		const parts = sub.split('/').filter(Boolean)
		const method = req.method
		if (parts.length === 0 && method === 'POST') return send(403, 'This store already exists')
		if (parts.length === 1 && parts[0] === 'config') {
			if (method === 'HEAD' || method === 'GET') return serveFile(req, res, join(repo, 'config'))
			return send(403, 'Read-only')
		}
		const type = parts[0]
		if (!TYPES.has(type) || parts.length > 2) return send(404)
		const folderOf = (name) => (type === 'data' ? join(repo, 'data', name.slice(0, 2)) : join(repo, type))
		if (parts.length === 1) {
			if (method !== 'GET') return send(405)
			const out = []
			const dirs = type === 'data' ? (await readdir(join(repo, 'data')).catch(() => [])).map((d) => join(repo, 'data', d)) : [join(repo, type)]
			for (const d of dirs) for (const name of await readdir(d).catch(() => [])) if (OBJECT.test(name)) out.push({name, size: (await stat(join(d, name))).size})
			const v2 = String(req.headers.accept ?? '').includes('application/vnd.x.restic.rest.v2')
			return send(200, JSON.stringify(v2 ? out : out.map((o) => o.name)), v2 ? 'application/vnd.x.restic.rest.v2' : 'application/vnd.x.restic.rest.v1')
		}
		const name = parts[1]
		if (!OBJECT.test(name)) return send(404)
		const file = join(folderOf(name), name)
		if (method === 'HEAD' || method === 'GET') return serveFile(req, res, file)
		if (method === 'DELETE') {
			if (type !== 'locks') return send(403, 'Backups can only be added from a computer')
			await rm(file, {force: true})
			return send(200)
		}
		if (method !== 'POST') return send(405)
		if (type !== 'locks' && (await exists(file))) return send(403, 'Already stored')
		const length = Number(req.headers['content-length'])
		if (Number.isFinite(length) && length > MAX_OBJECT) return send(413)
		await mkdir(folderOf(name), {recursive: true, mode: 0o700})
		const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
		const {createWriteStream} = await import('node:fs')
		const out = createWriteStream(tmp, {mode: 0o600})
		let size = 0
		try {
			const limit = new Transform({
				transform(chunk, _enc, cb) {
					size += chunk.length
					if (size > MAX_OBJECT) return cb(new Error('Too large'))
					cb(null, chunk)
				},
			})
			await pipeline(req, limit, out)
			if (type !== 'locks' && (await exists(file))) {
				await rm(tmp, {force: true})
				return send(403, 'Already stored')
			}
			await rename(tmp, file)
			return send(200)
		} catch (e) {
			out.destroy()
			await rm(tmp, {force: true})
			if (!res.headersSent) e?.message === 'Too large' ? send(413) : send(400, 'Upload failed')
		}
	}
	async function serveFile(req, res, file) {
		const st = await stat(file).catch(() => null)
		if (!st?.isFile()) {
			res.writeHead(404, {'content-type': 'text/plain'})
			return res.end()
		}
		const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''))
		let start = 0
		let end = st.size - 1
		if (range) {
			start = Number(range[1])
			end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1
			if (start > end || start >= st.size) {
				res.writeHead(416, {'content-range': `bytes */${st.size}`})
				return res.end()
			}
		}
		res.writeHead(range ? 206 : 200, {'content-type': 'application/octet-stream', 'content-length': end - start + 1, ...(range ? {'content-range': `bytes ${start}-${end}/${st.size}`} : {})})
		if (req.method === 'HEAD') return res.end()
		const {createReadStream} = await import('node:fs')
		pipeline(createReadStream(file, {start, end}), res).catch(() => {})
	}

	function lastServerActivity() {
		const last = history.find((h) => h && !h.computer)?.startedAt ?? 0
		const since = Number(config.scheduleSince) || 0
		if (last || since) return Math.max(last, since)
		return startedAt
	}
	async function gdriveGuestFiles() {
		const files = new Map()
		if (!hasGdrive()) return files
		const root = await gdrive.findFolderReadOnly(config.gdrive.folderId, 'guest')
		if (!root) return files
		const walk = async (folderId, prefix) => {
			for (const item of await gdrive.listFolderChildren(folderId)) {
				const rel = `${prefix}/${item.name}`
				if (item.mimeType === 'application/vnd.google-apps.folder') await walk(item.id, rel)
				else files.set(rel, Number(item.size) || 0)
			}
		}
		await walk(root, 'guest')
		return files
	}
	async function readNasGuestFile(rel) {
		try {
			return await smbGetFile(config.nas, secrets.nasPassword, rel)
		} catch {
			return null
		}
	}
	async function readGdriveGuestFile(rel) {
		try {
			const parts = String(rel).split('/').filter(Boolean)
			const name = parts.pop()
			const folderId = name ? await gdrive.findFolderReadOnly(config.gdrive.folderId, parts.join('/')) : null
			const child = folderId && name ? await gdrive.findChild(folderId, name) : null
			if (child?.id) return await gdrive.downloadBuffer(child.id)
			return null
		} catch {
			return null
		}
	}
	async function readS3GuestFile(provider, rel) {
		try {
			return await makeS3Client(provider).getObject(rel)
		} catch {
			return null
		}
	}
	async function guestTargetListings() {
		const listings = []
		if (hasNas()) listings.push({listing: await remoteFiles(config.nas, secrets.nasPassword), read: readNasGuestFile})
		if (hasGdrive()) listings.push({listing: await gdriveGuestFiles(), read: readGdriveGuestFile})
		for (const provider of activeS3Providers()) {
			listings.push({listing: await makeS3Client(provider).listObjects('guest'), read: (rel) => readS3GuestFile(provider, rel)})
		}
		return listings
	}
	function listingSize(value) {
		if (typeof value === 'number') return value
		return Number(value?.size) || 0
	}
	async function fileSha256(path) {
		const hash = createHash('sha256')
		await pipeline(createReadStream(path), hash)
		return hash.digest('hex')
	}
	async function containerArchiveMatches(path) {
		const want = (await readFile(`${path}.sha256`, 'utf8').catch(() => '')).trim().toLowerCase()
		if (!/^[0-9a-f]{64}$/.test(want)) return false
		const have = await fileSha256(path).catch(() => '')
		return have === want
	}
	async function shouldUploadGuestCopy(kind, id, files) {
		const listings = await guestTargetListings()
		if (!listings.length) return false
		const prefix = guestPrefix(kind, id)
		if (kind === 'container') {
			const archive = files.find((file) => file.rel.endsWith('.tar.gz'))
			if (!archive || !(await containerArchiveMatches(archive.abs))) return false
		}
		for (const target of listings) {
			const listing = target.listing
			for (const file of files) {
				const rel = `${prefix}/${file.rel}`
				if (!listing.has(rel)) return true
				const localSize = await stat(file.abs).then((st) => st.size, () => 0)
				const remoteSize = listingSize(listing.get(rel))
				if (kind === 'container' && file.rel.endsWith('.sha256')) {
					const remote = await target.read(rel)
					const local = await readFile(file.abs).catch(() => null)
					if (!remote || !local || Buffer.compare(remote, local) !== 0) return true
					continue
				}
				if (kind === 'container' ? remoteSize !== localSize : remoteSize < localSize) return true
			}
		}
		return false
	}
	async function localContainerCopies() {
		const dir = join(dataDir, 'container-backups')
		const out = []
		for (const file of await readdir(dir).catch(() => [])) {
			if (!/^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/.test(file)) continue
			const path = join(dir, file)
			if (!(await containerArchiveMatches(path))) continue
			out.push({id: file, path})
		}
		return out
	}
	async function uploadMissingGuestCopies() {
		const pending = new Set((await readGuestDeletes()).map((row) => `${row.kind}:${row.id}`))
		for (const row of await localVmCopies()) {
			if (pending.has(`vm:${row.id}`)) continue
			const files = await guestFiles(row.path).catch(() => [])
			if (!files.length) continue
			if (!(await shouldUploadGuestCopy('vm', row.id, files).catch(() => false))) continue
			await storeGuestBackup({kind: 'vm', id: row.id, path: row.path}).catch(() => {})
		}
		for (const row of await localContainerCopies()) {
			if (pending.has(`container:${row.id}`)) continue
			const files = await guestFiles(row.path).catch(() => [])
			if (!files.length) continue
			if (!(await shouldUploadGuestCopy('container', row.id, files).catch(() => false))) continue
			await storeGuestBackup({kind: 'container', id: row.id, path: row.path}).catch(() => {})
		}
	}
	async function mirrorLocalStore() {
		if (isDirectCloud()) return
		const root = await repoReal({create: false}).catch(() => null)
		if (!root || !(await exists(join(root, 'server', 'config')))) return
		if (hasNas()) await mirrorOnce().catch(() => {})
		if (hasGdrive()) await mirrorGdriveOnce().catch(() => {})
		for (const provider of activeS3Providers()) await mirrorS3Once(provider).catch(() => {})
	}
	let reconcileLock = Promise.resolve()
	async function reconcileRemotes() {
		const run = reconcileLock.then(() => reconcileRemotesNow())
		reconcileLock = run.catch(() => {})
		return run
	}
	async function reconcileRemotesNow() {
		await ready
		if (job || computerJobs.size || !hasTarget()) return
		await flushGuestDeletes().catch(() => {})
		await flushComputerDeletes().catch(() => {})
		await uploadMissingGuestCopies().catch(() => {})
		await mirrorLocalStore().catch(() => {})
		await matchLocalGuestCopies().catch(() => {})
	}
	async function tick() {
		await ready
		if (swarm && hasStore() && (await hasKey())) {
			const started = []
			for (const a of await swarm.agents().catch(() => [])) {
				const c = computerConfig(a.id)
				if (!c.enabled || !a.on || !a.online || computerJobs.has(a.id)) continue
				const slot = latestSlot(c.schedule, now())
				if (computerDue(c, slot, now())) started.push(runComputer(a.id, 'scheduled', noticeOwner()).catch(() => {}))
			}
			await Promise.all(started)
		}
		await reconcileRemotes().catch(() => {})
		if (!hasStore() || job || !(await hasKey())) return
		if (hasGdrive() && config.gdrive.quotaPausedUntil && now() < config.gdrive.quotaPausedUntil && !config.nas && !hasAnyS3()) return
		const slot = latestSlot(config.schedule, now())
		if (!slot || lastServerActivity() >= slot) return
		await runBackup('scheduled', noticeOwner()).catch(() => {})
	}
	ready.then(() => {
		if (timers) {
			timer = setInterval(() => tick().catch(() => {}), 60_000)
			timer.unref?.()
		}
	}).catch((e) => console.error('[omarchyd] backups', e.message))

	function gdriveSummary() {
		const g = config.gdrive
		return {
			connected: !!(g?.folderId && secrets.gdriveRefreshToken),
			enabled: !!g?.enabled,
			mode: g?.mode === 'mirror' ? 'mirror' : 'direct',
			folderName: g?.folderName ?? 'My Own Data Center Backups',
			folderId: g?.folderId ?? null,
			email: g?.email ?? '',
			displayName: g?.displayName ?? '',
			packSizeMiB: clampInt(g?.packSizeMiB, 16, 128, 64),
			quota: g?.quota ?? null,
			quotaPausedUntil: Number(g?.quotaPausedUntil) || 0,
			hasClientId: !!secrets.gdriveClientId,
			hasClientSecret: !!secrets.gdriveClientSecret,
			scope: GDRIVE_SCOPE,
		}
	}

	function s3Summary(provider) {
		const cfg = s3Config(provider)
		const creds = s3Creds(provider)
		const hasAccessKeyId = !!creds.accessKeyId
		const hasSecretAccessKey = !!creds.secretAccessKey
		return {
			provider,
			label: s3ProviderLabel(provider),
			connected: !!(cfg?.endpoint && cfg?.bucket && hasAccessKeyId && hasSecretAccessKey),
			enabled: !!cfg?.enabled,
			mode: cfg?.mode === 'mirror' ? 'mirror' : 'direct',
			accountId: cfg?.accountId ?? '',
			endpoint: cfg?.endpoint ?? '',
			region: cfg?.region ?? (provider === 'r2' ? 'auto' : 'us-west-004'),
			bucket: cfg?.bucket ?? '',
			prefix: cfg?.prefix ?? 'omarchy-server',
			packSizeMiB: clampInt(cfg?.packSizeMiB, 16, 128, 64),
			hasAccessKeyId,
			hasSecretAccessKey,
		}
	}
	function s3AllSummary() {
		return {r2: s3Summary('r2'), backblaze: s3Summary('backblaze')}
	}

	async function status() {
		await ready
		const configured = hasStore() && (await hasKey())
		return {
			configured,
			nas: config.nas ? {...config.nas, hasPassword: !!secrets.nasPassword} : null,
			gdrive: gdriveSummary(),
			s3: s3AllSummary(),
			repo: config.repo,
			include: {apps: config.include?.apps !== false, settings: config.include?.settings !== false, machineBackups: config.include?.machineBackups === true},
			customPaths: Array.isArray(config.customPaths) ? config.customPaths : [],
			pauseApps: config.pauseApps,
			schedule: config.schedule,
			keep: config.keep,
			keepOnServer: keepOnServer(),
			localRetention: config.localRetention === true,
			localKeep: clampInt(config.localKeep, 1, 60, 2),
			joinedKeepLocal: config.joinedKeepLocal !== false,
			keySaved: !!config.keySaved,
			running: job,
			computersRunning: computerJobs.size,
			nextRunAt: configured ? nextRun(config.schedule, now()) : null,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
			last: history.find((h) => h && !h.computer && h.endedAt) ?? null,
			history: history.slice(),
			engine: engine ? {version: engine.version} : null,
			damaged: [...damagedFiles].map((file) => basename(file)),
		}
	}

	async function discover() {
		try {
			const {stdout} = await run('avahi-browse', ['-tpr', '_smb._tcp'], {env: baseEnv(), timeout: 6000})
			const seen = new Map()
			for (const line of stdout.split('\n')) {
				const f = line.split(';')
				if (f[0] !== '=' || f[2] !== 'IPv4') continue
				const host = f[6]?.replace(/\.$/, '')
				if (host && HOST.test(host) && !seen.has(host)) seen.set(host, {host, name: unescapeAvahi(f[3]), address: f[7]})
			}
			return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
		} catch {
			return []
		}
	}

	async function shares(input = {}) {
		await ready
		const nas = cleanNas(input, {needShare: false})
		const password = input.password ? String(input.password) : nas.host === config.nas?.host && nas.username === config.nas?.username ? secrets.nasPassword : ''
		if (!password) throw new RpcError('BAD_REQUEST', 'Enter the NAS account’s password')
		const r = await smb(nas, password, {list: true, timeout: 30_000})
		if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
		return r.text
			.split('\n')
			.map((l) => l.split('|'))
			.filter((f) => f[0] === 'Disk' && f[1] && !f[1].endsWith('$') && NAME.test(f[1]))
			.map((f) => ({name: f[1], comment: f[2] ?? ''}))
	}

	async function testNas(nas, password) {
		const probe = join(dir, `nas-check-${randomBytes(4).toString('hex')}`)
		await writeFile(probe, 'Omarchy Server backup check\n', {mode: 0o600})
		try {
			const name = '.omarchy-server-check'
			const r = await smb(nas, password, {lines: [...intoFolder(nas.folder), `put ${q(probe)} ${q(name)}`, 'ls', `del ${q(name)}`], timeout: 60_000})
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
			if (!r.text.includes(name)) throw new RpcError('PRECONDITION_FAILED', 'Couldn’t write to that folder on the NAS')
		} finally {
			await rm(probe, {force: true})
		}
	}

	async function checkNasFolder(nas, password) {
		const remote = await remoteFiles(nas, password)
		if (!hasRemoteStore(remote)) return
		if (await hasKey()) {
			const root = await repoReal({create: false}).catch(() => null)
			if (await nasMatchesLocal(nas, password, remote, root)) return
		}
		throw new RpcError('PRECONDITION_FAILED', 'That folder already has backups. Use “Restore from an existing backup”, or choose another folder.')
	}

	function cleanCustomPaths(list) {
		if (!Array.isArray(list)) return []
		if (list.length > 16) throw new RpcError('BAD_REQUEST', 'Choose up to 16 extra folders')
		const out = []
		for (const raw of list) {
			const p = String(raw ?? '').trim().replace(/\/+$/, '')
			if (!p) continue
			if (!(p.startsWith('/Home/') || p === '/Home' || p.startsWith('/Pools/') || p === '/Pools') || p.includes('..') || /["\x00-\x1f]/.test(p)) {
				throw new RpcError('BAD_REQUEST', `Extra backup folder “${p.slice(0, 60)}” must be under /Home or /Pools`)
			}
			if (!out.includes(p)) out.push(p)
		}
		return out
	}

	function cleanOptions(input = {}) {
		const out = {}
		if (input.include) {
			out.include = {
				apps: input.include.apps !== false,
				settings: input.include.settings !== false,
				machineBackups: input.include.machineBackups === true,
			}
			if (input.include.customPaths !== undefined) out.customPaths = cleanCustomPaths(input.include.customPaths)
		}
		if (input.customPaths !== undefined) out.customPaths = cleanCustomPaths(input.customPaths)
		if (input.pauseApps !== undefined) out.pauseApps = input.pauseApps !== false
		if (input.schedule) {
			const f = ['off', 'daily', 'weekly'].includes(input.schedule.frequency) ? input.schedule.frequency : 'daily'
			out.schedule = {frequency: f, hour: clampInt(input.schedule.hour, 0, 23, 3), weekday: clampInt(input.schedule.weekday, 0, 6, 0)}
		}
		if (input.keep) out.keep = {daily: clampInt(input.keep.daily, 1, 60, 7), weekly: clampInt(input.keep.weekly, 0, 52, 4), monthly: clampInt(input.keep.monthly, 0, 120, 6)}
		if (input.keepOnServer !== undefined) out.keepOnServer = input.keepOnServer === true
		if (input.localRetention !== undefined) out.localRetention = input.localRetention === true
		if (input.localKeep !== undefined) out.localKeep = clampInt(Number(input.localKeep), 1, 60, 2)
		if (input.joinedKeepLocal !== undefined) out.joinedKeepLocal = input.joinedKeepLocal !== false
		if (input.repo !== undefined) {
			const repo = String(input.repo)
			if (!repo.startsWith('/Home/') || repo.includes('"') || /[\x00-\x1f]/.test(repo)) throw new RpcError('BAD_REQUEST', 'Choose a folder in Home or on a storage pool')
			out.repo = repo
		}
		return out
	}

	async function configure(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		const before = structuredClone(config)
		const out = {}
		let nasPassword = secrets.nasPassword
		if (before.nas && (await hasKey()) && (input.repo === undefined || String(input.repo) === before.repo)) await ensureRepo({allowInit: false})
		if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
		if (input.nas) {
			const nas = cleanNas(input.nas)
			const password = input.nas.password ? String(input.nas.password) : config.nas?.host === nas.host && config.nas?.username === nas.username ? secrets.nasPassword : ''
			if (!password) throw new RpcError('BAD_REQUEST', 'Enter the NAS account’s password')
			await testNas(nas, password)
			await checkNasFolder(nas, password)
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			nasPassword = password
			config.nas = nas
		}
		const opts = cleanOptions(input)
		let newKey = false
		let stage = 'folder'
		try {
			if (opts.repo && opts.repo !== config.repo && (await hasKey()) && !isDirectCloud() && (await exists(join(await serverRepo(), 'config')))) throw new RpcError('CONFLICT', 'The backup folder can’t move once backups exist')
			Object.assign(config, opts)
			if (!hasStore()) throw new RpcError('BAD_REQUEST', 'Keep backups on this server, or connect a NAS, Google Drive, or S3 storage first')
			stage = 'engine'
			await ensureEngine()
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			stage = 'folder'
			if (!(await hasKey())) {
				const real = !isDirectCloud() ? await repoReal({create: false}).catch(() => null) : null
				const storeThere = real && ((await exists(join(real, 'server', 'config'))) || ((await exists(join(real, 'config'))) && (await exists(join(real, 'keys')))))
				if (storeThere) throw new RpcError('PRECONDITION_FAILED', `${config.repo} already has a backup, but the recovery key is missing. Use “Restore from an existing backup” with the old key.`)
				if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
				const key = recoveryKey()
				await writePrivate(keyFile, `${key}\n`)
				newKey = true
				config.keySaved = false
				out.recoveryKey = key
			}
			if (!isDirectCloud()) await ensureRepo()
		} catch (e) {
			if (!resetSince()) config = before
			if (newKey) await rm(keyFile, {force: true})
			if (e instanceof RpcError) throw e
			if (stage === 'engine') throw new RpcError('PRECONDITION_FAILED', `Couldn’t set up the backup program (restic): ${e.message}`)
			throw new RpcError('INTERNAL_SERVER_ERROR', `Couldn’t set up the backup folder (${config.repo}): ${e.message}`)
		}
		if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
		if (nasPassword !== secrets.nasPassword) {
			secrets.nasPassword = nasPassword
			await saveSecrets()
		}
		if (!before.nas || (opts.schedule && (opts.schedule.frequency !== before.schedule.frequency || opts.schedule.hour !== before.schedule.hour || opts.schedule.weekday !== before.schedule.weekday))) {
			config.scheduleSince = now()
		}
		await saveConfig()
		void reconcileRemotes().catch(() => {})
		return {...(await status()), ...out}
	}

	async function showKey() {
		await ready
		if (!(await hasKey())) throw new RpcError('NOT_FOUND', 'Backups aren’t set up')
		return {recoveryKey: (await readFile(keyFile, 'utf8')).trim()}
	}
	async function keySaved() {
		await ready
		config.keySaved = true
		await saveConfig()
		return true
	}

	function mapSnapshotsJson(stdout) {
		const list = JSON.parse(stdout || '[]')
		return list
			.map((s) => ({
				id: s.id,
				shortId: s.short_id ?? s.id.slice(0, 8),
				time: Date.parse(s.time),
				tags: s.tags ?? [],
				paths: s.paths ?? [],
				size: s.summary?.total_bytes_processed ?? null,
			}))
			.sort((a, b) => b.time - a.time)
	}

	async function snapshots() {
		await ready
		if (!(await hasKey())) return []
		const directS3 = directS3Provider()
		if (directS3) {
			return withServerRepo(
				async (repoUrl, _bridge, extraEnv) => {
					const hasCfg = await makeS3Client(directS3).existsObject('server/config')
					if (!hasCfg) return []
					const {stdout} = await restic(['snapshots', '--json'], {repo: repoUrl, extraEnv, timeout: 120_000})
					return mapSnapshotsJson(stdout)
				},
				{forceS3Provider: directS3},
			)
		}
		if (isDirectDrive()) {
			return withServerRepo(
				async (repoUrl) => {
					const idx = await gdrive.loadIndex()
					if (!idx.files['server/config']) return []
					const {stdout} = await restic(['snapshots', '--json'], {repo: repoUrl, timeout: 120_000})
					return mapSnapshotsJson(stdout)
				},
				{forceDirect: true},
			)
		}
		const real = await repoReal({create: false}).catch(() => null)
		if (!real) return []
		await migrateLegacyRepo(real)
		if (!(await exists(join(real, 'server', 'config')))) return []
		const {stdout} = await restic(['snapshots', '--json'], {timeout: 120_000})
		return mapSnapshotsJson(stdout)
	}

	async function restoreApp(input = {}) {
		await ready
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		const snapshotId = String(input.snapshotId ?? '')
		const appId = String(input.appId ?? '')
		if (!SNAPSHOT.test(snapshotId) || !APP_ID.test(appId)) throw new RpcError('BAD_REQUEST', 'Bad restore')
		job = {step: 'Getting ready', progress: 0, startedAt: now()}
		let snap
		let app
		try {
			snap = (await snapshots()).find((s) => s.id === snapshotId || s.shortId === snapshotId)
			if (!snap || !snap.tags.includes(`app:${appId}`)) throw new RpcError('NOT_FOUND', 'That backup doesn’t have this app')
			app = (await apps.backupTargets()).find((a) => a.id === appId)
			if (!app) throw new RpcError('NOT_FOUND', 'Install the app first, then restore its data')
			if (!snap.paths.includes(app.dir)) throw new RpcError('PRECONDITION_FAILED', 'That backup was made for a different folder')
		} catch (error) {
			job = null
			throw error
		}
		job = {...job, step: `Restoring ${app.name}`}
		const stampNow = now()
		const aside = `${app.dir}.before-restore-${stampNow}`
		const staging = `${app.dir}.restoring-${stampNow}`
		const wipe = (p) => run(unshare ? 'podman' : 'rm', unshare ? ['unshare', 'rm', '-rf', p] : ['-rf', p], {env: baseEnv(), timeout: 30 * 60_000}).catch(() => {})
		let moved = false
		let stopped = false
		try {
			await mkdir(staging, {mode: 0o700})
			await withServerRepo(async (repoUrl, _bridge, extraEnv) => {
				await restic(['restore', snap.id, '--target', staging, '--include', app.dir, '--json'], {inside: true, repo: repoUrl, extraEnv, onLine: progressLine(0, 0.9, `Restoring ${app.name}`)})
			})
			const restored = join(staging, app.dir)
			if (!(await exists(restored))) throw new Error('The backup had no files for this app')
			if (app.running) {
				await markPaused(app.id)
				try {
					await apps.pauseForBackup(app.id)
					stopped = true
				} catch (e) {
					await unmarkPaused(app.id).catch(() => {})
					throw e
				}
			}
			await rename(app.dir, aside)
			moved = true
			await rename(restored, app.dir)
			moved = false
			if (stopped) {
				await apps.resumeAfterBackup(app.id)
				await unmarkPaused(app.id).catch(() => {})
			}
			stopped = false
			await wipe(aside)
			return {restored: app.name, from: snap.time}
		} catch (e) {
			if (moved) await rename(aside, app.dir).catch(() => {})
			if (stopped) {
				await apps.resumeAfterBackup(app.id).catch(() => {})
				await unmarkPaused(app.id).catch(() => {})
			}
			throw new RpcError('INTERNAL_SERVER_ERROR', `Couldn’t restore ${app.name}: ${e.message}`)
		} finally {
			await wipe(staging)
			job = null
		}
	}

	async function connectExisting(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		if (await hasKey()) throw new RpcError('CONFLICT', 'Backups are already set up on this server')
		const nas = cleanNas(input.nas ?? {})
		const password = String(input.nas?.password ?? '')
		const key = String(input.recoveryKey ?? '').trim().toLowerCase()
		if (!/^[a-z0-9]{4}(?:-[a-z0-9]{4}){7}$/.test(key)) throw new RpcError('BAD_REQUEST', 'Enter the recovery key, like abcd-efgh-…')
		const before = structuredClone(config)
		const opts = cleanOptions(input)
		Object.assign(config, opts)
		let real
		try {
			real = await repoReal()
			await mkdir(real, {recursive: true, mode: 0o700})
			if ((await readdir(real)).length) throw new RpcError('PRECONDITION_FAILED', `${config.repo} isn’t empty. Choose an empty folder.`)
		} catch (e) {
			config = before
			throw e
		}
		job = {step: 'Copying the backup from the NAS', progress: 0, startedAt: now()}
		try {
			const remote = await remoteFiles(nas, password)
			const legacy = !remote.has('server/config') && remote.has('config')
			if (!remote.has('server/config') && !legacy) throw new RpcError('NOT_FOUND', 'There’s no backup in that folder')
			await ensureEngine()
			const r = await smb(nas, password, {lines: [...intoFolder(nas.folder), 'recurse ON', 'prompt OFF', `lcd ${q(real)}`, 'mget *']})
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			if (legacy) await migrateLegacyRepo(real)
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			await writePrivate(keyFile, `${key}\n`)
			try {
				await restic(['cat', 'config'], {timeout: 60_000})
			} catch (e) {
				await rm(keyFile, {force: true})
				const out = `${e?.stderr ?? ''}\n${e?.message ?? ''}`
				if (/wrong password|no key found/i.test(out)) {
					throw new RpcError('FORBIDDEN', 'That recovery key doesn’t open this backup')
				}
				if (e instanceof RpcError) throw e
				throw new RpcError('PRECONDITION_FAILED', `Couldn’t open the backup: ${e?.message || 'restic failed'}`)
			}
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			config.nas = nas
			config.keySaved = true
			config.scheduleSince = now()
			secrets.nasPassword = password
			await saveSecrets()
			await saveConfig()
			return status()
		} catch (e) {
			if (!resetSince()) config = before
			await rm(keyFile, {force: true}).catch(() => {})
			await rm(real, {recursive: true, force: true}).catch(() => {})
			throw e
		} finally {
			job = null
		}
	}

	async function gdriveStatus({refreshQuota = false} = {}) {
		await ready
		if (refreshQuota && config.gdrive?.folderId && secrets.gdriveRefreshToken) {
			try {
				const info = await gdrive.about()
				config.gdrive = {...config.gdrive, email: info.email, displayName: info.displayName, quota: info.quota}
				await saveConfig().catch(() => {})
			} catch (e) {
				if (e instanceof GdriveAuthError) throw e
			}
		}
		return gdriveSummary()
	}

	async function gdriveAuthStart(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		const clientId = input.clientId !== undefined ? cleanClientId(input.clientId) : secrets.gdriveClientId ? cleanClientId(secrets.gdriveClientId) : ''
		if (!clientId) throw new RpcError('BAD_REQUEST', 'Enter your Google OAuth Client ID')
		const sameClient = !!secrets.gdriveClientId && clientId === secrets.gdriveClientId
		const clientSecret = input.clientSecret !== undefined ? String(input.clientSecret ?? '').trim() : sameClient ? String(secrets.gdriveClientSecret ?? '') : ''
		if (clientSecret.length > 300 || /[\x00-\x1f]/.test(clientSecret)) throw new RpcError('BAD_REQUEST', 'Invalid Google OAuth Client Secret')
		const redirectUri = String(input.redirectUri ?? '').trim()
		if (!/^https?:\/\/[^\s\x00-\x1f]{1,300}$/i.test(redirectUri)) throw new RpcError('BAD_REQUEST', 'Invalid redirect URI')
		const folderName = cleanFolderName(input.folderName ?? config.gdrive?.folderName ?? 'My Own Data Center Backups')
		const nowMs = now()
		for (const [k, v] of pendingOAuth) if (v.expiresAt <= nowMs) pendingOAuth.delete(k)
		const state = randomBytes(24).toString('base64url')
		const codeVerifier = randomBytes(32).toString('base64url')
		pendingOAuth.set(state, {codeVerifier, redirectUri, clientId, clientSecret, folderName, expiresAt: nowMs + 15 * 60_000})
		secrets.gdriveClientId = clientId
		if (clientSecret) secrets.gdriveClientSecret = clientSecret
		else if (!sameClient) delete secrets.gdriveClientSecret
		await saveSecrets()
		return {
			authUrl: buildGdriveAuthUrl({clientId, redirectUri, state, codeChallenge: pkceChallenge(codeVerifier), authUrl: gdrive.authUrl}),
			state,
			redirectUri,
			scope: GDRIVE_SCOPE,
		}
	}

	async function gdriveAuthFinish(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		const started = epoch
		const {code, state: parsedState} = parseAuthCodeInput(input.code, input.state)
		if (!parsedState) {
			throw new RpcError('BAD_REQUEST', 'Missing sign-in state parameter. Paste the full callback URL from your browser address bar.')
		}
		const pending = pendingOAuth.get(parsedState)
		if (!pending || pending.expiresAt <= now()) {
			throw new RpcError('BAD_REQUEST', 'That Google sign-in expired or didn’t match. Start “Connect Google Drive” again.')
		}
		pendingOAuth.delete(parsedState)
		const tokens = await gdrive.exchangeCode({
			clientId: pending.clientId,
			clientSecret: pending.clientSecret,
			code,
			redirectUri: pending.redirectUri,
			codeVerifier: pending.codeVerifier,
		})
		if (!tokens.refreshToken && !secrets.gdriveRefreshToken) {
			throw new RpcError('PRECONDITION_FAILED', 'Google didn’t return a refresh token. Remove this app from your Google Account permissions and connect again.')
		}
		if (started !== epoch) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
		const prevSecrets = {...secrets}
		secrets.gdriveClientId = pending.clientId
		if (pending.clientSecret) secrets.gdriveClientSecret = pending.clientSecret
		if (tokens.refreshToken) secrets.gdriveRefreshToken = tokens.refreshToken
		let info
		let folderId
		try {
			info = await gdrive.about()
			folderId = await gdrive.ensureRootFolder(pending.folderName)
		} catch (e) {
			secrets = prevSecrets
			throw e instanceof RpcError ? e : new RpcError('PRECONDITION_FAILED', e.message)
		}
		if (started !== epoch) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
		await saveSecrets()
		config.gdrive = {
			enabled: config.gdrive?.enabled ?? false,
			mode: config.gdrive?.mode === 'mirror' ? 'mirror' : config.nas ? 'mirror' : 'direct',
			folderName: pending.folderName,
			folderId,
			email: info.email,
			displayName: info.displayName,
			packSizeMiB: clampInt(config.gdrive?.packSizeMiB, 16, 128, 64),
			quota: info.quota,
			quotaPausedUntil: 0,
		}
		await saveConfig()
		return gdriveSummary()
	}

	async function gdriveConfigure(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		if (!config.gdrive?.folderId || !secrets.gdriveRefreshToken) {
			throw new RpcError('PRECONDITION_FAILED', 'Connect your Google Drive account first')
		}
		const before = structuredClone(config)
		const out = {}
		let newKey = false
		try {
			const folderName = input.folderName !== undefined ? cleanFolderName(input.folderName) : config.gdrive.folderName
			let folderId = config.gdrive.folderId
			if (folderName !== config.gdrive.folderName) {
				folderId = await gdrive.ensureRootFolder(folderName)
			}
			const mode = input.mode === 'mirror' || input.mode === 'direct' ? input.mode : config.gdrive.mode || (config.nas || hasAnyS3() ? 'mirror' : 'direct')
			const packSizeMiB = input.packSizeMiB !== undefined ? clampInt(Number(input.packSizeMiB), 16, 128, 64) : clampInt(config.gdrive.packSizeMiB, 16, 128, 64)
			const enabled = input.enabled !== undefined ? input.enabled === true : true
			const opts = cleanOptions(input)
			Object.assign(config, opts)
			config.gdrive = {...config.gdrive, enabled, mode, folderName, folderId, packSizeMiB, quotaPausedUntil: 0}
			if (enabled) {
				await ensureEngine()
				if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
				if (!(await hasKey())) {
					const key = recoveryKey()
					await writePrivate(keyFile, `${key}\n`)
					newKey = true
					config.keySaved = false
					out.recoveryKey = key
				}
				if (isDirectDrive()) {
					const idx = await gdrive.reindex(folderId, {prefix: 'server', create: false})
					if (!idx.files['server/config']) {
						await withServerRepo(
							async (repoUrl) => {
								await restic(['init'], {repo: repoUrl})
							},
							{forceDirect: true},
						)
					} else if (newKey) {
						throw new RpcError('PRECONDITION_FAILED', 'That Google Drive folder already holds an encrypted backup. Use “Restore from Google Drive” with your recovery key, or pick a new folder name.')
					}
				} else {
					const idx = await gdrive.reindex(folderId, {prefix: 'server', create: false})
					const localReal = await repoReal({create: false}).catch(() => null)
					const hasLocal = !!(localReal && (await exists(join(localReal, 'server', 'config'))))
					if (idx.files['server/config'] && !hasLocal) {
						throw new RpcError('PRECONDITION_FAILED', 'That Google Drive folder already has Direct-to-Drive backups and no matching local copy. Keep Direct mode, or choose a new folder name for 3-2-1 Mirror mode.')
					}
					await ensureRepo()
				}
			}
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			if (!before.gdrive?.enabled && enabled) config.scheduleSince = now()
			await saveConfig()
			if (enabled) void reconcileRemotes().catch(() => {})
			return {...(await status()), ...out}
		} catch (e) {
			if (!resetSince()) config = before
			if (newKey) await rm(keyFile, {force: true}).catch(() => {})
			if (e instanceof RpcError) throw e
			throw new RpcError('PRECONDITION_FAILED', e.message)
		}
	}

	async function gdriveTest() {
		await ready
		if (!config.gdrive?.folderId || !secrets.gdriveRefreshToken) {
			throw new RpcError('PRECONDITION_FAILED', 'Connect Google Drive first')
		}
		const info = await gdrive.probe(config.gdrive.folderId)
		config.gdrive = {...config.gdrive, email: info.email, displayName: info.displayName, quota: info.quota}
		await saveConfig().catch(() => {})
		return {ok: true, email: info.email, displayName: info.displayName, quota: info.quota}
	}

	async function gdriveConnectExisting(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		if (await hasKey()) throw new RpcError('CONFLICT', 'Backups are already set up on this server')
		if (!config.gdrive?.folderId || !secrets.gdriveRefreshToken) {
			throw new RpcError('PRECONDITION_FAILED', 'Connect Google Drive first')
		}
		const key = String(input.recoveryKey ?? '').trim().toLowerCase()
		if (!/^[a-z0-9]{4}(?:-[a-z0-9]{4}){7}$/.test(key)) throw new RpcError('BAD_REQUEST', 'Enter the recovery key, like abcd-efgh-…')
		const folderName = input.folderName ? cleanFolderName(input.folderName) : config.gdrive.folderName
		const before = structuredClone(config)
		job = {step: 'Checking encrypted backup on Google Drive', progress: 0.2, startedAt: now()}
		try {
			const existing = await gdrive.findRootFolder(folderName)
			if (!existing?.id) throw new RpcError('NOT_FOUND', `Couldn’t find the Google Drive folder “${folderName}”. Make sure you signed in with the same Google OAuth Client ID that created it.`)
			const folderId = existing.id
			const idx = await gdrive.reindex(folderId, {prefix: 'server', create: false})
			if (!idx.files['server/config']) throw new RpcError('NOT_FOUND', 'There’s no My Own Data Center backup in that Google Drive folder')
			await ensureEngine()
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			await writePrivate(keyFile, `${key}\n`)
			config.gdrive = {...config.gdrive, enabled: true, mode: 'direct', folderName, folderId, quotaPausedUntil: 0}
			try {
				await withServerRepo(
					async (repoUrl) => {
						await restic(['cat', 'config'], {repo: repoUrl, timeout: 60_000})
					},
					{forceDirect: true},
				)
			} catch (e) {
				await rm(keyFile, {force: true}).catch(() => {})
				const out = `${e?.stderr ?? ''}\n${e?.message ?? ''}`
				if (/wrong password|no key found/i.test(out)) {
					throw new RpcError('FORBIDDEN', 'That recovery key doesn’t open this Google Drive backup')
				}
				if (e instanceof RpcError) throw e
				throw new RpcError('PRECONDITION_FAILED', `Couldn’t open the Google Drive backup: ${e?.message || 'restic failed'}`)
			}
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			Object.assign(config, cleanOptions(input))
			config.keySaved = true
			config.scheduleSince = now()
			await saveConfig()
			return status()
		} catch (e) {
			if (!resetSince()) config = before
			await rm(keyFile, {force: true}).catch(() => {})
			throw e
		} finally {
			job = null
		}
	}

	async function gdriveDisconnect() {
		await ready
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		const oldRefresh = secrets.gdriveRefreshToken
		config.gdrive = null
		delete secrets.gdriveRefreshToken
		delete secrets.gdriveClientSecret
		delete secrets.gdriveClientId
		pendingOAuth.clear()
		await gdrive.revokeToken(oldRefresh).catch(() => {})
		await gdrive.clearLocalState()
		await saveSecrets()
		await saveConfig()
		return status()
	}

	function mergeS3Input(provider, input, saved) {
		const out = {
			provider,
			bucket: input.bucket !== undefined ? input.bucket : saved?.bucket,
			prefix: input.prefix !== undefined ? input.prefix : saved?.prefix,
			packSizeMiB: input.packSizeMiB !== undefined ? input.packSizeMiB : saved?.packSizeMiB,
			mode: input.mode !== undefined ? input.mode : saved?.mode,
		}
		if (provider === 'r2') {
			out.accountId = input.accountId !== undefined ? input.accountId : saved?.accountId
			out.endpoint = input.endpoint !== undefined ? input.endpoint : input.accountId !== undefined ? '' : saved?.endpoint
			out.region = input.region !== undefined ? input.region : saved?.region
		} else {
			out.endpoint = input.endpoint !== undefined ? input.endpoint : input.region !== undefined ? '' : saved?.endpoint
			out.region = input.region !== undefined ? input.region : input.endpoint !== undefined ? '' : saved?.region
		}
		return out
	}

	async function s3Status() {
		await ready
		return s3AllSummary()
	}

	async function s3Test(input = {}) {
		await ready
		const provider = cleanS3Provider(input.provider)
		const cfg = cleanS3Config(mergeS3Input(provider, input, s3Config(provider)), {allowInsecureEndpoint: allowInsecureS3})
		const creds = cleanS3Credentials(input, s3Creds(provider), provider)
		return makeS3Client(provider, cfg, creds).probe()
	}

	async function s3Configure(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		const provider = cleanS3Provider(input.provider)
		const label = s3ProviderLabel(provider)
		const savedCfg = s3Config(provider)
		const savedCreds = s3Creds(provider)
		const cfg = cleanS3Config(mergeS3Input(provider, input, savedCfg), {allowInsecureEndpoint: allowInsecureS3})
		const creds = cleanS3Credentials(input, savedCreds, provider)
		const client = makeS3Client(provider, cfg, creds)
		await client.probe()
		if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')

		const before = structuredClone(config)
		const beforeSecrets = {...secrets}
		const out = {}
		let newKey = false
		try {
			const otherTargets = hasNas() || hasGdrive() || activeS3Providers().some((p) => p !== provider)
			const enabled = input.enabled !== undefined ? input.enabled === true : true
			const mode = otherTargets
				? 'mirror'
				: input.mode === 'mirror' || input.mode === 'direct'
					? input.mode
					: savedCfg?.mode || 'direct'
			const opts = cleanOptions(input)
			Object.assign(config, opts)
			config.s3 = {
				...(plainObject(config.s3) ? config.s3 : {}),
				[provider]: {...cfg, enabled, mode},
			}
			secrets[`s3_${provider}_accessKeyId`] = creds.accessKeyId
			secrets[`s3_${provider}_secretAccessKey`] = creds.secretAccessKey

			if (enabled) {
				await ensureEngine()
				if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
				if (!(await hasKey())) {
					const key = recoveryKey()
					await writePrivate(keyFile, `${key}\n`)
					newKey = true
					config.keySaved = false
					out.recoveryKey = key
				}
				const remoteExists = await client.existsObject('server/config')
				if (directS3Provider() === provider) {
					if (!remoteExists) {
						await withServerRepo(
							async (repoUrl, _bridge, extraEnv) => {
								await restic(['init'], {repo: repoUrl, extraEnv})
							},
							{forceS3Provider: provider},
						)
					} else if (newKey) {
						throw new RpcError('PRECONDITION_FAILED', `That ${label} bucket prefix already holds an encrypted backup. Use “Restore from an existing backup” with your recovery key, or choose a different prefix.`)
					}
				} else {
					const localReal = await repoReal({create: false}).catch(() => null)
					const hasLocal = !!(localReal && (await exists(join(localReal, 'server', 'config'))))
					if (remoteExists && !hasLocal) {
						throw new RpcError('PRECONDITION_FAILED', `That ${label} bucket prefix already has backups and no matching local copy. Keep Direct mode, or choose a different prefix for 3-2-1 Mirror mode.`)
					}
					await ensureRepo()
				}
			}
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			if (!savedCfg?.enabled && enabled) config.scheduleSince = now()
			await saveSecrets()
			await saveConfig()
			if (enabled) void reconcileRemotes().catch(() => {})
			return {...(await status()), ...out}
		} catch (e) {
			if (!resetSince()) {
				config = before
				secrets = beforeSecrets
			}
			if (newKey) await rm(keyFile, {force: true}).catch(() => {})
			if (e instanceof RpcError) throw e
			throw new RpcError('PRECONDITION_FAILED', e.message)
		}
	}

	async function s3ConnectExisting(input = {}) {
		await ready
		refuseDamaged(configFile)
		refuseDamaged(secretFile)
		refuseDamaged(historyFile)
		const started = epoch
		const resetSince = () => started !== epoch
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		if (await hasKey()) throw new RpcError('CONFLICT', 'Backups are already set up on this server')
		const provider = cleanS3Provider(input.provider)
		const label = s3ProviderLabel(provider)
		const cfg = cleanS3Config(mergeS3Input(provider, input, s3Config(provider)), {allowInsecureEndpoint: allowInsecureS3})
		const creds = cleanS3Credentials(input, s3Creds(provider), provider)
		const key = String(input.recoveryKey ?? '').trim().toLowerCase()
		if (!/^[a-z0-9]{4}(?:-[a-z0-9]{4}){7}$/.test(key)) throw new RpcError('BAD_REQUEST', 'Enter the recovery key, like abcd-efgh-…')
		const before = structuredClone(config)
		const beforeSecrets = {...secrets}
		job = {step: `Checking encrypted backup on ${label}`, progress: 0.2, startedAt: now()}
		try {
			const client = makeS3Client(provider, cfg, creds)
			const remoteExists = await client.existsObject('server/config')
			if (!remoteExists) {
				throw new RpcError('NOT_FOUND', `There’s no My Own Data Center backup in that ${label} bucket prefix`)
			}
			await ensureEngine()
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			await writePrivate(keyFile, `${key}\n`)
			config.s3 = {
				...(plainObject(config.s3) ? config.s3 : {}),
				[provider]: {...cfg, enabled: true, mode: 'direct'},
			}
			secrets[`s3_${provider}_accessKeyId`] = creds.accessKeyId
			secrets[`s3_${provider}_secretAccessKey`] = creds.secretAccessKey
			try {
				await withServerRepo(
					async (repoUrl, _bridge, extraEnv) => {
						await restic(['cat', 'config'], {repo: repoUrl, extraEnv, timeout: 60_000})
					},
					{forceS3Provider: provider},
				)
			} catch (e) {
				await rm(keyFile, {force: true}).catch(() => {})
				const out = `${e?.stderr ?? ''}\n${e?.message ?? ''}`
				if (/wrong password|no key found/i.test(out)) {
					throw new RpcError('FORBIDDEN', `That recovery key doesn’t open this ${label} backup`)
				}
				if (e instanceof RpcError) throw e
				throw new RpcError('PRECONDITION_FAILED', `Couldn’t open the ${label} backup: ${e?.message || 'restic failed'}`)
			}
			if (resetSince()) throw new RpcError('PRECONDITION_FAILED', 'Backups were reset')
			Object.assign(config, cleanOptions(input))
			config.keySaved = true
			config.scheduleSince = now()
			await saveSecrets()
			await saveConfig()
			return status()
		} catch (e) {
			if (!resetSince()) {
				config = before
				secrets = beforeSecrets
			}
			await rm(keyFile, {force: true}).catch(() => {})
			throw e
		} finally {
			job = null
		}
	}

	async function s3Disconnect(input = {}) {
		await ready
		if (job) throw new RpcError('CONFLICT', 'Wait for the running backup to finish')
		const provider = cleanS3Provider(input.provider)
		if (plainObject(config.s3)) {
			const next = {...config.s3}
			delete next[provider]
			config.s3 = next
		}
		delete secrets[`s3_${provider}_accessKeyId`]
		delete secrets[`s3_${provider}_secretAccessKey`]
		await saveSecrets()
		await saveConfig()
		return status()
	}

	async function runNow(_input, ctx) {
		const {id} = await runBackup('manual', ctx?.auth)
		return {id}
	}

	async function clearSettings() {
		await ready
		epoch++
		config = structuredClone(DEFAULTS)
		secrets = {}
		pendingOAuth.clear()
		history = []
		damagedFiles.delete(configFile)
		damagedFiles.delete(secretFile)
		damagedFiles.delete(historyFile)
		const pending = [...passwordWrites.keys()]
		await gdrive.clearLocalState()
		await removeAtomic(configFile)
		await removeAtomic(secretFile)
		await removeAtomic(historyFile)
		await removeAtomic(keyFile)
		for (const file of pending) await removeAtomic(file)
		for (const name of await readdir(join(dir, 'computers')).catch(() => [])) {
			if (name.endsWith('.key')) await removeAtomic(join(dir, 'computers', name))
		}
		for (const name of await readdir(dir).catch(() => [])) {
			if (name.startsWith('smb-auth-')) await removeAtomic(join(dir, name))
		}
	}

	async function guestFiles(path) {
		const st = await stat(path)
		if (st.isFile()) {
			const files = [{rel: basename(path), abs: path}]
			const side = `${path}.sha256`
			if (await stat(side).then((row) => row.isFile(), () => false)) files.push({rel: `${basename(path)}.sha256`, abs: side})
			return files
		}
		const out = []
		async function walk(dir, prefix) {
			for (const entry of await readdir(dir, {withFileTypes: true})) {
				const abs = join(dir, entry.name)
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name
				if (entry.isDirectory()) await walk(abs, rel)
				else if (entry.isFile()) out.push({rel, abs})
			}
		}
		await walk(path, '')
		return out
	}
	function guestPrefix(kind, id) {
		if (kind === 'container') return 'guest/containers'
		return `guest/machines/${id}`
	}
	async function guestFilesToPut(files, prefix, listing, readRemote) {
		const out = []
		const put = new Set()
		const container = prefix === 'guest/containers'
		let archiveReady = true
		if (container) {
			const archive = files.find((file) => file.rel.endsWith('.tar.gz'))
			archiveReady = !!archive && await containerArchiveMatches(archive.abs)
		}
		for (const file of files) {
			const localSize = await stat(file.abs).then((st) => st.size, () => -1)
			if (localSize < 0) continue
			if (container && !archiveReady) continue
			const rel = `${prefix}/${file.rel}`
			const remoteSize = listing.has(rel) ? listingSize(listing.get(rel)) : -1
			if (container && file.rel.endsWith('.tar.gz')) {
				if (remoteSize === localSize) continue
			} else if (container && file.rel.endsWith('.sha256') && listing.has(rel) && remoteSize === localSize) {
				const remote = await readRemote(rel)
				const local = await readFile(file.abs).catch(() => null)
				if (remote && local && Buffer.compare(remote, local) === 0) continue
			} else if (listing.has(rel) && remoteSize >= localSize) continue
			out.push(file)
			put.add(file.rel)
		}
		if (container && archiveReady) {
			const archive = files.find((file) => file.rel.endsWith('.tar.gz'))
			const sidecar = files.find((file) => file.rel.endsWith('.sha256'))
			if (archive && sidecar && put.has(archive.rel) && !put.has(sidecar.rel)) out.push(sidecar)
		}
		return out
	}
	async function putNasGuest(files, prefix, {onProgress} = {}) {
		const nas = config.nas
		const listing = await remoteFiles(nas, secrets.nasPassword)
		const send = await guestFilesToPut(files, prefix, listing, readNasGuestFile)
		if (!send.length) return
		const dirs = new Set()
		for (const file of send) {
			const parts = `${prefix}/${file.rel}`.split('/')
			for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
		}
		const mkdirLines = [...intoFolder(nas.folder)]
		for (const dirName of [...dirs].sort()) mkdirLines.push(`mkdir ${q(dirName)}`)
		const made = await smb(nas, secrets.nasPassword, {lines: mkdirLines})
		if (made.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(made.errors))
		let sent = 0
		for (const file of send) {
			const size = await stat(file.abs).then((st) => st.size, () => 0)
			const remote = `${prefix}/${file.rel}`
			let settled = false
			let putError = null
			let putResult = null
			const putting = smb(nas, secrets.nasPassword, {lines: [...intoFolder(nas.folder), `put ${q(file.abs)} ${q(remote)}`]}).then(
				(result) => {
					putResult = result
				},
				(error) => {
					putError = error
				},
			).finally(() => {
				settled = true
			})
			while (!settled) {
				try {
					const nowListing = await remoteFiles(nas, secrets.nasPassword)
					const have = Math.min(size, listingSize(nowListing.get(remote)) || 0)
					if (onProgress) await onProgress(sent + have)
				} catch {
					// The put is still running; the next poll can try the listing again.
				}
				if (settled) break
				await Promise.race([
					putting,
					new Promise((resolve) => setTimeout(resolve, 200)),
				])
			}
			await putting
			if (putError) throw putError
			const r = putResult
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
			sent += size
			if (onProgress) await onProgress(sent)
		}
	}
	async function noteStoreTransfer(name, scope, auth) {
		if (!transfers?.begin) return null
		return Promise.resolve(transfers.begin({kind: 'backup', name, mode: 'copy', scope}, {auth: auth ?? {userId: 'owner', role: 'owner'}})).catch(() => null)
	}
	async function finishStoreTransfer(job, ok, error, auth) {
		if (!job?.id || !transfers?.finish) return
		await transfers.finish({id: job.id, ok, error}, {auth: auth ?? {userId: 'owner', role: 'owner'}}).catch(() => {})
	}
	const failedGuestUploads = new Map()
	const failedComputerBackups = new Map()
	let guestStoreTail = Promise.resolve()
	async function storeGuestBackup(args = {}) {
		const run = guestStoreTail.then(() => storeGuestBackupNow(args))
		guestStoreTail = run.catch(() => {})
		return run
	}
	async function storeGuestBackupNow({kind, id, path, auth, jobId = null} = {}) {
		await ready
		if (!hasTarget()) return {uploaded: false}
		if (kind === 'container' && !(await containerArchiveMatches(path))) return {uploaded: false}
		const files = await guestFiles(path)
		if (!files.length) throw new RpcError('NOT_FOUND', 'That backup has no files')
		const prefix = guestPrefix(kind, id)
		const job = jobId ? {id: jobId} : await noteStoreTransfer(id, 'machines', auth)
		const sizes = await Promise.all(files.map(async (file) => (await stat(file.abs)).size))
		const sizeOf = new Map(files.map((file, i) => [file.abs, sizes[i]]))
		const copy = sizes.reduce((sum, n) => sum + n, 0)
		// One copy goes to each place, so the whole job is one copy per place: 100% only once the last is done.
		const s3 = activeS3Providers()
		const places = (hasNas() ? 1 : 0) + (hasGdrive() ? 1 : 0) + s3.length
		const total = copy * Math.max(1, places)
		let base = 0
		let done = 0
		const note = async (step = 'Sending') => {
			if (!job?.id || !transfers?.progress) return
			await Promise.resolve(transfers.progress({id: job.id, done, total, step}, {auth: auth ?? {userId: 'owner', role: 'owner'}})).catch(() => {})
		}
		const at = (n) => {
			done = Math.max(done, base + Math.min(copy, Math.max(0, n)))
		}
		const placeDone = async () => {
			base += copy
			done = Math.max(done, base)
			await note('Sending')
		}
		// Files already there at full size count as sent.
		const sendTo = async (send, put) => {
			let sent = copy - send.reduce((sum, file) => sum + (sizeOf.get(file.abs) ?? 0), 0)
			at(sent)
			for (const file of send) {
				let moving = 0
				await put(file, (n) => {
					moving += Number(n) || 0
					at(sent + Math.min(moving, sizeOf.get(file.abs) ?? 0))
					void note('Sending')
				})
				sent += sizeOf.get(file.abs) ?? 0
				at(sent)
				await note('Sending')
			}
		}
		try {
			await note('Sending')
			if (hasNas()) {
				await putNasGuest(files, prefix, {
					onProgress: async (n) => {
						at(Number(n) || 0)
						await note('Sending')
					},
				})
				await placeDone()
			}
			if (hasGdrive()) {
				const listing = await gdriveGuestFiles()
				await sendTo(await guestFilesToPut(files, prefix, listing, readGdriveGuestFile), (file, onBytes) => gdrive.putObject(config.gdrive.folderId, `${prefix}/${file.rel}`, file.abs, {onBytes}))
				await placeDone()
			}
			for (const provider of s3) {
				const client = makeS3Client(provider)
				const listing = await client.listObjects('guest')
				await sendTo(await guestFilesToPut(files, prefix, listing, (rel) => readS3GuestFile(provider, rel)), (file, onBytes) => client.putObject(`${prefix}/${file.rel}`, file.abs, {onBytes}))
				await placeDone()
			}
			await finishStoreTransfer(job, true, null, auth)
			failedGuestUploads.delete(id)
			return {uploaded: true}
		} catch (error) {
			failedGuestUploads.set(id, {kind, id, path, auth})
			await finishStoreTransfer(job, false, error.message, auth)
			throw error
		}
	}
	async function retryBackupTransfer(job) {
		if (job?.kind !== 'backup') return false
		if (job.scope !== 'files') {
			const rec = failedGuestUploads.get(job.name)
			if (rec) {
				await storeGuestBackup(rec)
				return true
			}
		}
		if (job.scope !== 'machines') {
			const computer = failedComputerBackups.get(job.name)
			if (!computer) return false
			const started = await runComputer(computer.id, computer.reason, job.auth ?? computer.auth)
			await started.done
			const last = history.find((row) => row.computer === computer.id && row.endedAt)
			if (!last?.ok) throw new RpcError('PRECONDITION_FAILED', last?.error || 'That backup didn’t finish')
			return true
		}
		return false
	}
	async function remoteGuestFiles() {
		const files = new Map()
		if (hasNas()) {
			const remote = await remoteFiles(config.nas, secrets.nasPassword)
			for (const [rel, size] of remote) {
				if (rel.startsWith('guest/')) files.set(rel, size)
			}
		}
		if (hasGdrive()) {
			const root = await gdrive.findFolderReadOnly(config.gdrive.folderId, 'guest')
			if (root) {
				const walk = async (folderId, prefix) => {
					for (const item of await gdrive.listFolderChildren(folderId)) {
						const rel = `${prefix}/${item.name}`
						if (item.mimeType === 'application/vnd.google-apps.folder') await walk(item.id, rel)
						else files.set(rel, Number(item.size) || 0)
					}
				}
				await walk(root, 'guest')
			}
		}
		for (const provider of activeS3Providers()) {
			const remote = await makeS3Client(provider).listObjects('guest')
			for (const [rel, info] of remote) files.set(rel, Number(info?.size) || 0)
		}
		return files
	}
	async function readGuestFile(rel) {
		if (hasNas()) {
			try {
				return await smbGetFile(config.nas, secrets.nasPassword, rel)
			} catch {
			}
		}
		if (hasGdrive()) {
			const parts = String(rel).split('/').filter(Boolean)
			const name = parts.pop()
			const folderId = name ? await gdrive.findFolderReadOnly(config.gdrive.folderId, parts.join('/')) : null
			const child = folderId && name ? await gdrive.findChild(folderId, name) : null
			if (child?.id) return gdrive.downloadBuffer(child.id)
		}
		for (const provider of activeS3Providers()) {
			try {
				return await makeS3Client(provider).getObject(rel)
			} catch {
			}
		}
		return null
	}
	async function listGuestBackups({kind} = {}) {
		await ready
		if (!hasTarget()) return []
		await flushGuestDeletes().catch(() => {})
		const pending = new Set((await readGuestDeletes()).filter((row) => !kind || row.kind === kind).map((row) => row.id))
		const files = await remoteGuestFiles()
		if (kind === 'container') {
			const out = []
			for (const [rel, size] of files) {
				const m = /^guest\/containers\/([^/]+)$/.exec(rel)
				if (!m || pending.has(m[1]) || m[1].endsWith('.sha256')) continue
				if (!files.has(`${rel}.sha256`)) continue
				out.push({id: m[1], file: m[1], sizeBytes: size, size})
			}
			return out
		}
		const ids = new Map()
		for (const [rel, size] of files) {
			const m = /^guest\/machines\/([^/]+)\//.exec(rel)
			if (!m || pending.has(m[1])) continue
			ids.set(m[1], (ids.get(m[1]) ?? 0) + size)
		}
		const out = []
		for (const [id, sizeBytes] of ids) {
			const raw = await readGuestFile(`guest/machines/${id}/machine.json`)
			const meta = raw ? JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)) : null
			out.push({
				id,
				sizeBytes,
				name: meta?.machine?.name,
				vmid: meta?.machine?.vmid,
				sourceId: meta?.sourceId,
				createdAt: meta?.createdAt,
				notes: meta?.notes ?? '',
				live: !!meta?.live,
			})
		}
		return out
	}
	async function writeGuestFile(rel, dest) {
		const buf = await readGuestFile(rel)
		if (!buf) throw new RpcError('NOT_FOUND', 'That backup is not on the remote store')
		await mkdir(dirname(dest), {recursive: true})
		await writeFile(dest, buf)
	}
	async function fetchGuestBackup({kind, id, path} = {}) {
		await ready
		if (!hasTarget()) return {fetched: false}
		await flushGuestDeletes().catch(() => {})
		if ((await readGuestDeletes()).some((row) => row.kind === kind && row.id === id)) {
			throw new RpcError('NOT_FOUND', 'That backup is not on the remote store')
		}
		const files = await remoteGuestFiles()
		const prefix = guestPrefix(kind, id)
		const wanted = [...files.keys()].filter((rel) => rel === prefix || rel.startsWith(`${prefix}/`))
		if (!wanted.length) throw new RpcError('NOT_FOUND', 'That backup is not on the remote store')
		if (kind === 'container') {
			const tmp = `${path}.fetching`
			const remoteName = String(id)
			const sideRel = `${prefix}/${remoteName}.sha256`
			try {
				if (!files.has(sideRel)) throw new RpcError('NOT_FOUND', 'That backup is not on the remote store')
				await writeGuestFile(prefix + '/' + remoteName, tmp)
				await writeGuestFile(sideRel, `${tmp}.sha256`)
				const sideText = await readFile(`${tmp}.sha256`, 'utf8').catch(() => null)
				const archiveReady = await stat(tmp).then((st) => st.isFile(), () => false)
				if (sideText == null || !archiveReady) throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
				if (!(await containerArchiveMatches(tmp))) throw new RpcError('PRECONDITION_FAILED', 'That backup does not match its hash')
				await rename(tmp, path)
				await rename(`${tmp}.sha256`, `${path}.sha256`)
			} catch (error) {
				await rm(tmp, {force: true}).catch(() => {})
				await rm(`${tmp}.sha256`, {force: true}).catch(() => {})
				throw error
			}
			return {fetched: true}
		}
		const tmp = `${path}.fetching`
		const aside = `${path}.replacing`
		await rm(tmp, {recursive: true, force: true})
		await mkdir(tmp, {recursive: true})
		let moved = false
		try {
			for (const rel of wanted) {
				const rest = rel.slice(prefix.length).replace(/^\//, '')
				if (!rest) continue
				await writeGuestFile(rel, join(tmp, rest))
			}
			if (await stat(path).catch(() => null)) {
				await rm(aside, {recursive: true, force: true})
				await rename(path, aside)
				moved = true
			}
			await rename(tmp, path)
			moved = false
			await rm(aside, {recursive: true, force: true})
		} catch (error) {
			if (moved && !(await stat(path).catch(() => null))) await rename(aside, path).catch(() => {})
			await rm(tmp, {recursive: true, force: true}).catch(() => {})
			throw error
		}
		return {fetched: true}
	}
	async function localGuestKeep() {
		await ready
		if (!hasTarget()) return null
		if (keepOnServer() && config.localRetention !== true) return null
		return clampInt(config.localKeep, 1, 60, 2)
	}
	async function localVmCopies() {
		const dir = join(home, 'Backups', 'Machines')
		const out = []
		for (const ent of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
			if (!ent.isDirectory()) continue
			const meta = await readFile(join(dir, ent.name, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta?.machine) continue
			const names = await readdir(join(dir, ent.name)).catch(() => [])
			if (!names.some((name) => name.endsWith('.qcow2'))) continue
			out.push({id: ent.name, sourceId: meta.sourceId || ent.name, createdAt: Number(meta.createdAt) || 0, path: join(dir, ent.name)})
		}
		return out.sort((a, b) => b.createdAt - a.createdAt)
	}
	let matchLocalGuestCopiesLock = Promise.resolve()
	// A local copy is only let go when a remote store holds every one of its files at full size,
	// and its last upload didn't fail. A name being listed isn't enough: an upload that stopped
	// halfway leaves some files, or a short one, behind.
	async function remoteHoldsWhole(kind, id, path, remoteSizes) {
		if (!remoteSizes || failedGuestUploads.has(id)) return false
		const files = await guestFiles(path).catch(() => [])
		if (!files.length) return false
		const prefix = guestPrefix(kind, id)
		for (const file of files) {
			const size = await stat(file.abs).then((st) => st.size, () => -1)
			if (size < 0 || remoteSizes.get(`${prefix}/${file.rel}`) !== size) return false
		}
		return true
	}
	// Backups being deleted, and ones the check above fetched back: a copy fetched while its delete
	// was on the way is removed again, so a deleted backup stays deleted.
	const guestDeleting = new Set()
	/** Whether a remote store holds this whole local copy: what lets a machine or container trim it. */
	async function guestCopyWhole({kind, id, path} = {}) {
		await ready
		if (!hasTarget() || (kind !== 'vm' && kind !== 'container') || typeof id !== 'string' || typeof path !== 'string') return false
		return remoteHoldsWhole(kind, id, path, await remoteGuestFiles().catch(() => null))
	}
	const fetchedGuest = new Set()
	async function matchLocalGuestCopies() {
		const run = matchLocalGuestCopiesLock.then(() => matchLocalGuestCopiesNow())
		matchLocalGuestCopiesLock = run.catch(() => {})
		return run
	}
	async function matchLocalGuestCopiesNow() {
		await ready
		const keep = await localGuestKeep()
		if (keep == null) return
		const remoteRows = await listGuestBackups({kind: 'vm'}).catch(() => [])
		const remote = new Set(remoteRows.map((row) => row.id))
		const remoteSizes = remoteRows.length ? await remoteGuestFiles().catch(() => null) : null
		const local = await localVmCopies()
		const localIds = new Set(local.map((row) => row.id))
		const groups = new Map()
		for (const row of local) {
			const list = groups.get(row.sourceId) ?? []
			list.push(row)
			groups.set(row.sourceId, list)
		}
		for (const rows of groups.values()) {
			for (const row of rows.slice(keep)) {
				if (!remote.has(row.id) || !(await remoteHoldsWhole('vm', row.id, row.path, remoteSizes))) continue
				await rm(row.path, {recursive: true, force: true})
				localIds.delete(row.id)
			}
		}
		const remoteGroups = new Map()
		for (const row of remoteRows) {
			const sourceId = row.sourceId || row.id
			const list = remoteGroups.get(sourceId) ?? []
			list.push(row)
			remoteGroups.set(sourceId, list)
		}
		for (const rows of remoteGroups.values()) {
			rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
			for (const row of rows.slice(0, keep)) {
				if (localIds.has(row.id) || guestDeleting.has(`vm:${row.id}`)) continue
				await fetchGuestBackup({kind: 'vm', id: row.id, path: join(home, 'Backups', 'Machines', row.id)}).then(() => fetchedGuest.add(`vm:${row.id}`), () => {})
			}
		}
		await matchLocalContainerCopies(keep)
	}
	async function matchLocalContainerCopies(keep) {
		const dir = join(dataDir, 'container-backups')
		const remoteRows = await listGuestBackups({kind: 'container'}).catch(() => [])
		const remote = new Set(remoteRows.map((row) => row.file || row.id))
		const remoteSize = new Map(remoteRows.map((row) => [row.file || row.id, Number(row.sizeBytes ?? row.size) || 0]))
		const remoteSizes = remoteRows.length ? await remoteGuestFiles().catch(() => null) : null
		const local = []
		const truncated = []
		for (const file of await readdir(dir).catch(() => [])) {
			const m = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/.exec(file)
			if (!m) continue
			const path = join(dir, file)
			const want = remoteSize.get(file)
			if (want) {
				const have = await stat(path).then((st) => st.size, () => -1)
				if (have < want) {
					truncated.push(file)
					continue
				}
			}
			if (!(await containerArchiveMatches(path))) {
				truncated.push(file)
				continue
			}
			local.push({file, name: m[1], stamp: m[2]})
		}
		local.sort((a, b) => b.stamp.localeCompare(a.stamp))
		const localIds = new Set(local.map((row) => row.file))
		const groups = new Map()
		for (const row of local) {
			const list = groups.get(row.name) ?? []
			list.push(row)
			groups.set(row.name, list)
		}
		for (const rows of groups.values()) {
			for (const row of rows.slice(keep)) {
				if (!remote.has(row.file) || !(await remoteHoldsWhole('container', row.file, join(dir, row.file), remoteSizes))) continue
				await rm(join(dir, row.file), {force: true})
				localIds.delete(row.file)
			}
		}
		const remoteGroups = new Map()
		for (const row of remoteRows) {
			const file = row.file || row.id
			const m = /^([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/.exec(file ?? '')
			if (!m) continue
			const list = remoteGroups.get(m[1]) ?? []
			list.push({file, stamp: m[2]})
			remoteGroups.set(m[1], list)
		}
		const keepFiles = new Set()
		for (const rows of remoteGroups.values()) {
			rows.sort((a, b) => b.stamp.localeCompare(a.stamp))
			for (const row of rows.slice(0, keep)) {
				keepFiles.add(row.file)
				if (localIds.has(row.file) || guestDeleting.has(`container:${row.file}`)) continue
				await fetchGuestBackup({kind: 'container', id: row.file, path: join(dir, row.file)}).then(() => fetchedGuest.add(`container:${row.file}`), () => {})
			}
		}
		for (const file of truncated) {
			if (keepFiles.has(file) || !remote.has(file)) continue
			const probe = join(dir, `${file}.whole`)
			const whole = await fetchGuestBackup({kind: 'container', id: file, path: probe}).then(() => true, () => false)
			await rm(probe, {force: true}).catch(() => {})
			await rm(`${probe}.sha256`, {force: true}).catch(() => {})
			if (!whole) continue
			await rm(join(dir, file), {force: true})
			await rm(join(dir, `${file}.sha256`), {force: true})
		}
	}
	function guestRemotePaths(kind, id, files) {
		if (kind === 'container') {
			const archive = `guest/containers/${id}`
			const sidecar = `${archive}.sha256`
			return [...files.keys()].filter((rel) => rel === archive || rel === sidecar)
		}
		const prefix = `guest/machines/${id}`
		return [...files.keys()].filter((rel) => rel === prefix || rel.startsWith(`${prefix}/`))
	}
	async function deleteGuestRemote({kind, id} = {}) {
		const files = await remoteGuestFiles()
		const wanted = guestRemotePaths(kind, id, files)
		if (wanted.length) {
			if (hasNas()) {
				for (let i = 0; i < wanted.length; i += 200) {
					const r = await smb(config.nas, secrets.nasPassword, {lines: [...intoFolder(config.nas.folder), ...wanted.slice(i, i + 200).map((p) => `del ${q(p)}`)]})
					const bad = r.errors.filter((e) => e !== 'NT_STATUS_NO_SUCH_FILE' && e !== 'NT_STATUS_OBJECT_NAME_NOT_FOUND')
					if (bad.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(bad))
				}
			}
			if (hasGdrive()) {
				for (const rel of wanted) await gdrive.deleteObject(config.gdrive.folderId, rel)
			}
			for (const provider of activeS3Providers()) {
				const client = makeS3Client(provider)
				for (const rel of wanted) await client.deleteObject(rel)
			}
		}
		if (hasNas() && kind === 'vm' && typeof id === 'string' && id && !/[\\/]/.test(id) && id !== '.' && id !== '..') {
			const r = await smb(config.nas, secrets.nasPassword, {lines: [...intoFolder(config.nas.folder), `rmdir ${q(`guest/machines/${id}`)}`]})
			const bad = r.errors.filter((e) => e !== 'NT_STATUS_NO_SUCH_FILE' && e !== 'NT_STATUS_OBJECT_NAME_NOT_FOUND' && e !== 'NT_STATUS_OBJECT_PATH_NOT_FOUND')
			if (bad.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(bad))
		}
	}
	const guestDeletesFile = join(dir, 'guest-deletes.json')
	async function readGuestDeletes() {
		try {
			const rows = JSON.parse(await readFile(guestDeletesFile, 'utf8'))
			return Array.isArray(rows) ? rows.filter((row) => row && (row.kind === 'vm' || row.kind === 'container') && typeof row.id === 'string' && row.id) : []
		} catch (error) {
			if (error?.code === 'ENOENT') return []
			throw error
		}
	}
	async function writeGuestDeletes(rows) {
		await writeAtomic(guestDeletesFile, `${JSON.stringify(rows, null, '\t')}\n`)
	}
	async function rememberGuestDelete(kind, id) {
		const rows = await readGuestDeletes()
		if (!rows.some((row) => row.kind === kind && row.id === id)) rows.push({kind, id})
		await writeGuestDeletes(rows)
	}
	async function forgetGuestDelete(kind, id) {
		const rows = await readGuestDeletes()
		const next = rows.filter((row) => !(row.kind === kind && row.id === id))
		if (next.length !== rows.length) await writeGuestDeletes(next)
	}
	async function flushGuestDeletes() {
		const rows = await readGuestDeletes()
		if (!rows.length) return
		const left = []
		for (const row of rows) {
			try {
				await deleteGuestRemote(row)
			} catch {
				left.push(row)
			}
		}
		await writeGuestDeletes(left)
	}
	async function deleteGuestBackup({kind, id} = {}) {
		const key = `${kind}:${id}`
		guestDeleting.add(key)
		try {
			await ready
			if (!hasTarget()) return {deleted: false}
			await guestStoreTail.catch(() => {})
			await reconcileLock.catch(() => {})
			await matchLocalGuestCopiesLock.catch(() => {})
			if (fetchedGuest.delete(key)) await dropFetchedGuest(kind, id)
			try {
				await deleteGuestRemote({kind, id})
				await forgetGuestDelete(kind, id)
				return {deleted: true}
			} catch {
				await rememberGuestDelete(kind, id)
				return {deleted: false, pending: true}
			}
		} finally {
			guestDeleting.delete(key)
		}
	}
	async function dropFetchedGuest(kind, id) {
		if (kind === 'vm') {
			if (!/^[\w][\w.-]{0,150}$/.test(id)) return
			await rm(join(home, 'Backups', 'Machines', id), {recursive: true, force: true}).catch(() => {})
			return
		}
		if (!/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?--\d{8}T\d{6}Z\.tar\.gz$/.test(id)) return
		await rm(join(dataDir, 'container-backups', id), {force: true}).catch(() => {})
		await rm(join(dataDir, 'container-backups', `${id}.sha256`), {force: true}).catch(() => {})
	}
	async function putGuestFile(rel, abs) {
		if (hasNas()) {
			const r = await smb(config.nas, secrets.nasPassword, {lines: [...intoFolder(config.nas.folder), `put ${q(abs)} ${q(rel)}`]})
			if (r.errors.length) throw new RpcError('PRECONDITION_FAILED', smbMessage(r.errors))
		}
		if (hasGdrive()) await gdrive.putObject(config.gdrive.folderId, rel, abs)
		for (const provider of activeS3Providers()) await makeS3Client(provider).putObject(rel, abs)
	}
	async function retagGuestBackup({kind, id, sourceId} = {}) {
		await ready
		if (kind !== 'vm' || !id || !sourceId) throw new RpcError('BAD_REQUEST', 'Bad backup')
		const localMeta = join(home, 'Backups', 'Machines', id, 'machine.json')
		const local = await readFile(localMeta, 'utf8').then(JSON.parse, () => null)
		if (local && typeof local === 'object') {
			local.sourceId = sourceId
			await writeAtomic(localMeta, `${JSON.stringify(local)}\n`)
		}
		if (!hasTarget()) return {retagged: !!local}
		const rel = `guest/machines/${id}/machine.json`
		const raw = await readGuestFile(rel)
		if (!raw) return {retagged: !!local}
		const meta = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw))
		meta.sourceId = sourceId
		const tmp = join(dir, `guest-retag-${randomBytes(4).toString('hex')}.json`)
		try {
			await writeFile(tmp, `${JSON.stringify(meta)}\n`)
			await putGuestFile(rel, tmp)
		} finally {
			await rm(tmp, {force: true})
		}
		return {retagged: true}
	}
	async function renameGuestBackup({from, to} = {}) {
		await ready
		if (!from || !to || from === to) throw new RpcError('BAD_REQUEST', 'Bad backup')
		const localDir = join(dataDir, 'container-backups')
		const localFrom = join(localDir, from)
		const localTo = join(localDir, to)
		const localToExists = await stat(localTo).catch(() => null)
		const localFromExists = await stat(localFrom).catch(() => null)
		if (localToExists && localFromExists) throw new RpcError('CONFLICT', 'That backup already exists')
		if (localFromExists) await rename(localFrom, localTo)
		if (await stat(`${localFrom}.sha256`).catch(() => null)) await rename(`${localFrom}.sha256`, `${localTo}.sha256`).catch(() => {})
		if (!hasTarget()) return {renamed: true}
		const prefix = 'guest/containers'
		const raw = await readGuestFile(`${prefix}/${from}`)
		if (raw) {
			const tmp = join(dir, `guest-rename-${randomBytes(4).toString('hex')}`)
			try {
				await writeFile(tmp, raw)
				await putGuestFile(`${prefix}/${to}`, tmp)
				const side = await readGuestFile(`${prefix}/${from}.sha256`)
				if (side) {
					await writeFile(`${tmp}.sha256`, side)
					await putGuestFile(`${prefix}/${to}.sha256`, `${tmp}.sha256`)
				}
			} finally {
				await rm(tmp, {force: true})
				await rm(`${tmp}.sha256`, {force: true})
			}
			try {
				await deleteGuestRemote({kind: 'container', id: from})
				await forgetGuestDelete('container', from)
			} catch {
				await rememberGuestDelete('container', from)
			}
		}
		return {renamed: true}
	}

	return {
		ready,
		clearSettings,
		runBackup,
		storeGuestBackup,
		listGuestBackups,
		fetchGuestBackup,
		deleteGuestBackup,
		retryBackupTransfer,
		retagGuestBackup,
		renameGuestBackup,
		localGuestKeep,
		guestCopyWhole,
		runComputer,
		handleUpload,
		mirror,
		gdrive,
		close() {
			if (timer) clearInterval(timer)
		},
		procedures: {
			'backups.status': {kind: 'query', run: status},
			'backups.discover': {kind: 'query', run: discover},
			'backups.snapshots': {kind: 'query', run: snapshots},
			'backups.shares': {kind: 'mutation', run: shares},
			'backups.configure': {kind: 'mutation', run: configure},
			'backups.recoveryKey': {kind: 'mutation', run: showKey},
			'backups.keySaved': {kind: 'mutation', run: keySaved},
			'backups.runNow': {kind: 'mutation', run: runNow},
			'backups.restoreApp': {kind: 'mutation', run: restoreApp},
			'backups.connectExisting': {kind: 'mutation', run: connectExisting},
			'backups.computers': {kind: 'query', run: computers},
			'backups.computerFolders': {kind: 'mutation', run: computerFolders},
			'backups.setComputer': {kind: 'mutation', run: setComputer},
			'backups.runComputer': {kind: 'mutation', run: async (input, ctx) => ({id: (await runComputer(String(input?.id ?? ''), 'manual', ctx?.auth)).id})},
			'backups.computerSnapshots': {kind: 'query', run: computerSnapshots},
			'backups.restoreComputer': {kind: 'mutation', run: async (input) => ({started: (await restoreComputer(input)).started})},
			'backups.gdrive.status': {kind: 'query', run: (input) => gdriveStatus({refreshQuota: input?.refresh === true})},
			'backups.gdrive.authStart': {kind: 'mutation', run: gdriveAuthStart},
			'backups.gdrive.authFinish': {kind: 'mutation', run: gdriveAuthFinish},
			'backups.gdrive.configure': {kind: 'mutation', run: gdriveConfigure},
			'backups.gdrive.test': {kind: 'mutation', run: gdriveTest},
			'backups.gdrive.connectExisting': {kind: 'mutation', run: gdriveConnectExisting},
			'backups.gdrive.disconnect': {kind: 'mutation', run: gdriveDisconnect},
			'backups.s3.status': {kind: 'query', run: s3Status},
			'backups.s3.test': {kind: 'mutation', run: s3Test},
			'backups.s3.configure': {kind: 'mutation', run: s3Configure},
			'backups.s3.connectExisting': {kind: 'mutation', run: s3ConnectExisting},
			'backups.s3.disconnect': {kind: 'mutation', run: s3Disconnect},
		},
	}
}
