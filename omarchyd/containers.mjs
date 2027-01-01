
import {execFile, spawn} from 'node:child_process'
import {Readable} from 'node:stream'
import JSZip from 'jszip'
import {accountNotice} from './toasts.mjs'
import {incusSocketPath, incusSocketRequest, listIncusDirectory, parseContainerPath, statIncusPath} from './incus-files.mjs'
import {nextCopyName} from './toServerName.mjs'
import {writeAtomic} from './atomic.mjs'
import {currentDest, destinationOffline, isServerDest, joinedLinuxDestination, listedBackups, normalizePlace, previousNotice, refuseDestChange, refuseRestore, sameBackupSpot} from './backupDest.mjs'
import {retryLink, TOAST_LIFE_MS} from './transferRules.mjs'
import {AsyncLocalStorage} from 'node:async_hooks'
import {createHash} from 'node:crypto'
import {createKeyedLock} from './locks.mjs'
import {createReadStream, createWriteStream, existsSync} from 'node:fs'
import {copyFile, mkdir, mkdtemp, open, readFile as readFs, readdir, rename, rm, stat, statfs, writeFile as writeFs} from 'node:fs/promises'
import {pipeline} from 'node:stream/promises'
import os from 'node:os'
import {basename, dirname, join, resolve, sep} from 'node:path'

import {nixCacheConfText, readNixCache} from './nix-cache.mjs'
import {checkLink, fileNameFor, listDownloads, startDownload} from './download.mjs'
import {connectorKind, isNixosGuest, nixosGuestExec} from './guest-install.mjs'
import {alpineGuest, alpineMdnsOffCommands, ethernetLanLink, guestHostnameAllowed, lanIdentityWanted, linuxMdnsOffCommands, macvlanName} from './guest-lan.mjs'
import {containerHost as paceContainerHost, containerPaceId, paceIdShape} from './poll-pace.mjs'
import {installLxcConnector} from './lxc-install.mjs'
import {
	configDir,
	ensureConfigDir,
	isNixosOs,
	MODC_NIXOS_ALIAS,
	MODC_NIXOS_INCUS_SHA256,
	MODC_NIXOS_INCUS_URL,
	NIXOS_GUEST_MOUNT,
	readConfiguration,
	validateNixosConfig,
	writeCacheFragment,
	writeConfiguration,
} from './nixos-config.mjs'
import {RpcError} from './rpc.mjs'
import {backupClaims, containerCreateClaims, moveClaims, moveWorkClaims, resizeClaims, restoreClaims, startClaims} from './resource/claims.mjs'
import {openScratchWork} from './resource/scratch-files.mjs'
import {handOff, startGate} from './guest-handoff.mjs'
import {buildMovePreview, combineLiveCapabilities, connectorEndsCurrent, incusLiveCapability} from './guest-move.mjs'
import {containerCpuFit, parseCpuFlags} from './guest-cpu.mjs'
import {previewStorage} from './moveWalk.mjs'
import {askRecordedStorage, clearCopiedFolders, copyLentFolders, localStorageBody, reportCheckedStorage} from './moveReady.mjs'
import {refusedMount} from './apps.mjs'
import {planInstanceImport, scrubInstanceBackup} from './instance-backup.mjs'
import {
	agentMayContainers,
	normalizeHostId,
	parseRemoteContainerList,
	remoteContainerCall,
	remoteHostStatus,
	requireContainersGrant,
} from './remote-containers.mjs'

const NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const SNAPSHOT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const ALIAS = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/
const TEMPLATE = /^modc\/[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
const PORT_DEVICE = /^port-(tcp|udp)-(\d{1,5})$/
const BACKUP_FILE = /^([a-z]([a-z0-9-]{0,61}[a-z0-9])?)--(\d{8}T\d{6}Z)\.tar\.gz$/
const SSH_KEY = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\r\n]*)?$/
const TAG = /^[a-z0-9][a-z0-9-]{0,23}$/
const FILE_LIMIT = 100 * 1024 * 1024

export const DISTROS = [
	{os: 'debian', name: 'Debian'},
	{os: 'ubuntu', name: 'Ubuntu'},
	{os: 'alpine', name: 'Alpine'},
	{os: 'archlinux', name: 'Arch Linux'},
	{os: 'fedora', name: 'Fedora'},
	{os: 'rockylinux', name: 'Rocky Linux'},
	{os: 'almalinux', name: 'AlmaLinux'},
	{os: 'centos', name: 'CentOS Stream'},
	{os: 'opensuse', name: 'openSUSE'},
	{os: 'devuan', name: 'Devuan'},
	{os: 'gentoo', name: 'Gentoo'},
	{os: 'nixos', name: 'NixOS'},
]

const ARCH = {x64: 'x86_64', arm64: 'aarch64'}[process.arch] ?? process.arch
const DEB_ARCH = {amd64: 'x86_64', arm64: 'aarch64', armhf: 'armv7l', i386: 'i686', riscv64: 'riscv64', ppc64el: 'ppc64le', s390x: 's390x'}

export function setupCommand() {
	return 'machines-add-lxc'
}

const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const BACKUP_SETUP = 'Run machines-add-lxc again on this computer so containers can be moved.'

function defaultAllowBackups() {
	return new Promise((resolve, reject) => {
		execFile('sudo', ['-n', HELPER, 'incus-allow-backups'], {timeout: 30_000, env: {...process.env, LC_ALL: 'C'}}, (error, stdout, stderr) => {
			if (error) {
				const text = String(stderr || error.message || '').trim().split('\n').filter(Boolean).pop()
				reject(new Error(text || 'helper failed'))
				return
			}
			resolve(String(stdout ?? ''))
		})
	})
}

export function libraryFrom(images, arch = ARCH, {all = false} = {}) {
	const byOs = new Map()
	const seen = new Map()
	for (const img of Array.isArray(images) ? images : []) {
		const p = img?.properties ?? {}
		const imgArch = String(img?.architecture ?? '') || (DEB_ARCH[p.architecture] ?? String(p.architecture ?? ''))
		if (img?.type !== 'container' || imgArch !== arch || (p.variant && p.variant !== 'default')) continue
		const osId = String(p.os ?? '').toLowerCase()
		const distro = DISTROS.find((d) => d.os === osId) ?? (all && /^[a-z0-9][a-z0-9._-]*$/.test(osId) ? {os: osId, name: String(p.os)} : null)
		if (!distro) continue
		if (!seen.has(distro.os)) seen.set(distro.os, distro)
		const alias = (img.aliases ?? [])
			.map((a) => a?.name)
			.filter((n) => typeof n === 'string' && ALIAS.test(n) && n.split('/').length === 2 && !n.endsWith('/default'))
			.sort((a, b) => a.length - b.length)[0]
		if (!alias) continue
		const release = String(p.release ?? alias.split('/')[1])
		const list = byOs.get(distro.os) ?? []
		if (!list.some((r) => r.alias === alias)) list.push({alias, release, description: String(p.description ?? `${distro.name} ${release}`), size: Number(img.size) || 0})
		byOs.set(distro.os, list)
	}
	const rolling = (r) => !/\d/.test(r)
	const num = (r) => r.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0)
	const newer = (a, b) => {
		const [x, y] = [num(a.release), num(b.release)]
		for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
		return 0
	}
	const order = [...DISTROS.filter((d) => byOs.has(d.os)), ...[...seen.values()].filter((d) => !DISTROS.includes(d)).sort((a, b) => a.name.localeCompare(b.name))]
	return order.map((d) => ({
		os: d.os,
		name: d.name,
		releases: byOs
			.get(d.os)
			.sort((a, b) => Number(rolling(a.release)) - Number(rolling(b.release)) || newer(a, b))
			.slice(0, 4),
	}))
}

const gib = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10
const bool = (v) => v === true || v === 'true'

export function containerFrom(c) {
	const cfg = c?.config ?? {}
	const state = c?.state ?? {}
	const addresses = []
	for (const [nic, n] of Object.entries(state.network ?? {})) {
		if (nic === 'lo') continue
		for (const a of n?.addresses ?? []) if (a?.scope === 'global') addresses.push({family: a.family === 'inet6' ? 'IPv6' : 'IPv4', address: a.address})
	}
	const ports = []
	for (const [name, dev] of Object.entries(c?.devices ?? {})) {
		const m = PORT_DEVICE.exec(name)
		if (!m || dev?.type !== 'proxy') continue
		const inner = /:(\d+)$/.exec(String(dev.connect ?? ''))
		ports.push({protocol: m[1], hostPort: Number(m[2]), containerPort: inner ? Number(inner[1]) : null})
	}
	const root = c?.expanded_devices?.root ?? c?.devices?.root ?? {}
	const allowance = /^(\d{1,3})%$/.exec(String(cfg['limits.cpu.allowance'] ?? ''))
	return {
		name: String(c?.name ?? ''),
		status: String(c?.status ?? 'Unknown').toLowerCase(),
		os: String(cfg['image.os'] ?? '').toLowerCase(),
		release: String(cfg['image.release'] ?? ''),
		description: String(cfg['image.description'] ?? ''),
		cpus: cfg['limits.cpu'] ? Number(cfg['limits.cpu']) || null : null,
		cpuAllowance: allowance ? Number(allowance[1]) : null,
		cpuPriority: cfg['limits.cpu.priority'] !== undefined ? Number(cfg['limits.cpu.priority']) : null,
		memory: cfg['limits.memory'] ?? null,
		swap: cfg['limits.memory.swap'] === undefined ? true : bool(cfg['limits.memory.swap']),
		disk: root.size ?? null,
		memoryUsedGiB: state.memory?.usage ? gib(state.memory.usage) : null,
		addresses,
		ports: ports.sort((a, b) => a.hostPort - b.hostPort),
		snapshots: (c?.snapshots ?? []).map((s) => ({name: String(s?.name ?? '').split('/').pop(), createdAt: s?.created_at ?? null})),
		autostart: bool(cfg['boot.autostart']),
		bootOrder: cfg['boot.autostart.priority'] !== undefined ? Number(cfg['boot.autostart.priority']) : 0,
		bootDelay: cfg['boot.autostart.delay'] !== undefined ? Number(cfg['boot.autostart.delay']) : 0,
		protected: bool(cfg['security.protection.delete']),
		notes: String(cfg['user.modc.notes'] ?? ''),
		tags: String(cfg['user.modc.tags'] ?? '')
			.split(',')
			.map((t) => t.trim())
			.filter(Boolean),
		createdAt: c?.created_at ?? null,
		lanIdentity: bool(cfg['user.modc.lanIdentity']),
		lanMacvlan: String(cfg['user.modc.lanMacvlan'] ?? ''),
		networkMode: bool(cfg['user.modc.lanIdentity']) ? 'bridged' : 'nat',
		...(bool(cfg['user.modc.nixos']) || isNixosOs(cfg['image.os']) ? {nixos: true} : {}),
	}
}

function defaultRun(args, opts = {}) {
	return execIncus('incus', args, opts)
}

async function downloadFile(url, dest, fetchImpl = fetch) {
	const res = await fetchImpl(url, {redirect: 'follow'})
	if (!res.ok) throw new Error(`Couldn’t download the MODC NixOS image (${res.status})`)
	await pipeline(res.body, createWriteStream(dest))
}

async function fileSha256(path) {
	const hash = createHash('sha256')
	await pipeline(createReadStream(path), hash)
	return hash.digest('hex')
}

const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`

export async function importNixosImage({run, squash, meta, alias, toTar}) {
	try {
		await run(['image', 'import', squash, meta, '--alias', alias], {timeout: 10 * 60_000})
	} catch (error) {
		const text = `${error?.stderr || ''} ${error?.message || ''}`
		if (!/sqfs2tar/.test(text) || typeof toTar !== 'function') throw error
		const tar = await toTar(squash)
		await run(['image', 'import', meta, tar, '--alias', alias], {timeout: 10 * 60_000})
	}
}

async function squashfsToTar(squash) {
	const dir = `${squash}.root`
	const dest = `${squash}.tar`
	await rm(dir, {recursive: true, force: true})
	const script = `unsquashfs -f -d ${shQuote(dir)} ${shQuote(squash)} && tar -C ${shQuote(dir)} -cf ${shQuote(dest)} .`
	const bin = existsSync('/usr/bin/fakeroot') ? 'fakeroot' : 'sh'
	await execIncus(bin, bin === 'fakeroot' ? ['sh', '-c', script] : ['-c', script], {timeout: 10 * 60_000})
	return dest
}

export async function ensureModcNixosImage({
	run = defaultRun,
	fetchImpl = fetch,
	url = MODC_NIXOS_INCUS_URL,
	sha256 = MODC_NIXOS_INCUS_SHA256,
} = {}) {
	if (url !== MODC_NIXOS_INCUS_URL) throw new RpcError('BAD_REQUEST', 'That image address isn’t allowed')
	if (String(sha256).toLowerCase() !== MODC_NIXOS_INCUS_SHA256) throw new RpcError('BAD_REQUEST', 'That image checksum isn’t allowed')
	try {
		const listed = JSON.parse(String(await run(['image', 'list', MODC_NIXOS_ALIAS, '--format', 'json'], {timeout: 30_000})))
		if (Array.isArray(listed) && listed.length) return {ok: true, alias: MODC_NIXOS_ALIAS, imported: false}
	} catch {
	}
	const work = await mkdtemp(join(os.tmpdir(), 'modc-nixos-image-'))
	try {
		const bundle = join(work, 'bundle.incus.tar.xz')
		await downloadFile(url, bundle, fetchImpl)
		if ((await fileSha256(bundle)) !== MODC_NIXOS_INCUS_SHA256) throw new Error('The image didn’t match its checksum')
		await execIncus('tar', ['-xJf', bundle, '-C', work], {timeout: 120_000})
		const names = await readdir(work)
		if (names.some((n) => n.includes('..') || n.includes('/') || n.includes('\\'))) {
			throw new Error('The MODC NixOS image bundle isn’t valid')
		}
		const squash = names.find((n) => n.endsWith('.squashfs'))
		const meta = names.find((n) => n.endsWith('.tar.xz') && n.includes('metadata')) || names.find((n) => n.endsWith('.tar.xz') && n !== 'bundle.incus.tar.xz')
		if (!squash || !meta) throw new Error('The MODC NixOS image bundle didn’t contain a squashfs and metadata')
		await importNixosImage({
			run,
			squash: join(work, squash),
			meta: join(work, meta),
			alias: MODC_NIXOS_ALIAS,
			toTar: squashfsToTar,
		})
		return {ok: true, alias: MODC_NIXOS_ALIAS, imported: true}
	} catch (error) {
		if (error instanceof RpcError) throw error
		throw new RpcError('PRECONDITION_FAILED', `The MODC NixOS container image isn’t ready: ${error?.message ?? error}`)
	} finally {
		await rm(work, {recursive: true, force: true})
	}
}

export function imagePullProgress(line) {
	const text = String(line ?? '').trim()
	const retrieve = /^Retrieving image:\s*(.*)$/i.exec(text)
	if (!retrieve) return text.slice(0, 120)
	const pct = /(\d{1,3})%/.exec(retrieve[1])
	const n = pct ? Number(pct[1]) : 0
	if (n > 0 && n <= 100) return `Downloading ${n}%`
	return 'Downloading'
}

export function execIncus(bin, args, {timeout = 60_000, input, binary = false, onOutput} = {}) {
	return new Promise((resolve, reject) => {
		// stdin is closed unless there's something to send. `incus launch` reads a config from stdin
		// whenever stdin isn't a terminal, so an open, empty pipe left it waiting forever: a new
		// container sat at "creating". Secrets (a root password) and uploads go in on stdin, never in
		// the arguments.
		const child = spawn(bin, args, {env: {...process.env, LC_ALL: 'C'}, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']})
		const out = []
		let size = 0
		let err = ''
		let killed = false
		const timer = setTimeout(() => ((killed = true), child.kill('SIGKILL')), timeout)
		child.stdout.on('data', (d) => {
			size += d.length
			if (size > FILE_LIMIT + 1024 * 1024) return child.kill('SIGKILL')
			out.push(d)
			if (onOutput) onOutput(String(d))
		})
		child.stderr.on('data', (d) => {
			err = (err + d).slice(-64 * 1024)
			if (onOutput) onOutput(String(d))
		})
		child.on('error', (e) => (clearTimeout(timer), reject(e)))
		child.on('close', (code) => {
			clearTimeout(timer)
			if (code === 0) return resolve(binary ? Buffer.concat(out) : Buffer.concat(out).toString())
			reject(Object.assign(new Error(killed ? `incus ${args[0]} took longer than ${Math.round(timeout / 60_000)} minutes` : `incus exited ${code}`), {code, stderr: killed ? '' : err}))
		})
		if (child.stdin) {
			child.stdin.on('error', () => {})
			child.stdin.end(input)
		}
	})
}

const WIRED_NEEDED = 'A wired connection is needed.'
const LAN_NAME_TAKEN = 'A guest cannot use this server’s name.'

function defaultLanRun(cmd, args, opts = {}) {
	return execIncus(cmd, args, opts)
}

export function createContainers({run = defaultRun, lanRun = defaultLanRun, reservedPorts = [], user = os.userInfo().username, backupsDir = null, files = null, dataDir = null, now = Date.now, connector = null, connectorEnrollTimeoutMs = 10 * 60_000, fetchImpl = fetch, fileRequest = null, allowBackups = null, forgetContainers = null, liveMachineNames = null, pace = null, systemStore = null, resourceGate = null, resourceScratch = null, resourceScratchSecret = null, resourceFacts = null, mountScratchNas = null, exportScratch = null, serverHostname = () => os.hostname()} = {}) {
	const pending = new Map()
	const jobs = new Map()
	const orphanRestoring = new Set()
	let library = null
	const samples = new Map()
	const hostSampleAt = new Map()
	const runningByHost = new Map()
	let containerTracesSwept = false
	let knownContainers = null

	const message = (error) => {
		const text = String(error?.stderr || error?.message || error).trim()
		return (text.split('\n').filter(Boolean).pop() ?? 'Incus failed').replace(/^Error:\s*/, '')
	}
	const incus = async (args, opts) => {
		try {
			return await run(args, opts)
		} catch (error) {
			if (error?.code === 'ENOENT') throw new RpcError('PRECONDITION_FAILED', 'CONTAINERS_NOT_SET_UP: Incus isn’t installed on this server yet.')
			throw new RpcError('INTERNAL_SERVER_ERROR', message(error))
		}
	}
	const lanHelper = (verb, args) => lanRun('sudo', ['-n', HELPER, verb, ...args])
	async function currentLanLink() {
		let route = ''
		try {
			route = String(await lanRun('ip', ['-o', 'route', 'show', 'default']))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const iface = /^default\b.*\bdev\s+(\S+)/m.exec(route)?.[1]
		if (!iface) return {ok: false, reason: WIRED_NEEDED}
		let links
		try {
			links = JSON.parse(await lanRun('ip', ['-j', 'link', 'show', 'dev', iface]))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const link = Array.isArray(links) ? links.find((row) => row?.ifname === iface) ?? links[0] : null
		const type = link?.link_type === 'ether' ? 1 : Number(link?.type) || 0
		let wireless = false
		try {
			wireless = /\bwifi\b/i.test(String(await lanRun('ip', ['-d', 'link', 'show', 'dev', iface])))
		} catch {
			wireless = false
		}
		if (!wireless) {
			try {
				await lanRun('ls', [`/sys/class/net/${iface}/wireless`])
				wireless = true
			} catch {
				wireless = false
			}
		}
		if (!wireless) {
			try {
				const info = String(await lanRun('iw', ['dev', iface, 'info']))
				wireless = /^\s*Interface\s+\S+/m.test(info) || /\btype\s+(managed|AP|IBSS|mesh point)\b/.test(info)
			} catch {
				wireless = false
			}
		}
		return ethernetLanLink({iface, type, wireless})
	}
	function hostnameTaken(published, host) {
		const server = String(host ?? '')
		if (!server) return false
		return !guestHostnameAllowed(published, server) || !guestHostnameAllowed(published, server.split('.')[0])
	}
	async function assertLanIdentityCreate(guestName, remoteStatus = null) {
		if (hostnameTaken(guestName, serverHostname())) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_TAKEN)
		if (remoteStatus) {
			if (remoteStatus.wiredLan !== true) throw new RpcError('PRECONDITION_FAILED', WIRED_NEEDED)
			if (hostnameTaken(guestName, remoteStatus.hostname)) throw new RpcError('PRECONDITION_FAILED', LAN_NAME_TAKEN)
			return
		}
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
	}
	async function ensureMacvlan(dev) {
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
		await lanHelper('lan-incus-macvlan-add', [link.iface, dev])
		return dev
	}
	async function dropMacvlan(dev) {
		if (!dev) return
		await lanHelper('lan-incus-macvlan-del', [dev]).catch(() => {})
	}
	function lanMetaFrom(row) {
		const cfg = row?.config ?? {}
		return {
			lanIdentity: bool(cfg['user.modc.lanIdentity']),
			lanMacvlan: String(cfg['user.modc.lanMacvlan'] ?? ''),
			osId: String(cfg['image.os'] ?? ''),
			nixos: bool(cfg['user.modc.nixos']) || isNixosOs(cfg['image.os']),
		}
	}
	async function localLanMeta(n) {
		try {
			return lanMetaFrom((await raw()).find((c) => c.name === n))
		} catch {
			return {lanIdentity: false, lanMacvlan: '', osId: '', nixos: false}
		}
	}
	async function attachLanNic(n, network) {
		try {
			await run(['config', 'device', 'override', n, 'eth0', `network=${network}`])
			return
		} catch {}
		try {
			await run(['config', 'device', 'set', n, 'eth0', `network=${network}`])
			return
		} catch {}
		try {
			await run(['config', 'device', 'add', n, 'eth0', 'nic', `network=${network}`])
		} catch (error) {
			throw new RpcError('BAD_GATEWAY', `Couldn’t attach the LAN network: ${message(error)}`)
		}
	}
	async function persistLan(n, dev) {
		await incus(['config', 'set', n, 'user.modc.lanIdentity=true', `user.modc.lanMacvlan=${dev}`])
	}
	function mdnsArgv(osId, nixos) {
		const rows = alpineGuest(osId) ? alpineMdnsOffCommands() : linuxMdnsOffCommands()
		if (!alpineGuest(osId) && (nixos || isNixosGuest(osId) || isNixosOs(osId))) {
			return rows.map(([path, ...args]) => {
				const wrapped = nixosGuestExec({path, args})
				return [wrapped.path, ...(wrapped.args ?? [])]
			})
		}
		return rows
	}
	async function protectContainerMdns(n, osId, nixos) {
		for (const argv of mdnsArgv(osId, nixos)) {
			for (let i = 0; i < 8; i++) {
				try {
					await run(['exec', n, '--', ...argv], {timeout: 30_000})
					break
				} catch {
					if (i + 1 < 8) await new Promise((r) => setTimeout(r, 250))
				}
			}
		}
	}
	async function afterLocalStart(n) {
		const meta = await localLanMeta(n)
		if (meta.lanIdentity) {
			const dev = meta.lanMacvlan || macvlanName(n)
			await ensureMacvlan(dev)
			await attachLanNic(n, dev)
			if (meta.lanMacvlan !== dev) await persistLan(n, dev).catch(() => {})
			return
		}
		await protectContainerMdns(n, meta.osId, meta.nixos)
	}
	async function protectRunning() {
		let rows
		let lastError
		for (let i = 0; i < 8; i++) {
			try {
				rows = await raw()
				lastError = null
				break
			} catch (error) {
				lastError = error
				if (i + 1 < 8) await new Promise((r) => setTimeout(r, 250))
			}
		}
		if (!rows) {
			console.error('[omarchyd] container lan boot', lastError?.message ?? lastError)
			return
		}
		for (const row of rows) {
			if (String(row?.status ?? '').toLowerCase() !== 'running' || !row?.name) continue
			await afterLocalStart(row.name).catch((error) => console.error('[omarchyd] container lan', row.name, error?.message ?? error))
		}
	}
	let bootProtect = null
	const ready = {
		then(resolve, reject) {
			bootProtect ??= protectRunning()
			return bootProtect.then(resolve, reject)
		},
		catch(reject) {
			return this.then(undefined, reject)
		},
	}
	async function adoptLanIdentity(n) {
		const meta = await localLanMeta(n)
		if (!meta.lanIdentity) return
		await assertLanIdentityCreate(n)
		const dev = macvlanName(n)
		await ensureMacvlan(dev)
		await attachLanNic(n, dev)
		await persistLan(n, dev)
	}
	let cachedFileRequest = fileRequest
	const localFileRequest = (method, urlPath, opts) => {
		if (!cachedFileRequest) {
			const socket = incusSocketPath()
			if (!socket) throw new RpcError('PRECONDITION_FAILED', 'CONTAINERS_NOT_SET_UP: Incus isn’t installed on this server yet.')
			cachedFileRequest = incusSocketRequest(socket)
		}
		return cachedFileRequest(method, urlPath, opts)
	}
	const name = (v) => {
		const n = String(v ?? '')
		if (!NAME.test(n)) throw new RpcError('BAD_REQUEST', 'Use lowercase letters, numbers and dashes for the name (up to 63, starting with a letter).')
		return n
	}
	const expire = (map) => {
		for (const [k, v] of map) if (v.error && now() - v.at > 10 * 60_000) map.delete(k)
	}
	const background = (map, key, what, work, extra = {}) => {
		map.set(key, {what, at: now(), startedAt: new Date(now()).toISOString(), ...extra})
		work().then(
			() => map.delete(key),
			(error) => map.set(key, {what, at: now(), ...extra, error: error?.message ?? String(error)}),
		)
	}
	const taskKey = (hostId, n) => `${hostId && hostId !== 'server' ? hostId : 'server'}\0${n}`
	const taskParts = (key) => {
		const text = String(key)
		const cut = text.indexOf('\0')
		if (cut < 0) return {hostId: 'server', name: text}
		return {hostId: text.slice(0, cut) || 'server', name: text.slice(cut + 1)}
	}
	const pendingNamed = (n, hostId = 'server') => {
		const want = hostId && hostId !== 'server' ? hostId : 'server'
		for (const [key, value] of pending) {
			const parts = taskParts(key)
			if (parts.name === n && parts.hostId === want && value && !value.error) return true
		}
		return false
	}
	const notBusy = (n, hostId = 'server') => {
		const key = taskKey(hostId, n)
		const j = jobs.get(key)
		if (j && !j.error) throw new RpcError('CONFLICT', `${n} is busy ${j.what}`)
		jobs.delete(key)
	}

	async function listedAgents() {
		if (!connector?.list) return []
		try {
			return (await connector.list()).filter((a) => a?.id && !a.guestOf && !a.containerOf)
		} catch {
			return []
		}
	}

	async function hostStatus(input = {}) {
		const hostId = normalizeHostId(input.hostId)
		if (hostId === 'server') {
			const s = await status()
			let wiredLan = false
			try {
				wiredLan = (await currentLanLink()).ok === true
			} catch {
				wiredLan = false
			}
			return {...s, wiredLan}
		}
		return remoteHostStatus({connector, agents: await listedAgents(), hostId})
	}

	async function status() {
		let out
		try {
			out = await run(['query', '/1.0'], {timeout: 10_000})
		} catch (error) {
			const text = String(error?.stderr || error?.message || '')
			const reason =
				error?.code === 'ENOENT'
					? 'Incus isn’t installed on this server yet.'
					: /permission denied/i.test(text)
						? 'This account can’t reach Incus yet. Run the setup below again; it gives your account access without a restart.'
						: /no such file|connection refused|unix\.socket/i.test(text)
							? 'Incus is installed but its per-user service isn’t running.'
							: message(error)
			return {available: false, reason, setupCommand: setupCommand()}
		}
		let info = {}
		try {
			info = JSON.parse(String(out))
		} catch {
		}
		return {available: true, version: info?.environment?.server_version ?? null, project: info?.environment?.project ?? null}
	}

	async function raw() {
		const out = await incus(['list', '--format', 'json'], {timeout: 20_000})
		try {
			return JSON.parse(String(out)).filter((c) => c?.type === 'container')
		} catch {
			throw new RpcError('INTERNAL_SERVER_ERROR', 'Incus gave a list this server couldn’t read')
		}
	}

	async function localList() {
		expire(pending)
		expire(jobs)
		const rows = (await raw()).map((c) => {
			const row = containerFrom(c)
			const key = taskKey('server', row.name)
			const j = jobs.get(key)
			const p = pending.get(key)
			if (p && !p.error) return {...row, hostId: 'server', job: p.what, error: null, progress: p.progress ?? null, startedAt: p.startedAt ?? null}
			return {...row, hostId: 'server', job: j && !j.error ? j.what : null, error: j?.error ?? null}
		})
		for (const [key, p] of pending) {
			const {hostId, name: n} = taskParts(key)
			if (hostId !== 'server') continue
			if (rows.some((r) => r.name === n)) continue
			rows.push(pendingRow(n, p, 'server'))
		}
		return rows
	}

	const pendingRow = (n, p, hostId) => ({
		...containerFrom({name: n, status: p.error ? 'error' : p.what}),
		hostId,
		os: p.os ?? '',
		release: p.release ?? '',
		job: null,
		error: p.error ?? null,
		from: p.from ?? null,
		pending: true,
		progress: p.error ? null : (p.progress ?? null),
		startedAt: p.startedAt ?? null,
	})

	async function gatherContainers() {
		let localOk = true
		let localAbsent = false
		let rows
		const answered = new Set()
		try {
			rows = await localList()
			answered.add('server')
		} catch (error) {
			localOk = false
			const text = `${error?.code ?? ''} ${error?.message ?? ''}`
			localAbsent = error?.code === 'ENOENT' || /CONTAINERS_NOT_SET_UP|isn’t installed/i.test(text)
			if (!connector?.call) throw error
			rows = []
		}
		let remotesOk = true
		if (connector?.call) {
			for (const agent of await listedAgents()) {
				if (!agent.online) {
					remotesOk = false
					continue
				}
				if (agent.allowed?.containers === false || agent.on?.containers === false) {
					remotesOk = false
					continue
				}
				try {
					const remoteRaw = await remoteContainerCall(connector, agent.id, 'lxc-list', {}, 30_000)
					for (const c of parseRemoteContainerList(remoteRaw)) {
						const j = jobs.get(taskKey(agent.id, String(c?.name ?? '')))
						rows.push({...containerFrom(c), hostId: agent.id, job: j && !j.error ? j.what : null, error: j?.error ?? null})
					}
					answered.add(agent.id)
				} catch {
					remotesOk = false
				}
			}
			for (const [key, p] of pending) {
				const {hostId, name: n} = taskParts(key)
				if (hostId === 'server') continue
				if (rows.some((r) => r.name === n && r.hostId === hostId)) continue
				rows.push(pendingRow(n, p, hostId))
			}
		}
		await loadLastLiveNames().catch(() => {})
		for (const hostId of answered) {
			lastLiveNames.set(hostId, (rows ?? []).filter((row) => (row.hostId || 'server') === hostId).map((row) => row.name).filter(Boolean))
		}
		if (answered.size) await saveLastLiveNames()
		return {complete: localOk && remotesOk, localAbsent, remotesOk, rows, answered, answeredHosts: answered}
	}
	async function requireFleet() {
		return gatherContainers()
	}
	async function assertNameFree(n, hostId, message) {
		const host = normalizeHostId(hostId)
		const found = await requireFleet()
		const taken = message ?? `There’s already a container named ${n}`
		if (pendingNamed(n, host)) throw new RpcError('CONFLICT', message ?? `${n} is already being created`)
		if (found.rows.some((row) => row.name === n && (row.hostId || 'server') === host)) throw new RpcError('CONFLICT', taken)
	}
	async function releaseAbsentContainerConnectors(rows, hostId) {
		if (typeof connector?.releaseAbsentContainers !== 'function') return
		const names = new Set()
		for (const row of rows) if (typeof row?.name === 'string' && row.name) names.add(row.name)
		for (const key of heldMovedConnectors.keys()) {
			const split = key.indexOf('\0')
			const dest = key.slice(0, split)
			const heldName = key.slice(split + 1)
			if (dest !== hostId) continue
			if (names.has(heldName)) {
				heldMovedConnectors.delete(key)
				heldMovedFinished.delete(key)
			} else names.add(heldName)
		}
		await connector.releaseAbsentContainers(names, hostId).catch((error) => console.error('[omarchyd] container connectors', error?.message ?? error))
	}
	async function releaseContainerConnector(n) {
		if (typeof connector?.releaseContainers !== 'function') return
		let found
		try {
			found = await gatherContainers()
		} catch {
			return
		}
		if (!found.complete || found.rows.some((row) => row.name === n)) return
		await connector.releaseContainers(n).catch((error) => console.error('[omarchyd] container connector', error?.message ?? error))
	}
	async function dropContainerShare(n) {
		if (!dataDir || !NAME.test(n) || /^[a-f0-9]{8}$/.test(n)) return
		await rm(join(dataDir, 'nixos-configs', n), {recursive: true, force: true}).catch((error) => console.error('[omarchyd] container nixos config', error?.message ?? error))
	}
	async function sweepContainerShares(live) {
		if (!dataDir) return
		const names = await readdir(join(dataDir, 'nixos-configs')).catch(() => [])
		for (const dir of names) {
			if (!NAME.test(dir) || /^[a-f0-9]{8}$/.test(dir) || live.has(dir)) continue
			await dropContainerShare(dir)
		}
	}
	async function machineLabels() {
		if (typeof liveMachineNames !== 'function') return {names: new Set(), ids: new Set()}
		const labels = await Promise.resolve(liveMachineNames()).catch(() => null)
		return labels
	}
	async function forgetContainerTraces({name = '', live, only = false} = {}) {
		if (typeof forgetContainers !== 'function') return false
		const machines = await machineLabels()
		if (machines == null) return false
		const vmNames = machines.names instanceof Set ? machines.names : new Set()
		const vmIds = machines.ids instanceof Set ? machines.ids : new Set()
		const liveNames = live instanceof Set ? live : new Set()
		const goneName = liveNames.has(name) || vmNames.has(name) || vmIds.has(name) ? '' : name
		return Promise.resolve(forgetContainers({name: goneName, liveNames, liveVmNames: vmNames, liveVmIds: vmIds, only})).catch((error) => {
			console.error('[omarchyd] container traces', error?.message ?? error)
			return false
		})
	}
	function liveNameSet(rows) {
		return new Set(rows.map((row) => row?.name).filter((item) => typeof item === 'string' && NAME.test(item)))
	}
	async function list() {
		const found = await gatherContainers()
		const answeredHosts = found.answeredHosts instanceof Set ? found.answeredHosts : found.answered
		if (answeredHosts instanceof Set) {
			for (const hostId of answeredHosts) {
				const hostRows = found.rows.filter((row) => (row.hostId || 'server') === hostId)
				await releaseAbsentContainerConnectors(hostRows, hostId)
			}
			if (found.complete) {
				for (const key of [...heldMovedFinished]) {
					const split = key.indexOf('\0')
					const dest = key.slice(0, split)
					const heldName = key.slice(split + 1)
					if (found.rows.some((row) => row?.name === heldName)) continue
					heldMovedConnectors.delete(key)
					heldMovedFinished.delete(key)
					const names = new Set(found.rows.map((row) => row?.name).filter((item) => typeof item === 'string' && item))
					for (const held of heldMovedConnectors.keys()) {
						const heldSplit = held.indexOf('\0')
						if (held.slice(0, heldSplit) !== dest) continue
						names.add(held.slice(heldSplit + 1))
					}
					await connector.releaseAbsentContainers(names, dest).catch((error) => console.error('[omarchyd] container connectors', error?.message ?? error))
				}
			}
		}
		if (found.complete) {
			const live = liveNameSet(found.rows)
			knownContainers = live
			if (!containerTracesSwept && typeof forgetContainers === 'function') {
				containerTracesSwept = true
				const ran = await forgetContainerTraces({live})
				if (ran === false) containerTracesSwept = false
				else await sweepContainerShares(live)
			}
		}
		return found.rows.sort((a, b) => a.name.localeCompare(b.name))
	}

	async function containerHost(n, preferredHostId) {
		if (preferredHostId !== undefined && preferredHostId !== null && String(preferredHostId).trim() !== '') {
			const hostId = normalizeHostId(preferredHostId)
			if (hostId === 'server') {
				if (!(await raw()).some((c) => c.name === n)) throw new RpcError('NOT_FOUND', 'No such container')
				return 'server'
			}
			const row = (await list()).find((c) => c.name === n && c.hostId === hostId)
			if (!row) throw new RpcError('NOT_FOUND', 'No such container on that computer')
			return hostId
		}
		const rows = (await list()).filter((c) => c.name === n)
		if (rows.length === 0) throw new RpcError('NOT_FOUND', 'No such container')
		if (rows.length > 1) {
			throw new RpcError('CONFLICT', `There’s more than one container named ${n}. Say which computer.`)
		}
		return rows[0].hostId || 'server'
	}

	async function remoteAgent(hostId) {
		const agent = (await listedAgents()).find((a) => a.id === hostId)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		requireContainersGrant(agent)
		return agent
	}

	async function execRunFor(hostId, n) {
		if (hostId === 'server') return run
		await remoteAgent(hostId)
		if (typeof connector?.prepareAgent === 'function') await connector.prepareAgent(hostId)
		return async (args, opts = {}) => {
			if (args[0] !== 'exec' || args[2] !== '--' || args[1] !== n || typeof args[3] !== 'string') {
				const error = new Error('Unknown action')
				error.code = 1
				throw error
			}
			await remoteContainerCall(connector, hostId, 'lxc-guest-exec', {
				name: n,
				path: args[3],
				args: args.slice(4),
				...(opts.input !== undefined ? {input: opts.input} : {}),
			}, Math.max(Number(opts.timeout) || 0, 10 * 60_000))
			return ''
		}
	}

	const remoteJson = (raw) => {
		if (raw == null || raw === '') return null
		return typeof raw === 'string' ? JSON.parse(raw) : raw
	}
	const askedHost = (input) => {
		if (input?.hostId === undefined || input?.hostId === null || String(input.hostId).trim() === '') return null
		return normalizeHostId(input.hostId)
	}
	async function remoteDo(hostId, action, args, timeout = 120_000) {
		try {
			return await remoteContainerCall(connector, hostId, action, args, timeout)
		} catch (error) {
			if (!(error instanceof RpcError) || error.code === 'PRECONDITION_FAILED') throw error
			const msg = String(error.message ?? '')
			if (/isn’t a folder|isn’t in|No such backup|No such file/.test(msg)) throw new RpcError('NOT_FOUND', msg)
			if (/8 to 128|SSH public key|isn’t allowed|grow but not shrink|1024|snapshot name|full path|100 MB|can’t be copied|Use 1 to|CPU share|CPU priority|more memory|under 2000|Tags are/.test(msg)) throw new RpcError('BAD_REQUEST', msg)
			throw error
		}
	}

	async function images({refresh = false, all: everything = false} = {}) {
		if (!refresh && library && now() - library.at < 6 * 3600_000) return libraryFrom(library.value, ARCH, {all: !!everything})
		const out = await incus(['image', 'list', 'images:', '--format', 'json'], {timeout: 90_000})
		let all = []
		try {
			all = JSON.parse(String(out))
		} catch {
			throw new RpcError('INTERNAL_SERVER_ERROR', 'The container library couldn’t be read')
		}
		library = {at: now(), value: all}
		return libraryFrom(all, ARCH, {all: !!everything})
	}

	async function templates(input = {}) {
		const hostId = askedHost(input) ?? 'server'
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const rows = remoteJson(await remoteDo(hostId, 'lxc-templates', {}, 30_000))
			return (Array.isArray(rows) ? rows : []).sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')))
		}
		const out = await incus(['image', 'list', '--format', 'json'], {timeout: 20_000})
		let all = []
		try {
			all = JSON.parse(String(out))
		} catch {
			return []
		}
		const rows = []
		for (const img of all) {
			if (img?.type && img.type !== 'container') continue
			const alias = (img?.aliases ?? []).map((a) => a?.name).find((n) => typeof n === 'string' && TEMPLATE.test(n))
			if (!alias) continue
			rows.push({alias, name: alias.slice(5), os: String(img?.properties?.os ?? '').toLowerCase(), release: String(img?.properties?.release ?? ''), size: Number(img?.size) || 0, createdAt: img?.created_at ?? null, from: String(img?.properties?.['user.modc.from'] ?? img?.properties?.description ?? '')})
		}
		return rows.sort((a, b) => a.name.localeCompare(b.name))
	}

	const intIn = (v, lo, hi, msg) => {
		const n = Number(v)
		if (!Number.isInteger(n) || n < lo || n > hi) throw new RpcError('BAD_REQUEST', msg)
		return n
	}
	const limits = (input) => {
		const cores = os.cpus().length
		const out = []
		if (input.cpus !== undefined) out.push(`limits.cpu=${intIn(input.cpus, 1, cores, `Use 1 to ${cores} CPUs`)}`)
		if (input.cpuAllowance !== undefined && input.cpuAllowance !== null) out.push(`limits.cpu.allowance=${intIn(input.cpuAllowance, 5, 100, 'Use a CPU share of 5 to 100%')}%`)
		if (input.cpuPriority !== undefined) out.push(`limits.cpu.priority=${intIn(input.cpuPriority, 0, 10, 'Use a CPU priority of 0 to 10')}`)
		if (input.memoryMiB !== undefined) out.push(`limits.memory=${intIn(input.memoryMiB, 128, Math.floor(os.totalmem() / 1024 ** 2), 'That’s more memory than this server has')}MiB`)
		if (input.swap !== undefined) out.push(`limits.memory.swap=${input.swap ? 'true' : 'false'}`)
		return out
	}
	const secrets = (input) => {
		const password = input.rootPassword === undefined || input.rootPassword === '' ? null : String(input.rootPassword)
		if (password !== null && (password.length < 8 || password.length > 128 || /[\r\n:]/.test(password)))
			throw new RpcError('BAD_REQUEST', 'Use 8 to 128 characters for the root password, without line breaks or colons')
		const key = input.sshKey === undefined || input.sshKey === '' ? null : String(input.sshKey).trim()
		if (key !== null && !SSH_KEY.test(key)) throw new RpcError('BAD_REQUEST', 'That doesn’t look like an SSH public key (it starts with ssh-ed25519, ssh-rsa or ecdsa-…)')
		return {password, key}
	}
	async function refuseStopped(n) {
		let row
		try {
			row = (await raw()).find((c) => c.name === n)
		} catch {
			return
		}
		const status = String(row?.status ?? '').toLowerCase()
		if (!row || status === 'running') return
		let why = ''
		try {
			const log = await run(['console', n, '--show-log'], {timeout: 10_000})
			why = String(log).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() || ''
		} catch {
		}
		throw new Error(why ? `${n} stopped during creation. ${why}`.slice(0, 300) : `${n} stopped during creation`)
	}

	async function firstSetup(n, {password, key}) {
		const execIn = async (script, input) => {
			let last
			for (let i = 0; i < 10; i++) {
				try {
					return await run(['exec', n, '--', 'sh', '-c', script], {timeout: 30_000, input})
				} catch (error) {
					last = error
					await new Promise((r) => setTimeout(r, 1500))
				}
			}
			throw new Error(message(last))
		}
		if (password) await execIn('chpasswd', `root:${password}\n`).catch((e) => Promise.reject(new Error(`Couldn’t set the root password: ${e.message}`)))
		if (key) await execIn('umask 077 && mkdir -p /root/.ssh && cat >> /root/.ssh/authorized_keys', `${key}\n`).catch((e) => Promise.reject(new Error(`Couldn’t add the SSH key: ${e.message}`)))
	}

	const nixosShare = () => {
		if (!dataDir) throw new RpcError('PRECONDITION_FAILED', 'Server storage isn’t set up for NixOS configuration shares yet.')
		return dataDir
	}
	const containerIsNixos = (c) => {
		const cfg = c?.config ?? {}
		return bool(cfg['user.modc.nixos']) || isNixosOs(cfg['image.os'])
	}
	async function requireNixosContainer(n, preferredHostId) {
		const hostId = await containerHost(n, preferredHostId)
		const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
		if (!row) throw new RpcError('NOT_FOUND', 'No such container')
		if (!row.nixos) throw new RpcError('BAD_REQUEST', 'That container isn’t a NixOS guest.')
		return row
	}

	async function autoInstallConnector(n, hostId, osId) {
		if (!connector?.pair || !connector?.list) return
		if (connectorKind(osId) === 'unsupported') return
		let excludeAddresses = []
		try {
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
			excludeAddresses = (row?.addresses ?? []).map((a) => a.address)
		} catch {
		}
		const execRun = await execRunFor(hostId, n)
		const jobKey = taskKey(hostId, n)
		jobs.set(jobKey, {what: 'installing connector', at: now(), hostId})
		try {
			await installLxcConnector({
				name: n,
				hostId,
				osId,
				run: execRun,
				pair: (body) => connector.pair(body),
				listAgents: () => connector.list(),
				caCertificate: () => connector.caCertificate?.(),
				excludeAddresses,
				enrollTimeoutMs: connectorEnrollTimeoutMs,
			})
			jobs.delete(jobKey)
		} catch (error) {
			jobs.set(jobKey, {what: 'installing connector', at: now(), hostId, error: error?.message ?? String(error)})
			throw error
		}
	}

	async function create(input = {}, ctx) {
		const n = name(input.name)
		const hostId = normalizeHostId(input.hostId)
		const image = String(input.image ?? '')
		let source
		let meta = {}
		let osId = ''
		if (image.startsWith('template:')) {
			const alias = image.slice(9)
			const tpl = (await templates(hostId === 'server' ? {} : {hostId})).find((t) => t.alias === alias)
			if (!TEMPLATE.test(alias) || !tpl) throw new RpcError('BAD_REQUEST', hostId === 'server' ? 'That template isn’t on this server' : 'That template isn’t on that computer')
			source = alias
			osId = tpl.os
			meta = {from: alias.slice(5), os: osId, release: tpl.release}
		} else {
			if (!ALIAS.test(image)) throw new RpcError('BAD_REQUEST', 'Pick a system from the library')
			const lib = await images({all: true})
			if (!lib.some((d) => d.releases.some((r) => r.alias === image))) throw new RpcError('BAD_REQUEST', 'That system isn’t in the library')
			source = `images:${image}`
			osId = image.split('/')[0]
			meta = {os: osId, release: image.split('/')[1]}
		}
		const nixos = isNixosOs(osId)
		if (input.nixosConfig && !nixos) throw new RpcError('BAD_REQUEST', 'NixOS configuration is only for NixOS images.')
		const wantConnector = input.connector === true && connectorKind(osId) !== 'unsupported'
		const config = limits({cpus: input.cpus ?? 1, memoryMiB: input.memoryMiB ?? 1024, ...(input.cpuAllowance !== undefined ? {cpuAllowance: input.cpuAllowance} : {}), ...(input.swap !== undefined ? {swap: input.swap} : {})})
		const diskGiB = intIn(input.diskGiB ?? 8, 1, 4096, 'Use 1 to 4096 GB of disk')
		if (input.autostart) config.push('boot.autostart=true')
		if (nixos) config.push('security.nesting=true', 'user.modc.nixos=true')
		if (nixos) source = MODC_NIXOS_ALIAS
		const cred = secrets(input)
		await assertNameFree(n, hostId)
		const lanIdentity = lanIdentityWanted(input.lanIdentity)
		if (resourceGate && !input.resourceResume && hostId !== 'server') {
			const lib = await images({all: true}).catch(() => [])
			const hit = lib.flatMap((row) => row.releases ?? []).find((row) => row.alias === image)
			const built = containerCreateClaims({diskGiB, imageSize: hit?.size ?? 0, cached: image.startsWith('template:') || nixos})
			const memory = {resource: 'memory', amount: (Number(input.memoryMiB) || 1024) * 1024 ** 2}
			const imageClaim = !(image.startsWith('template:') || nixos) && built.claims?.[0]
			const proposal = containerCreateProposal({built, memory, hostId, imageClaim})
			const job = await resourceGate.hold(proposal, () => create({...input, resourceResume: true}, ctx))
			try {
				return await create({...input, resourceResume: true}, ctx)
			} finally {
				await resourceGate.finish(job).catch(() => {})
			}
		}
		if (hostId !== 'server') {
			const agents = await listedAgents()
			await remoteAgent(hostId)
			const remote = await remoteHostStatus({connector, agents, hostId})
			if (!remote.available) {
				const who = remote.hostName || 'That computer'
				throw new RpcError('PRECONDITION_FAILED', `${who} needs Incus set up first. ${remote.reason} Use Set up on ${who}.`)
			}
			if (lanIdentity) await assertLanIdentityCreate(n, remote)
			if (nixos) {
				await remoteContainerCall(
					connector,
					hostId,
					'lxc-ensure-nixos-image',
					{url: MODC_NIXOS_INCUS_URL, sha256: MODC_NIXOS_INCUS_SHA256},
					30 * 60_000,
				)
				const writeBody = {name: n}
				if (input.nixosConfig) {
					const checked = validateNixosConfig(input.nixosConfig)
					if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
					writeBody.configuration = checked.config
					const cache = await readNixCache(nixosShare())
					writeBody.cacheConf = nixCacheConfText(cache)
				}
				await remoteContainerCall(connector, hostId, 'lxc-write-config', writeBody, 60_000)
			}
			await remoteContainerCall(
				connector,
				hostId,
				'lxc-launch',
				{name: n, source, configs: config, diskGiB, ...(nixos ? {nixosShare: true} : {}), ...(lanIdentity ? {lanIdentity: true} : {})},
				30 * 60_000,
			)
			if (cred.password || cred.key) {
				await remoteDo(
					hostId,
					'lxc-first-setup',
					{name: n, ...(cred.password ? {password: cred.password} : {}), ...(cred.key ? {sshKey: cred.key} : {})},
					120_000,
				)
			}
			if (wantConnector) await installConnector({name: n, hostId}, ctx)
			return {name: n, hostId, ...(nixos ? {nixos: true} : {})}
		}
		if (lanIdentity) await assertLanIdentityCreate(n)
		let resourceJob = null
		if (resourceGate && !input.resourceResume) {
			const lib = await images({all: true})
			const hit = lib.flatMap((row) => row.releases ?? []).find((row) => row.alias === image)
			const built = containerCreateClaims({diskGiB, imageSize: hit?.size ?? 0, cached: image.startsWith('template:') || nixos})
			const memory = {resource: 'memory', amount: (Number(input.memoryMiB) || 1024) * 1024 ** 2}
			const imageClaim = !(image.startsWith('template:') || nixos) && built.claims?.[0]
			const proposal = containerCreateProposal({built, memory, hostId: 'server', imageClaim})
			resourceJob = await resourceGate.hold(proposal, () => create({...input, resourceResume: true}, ctx))
		}
		try {
		if (nixos) {
			const root = nixosShare()
			await ensureConfigDir(root, n)
			if (input.nixosConfig) {
				const checked = validateNixosConfig(input.nixosConfig)
				if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
				try {
					await writeConfiguration(root, n, checked.config)
				} catch (error) {
					throw new RpcError('BAD_REQUEST', String(error?.message ?? error))
				}
				const cache = await readNixCache(root)
				await writeCacheFragment(root, n, cache)
			}
		}
		const shareRoot = nixos ? nixosShare() : null
		const creating = taskKey('server', n)
		background(
			pending,
			creating,
			'creating',
			async () => {
				try {
					if (nixos) {
						const p = pending.get(creating)
						if (p && !p.error) p.progress = 'Preparing MODC NixOS image'
						await ensureModcNixosImage({run: incus, fetchImpl})
					}
					const onOutput = (text) => {
						const line = text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).pop()
						const p = pending.get(creating)
						if (line && p && !p.error) p.progress = imagePullProgress(line)
					}
					const lanDev = lanIdentity ? macvlanName(n) : ''
					if (lanIdentity) {
						await ensureMacvlan(lanDev)
						config.push('user.modc.lanIdentity=true', `user.modc.lanMacvlan=${lanDev}`)
					}
					try {
						await incus(['launch', source, n, ...config.flatMap((c) => ['--config', c]), '--device', `root,size=${diskGiB}GiB`, ...(lanIdentity ? ['--device', `eth0,network=${lanDev}`] : [])], {timeout: 20 * 60_000, onOutput})
					} catch (error) {
						if (lanIdentity) await dropMacvlan(lanDev)
						throw error
					}
					await refuseStopped(n)
					if (!lanIdentity) await protectContainerMdns(n, osId, nixos)
					if (nixos && shareRoot) {
						await incus([
							'config', 'device', 'add', n, 'modc-nixos-config', 'disk',
							`source=${configDir(shareRoot, n)}`,
							`path=${NIXOS_GUEST_MOUNT}`,
							'readonly=true',
						])
					}
					if (cred.password || cred.key) {
						if (wantConnector) await firstSetup(n, cred)
						else background(jobs, creating, 'setting up', () => firstSetup(n, cred), {hostId: 'server'})
					}
					if (wantConnector) await installConnector({name: n, hostId: 'server'}, ctx)
				} catch (error) {
					jobs.set(creating, {what: 'creating', at: now(), hostId: 'server', error: error?.message ?? String(error)})
					throw error
				} finally {
					if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				}
			},
			{...meta, ...(nixos ? {nixos: true} : {}), hostId: 'server', ...(lanIdentity ? {lanMacvlan: macvlanName(n)} : {})},
		)
		return {name: n}
		} catch (error) {
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			throw error
		}
	}

	const remotePower = {start: 'lxc-start', pause: 'lxc-pause', stop: 'lxc-stop', restart: 'lxc-restart', forceStop: 'lxc-force-stop'}
	const power = (verb) => async (input = {}) => {
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		if (verb === 'start' && resourceGate && !input.resourceResume) {
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
			const memoryMb = Number(row?.memoryMiB ?? row?.memoryMb) || 1024
			const job = await resourceGate.hold({operation: 'container.start', machineId: hostId, ...startClaims({memoryMb})}, () => power(verb)({...input, resourceResume: true}))
			try {
				return await power(verb)({...input, resourceResume: true})
			} finally {
				await resourceGate.finish(job).catch(() => {})
			}
		}
		const busyKey = taskKey(hostId, n)
		if (jobs.get(busyKey)?.error) jobs.delete(busyKey)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const call = remotePower[verb]
			if (!call) throw new RpcError('PRECONDITION_FAILED', 'That isn’t available on a remote container yet.')
			try {
				await remoteContainerCall(connector, hostId, call, {name: n}, verb === 'restart' ? 90_000 : 120_000)
			} catch (error) {
				if (verb === 'stop' && error instanceof RpcError) throw new RpcError('PRECONDITION_FAILED', `STOP_TIMED_OUT: ${n} didn’t shut down within a minute. Force stop turns it off straight away.`)
				throw error
			}
			return {ok: true}
		}
		if (verb === 'start') await incus(['start', n])
		else if (verb === 'pause') await incus(['pause', n], {timeout: 60_000})
		else if (verb === 'restart') await incus(['restart', n, '--timeout', '60'], {timeout: 90_000})
		if (verb === 'start' || verb === 'restart') await afterLocalStart(n)
		else if (verb === 'stop') {
			try {
				await incus(['stop', n, '--timeout', '60'], {timeout: 90_000})
			} catch (error) {
				throw new RpcError('PRECONDITION_FAILED', `STOP_TIMED_OUT: ${n} didn’t shut down within a minute (${error.message}). Force stop turns it off straight away.`)
			}
		} else if (verb === 'forceStop') await incus(['stop', n, '--force'])
		return {ok: true}
	}

	async function finishRemove(n, hostId) {
		let found = null
		try {
			found = await gatherContainers()
		} catch {
			found = null
		}
		const still = !!found?.rows?.some((row) => row.name === n)
		if (hostId === 'server' || (found?.complete && !still)) await dropContainerShare(n)
		if (!found?.complete || still) return
		const live = liveNameSet(found.rows)
		knownContainers = live
		await forgetContainerTraces({name: n, live, only: true})
	}
	async function remove(input = {}) {
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		const key = taskKey(hostId, n)
		if (pending.get(key)?.error) {
			const failed = pending.get(key)
			const real = (await list()).some((c) => c.name === n && (c.hostId || 'server') === hostId && !c.pending)
			pending.delete(key)
			jobs.delete(key)
			await releaseContainerConnector(n)
			if (!real) {
				if (hostId === 'server') {
					await dropContainerShare(n)
					if (failed?.lanMacvlan) await dropMacvlan(failed.lanMacvlan)
				}
				void Promise.resolve(pace?.forget?.(containerPaceId(n, hostId))).catch(() => {})
				return {ok: true}
			}
		}
		notBusy(n, hostId)
		if ((await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)?.protected && !input?.force) throw new RpcError('PRECONDITION_FAILED', `${n} is protected. Turn off Protection first.`)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await remoteContainerCall(connector, hostId, 'lxc-delete', {name: n}, 120_000)
			dropSample(n, hostId)
			await releaseContainerConnector(n)
			await finishRemove(n, hostId)
			void Promise.resolve(pace?.forget?.(containerPaceId(n, hostId))).catch(() => {})
			return {ok: true}
		}
		const lan = await localLanMeta(n)
		await incus(['delete', n, '--force'], {timeout: 120_000})
		if (lan.lanIdentity) await dropMacvlan(lan.lanMacvlan || macvlanName(n))
		dropSample(n, hostId)
		await releaseContainerConnector(n)
		await finishRemove(n, hostId)
		void Promise.resolve(pace?.forget?.(containerPaceId(n, hostId))).catch(() => {})
		return {ok: true}
	}

	async function dropHostContainerRecords(hostId, names) {
		await loadBackupPlaces()
		let placesChanged = false
		for (const n of names) {
			pending.delete(taskKey(hostId, n))
			jobs.delete(taskKey(hostId, n))
			dropSample(n, hostId)
			if (backupPlaces.delete(placeKey(hostId, n))) placesChanged = true
			void Promise.resolve(pace?.forget?.(containerPaceId(n, hostId))).catch(() => {})
			if (typeof connector?.releaseHostContainer === 'function') {
				await connector.releaseHostContainer(n, hostId).catch((error) => console.error('[omarchyd] container connector', error?.message ?? error))
			} else {
				await releaseContainerConnector(n)
			}
		}
		if (placesChanged) await saveBackupPlaces()
	}

	async function readHostGuests(hostId) {
		const agent = (await listedAgents()).find((row) => row.id === hostId)
		if (!agent?.online) return null
		const remoteRaw = await remoteContainerCall(connector, hostId, 'lxc-list', {}, 30_000)
		return parseRemoteContainerList(remoteRaw).map((c) => ({...containerFrom(c), hostId}))
	}

	async function forgetHostGuests(input = {}) {
		const hostId = normalizeHostId(input?.hostId)
		if (hostId === 'server') throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
		const includeProtected = input?.includeProtected === true
		const forceUnknown = input?.forceUnknown === true
		let rows = null
		try {
			rows = await readHostGuests(hostId)
		} catch {
			rows = null
		}
		if (rows) {
			const chosen = rows.filter((row) => includeProtected || !row.protected)
			if (typeof input?.onPlanned === 'function') await input.onPlanned(chosen.map((row) => ({name: row.name, hostId})))
			const removed = []
			for (const row of chosen) {
				await remove({name: row.name, hostId, force: true})
				await dropHostContainerRecords(hostId, [row.name])
				const gone = {name: row.name, hostId}
				removed.push(gone)
				if (typeof input?.onDropped === 'function') await input.onDropped(gone)
			}
			return {containers: removed}
		}
		if (!includeProtected && forceUnknown) return {containers: []}
		if (!includeProtected) return {containers: []}
		const names = new Set()
		try {
			for (const agent of (await connector?.list?.()) ?? []) {
				if (agent?.containerOf && (agent.containerHost || 'server') === hostId) names.add(agent.containerOf)
			}
		} catch {}
		await loadBackupPlaces()
		for (const key of backupPlaces.keys()) {
			const cut = key.indexOf('\0')
			if (cut < 0) continue
			if (key.slice(0, cut) === hostId) names.add(key.slice(cut + 1))
		}
		const planned = [...names].map((name) => ({name, hostId}))
		if (typeof input?.onPlanned === 'function') await input.onPlanned(planned)
		const removed = []
		for (const name of names) {
			await dropHostContainerRecords(hostId, [name])
			const gone = {name, hostId}
			removed.push(gone)
			if (typeof input?.onDropped === 'function') await input.onDropped(gone)
		}
		return {containers: removed}
	}

	const snapshot = (verb) => async (input = {}) => {
		const n = name(input.name)
		const s = String(input.snapshot ?? '')
		if (!SNAPSHOT.test(s)) throw new RpcError('BAD_REQUEST', 'Use letters, numbers, dots, dashes and underscores for the snapshot name')
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await ensureRemoteBackups(hostId)
			await remoteDo(hostId, 'lxc-snapshot', {name: n, snapshot: s, action: verb}, 300_000)
			return {ok: true}
		}
		await ensureLocalGuestFeatures()
		await incus(['snapshot', verb, n, s], {timeout: 300_000})
		return {ok: true}
	}

	const portNumber = (v, what) => intIn(v, 1, 65535, `${what} must be 1 to 65535`)
	async function addPort(input = {}) {
		const n = name(input.name)
		const protocol = input.protocol === 'udp' ? 'udp' : 'tcp'
		const hostPort = portNumber(input.hostPort, 'The server’s port')
		const containerPort = portNumber(input.containerPort, 'The container’s port')
		if (hostPort < 1024) throw new RpcError('BAD_REQUEST', 'Use a server port of 1024 or higher; lower ones belong to the server’s own services.')
		const hostId = await containerHost(n, input.hostId)
		if (hostId === 'server' && reservedPorts.includes(hostPort)) throw new RpcError('CONFLICT', `Port ${hostPort} is My Own Data Center’s own`)
		const taken = (await list()).find((c) => (c.hostId || 'server') === hostId && c.ports.some((p) => p.hostPort === hostPort && p.protocol === protocol))
		if (taken) throw new RpcError('CONFLICT', `${taken.name} already uses port ${hostPort}`)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await ensureRemoteBackups(hostId)
			await remoteDo(hostId, 'lxc-add-port', {name: n, protocol, hostPort, containerPort})
			return {ok: true}
		}
		await ensureLocalGuestFeatures()
		await incus(['config', 'device', 'add', n, `port-${protocol}-${hostPort}`, 'proxy', `listen=${protocol}:0.0.0.0:${hostPort}`, `connect=${protocol}:127.0.0.1:${containerPort}`])
		return {ok: true}
	}
	async function removePort(input = {}) {
		const n = name(input.name)
		const protocol = input.protocol === 'udp' ? 'udp' : 'tcp'
		const hostPort = portNumber(input.hostPort, 'The server’s port')
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await remoteDo(hostId, 'lxc-remove-port', {name: n, protocol, hostPort})
			return {ok: true}
		}
		await incus(['config', 'device', 'remove', n, `port-${protocol}-${hostPort}`])
		return {ok: true}
	}

	const remoteConfig = (n, input, disk) => {
		const set = {}
		const unset = []
		if (input.cpus !== undefined) set['limits.cpu'] = String(intIn(input.cpus, 1, 1024, 'Use 1 to 1024 CPUs'))
		if (input.cpuAllowance === null) unset.push('limits.cpu.allowance')
		else if (input.cpuAllowance !== undefined) set['limits.cpu.allowance'] = `${intIn(input.cpuAllowance, 5, 100, 'Use a CPU share of 5 to 100%')}%`
		if (input.cpuPriority !== undefined) set['limits.cpu.priority'] = String(intIn(input.cpuPriority, 0, 10, 'Use a CPU priority of 0 to 10'))
		if (input.memoryMiB !== undefined) set['limits.memory'] = `${intIn(input.memoryMiB, 128, 1024 * 1024, 'That’s more memory than this computer has')}MiB`
		if (input.swap !== undefined) set['limits.memory.swap'] = input.swap ? 'true' : 'false'
		if (input.autostart !== undefined) set['boot.autostart'] = input.autostart ? 'true' : 'false'
		if (input.bootOrder !== undefined) set['boot.autostart.priority'] = String(intIn(input.bootOrder, 0, 100, 'Use a start order of 0 to 100'))
		if (input.bootDelay !== undefined) set['boot.autostart.delay'] = String(intIn(input.bootDelay, 0, 600, 'Use a delay of 0 to 600 seconds'))
		if (input.protected !== undefined) set['security.protection.delete'] = input.protected ? 'true' : 'false'
		if (input.notes !== undefined) {
			const notes = String(input.notes)
			if (notes.length > 2000) throw new RpcError('BAD_REQUEST', 'Keep notes under 2000 characters')
			if (notes.trim()) set['user.modc.notes'] = notes
			else unset.push('user.modc.notes')
		}
		if (input.tags !== undefined) {
			const tags = [...new Set((Array.isArray(input.tags) ? input.tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
			if (tags.length > 12 || tags.some((t) => !TAG.test(t))) throw new RpcError('BAD_REQUEST', 'Tags are short words: lowercase letters, numbers and dashes, up to 12 of them')
			if (tags.length) set['user.modc.tags'] = tags.join(',')
			else unset.push('user.modc.tags')
		}
		const body = {name: n, set, unset}
		if (input.diskGiB !== undefined) {
			const want = intIn(input.diskGiB, 1, 4096, 'Use 1 to 4096 GB of disk')
			const have = /^(\d+)GiB$/.exec(String(disk ?? ''))
			if (have && want < Number(have[1])) throw new RpcError('BAD_REQUEST', 'A container’s disk can grow but not shrink')
			if (!have || want !== Number(have[1])) body.diskGiB = want
		}
		return body
	}

	async function setResources(input = {}) {
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		if (resourceGate && !input.resourceResume && input.diskGiB !== undefined) {
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
			const have = /^([0-9.]+)/.exec(String(row?.disk ?? ''))
			const currentGb = have ? Number(have[1]) : 0
			if (Number(input.diskGiB) > currentGb) {
				const job = await resourceGate.hold({operation: 'container.resize', machineId: hostId, ...resizeClaims({currentGb, nextGb: Number(input.diskGiB)})}, () => setResources({...input, resourceResume: true}))
				try {
					return await setResources({...input, resourceResume: true})
				} finally {
					await resourceGate.finish(job).catch(() => {})
				}
			}
		}
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const c = (await list()).find((x) => x.name === n && (x.hostId || 'server') === hostId)
			if (!c) throw new RpcError('NOT_FOUND', 'No such container')
			await remoteDo(hostId, 'lxc-config', remoteConfig(n, input, c.disk), 120_000)
			return {ok: true}
		}
		const c = (await list()).find((x) => x.name === n && (x.hostId || 'server') === 'server')
		if (!c) throw new RpcError('NOT_FOUND', 'No such container')
		const set = limits(input)
		if (input.cpuAllowance === null) await incus(['config', 'unset', n, 'limits.cpu.allowance'])
		if (set.length) await incus(['config', 'set', n, ...set])
		if (input.diskGiB !== undefined) {
			const want = intIn(input.diskGiB, 1, 4096, 'Use 1 to 4096 GB of disk')
			const have = /^(\d+)GiB$/.exec(String(c.disk ?? ''))
			if (have && want < Number(have[1])) throw new RpcError('BAD_REQUEST', 'A container’s disk can grow but not shrink')
			if (!have || want !== Number(have[1])) {
				try {
					await run(['config', 'device', 'set', n, 'root', `size=${want}GiB`])
				} catch {
					await incus(['config', 'device', 'override', n, 'root', `size=${want}GiB`])
				}
			}
		}
		return {ok: true}
	}

	async function setOptions(input = {}) {
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await remoteDo(hostId, 'lxc-config', remoteConfig(n, input), 60_000)
			return {ok: true}
		}
		const set = []
		const unset = []
		if (input.autostart !== undefined) set.push(`boot.autostart=${input.autostart ? 'true' : 'false'}`)
		if (input.bootOrder !== undefined) set.push(`boot.autostart.priority=${intIn(input.bootOrder, 0, 100, 'Use a start order of 0 to 100')}`)
		if (input.bootDelay !== undefined) set.push(`boot.autostart.delay=${intIn(input.bootDelay, 0, 600, 'Use a delay of 0 to 600 seconds')}`)
		if (input.protected !== undefined) set.push(`security.protection.delete=${input.protected ? 'true' : 'false'}`)
		if (input.notes !== undefined) {
			const notes = String(input.notes)
			if (notes.length > 2000) throw new RpcError('BAD_REQUEST', 'Keep notes under 2000 characters')
			if (notes.trim()) set.push(`user.modc.notes=${notes}`)
			else unset.push('user.modc.notes')
		}
		if (input.tags !== undefined) {
			const tags = [...new Set((Array.isArray(input.tags) ? input.tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
			if (tags.length > 12 || tags.some((t) => !TAG.test(t))) throw new RpcError('BAD_REQUEST', 'Tags are short words: lowercase letters, numbers and dashes, up to 12 of them')
			if (tags.length) set.push(`user.modc.tags=${tags.join(',')}`)
			else unset.push('user.modc.tags')
		}
		if (set.length) await incus(['config', 'set', n, ...set])
		for (const key of unset) await incus(['config', 'unset', n, key]).catch(() => {})
		return {ok: true}
	}

	async function clone(input = {}) {
		const from = name(input.name)
		const to = name(input.as)
		const hostId = await containerHost(from, input.hostId)
		await assertNameFree(to, hostId)
		const source = hostId === 'server' ? lanMetaFrom(await containerRecord(from, hostId)) : null
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const remote = await remoteHostStatus({connector, agents: await listedAgents(), hostId})
			const remoteRow = await containerRecord(from, hostId)
			if (lanMetaFrom(remoteRow).lanIdentity) await assertLanIdentityCreate(to, remote)
			background(pending, taskKey(hostId, to), 'cloning', () => remoteDo(hostId, 'lxc-copy', {name: from, as: to}, 30 * 60_000), {from, hostId})
			return {name: to}
		}
		if (source?.lanIdentity) await assertLanIdentityCreate(to)
		background(pending, taskKey('server', to), 'cloning', async () => {
			await incus(['copy', from, to, '--instance-only'], {timeout: 30 * 60_000})
			try {
				await adoptLanIdentity(to)
			} catch (error) {
				await incus(['delete', to, '--force']).catch(() => {})
				await dropMacvlan(macvlanName(to))
				throw error
			}
		}, {from, hostId: 'server', ...(source?.lanIdentity ? {lanMacvlan: macvlanName(to)} : {})})
		return {name: to}
	}

	async function saveTemplate(input = {}) {
		const n = name(input.name)
		const t = name(input.template)
		const hostId = await containerHost(n, input.hostId)
		if ((await templates(hostId === 'server' ? {} : {hostId})).some((x) => x.name === t)) throw new RpcError('CONFLICT', `There’s already a template named ${t}`)
		notBusy(n, hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await ensureRemoteBackups(hostId)
			background(jobs, taskKey(hostId, n), 'saving as a template', () => remoteDo(hostId, 'lxc-publish', {name: n, template: t}, 30 * 60_000), {hostId})
			return {ok: true}
		}
		await ensureLocalGuestFeatures()
		const snap = `modc-template-${now()}`
		background(jobs, taskKey('server', n), 'saving as a template', async () => {
			await incus(['snapshot', 'create', n, snap], {timeout: 300_000})
			try {
				await incus(['publish', `${n}/${snap}`, '--alias', `modc/${t}`, `user.modc.from=${n}`], {timeout: 30 * 60_000})
			} finally {
				await run(['snapshot', 'delete', n, snap]).catch(() => {})
			}
		})
		return {ok: true}
	}
	async function deleteTemplate(input = {}) {
		const t = name(input.template)
		const hostId = askedHost(input) ?? 'server'
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			if (!(await templates({hostId})).some((x) => x.name === t)) throw new RpcError('NOT_FOUND', 'No such template')
			await remoteDo(hostId, 'lxc-delete-template', {template: t}, 120_000)
			return {ok: true}
		}
		if (!(await templates()).some((x) => x.name === t)) throw new RpcError('NOT_FOUND', 'No such template')
		await incus(['image', 'delete', `modc/${t}`])
		return {ok: true}
	}

	const needBackups = () => {
		if (!backupsDir) throw new RpcError('PRECONDITION_FAILED', 'Container backups aren’t set up on this server')
		return backupsDir
	}
	const moveCopyDirs = new Map()
	const moveScratchRemote = new Map()
	function scratchPlace() {
		const place = resourceScratch?.()
		return place && place.kind && place.kind !== 'none' ? place : null
	}
	async function scratchWork() {
		const place = scratchPlace()
		if (!place) return null
		return openScratchWork({
			place,
			password: resourceScratchSecret?.() ?? '',
			dataDir,
			connector,
			mountNas: mountScratchNas,
		})
	}
	async function streamExportToJoined(instance, file, work) {
		if (exportScratch) {
			await exportScratch(instance, file, work)
			return
		}
		await new Promise((resolve, reject) => {
			const child = spawn('incus', ['export', instance, '-', '--instance-only'], {stdio: ['ignore', 'pipe', 'pipe']})
			let offset = 0
			let pending = Promise.resolve()
			const stop = (error) => {
				child.stdout.resume()
				child.kill('SIGTERM')
				reject(error)
			}
			child.stdout.on('data', (chunk) => {
				child.stdout.pause()
				pending = pending.then(async () => {
					await work.writeChunk(file, offset, chunk)
					offset += chunk.length
					child.stdout.resume()
				}).catch(stop)
			})
			child.on('error', reject)
			child.on('close', (code) => {
				pending.then(() => code === 0 ? resolve() : reject(new RpcError('BAD_GATEWAY', 'The container export failed.')), reject)
			})
		})
	}
	function serverCopyDir(file) {
		if (file && moveCopyDirs.has(file)) return moveCopyDirs.get(file)
		return needBackups()
	}
	function jobUsesScratch(jobId) {
		return Boolean(jobId && resourceGate?.usesScratch?.(jobId))
	}
	function containerCreateProposal({built, memory, hostId, imageClaim}) {
		const plain = {...built, claims: [...(built.claims ?? []), memory]}
		return {operation: 'container.create', machineId: hostId, ...plain}
	}
	function containerMoveProposal({guestBytes, sourceId, destId}) {
		const plain = moveClaims({guestBytes, sourceId, destId})
		const place = scratchPlace()
		const proposal = {operation: 'container.move', machineId: destId, ...plain}
		if (place) {
			const pool = resourceFacts?.()?.machines?.[sourceId]?.resources?.disk?.pool || ''
			const scratchPool = place.pool || resourceFacts?.()?.machines?.scratch?.resources?.disk?.pool || ''
			proposal.scratchProposal = moveWorkClaims({guestBytes, sourceId, destId, scratch: {...place, pool: scratchPool}, sourcePool: pool, needed: true})
		}
		return proposal
	}
	async function listNamedContainerBackups(hostId, only, ctx) {
		const place = await backupPlaceOf(hostId, only)
		const dest = currentDest(place, hostId)
		if (!isServerDest(dest)) assertOwner(ctx)
		if (!(await destOnline(dest))) return lastDestRows(placeKey(hostId, only))
		await loadBackupMoves().catch(() => {})
		let stored
		try {
			stored = await listStoredContainerBackups(dest, only)
		} catch {
			return lastDestRows(placeKey(hostId, only))
		}
		const rows = finishedDestRows(stored, hostId, only, dest)
		await rememberDestList(placeKey(hostId, only), rows)
		return listedBackups(rows, rows)
	}
	async function unnamedBackupNames(hostId) {
		const names = new Set()
		try {
			for (const row of await list()) {
				if ((row.hostId || 'server') === hostId) names.add(row.name)
			}
		} catch {
		}
		await loadBackupPlaces().catch(() => {})
		const dests = new Set()
		if (hostId === 'server' ? !!backupsDir : await destOnline(hostId)) dests.add(hostId)
		for (const [key, place] of backupPlaces) {
			const cut = key.indexOf('\0')
			const savedHost = cut < 0 ? 'server' : key.slice(0, cut)
			const containerName = cut < 0 ? key : key.slice(cut + 1)
			if (savedHost !== hostId) continue
			names.add(containerName)
			const dest = currentDest(place, hostId)
			if (isServerDest(dest) ? !!backupsDir : await destOnline(dest)) dests.add(dest)
		}
		await loadLastDestLists().catch(() => {})
		for (const [key, rows] of lastDestLists) {
			const cut = key.indexOf('\0')
			const savedHost = cut < 0 ? 'server' : key.slice(0, cut)
			const containerName = cut < 0 ? key : key.slice(cut + 1)
			if (savedHost !== hostId) continue
			names.add(containerName)
			for (const row of rows) if (row?.name) names.add(row.name)
		}
		for (const dest of dests) {
			for (const row of await listStoredContainerBackups(dest, null).catch(() => [])) {
				if (row?.name) names.add(row.name)
			}
		}
		return names
	}
	async function backups(input = {}, ctx) {
		const only = input?.name ? name(input.name) : null
		const chosen = askedHost(input)
		let hostId = chosen
		if (!hostId && only && connector?.call) {
			try {
				hostId = await containerHost(only)
			} catch (error) {
				if (!(error instanceof RpcError) || (error.code !== 'NOT_FOUND' && error.code !== 'CONFLICT')) throw error
				hostId = 'server'
			}
		}
		hostId = hostId || 'server'
		if (only) return listNamedContainerBackups(hostId, only, ctx)
		const rows = []
		for (const onlyName of await unnamedBackupNames(hostId)) {
			rows.push(...await listNamedContainerBackups(hostId, onlyName, ctx))
		}
		return rows.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
	}
	async function backup(input = {}, ctx) {
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		if (resourceGate && !input.resourceResume) {
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
			const usedBytes = containerBytes(row) || 1024 ** 3
			input.resourceJob = await resourceGate.hold({operation: 'container.backup', machineId: hostId, ...backupClaims({usedBytes, running: String(row?.status ?? '').toLowerCase() === 'running'})}, () => backup({...input, resourceResume: true}, ctx))
			return backup({...input, resourceResume: true}, ctx)
		}
		const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
		const file = `${n}--${stamp}.tar.gz`
		const started = await noteBackupMove(ctx?.auth, file, 'copy').catch(() => null)
		const jobId = started?.id || null
		if (jobId) {
			await loadBackupMoves().catch(() => {})
			backupMoves.set(jobId, {kind: 'container', containerName: n, hostId, file, source: hostId, dest: hostId, mode: 'copy', running: true})
			await saveBackupMoves().catch(() => {})
		}
		const noteJob = async (step, done = 0, total = 0) => {
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctx?.auth, jobId, done, total, step).catch(() => {})
		}
		const dropCreate = async () => {
			if (!jobId) return
			const rec = backupMoves.get(jobId)
			if (rec && rec.source === rec.dest) rec.running = false
			await saveBackupMoves().catch(() => {})
		}
		await noteJob('Creating')
		const noted = (work) => Promise.resolve().then(work).then(
			async (value) => {
				try {
					await placeFinishedBackup(n, hostId, file, ctx, jobId)
					await dropCreate()
					void accountNotice(ctx?.auth, {text: `Backup of ${n} is ready`, href: '#/machines', level: 'note', expireAt: now() + TOAST_LIFE_MS})
				} catch (error) {
					await dropCreate()
					if (jobId && transferJobs?.finish && !jobReported.has(error)) await transferJobs.finish(ctx?.auth, jobId, false, String(error.message || error)).catch(() => {})
					void accountNotice(ctx?.auth, {text: `Backup of ${n} is on the host and waiting to move`, href: '#/machines', level: 'problem', expireAt: null})
				} finally {
					if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
				}
				return value
			},
			async (error) => {
				await dropCreate()
				if (jobId && transferJobs?.finish) await transferJobs.finish(ctx?.auth, jobId, false, String(error.message || error)).catch(() => {})
				if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
				void accountNotice(ctx?.auth, {text: `Backup of ${n} didn’t finish`, href: '#/machines', level: 'problem', expireAt: null})
				throw error
			},
		)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			notBusy(n, hostId)
			background(jobs, taskKey(hostId, n), 'backing up', () => noted(async () => {
				await remoteDo(hostId, 'lxc-backup', {name: n, file}, 30 * 60_000)
				await noteJob('Hashing')
			}), {hostId})
			return {file}
		}
		const dir = needBackups()
		notBusy(n, hostId)
		await mkdir(dir, {recursive: true, mode: 0o700})
		background(jobs, taskKey('server', n), 'backing up', () => noted(async () => {
			try {
				await incus(['export', n, join(dir, file), '--instance-only'], {timeout: 60 * 60_000})
				await noteJob('Hashing')
				await writeContainerHash(dir, file)
			} catch (error) {
				await rm(join(dir, file), {force: true})
				await rm(join(dir, `${file}.sha256`), {force: true})
				throw error
			}
		}))
		return {file}
	}
	async function restoreFromHostCopy(hostId, file, as, fromName) {
		return withCopyLock(file, () => restoreFromHostCopyNow(hostId, file, as, fromName))
	}
	async function restoreFromHostCopyNow(hostId, file, as, fromName) {
		const restoreConflict = `There’s already a container named ${as}. Restore under a new name, or delete it first.`
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await assertNameFree(as, hostId, restoreConflict)
			await remoteDo(hostId, 'lxc-restore-backup', {file, as}, 30 * 60_000)
			return {name: as}
		}
		const dir = needBackups()
		await stat(join(dir, file)).catch(() => Promise.reject(new RpcError('NOT_FOUND', 'No such backup')))
		if (!(await containerHashOk('server', file))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		await assertNameFree(as, hostId, restoreConflict)
		const share = await openHostBackup(file, as)
		if (share) await attachLocalNixosShare(as)
		await assertRestoredLan(as)
		return {name: as}
	}
	async function assertRestoredLan(as) {
		const meta = await localLanMeta(as)
		if (!meta.lanIdentity) return
		try {
			await assertLanIdentityCreate(as)
		} catch (error) {
			await incus(['delete', as, '--force']).catch(() => {})
			await dropMacvlan(meta.lanMacvlan || macvlanName(as))
			throw error
		}
	}
	async function hostBackupPresent(host, file) {
		if (isServerDest(host)) {
			if (!backupsDir) return false
			try {
				return (await stat(join(backupsDir, file))).isFile()
			} catch (error) {
				if (error?.code === 'ENOENT') return false
				throw error
			}
		}
		if (!(await destOnline(host))) throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
		try {
			return (await containerBackupSize(host, file)) > 0
		} catch (error) {
			if (error?.code === 'NOT_FOUND' || /No such backup/.test(String(error?.message ?? error))) return false
			throw error
		}
	}
	async function runRestoreCopy(args) {
		return withCopyLock(args.file, () => runRestoreCopyNow(args))
	}
	async function runRestoreCopyNow({containerName, hostId, file, as, source, dest, auth, jobId, resourceJob}) {
		const host = dest
		const ctxAuth = auth
		const note = async (done, total, step = 'Sending') => {
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctxAuth, jobId, done, total, step).catch(() => {})
		}
		const settle = async (ok, error) => {
			if (!jobId || !transferJobs?.finish) return
			await transferJobs.finish(ctxAuth, jobId, ok, error ? String(error.message || error) : undefined).catch(() => {})
		}
		const rec = backupMoves.get(jobId) ?? {kind: 'container', containerName, hostId, file, as, source, dest: host, mode: 'copy', restore: true}
		rec.running = true
		if (jobId) backupMoves.set(jobId, rec)
		await saveBackupMoves().catch(() => {})
		try {
			try {
				refuseRestore({hostGone: await hostIsGone(host), destOffline: false})
			} catch (error) {
				throw new RpcError('PRECONDITION_FAILED', error.message)
			}
			let haveHost = await hostBackupPresent(host, file)
			if (haveHost && !(await containerHashOk(host, file))) {
				throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			}
			if (!haveHost) {
				try {
					refuseRestore({hostGone: false, destOffline: !(await destOnline(source))})
				} catch (error) {
					throw new RpcError('PRECONDITION_FAILED', error.message)
				}
				await dropContainerBackup(host, file)
				try {
					await relayContainerBackup(source, host, file, (done, total) => note(done, total, done === total ? 'Verifying' : 'Sending'))
				} catch (error) {
					await dropContainerBackup(host, file)
					const message = String(error?.message || error)
					if (/host|space|write/i.test(message)) throw error
					throw new RpcError('PRECONDITION_FAILED', `Couldn't write the restore copy to the host: ${message}`)
				}
			}
			try {
				await restoreFromHostCopyNow(host, file, as, rec.containerName)
			} catch (error) {
				rec.running = false
				await saveBackupMoves().catch(() => {})
				await settle(false, error)
				throw error
			}
			await dropContainerBackup(host, file)
			rec.running = false
			await saveBackupMoves().catch(() => {})
			await settle(true)
			return {name: as}
		} catch (error) {
			if (rec.running !== false) {
				rec.running = false
				await saveBackupMoves().catch(() => {})
				await settle(false, error)
			}
			throw error
		} finally {
			if (resourceJob) await resourceGate?.finish(resourceJob).catch(() => {})
		}
	}
	async function restoreBackup(input = {}, ctx) {
		if (resourceGate && !input.resourceResume) {
			const file = String(input.file ?? '')
			let size = 0
			try {
				size = await containerBackupSize('server', file)
			} catch {
				size = 0
			}
			if (!size && input.hostId && input.hostId !== 'server') {
				try {
					size = await containerBackupSize(input.hostId, file)
				} catch {
					size = 0
				}
			}
			const job = await resourceGate.hold({operation: 'container.restore', machineId: 'server', ...restoreClaims({backupBytes: size, hostCopy: false})}, () => restoreBackup({...input, resourceResume: true}, ctx))
			try {
				const started = await restoreBackup({...input, resourceResume: true, resourceJob: job}, ctx)
				return started
			} catch (error) {
				await resourceGate.finish(job).catch(() => {})
				throw error
			}
		}
		const file = String(input.file ?? '')
		const m = BACKUP_FILE.exec(file)
		if (!m) throw new RpcError('BAD_REQUEST', 'No such backup')
		const as = name(input.as ?? m[1])
		const containerName = m[1]
		let hostId = askedHost(input)
		if (!hostId) {
			try {
				hostId = await containerHost(containerName)
			} catch {
				hostId = 'server'
			}
		}
		const place = await backupPlaceOf(hostId, containerName)
		const dest = currentDest(place, hostId)
		try {
			refuseRestore({hostGone: await hostIsGone(hostId), destOffline: !(await destOnline(dest))})
		} catch (error) {
			throw new RpcError('PRECONDITION_FAILED', error.message)
		}
		if (!isServerDest(dest)) assertOwner(ctx)
		if (sameBackupSpot(dest, hostId)) {
			const restoreConflict = `There’s already a container named ${as}. Restore under a new name, or delete it first.`
			const release = await holdCopyLock(file)
			try {
				if (hostId !== 'server') {
					await remoteAgent(hostId)
					if (!(await containerHashOk(hostId, file))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
					await assertNameFree(as, hostId, restoreConflict)
					background(pending, taskKey(hostId, as), 'restoring', async () => {
						try {
							await remoteDo(hostId, 'lxc-restore-backup', {file, as}, 30 * 60_000)
						} finally {
							await release()
							if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
						}
					}, {from: m[1], hostId})
					return {name: as}
				}
				const dir = needBackups()
				if (isServerDest(dest)) await ensureLocalContainerCopy(file)
				await stat(join(dir, file)).catch(() => Promise.reject(new RpcError('NOT_FOUND', 'No such backup')))
				if (!(await containerHashOk('server', file))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
				await assertNameFree(as, hostId, restoreConflict)
				background(pending, taskKey('server', as), 'restoring', async () => {
					try {
						const share = await openHostBackup(file, as)
						if (share) await attachLocalNixosShare(as)
						await assertRestoredLan(as)
					} finally {
						await release()
						if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
					}
				}, {from: m[1]})
				return {name: as}
			} catch (error) {
				await release()
				throw error
			}
		}
		await loadBackupMoves().catch(() => {})
		const rows = finishedDestRows(await listStoredContainerBackups(dest, containerName).catch(() => []), hostId, containerName, dest)
		if (!rows.some((row) => row.file === file)) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
		const started = await noteBackupMove(ctx?.auth, file, 'copy').catch(() => null)
		const jobId = started?.id || null
		if (jobId) {
			backupMoves.set(jobId, {kind: 'container', containerName, hostId, file, as, source: dest, dest: hostId, mode: 'copy', restore: true, running: true})
			await saveBackupMoves().catch(() => {})
		}
		void runRestoreCopy({containerName, hostId, file, as, source: dest, dest: hostId, auth: ctx?.auth, jobId, resourceJob: input.resourceJob}).catch(() => {})
		return {name: as}
	}
	async function deleteBackup(input = {}, ctx) {
		const file = String(input.file ?? '')
		return withCopyLock(file, () => deleteBackupNow(input, ctx))
	}
	async function deleteBackupNow(input = {}, ctx) {
		const file = String(input.file ?? '')
		const m = BACKUP_FILE.exec(file)
		if (!m) throw new RpcError('BAD_REQUEST', 'No such backup')
		let hostId = askedHost(input)
		if (!hostId) {
			try {
				hostId = await containerHost(m[1])
			} catch {
				hostId = 'server'
			}
		}
		const dest = currentDest(await backupPlaceOf(hostId, m[1]), hostId)
		if (!(await destOnline(dest))) throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
		if (!isServerDest(dest)) {
			assertOwner(ctx)
			await remoteAgent(dest)
			await remoteDo(dest, 'lxc-delete-backup', {file}, 60_000)
			forgetHashNote(file, dest)
			return {ok: true}
		}
		const dir = needBackups()
		await rm(join(dir, file), {force: true})
		await rm(join(dir, `${file}.sha256`), {force: true})
		if (isServerDest(dest) && systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'container', id: file})
		forgetHashNote(file, dest)
		return {ok: true}
	}

	function byteSize(text) {
		const m = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|KiB|MiB|GiB)?$/i.exec(String(text ?? '').trim())
		if (!m) return null
		const n = Number(m[1])
		if (!Number.isFinite(n) || n <= 0) return null
		const unit = (m[2] || 'B').toLowerCase()
		const mul = {b: 1, kb: 1000, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3}
		return mul[unit] ? n * mul[unit] : null
	}
	function dropSample(name, hostId) {
		const key = containerPaceId(name, hostId)
		if (!key) return
		samples.delete(key)
		const host = !hostId || hostId === 'server' ? 'server' : hostId
		const running = runningByHost.get(host)
		if (running) runningByHost.set(host, running.filter((id) => id !== key))
	}
	function containerGap(hostId) {
		if (!pace) return 4_000
		const running = runningByHost.get(hostId) ?? []
		const level = running.length ? pace.fastest(running) : pace.systemLevel()
		return pace.containerMs(level)
	}
	function sampleContainer(c, cores, t, hostId) {
		const key = containerPaceId(c?.name, hostId)
		if (!key) return
		if (String(c?.status).toLowerCase() !== 'running') {
			samples.delete(key)
			return
		}
		const cpuNs = Number(c?.state?.cpu?.usage) || 0
		let rx = 0
		let tx = 0
		for (const [nic, net] of Object.entries(c?.state?.network ?? {})) {
			if (nic === 'lo') continue
			rx += Number(net?.counters?.bytes_received) || 0
			tx += Number(net?.counters?.bytes_sent) || 0
		}
		const list = samples.get(key) ?? []
		const prev = list.at(-1)
		const cpus = Number(c?.config?.['limits.cpu']) || cores
		const used = Number(c?.state?.memory?.usage)
		const limit = byteSize(c?.config?.['limits.memory'])
		const memPct = Number.isFinite(used) && limit ? Math.round((1000 * used) / limit) / 10 : null
		const point = {t, cpuNs, rx, tx, cpu: 0, rxKBs: 0, txKBs: 0, memPct}
		if (prev && t > prev.t) {
			const secs = (t - prev.t) / 1000
			point.cpu = Math.max(0, Math.min(100, Math.round(((cpuNs - prev.cpuNs) / (secs * 1e9 * cpus)) * 1000) / 10))
			point.rxKBs = Math.max(0, Math.round((rx - prev.rx) / 1024 / secs))
			point.txKBs = Math.max(0, Math.round((tx - prev.tx) / 1024 / secs))
		}
		list.push(point)
		samples.set(key, list.slice(-60))
	}
	async function sampleHost(hostId, t) {
		const last = hostSampleAt.get(hostId) ?? -Infinity
		if (t - last < containerGap(hostId)) return
		const running = []
		const cores = os.cpus().length
		let failed = false
		const take = (c, id) => {
			sampleContainer(c, cores, t, id)
			if (String(c?.status).toLowerCase() === 'running') {
				const key = containerPaceId(c?.name, id)
				if (key) running.push(key)
			}
		}
		if (hostId === 'server') {
			try {
				for (const c of await raw()) take(c, 'server')
			} catch {
				failed = true
			}
		} else {
			try {
				const remoteRaw = await remoteContainerCall(connector, hostId, 'lxc-list', {}, 15_000)
				for (const c of parseRemoteContainerList(remoteRaw)) take(c, hostId)
			} catch {
				failed = true
			}
		}
		if (failed) return
		hostSampleAt.set(hostId, t)
		runningByHost.set(hostId, running)
	}
	async function stats(input) {
		const t = now()
		const focus = typeof input?.id === 'string' ? input.id : ''
		const only = focus && paceIdShape(focus) === 'container' ? paceContainerHost(focus) : ''
		if (!only || only === 'server') await sampleHost('server', t)
		if (connector?.call && only && only !== 'server') {
			const last = hostSampleAt.get(only) ?? -Infinity
			if (t - last >= containerGap(only)) {
				const agent = (await listedAgents()).find((row) => row.id === only)
				if (agent?.online && agent.allowed?.containers && agent.on?.containers) await sampleHost(only, t)
			}
		} else if (connector?.call && !only) {
			for (const agent of await listedAgents()) {
				if (!agent?.online || !agent.allowed?.containers || !agent.on?.containers) continue
				await sampleHost(agent.id, t)
			}
		}
		return Object.fromEntries(
			[...samples].map(([n, list]) => {
				const kept = list.slice(1)
				const row = {t: kept.map((p) => p.t), cpu: kept.map((p) => p.cpu), rxKBs: kept.map((p) => p.rxKBs), txKBs: kept.map((p) => p.txKBs)}
				const mem = kept.map((p) => p.memPct)
				if (mem.some((v) => typeof v === 'number')) row.memPct = mem
				return [n, row]
			}),
		)
	}

	const insidePath = (v) => {
		const p = String(v ?? '')
		if (!p.startsWith('/') || p.includes('\0') || p.split('/').includes('..')) throw new RpcError('BAD_REQUEST', 'Use a full path inside the container, like /root')
		return p.replace(/\/+$/, '') || '/'
	}
	async function requireRunning(n, hostId) {
		const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === hostId)
		if (!row) throw new RpcError('NOT_FOUND', 'No such container')
		if (row.status !== 'running') throw new RpcError('PRECONDITION_FAILED', 'Start the container first.')
		return row
	}
	async function listDir(input = {}) {
		const n = name(input.name)
		const path = insidePath(input.path ?? '/')
		const hostId = await containerHost(n, input.hostId)
		await requireRunning(n, hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const parsed = remoteJson(await remoteDo(hostId, 'lxc-list-dir', {name: n, path}, 30_000)) ?? {}
			return {path: parsed.path ?? path, entries: Array.isArray(parsed.entries) ? parsed.entries : []}
		}
		const entries = await listIncusDirectory(localFileRequest, n, path, `user-${os.userInfo().uid}`)
		return {path, entries}
	}
	async function statFile(place) {
		const parsed = typeof place === 'string' ? parseContainerPath(place) : place
		if (!parsed) throw new RpcError('BAD_REQUEST', 'Choose a file')
		if (parsed.path === '/') return {dir: true, name: parsed.name, size: 0, type: 'folder'}
		const hostId = parsed.hostId === 'server' ? 'server' : await containerHost(parsed.name, parsed.hostId)
		await requireRunning(parsed.name, hostId)
		if (hostId !== 'server') {
			const listed = await listDir({name: parsed.name, hostId, path: parsed.path === '/' ? '/' : parsed.path.replace(/\/[^/]+$/, '') || '/'})
			const leaf = parsed.path.split('/').filter(Boolean).pop()
			const found = listed.entries.find((entry) => entry.name === leaf)
			if (!found) throw new RpcError('NOT_FOUND', `${parsed.path} isn’t in ${parsed.name}`)
			const dir = found.type === 'folder' || found.dir === true
			return {dir, name: found.name, size: found.size ?? 0, type: found.type || (dir ? 'folder' : 'file')}
		}
		return statIncusPath(localFileRequest, parsed.name, parsed.path, `user-${os.userInfo().uid}`)
	}
	const SKIP_GUEST = new Set(['socket', 'fifo', 'device', 'char', 'block'])
	const STAGE_CHUNK = 256 * 1024
	function refuseSpecial(info) {
		if (SKIP_GUEST.has(info?.type)) throw new RpcError('BAD_REQUEST', 'That file can’t be copied')
	}
	async function pullGuestTree(n, guestPath, dest, recursive) {
		const info = await statIncusPath(localFileRequest, n, guestPath, `user-${os.userInfo().uid}`)
		refuseSpecial(info)
		if (!info.dir || !recursive) {
			await mkdir(dirname(dest), {recursive: true})
			await incus(['file', 'pull', `${n}${guestPath}`, dest], {timeout: 30 * 60_000})
			return dest
		}
		await mkdir(dest, {recursive: true})
		const walk = async (guest, disk) => {
			const entries = await listIncusDirectory(localFileRequest, n, guest, `user-${os.userInfo().uid}`)
			for (const entry of entries) {
				if (SKIP_GUEST.has(entry.type)) continue
				const childGuest = guest === '/' ? `/${entry.name}` : `${guest}/${entry.name}`
				const childDisk = join(disk, entry.name)
				if (entry.dir) {
					await mkdir(childDisk, {recursive: true})
					await walk(childGuest, childDisk)
				} else {
					await incus(['file', 'pull', `${n}${childGuest}`, childDisk], {timeout: 30 * 60_000})
				}
			}
		}
		await walk(guestPath, dest)
		return dest
	}
	async function unzipTree(zipPath, dest) {
		const zip = await JSZip.loadAsync(await readFs(zipPath))
		const root = resolve(dest)
		await mkdir(root, {recursive: true})
		for (const entry of Object.values(zip.files)) {
			const rel = String(entry.name || '').replace(/\\/g, '/')
			if (!rel || rel.split('/').includes('..')) continue
			const target = resolve(root, rel)
			if (target !== root && !target.startsWith(root + sep)) continue
			if (entry.dir) {
				await mkdir(target, {recursive: true})
				continue
			}
			await mkdir(dirname(target), {recursive: true})
			await writeFs(target, await entry.async('nodebuffer'))
		}
	}
	async function fetchRemotePayload(host, n, guestPath, destFile) {
		await remoteAgent(host)
		let token = ''
		try {
			const staged = remoteJson(await remoteDo(host, 'lxc-file-stage', {name: n, path: guestPath}, 30 * 60_000)) ?? {}
			token = String(staged.token ?? '')
			if (!/^[0-9a-f]{16}$/.test(token)) throw new RpcError('BAD_GATEWAY', 'The file didn’t arrive')
			const size = Number(staged.size)
			if (!Number.isFinite(size) || size < 0) throw new RpcError('BAD_GATEWAY', 'The file didn’t arrive')
			await mkdir(dirname(destFile), {recursive: true})
			const fh = await open(destFile, 'w')
			try {
				let offset = 0
				while (offset < size) {
					const length = Math.min(STAGE_CHUNK, size - offset)
					const chunk = remoteJson(await remoteDo(host, 'lxc-file-chunk', {token, offset, length}, 60_000)) ?? {}
					const raw = Buffer.from(String(chunk.data ?? ''), 'base64')
					if (!raw.length) throw new RpcError('BAD_GATEWAY', 'The file arrived short')
					await fh.write(raw, 0, raw.length, offset)
					offset += raw.length
				}
			} finally {
				await fh.close()
			}
			return {dir: staged.dir === true, name: staged.name || guestPath.split('/').filter(Boolean).pop() || n, size}
		} finally {
			if (token) await remoteDo(host, 'lxc-file-drop', {token}, 30_000).catch(() => {})
		}
	}
	async function pullToDisk(place, dest, recursive = false) {
		const parsed = typeof place === 'string' ? parseContainerPath(place) : place
		if (!parsed) throw new RpcError('BAD_REQUEST', 'Choose a file')
		const hostId = parsed.hostId === 'server' ? 'server' : await containerHost(parsed.name, parsed.hostId)
		await requireRunning(parsed.name, hostId)
		if (hostId !== 'server') {
			const tmp = await mkdtemp(join(os.tmpdir(), 'incus-stage-'))
			const payload = join(tmp, 'payload')
			try {
				const staged = await fetchRemotePayload(hostId, parsed.name, parsed.path, payload)
				if (staged.dir) {
					if (!recursive) throw new RpcError('BAD_REQUEST', 'Choose a file')
					await unzipTree(payload, dest)
				} else {
					await mkdir(dirname(dest), {recursive: true})
					await copyFile(payload, dest)
				}
			} finally {
				await rm(tmp, {recursive: true, force: true})
			}
			return dest
		}
		return pullGuestTree(parsed.name, parsed.path, dest, recursive)
	}
	async function zipDirectory(root, folderName) {
		const zip = new JSZip()
		const add = async (dir, prefix) => {
			const names = await readdir(dir).catch(() => [])
			if (!names.length && prefix) zip.folder(prefix)
			for (const child of names) {
				const full = join(dir, child)
				const st = await stat(full).catch(() => null)
				if (!st) continue
				const inside = prefix ? `${prefix}/${child}` : child
				if (st.isDirectory()) await add(full, inside)
				else if (st.isFile()) zip.file(inside, createReadStream(full))
			}
		}
		await add(root, folderName)
		return zip.generateNodeStream({type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE'})
	}
	async function openDownload(n, path, hostId) {
		const wanted = name(n)
		const p = insidePath(path)
		const host = await containerHost(wanted, hostId)
		await requireRunning(wanted, host)
		if (host !== 'server') {
			const info = await statFile({hostId: host, name: wanted, path: p})
			refuseSpecial(info)
			const tmp = await mkdtemp(join(os.tmpdir(), 'incus-dl-'))
			const cleanup = () => rm(tmp, {recursive: true, force: true})
			try {
				const payload = join(tmp, 'payload')
				const staged = await fetchRemotePayload(host, wanted, p, payload)
				const folder = info.dir || staged.dir
				return {name: folder ? `${info.name}.zip` : info.name, stream: createReadStream(payload), type: folder ? 'application/zip' : 'application/octet-stream', cleanup}
			} catch (error) {
				await cleanup()
				throw error
			}
		}
		const info = await statIncusPath(localFileRequest, wanted, p, `user-${os.userInfo().uid}`)
		refuseSpecial(info)
		const tmp = await mkdtemp(join(os.tmpdir(), 'incus-dl-'))
		const cleanup = () => rm(tmp, {recursive: true, force: true})
		try {
			if (info.dir) {
				const tree = join(tmp, 'tree')
				await pullGuestTree(wanted, p, tree, true)
				return {name: `${info.name}.zip`, stream: await zipDirectory(tree, info.name), type: 'application/zip', cleanup}
			}
			const dest = join(tmp, 'file')
			await pullGuestTree(wanted, p, dest, false)
			return {name: info.name, stream: createReadStream(dest), type: 'application/octet-stream', cleanup}
		} catch (error) {
			await cleanup()
			throw error
		}
	}
	const GUEST_TOOLS = {
		mv: ['/bin/mv', '--'],
		cp: ['/bin/cp', '-a', '--'],
		mkdir: ['/bin/mkdir', '-p', '--'],
		rm: ['/bin/rm', '-r', '--'],
	}
	function placeOf(place) {
		const parsed = typeof place === 'string' ? parseContainerPath(place) : place
		if (!parsed?.name || !parsed.path) throw new RpcError('BAD_REQUEST', 'Choose a file')
		return parsed
	}
	async function guestTool(n, hostId, tool, paths) {
		const guestPaths = paths.map((value) => insidePath(value))
		if (tool === 'rm' && guestPaths.some((value) => value === '/')) throw new RpcError('BAD_REQUEST', 'Choose a file')
		if (!GUEST_TOOLS[tool]) throw new RpcError('BAD_REQUEST', 'Choose a file')
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await remoteDo(hostId, 'lxc-file-tool', {name: n, tool, paths: guestPaths}, 120_000)
			return
		}
		await incus(['exec', n, '--', ...GUEST_TOOLS[tool], ...guestPaths], {timeout: 120_000})
	}
	function leafName(guestPath) {
		return guestPath.split('/').filter(Boolean).pop() || 'file'
	}
	function joinedGuest(folder, leaf) {
		const dir = insidePath(folder)
		return dir === '/' ? `/${leaf}` : `${dir}/${leaf}`
	}
	async function renamePath(input = {}) {
		const n = name(input.name)
		const from = insidePath(input.path)
		if (from === '/') throw new RpcError('BAD_REQUEST', 'Choose a file')
		const next = String(input.newName ?? '')
		if (!next || /[/\\\0]/.test(next) || next === '.' || next === '..') throw new RpcError('BAD_REQUEST', 'Use a file name')
		const parent = from.replace(/\/[^/]+$/, '') || '/'
		const dest = parent === '/' ? `/${next}` : `${parent}/${next}`
		const hostId = await containerHost(n, input.hostId)
		await requireRunning(n, hostId)
		await guestTool(n, hostId, 'mv', [from, dest])
		return {path: dest}
	}
	async function makeDir(input = {}) {
		const n = name(input.name)
		const path = insidePath(input.path)
		const hostId = await containerHost(n, input.hostId)
		await requireRunning(n, hostId)
		await guestTool(n, hostId, 'mkdir', [path])
		return {path}
	}
	async function trashPath(input = {}) {
		const n = name(input.name)
		const from = insidePath(input.path)
		if (from === '/' || from === '/.Trash' || from.startsWith('/.Trash/')) throw new RpcError('BAD_REQUEST', 'Choose a file')
		const hostId = await containerHost(n, input.hostId)
		await requireRunning(n, hostId)
		await guestTool(n, hostId, 'mkdir', ['/.Trash'])
		const dest = `/.Trash/${leafName(from)}`
		await guestTool(n, hostId, 'mv', [from, dest])
		return {path: dest}
	}
	async function removeGuest(place) {
		const parsed = placeOf(place)
		if (parsed.path === '/' || parsed.path === '/.Trash') throw new RpcError('BAD_REQUEST', 'Choose a file')
		const hostId = parsed.hostId === 'server' ? 'server' : await containerHost(parsed.name, parsed.hostId)
		await requireRunning(parsed.name, hostId)
		await guestTool(parsed.name, hostId, 'rm', [parsed.path])
		return true
	}
	async function copyInside(place, folder, {cut = false} = {}) {
		const parsed = placeOf(place)
		if (parsed.path === '/') throw new RpcError('BAD_REQUEST', 'Choose a file')
		const hostId = parsed.hostId === 'server' ? 'server' : await containerHost(parsed.name, parsed.hostId)
		await requireRunning(parsed.name, hostId)
		const target = joinedGuest(folder, leafName(parsed.path))
		if (target === parsed.path) throw new RpcError('BAD_REQUEST', 'That file is already there')
		await guestTool(parsed.name, hostId, cut ? 'mv' : 'cp', [parsed.path, target])
		return {path: target}
	}
	async function carry(place, dest, {cut = false} = {}) {
		const from = placeOf(place)
		const hostId = dest?.hostId && dest.hostId !== 'server' ? await containerHost(dest.name, dest.hostId) : 'server'
		const n = name(dest?.name)
		const folder = insidePath(dest?.folder)
		const same = (from.hostId || 'server') === hostId && from.name === n
		if (same) return copyInside(from, folder, {cut})
		const info = await statFile(from)
		const tmp = await mkdtemp(join(os.tmpdir(), 'incus-carry-'))
		const disk = join(tmp, 'item')
		try {
			await pullToDisk(from, disk, info.dir)
			const target = joinedGuest(folder, info.name)
			await pushFromDisk(n, target, disk, hostId, info.dir)
			if (cut) await removeGuest(from)
			return {path: target}
		} finally {
			await rm(tmp, {recursive: true, force: true})
		}
	}
	async function pushServerFile(serverPath, dest) {
		if (!files?.inspect || !files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
		const info = await files.inspect(serverPath)
		const {real} = await files.resolve(serverPath)
		const hostId = dest?.hostId && dest.hostId !== 'server' ? dest.hostId : undefined
		const target = joinedGuest(dest?.folder, info.name)
		await pushFromDisk(name(dest?.name), target, real, hostId, !!info.dir)
		return {path: target}
	}
	async function copyOutTo(place, serverDir) {
		if (!files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
		const parsed = placeOf(place)
		const info = await statFile(parsed)
		const folder = String(serverDir || '').replace(/\/+$/, '')
		const {real} = await files.resolve(folder, {mustExist: true})
		const taken = new Set(await readdir(real).catch(() => []))
		const picked = nextCopyName(info.name, taken, info.dir)
		const dest = `${folder}/${picked}`
		const {real: destReal} = await files.resolve(dest, {mustExist: false})
		await pullToDisk(parsed, destReal, info.dir)
		return {path: dest}
	}
	async function pushFromDisk(n, path, diskPath, hostId, recursive = false) {
		const wanted = name(n)
		const p = insidePath(path)
		const host = await containerHost(wanted, hostId)
		await requireRunning(wanted, host)
		if (host !== 'server') {
			const data = await readFs(diskPath)
			if (data.length > FILE_LIMIT) throw new RpcError('BAD_REQUEST', 'Files larger than 100 MB can’t be uploaded this way')
			return writeFile(wanted, p, data, host)
		}
		const args = ['file', 'push']
		if (recursive) args.push('-r')
		args.push(diskPath, `${wanted}${p}`, '--uid', '0', '--gid', '0')
		if (!recursive) args.push('--mode', '0644')
		await incus(args, {timeout: 30 * 60_000})
		return {path: p}
	}
	async function acceptUpload(n, path, stream, hostId) {
		const tmp = await mkdtemp(join(os.tmpdir(), 'incus-up-'))
		const disk = join(tmp, 'file')
		try {
			await pipeline(stream, createWriteStream(disk))
			return await pushFromDisk(n, path, disk, hostId, false)
		} finally {
			await rm(tmp, {recursive: true, force: true})
		}
	}
	async function writeFile(n, path, data, hostId) {
		const wanted = name(n)
		const p = insidePath(path)
		if (data.length > FILE_LIMIT) throw new RpcError('BAD_REQUEST', 'Files larger than 100 MB can’t be uploaded this way')
		const host = await containerHost(wanted, hostId)
		if (host !== 'server') {
			await remoteAgent(host)
			await remoteDo(host, 'lxc-push-file', {name: wanted, path: p, data: Buffer.from(data).toString('base64')}, 30 * 60_000)
			return {path: p}
		}
		await incus(['file', 'push', '-', `${wanted}${p}`, '--uid', '0', '--gid', '0', '--mode', '0644'], {timeout: 120_000, input: data})
		return {path: p}
	}

	const TEMPLATE_FILE = /\.(tar\.(gz|xz|zst|bz2)|tgz|txz|tzst)$/i
	const downloads = new Map()
	const imports = new Map()
	async function templateFiles() {
		const found = []
		if (files?.resolve) {
			const {real: home} = await files.resolve('/Home', {mustExist: true})
			const walk = async (dir, depth) => {
				if (depth > 4 || found.length >= 100) return
				for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
					if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'Pools') continue
					const full = join(dir, e.name)
					if (e.isDirectory()) await walk(full, depth + 1)
					else if (e.isFile() && TEMPLATE_FILE.test(e.name)) {
						const st = await stat(full).catch(() => null)
						if (st && st.size > 2 * 1024 * 1024) found.push({path: `/Home${full.slice(home.length)}`, name: e.name, size: st.size})
					}
				}
			}
			await walk(home, 0)
		}
		for (const [k, v] of imports) if (v.error && now() - Date.parse(v.startedAt) > 10 * 60_000) imports.delete(k)
		return {
			files: found.sort((a, b) => a.name.localeCompare(b.name)),
			downloads: listDownloads(downloads, now),
			imports: [...imports].map(([template, v]) => ({template, file: v.file, error: v.error ?? null})),
		}
	}
	const tarEntries = (file) =>
		new Promise((resolve) => {
			const child = spawn('tar', ['-tf', file], {stdio: ['ignore', 'pipe', 'ignore']})
			let buf = ''
			const lines = []
			const done = () => (child.kill('SIGKILL'), resolve(lines))
			child.stdout.on('data', (d) => {
				buf += d
				const parts = buf.split('\n')
				buf = parts.pop()
				lines.push(...parts)
				if (lines.length >= 50) done()
			})
			child.on('close', () => resolve(lines))
			child.on('error', () => resolve(lines))
			setTimeout(done, 60_000).unref?.()
		})
	async function importTemplate(input = {}) {
		if (!files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
		const path = String(input.path ?? '')
		if (!path.startsWith('/Home/') || path.split('/').includes('..') || !TEMPLATE_FILE.test(path)) throw new RpcError('BAD_REQUEST', 'Pick a .tar.gz, .tar.xz or .tar.zst template file in your Home folder')
		const {real} = await files.resolve(path, {mustExist: true})
		const t = name(input.template ?? basename(path).toLowerCase().replace(TEMPLATE_FILE, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63))
		if ((await templates()).some((x) => x.name === t) || (imports.has(t) && !imports.get(t).error)) throw new RpcError('CONFLICT', `There’s already a template named ${t}`)
		imports.set(t, {file: basename(path), startedAt: new Date(now()).toISOString()})
		;(async () => {
			const entries = await tarEntries(real)
			if (!entries.length) throw new Error('That file isn’t a tar archive this server can read')
			if (entries.some((e) => e.replace(/^\.\//, '') === 'metadata.yaml')) {
				await incus(['image', 'import', real, '--alias', `modc/${t}`], {timeout: 60 * 60_000})
				return
			}
			const lower = basename(path).toLowerCase()
			const osName = ['debian', 'ubuntu', 'alpine', 'archlinux', 'fedora', 'rockylinux', 'almalinux', 'centos', 'opensuse', 'devuan', 'gentoo'].find((d) => lower.includes(d === 'archlinux' ? 'arch' : d)) ?? 'linux'
			const release = /[-_](\d+(?:\.\d+)?)/.exec(lower)?.[1] ?? ''
			const work = await mkdtemp(join(os.tmpdir(), 'modc-template-'))
			try {
				const yaml = [
					`architecture: ${ARCH}`,
					`creation_date: ${Math.floor(now() / 1000)}`,
					'properties:',
					`  description: ${JSON.stringify(`${t} (from ${basename(path)})`)}`,
					`  os: ${JSON.stringify(osName)}`,
					`  release: ${JSON.stringify(release)}`,
					`  user.modc.from: ${JSON.stringify(basename(path))}`,
					'templates:',
					'  /etc/hostname:',
					'    when: [create, copy]',
					'    template: hostname.tpl',
					'',
				].join('\n')
				await writeFs(join(work, 'metadata.yaml'), yaml)
				await mkdir(join(work, 'templates'))
				await writeFs(join(work, 'templates', 'hostname.tpl'), '{{ instance.name }}\n')
				await new Promise((res, rej) => {
					const c = spawn('tar', ['-czf', join(work, 'meta.tar.gz'), '-C', work, 'metadata.yaml', 'templates'], {stdio: 'ignore'})
					c.on('close', (code) => (code === 0 ? res() : rej(new Error('Couldn’t prepare the template'))))
					c.on('error', rej)
				})
				await incus(['image', 'import', join(work, 'meta.tar.gz'), real, '--alias', `modc/${t}`], {timeout: 60 * 60_000})
			} finally {
				await rm(work, {recursive: true, force: true}).catch(() => {})
			}
		})().then(
			() => imports.delete(t),
			(e) => imports.set(t, {file: basename(path), startedAt: new Date(now()).toISOString(), error: e?.message ?? String(e)}),
		)
		return {template: t}
	}
	async function downloadTemplate(input = {}) {
		if (!files?.resolve) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
		const url = await checkLink(input.url)
		const fileName = fileNameFor(url, TEMPLATE_FILE)
		if (!fileName) throw new RpcError('BAD_REQUEST', 'The link has to end in a template file: .tar.gz, .tar.xz or .tar.zst')
		const {real: dir} = await files.resolve('/Home/Downloads', {mustExist: false})
		await mkdir(dir, {recursive: true})
		return startDownload({url, dir, name: fileName, jobs: downloads, now})
	}

	async function shellFor(n, mode = 'shell') {
		const wanted = name(n)
		const rows = (await list()).filter((x) => x.name === wanted)
		const c = rows.find((x) => !x.hostId || x.hostId === 'server')
		if (!c) {
			if (rows.some((x) => x.hostId && x.hostId !== 'server')) throw new RpcError('PRECONDITION_FAILED', `${wanted} is on another computer. Open its console from that computer.`)
			throw new RpcError('NOT_FOUND', 'No such container')
		}
		if (c.status !== 'running') throw new RpcError('PRECONDITION_FAILED', `${c.name} isn’t running`)
		if (mode === 'console') return {command: ['incus', 'console', c.name]}
		return {command: ['incus', 'exec', c.name, '--env', 'TERM=xterm-256color', '--', 'su', '-l']}
	}

	async function setRootPassword(input = {}) {
		const n = name(input.name)
		const {password} = secrets({rootPassword: input.password})
		if (!password) throw new RpcError('BAD_REQUEST', 'Type a password of 8 to 128 characters')
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			await remoteDo(hostId, 'lxc-first-setup', {name: n, password}, 120_000)
			return {ok: true}
		}
		await firstSetup(n, {password, key: null}).catch((e) => Promise.reject(new RpcError('INTERNAL_SERVER_ERROR', e.message)))
		return {ok: true}
	}

	async function installConnector(input = {}, ctx) {
		if (!connector?.pair || !connector?.list) throw new RpcError('PRECONDITION_FAILED', 'Joined computers aren’t ready yet.')
		const n = name(input.name)
		const hostId = await containerHost(n, input.hostId)
		const c = (await list()).find((x) => x.name === n && (x.hostId || 'server') === hostId)
		if (!c) throw new RpcError('NOT_FOUND', 'No such container')
		if (c.status !== 'running') throw new RpcError('PRECONDITION_FAILED', 'Start the container first.')
		const os = connectorKind(c.os)
		if (os === 'unsupported') return {status: 'unsupported', os: 'other', message: 'This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.'}
		notBusy(n, hostId)
		let execRun = run
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			if (typeof connector.prepareAgent === 'function') await connector.prepareAgent(hostId)
			execRun = async (args, opts = {}) => {
				if (args[0] !== 'exec' || args[2] !== '--' || args[1] !== n || typeof args[3] !== 'string') {
					const error = new Error('Unknown action')
					error.code = 1
					throw error
				}
				await remoteContainerCall(connector, hostId, 'lxc-guest-exec', {
					name: n,
					path: args[3],
					args: args.slice(4),
					...(opts.input !== undefined ? {input: opts.input} : {}),
				}, Math.max(Number(opts.timeout) || 0, 10 * 60_000))
				return ''
			}
		}
		const noted = (work) => Promise.resolve().then(work).then(
			(value) => {
				void accountNotice(ctx?.auth, {text: `${n} joined`, href: '#/machines', level: 'note', expireAt: now() + TOAST_LIFE_MS})
				return value
			},
			(error) => {
				void accountNotice(ctx?.auth, {text: `Couldn’t install the connector on ${n}.`, href: '#/machines', level: 'problem', expireAt: null})
				throw error
			},
		)
		background(jobs, taskKey(hostId, n), 'installing connector', () => noted(() =>
			installLxcConnector({
				name: n,
				hostId,
				osId: c.os,
				run: execRun,
				pair: (body) => connector.pair(body),
				listAgents: () => connector.list(),
				caCertificate: () => connector.caCertificate(),
				excludeAddresses: (c.addresses ?? []).map((a) => a.address),
				enrollTimeoutMs: connectorEnrollTimeoutMs,
			}),
		))
		return {status: 'started'}
	}

	async function nixosConfig(input = {}) {
		const n = name(input.name)
		await requireNixosContainer(n, input.hostId)
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const out = await remoteContainerCall(connector, hostId, 'lxc-read-config', {name: n}, 30_000)
			return JSON.parse(String(out))
		}
		return readConfiguration(nixosShare(), n)
	}
	async function setNixosConfig(input = {}) {
		const n = name(input.name)
		await requireNixosContainer(n, input.hostId)
		const checked = validateNixosConfig(input.config ?? '')
		if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
		const hostId = await containerHost(n, input.hostId)
		if (hostId !== 'server') {
			await remoteAgent(hostId)
			const cache = await readNixCache(nixosShare())
			await remoteContainerCall(
				connector,
				hostId,
				'lxc-write-config',
				{name: n, configuration: checked.config, cacheConf: nixCacheConfText(cache)},
				60_000,
			)
			return nixosConfig({name: n, hostId})
		}
		const root = nixosShare()
		try {
			await writeConfiguration(root, n, checked.config)
		} catch (error) {
			throw new RpcError('BAD_REQUEST', String(error?.message ?? error))
		}
		const cache = await readNixCache(root)
		await writeCacheFragment(root, n, cache)
		return readConfiguration(root, n)
	}
	function containerBytes(row) {
		const match = /^([0-9.]+)\s*(GiB|MiB|GB|MB)/i.exec(String(row?.disk ?? ''))
		if (!match) return 0
		const n = Number(match[1])
		return /g/i.test(match[2]) ? Math.round(n * 1024 ** 3) : Math.round(n * 1024 ** 2)
	}
	async function destinationContainer(hostId) {
		if (hostId === 'server') {
			let runtimeOk = false
			try {
				runtimeOk = (await status()).available === true
			} catch {
				runtimeOk = false
			}
			let freeBytes = null
			if (dataDir) {
				try {
					const fs = await statfs(dataDir)
					freeBytes = fs.bavail * fs.bsize
				} catch {
				}
			}
			return {destOnline: true, grantOk: true, runtimeOk, freeBytes}
		}
		const agent = (await listedAgents()).find((a) => a.id === hostId)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		const grantOk = agentMayContainers(agent)
		let runtimeOk = false
		if (agent.online && grantOk && connector?.call) {
			try {
				const raw = await remoteContainerCall(connector, hostId, 'lxc-status', {}, 30_000)
				const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
				runtimeOk = parsed?.available === true
			} catch {
				runtimeOk = false
			}
		}
		return {destOnline: !!agent.online, grantOk, runtimeOk, freeBytes: null}
	}
	async function liveProbeContainer(hostId) {
		if (hostId === 'server') return incusLiveCapability()
		try {
			const body = remoteJson(await remoteDo(hostId, 'lxc-migrate-probe', {}, 30_000))
			if (body?.ok === true) return {ok: true, needsRamMb: body.needsRamMb}
			return {ok: false, reason: typeof body?.reason === 'string' ? body.reason : incusLiveCapability().reason}
		} catch {
			return incusLiveCapability()
		}
	}
	const connectorPush = new Map()
	async function refreshMoveConnector(hostId) {
		if (!hostId || hostId === 'server' || typeof connector?.prepareAgent !== 'function') return
		const prev = connectorPush.get(hostId)
		if (prev?.failedAt && now() - prev.failedAt < 60_000) return
		if (prev?.promise) {
			await prev.promise
			return
		}
		let promise
		promise = (async () => {
			try {
				await connector.prepareAgent(hostId)
				if (connectorPush.get(hostId)?.promise === promise) connectorPush.delete(hostId)
			} catch {
				connectorPush.set(hostId, {failedAt: now()})
			}
		})()
		connectorPush.set(hostId, {promise})
		await promise
	}
	function hostDisks(record) {
		if (!record || typeof record !== 'object') return []
		const devices = record.devices && typeof record.devices === 'object' && !Array.isArray(record.devices) ? record.devices : {}
		const expanded = record.expanded_devices && typeof record.expanded_devices === 'object' && !Array.isArray(record.expanded_devices) ? record.expanded_devices : {}
		const out = []
		for (const name of new Set([...Object.keys(devices), ...Object.keys(expanded)])) {
			const dev = devices[name] && typeof devices[name] === 'object' ? devices[name] : {}
			const extra = expanded[name] && typeof expanded[name] === 'object' ? expanded[name] : {}
			const source = typeof dev.source === 'string' && dev.source ? dev.source : extra.source
			const path = typeof dev.path === 'string' && dev.path ? dev.path : extra.path
			out.push({name, type: dev.type ?? extra.type, source, path})
		}
		return out
	}
	function movedFolderMounts(lent, disks) {
		const bySource = new Map()
		for (const disk of disks) {
			if (disk?.type !== 'disk' || disk.name === 'root' || disk.name === 'modc-nixos-config' || disk.path === '/modc/nixos-config') continue
			const source = String(disk.source ?? '').replace(/\/+$/, '')
			if (source.startsWith('/') && !bySource.has(source)) bySource.set(source, disk)
		}
		return lent.map((item) => {
			if (item?.kind !== 'folder') return item
			const disk = bySource.get(String(item.path ?? '').replace(/\/+$/, ''))
			const device = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(disk?.name ?? '')) ? String(disk.name) : ''
			const guestPath = typeof disk?.path === 'string' ? disk.path : ''
			if (!device || !guestPath.startsWith('/') || /[\0\n,]/.test(guestPath)) return item
			return {...item, device, guestPath}
		})
	}
	async function containerRecord(n, hostId) {
		if (hostId === 'server') return (await raw()).find((c) => c.name === n) ?? null
		try {
			const remoteRaw = await remoteContainerCall(connector, hostId, 'lxc-list', {}, 30_000)
			return parseRemoteContainerList(remoteRaw).find((c) => c?.name === n) ?? null
		} catch {
			return null
		}
	}
	async function destCpu(dest, agents) {
		if (dest === 'server') {
			let flags = null
			try {
				const parsed = parseCpuFlags(await readFs('/proc/cpuinfo', 'utf8'))
				flags = parsed.length ? parsed : null
			} catch {
				flags = null
			}
			return {flags, arch: process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch}
		}
		const info = (agents ?? await listedAgents()).find((agent) => agent.id === dest)?.info
		const flags = info?.cpuFlags
		return {flags: Array.isArray(flags) && flags.length ? flags : null, arch: info?.arch ?? ''}
	}
	function guestCpuFacts(row, record) {
		const cfg = record?.config && typeof record.config === 'object' ? record.config : {}
		return {
			os: row?.os || record?.os || cfg['image.os'] || '',
			release: row?.release || record?.release || cfg['image.release'] || '',
			arch: row?.architecture || record?.architecture || '',
		}
	}
	async function movePreview(input = {}) {
		const n = name(input.name)
		const source = await containerHost(n, input.hostId)
		const dest = normalizeHostId(input.toHostId)
		if (dest === source) throw new RpcError('BAD_REQUEST', `${n} is already on that computer`)
		const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === source)
		const destInfo = await destinationContainer(dest)
		const known = await listedAgents()
		const stale = [source, dest].filter((id) => id && id !== 'server' && known.some((agent) => agent.id === id && agent.updateAvailable))
		if (stale.length) await Promise.all(stale.map((id) => refreshMoveConnector(id)))
		const ends = connectorEndsCurrent(await listedAgents(), [source, dest])
		let liveCapable = null
		if (destInfo.destOnline && destInfo.grantOk && destInfo.runtimeOk && ends.ok) {
			liveCapable = combineLiveCapabilities(await Promise.all([liveProbeContainer(source), liveProbeContainer(dest)]))
		}
		const record = await containerRecord(n, source)
		const disks = hostDisks(record).filter((disk) => disk.name !== 'modc-nixos-config' && disk.path !== '/modc/nixos-config')
		const storage = previewStorage({kind: 'container', devices: disks})
		if (storage.lent.length) storage.lent = movedFolderMounts(storage.lent, disks)
		const choice = input?.choice
		let checked = null
		if ((choice === 'start' || choice === 'copy' || choice === 'relocate') && storage.lent.length) {
			const deny = (path) => refusedMount(path, os.homedir())
			checked = await reportCheckedStorage({
				choice,
				items: storage.lent,
				destinations: input?.destinations,
				ask: (role, query) => askRecordedStorage(role === 'source' ? source : dest, query, {
					local: (body) => localStorageBody(body, deny),
					call: (...args) => connector?.call?.(...args),
				}),
			})
		}
		const preview = buildMovePreview({
			destOnline: destInfo.destOnline,
			grantOk: destInfo.grantOk,
			runtimeOk: destInfo.runtimeOk,
			connectorCurrent: ends.ok,
			connectorReason: ends.reason,
			requiredBytes: containerBytes(row),
			freeBytes: destInfo.freeBytes,
			liveCapable,
		})
		if (resourceGate && !input?.resourceSequence) {
			const verdict = await resourceGate.preview(containerMoveProposal({guestBytes: containerBytes(row), sourceId: source === 'server' ? 'server' : source, destId: dest === 'server' ? 'server' : dest}))
			if (verdict.verdict === 'reject') preview.offline = {ok: false, warnings: [verdict.reasons.join(' ')]}
		}
		const cpuFacts = guestCpuFacts(row, record)
		const agents = await listedAgents()
		const destProcessor = await destCpu(dest, agents)
		const sourceProcessor = await destCpu(source, agents)
		const cpu = containerCpuFit({os: cpuFacts.os, release: cpuFacts.release, flags: destProcessor.flags, arch: destProcessor.arch, sourceArch: cpuFacts.arch || sourceProcessor.arch})
		if (!cpu.ok) {
			preview.offline = {ok: false, warnings: [...preview.offline.warnings, cpu.reason]}
			if (preview.live?.ok) preview.live = {ok: false, reason: cpu.reason}
		}
		return {...preview, ...(storage.lent.length ? {lent: storage.lent} : {}), ...(checked ? {storage: checked} : {})}
	}

	const MOVE_CHUNK = 256 * 1024
	async function containerBackupSize(host, file) {
		if (isServerDest(host)) {
			const remote = moveScratchRemote.get(file)
			if (remote) return remote.stat(file)
			return (await stat(join(serverCopyDir(file), file))).size
		}
		const row = remoteJson(await remoteDo(host, 'lxc-backup-stat', {file}, 30_000))
		return Number(row?.size) || 0
	}
	async function writeContainerHash(dir, file) {
		const hash = await fileSha256(join(dir, file))
		await writeFs(join(dir, `${file}.sha256`), `${hash}\n`, {mode: 0o600})
	}
	async function readContainerSidecar(host, file) {
		const side = `${file}.sha256`
		if (isServerDest(host)) {
			const remote = moveScratchRemote.get(file)
			if (remote) {
				const size = await remote.stat(side)
				if (!size) return ''
				const chunk = await remote.readChunk(side, 0, Math.min(size, 128))
				return chunk.toString('utf8').trim().toLowerCase()
			}
			try {
				return (await readFs(join(serverCopyDir(file), side), 'utf8')).trim().toLowerCase()
			} catch (error) {
				if (error?.code === 'ENOENT') return ''
				throw error
			}
		}
		let size
		try {
			size = await containerBackupSize(host, side)
		} catch (error) {
			const message = String(error?.message ?? error)
			if (error?.code === 'NOT_FOUND' || /No such backup|unexpected lxc-backup-stat/.test(message)) return ''
			throw error
		}
		if (!size) return ''
		const chunk = await readContainerChunk(host, side, 0, size)
		return Buffer.from(String(chunk?.data ?? ''), 'base64').toString('utf8').trim().toLowerCase()
	}
	async function containerCopyVerified(host, file) {
		try {
			const want = await readContainerSidecar(host, file)
			if (!/^[0-9a-f]{64}$/.test(want)) return false
			return await containerHashOk(host, file)
		} catch {
			return false
		}
	}
	async function writeContainerSidecar(host, file, hash) {
		const side = `${file}.sha256`
		const data = Buffer.from(`${hash}\n`).toString('base64')
		if (isServerDest(host)) {
			await writeFs(join(serverCopyDir(file), side), `${hash}\n`, {mode: 0o600})
			return
		}
		try {
			await remoteDo(host, 'lxc-backup-put', {file: side, offset: 0, data}, 60_000)
		} catch (error) {
			if (/No such backup/.test(String(error?.message ?? error))) return
			throw error
		}
	}
	function oldBackupChannel(error) {
		return /doesn’t allow the that|doesn’t know|Unknown action|isn’t switched on/.test(String(error?.message ?? error))
	}
	async function pullLxcBackupFile(host, name, dest, onBytes) {
		if (typeof connector.pullBackup !== 'function') return false
		// Written beside it and renamed when whole: a backup that's still arriving, or stopped halfway,
		// is never listed or taken for a finished one.
		const part = `${dest}.part`
		await writeFs(part, Buffer.alloc(0))
		const fh = await open(part, 'r+')
		let offset = 0
		let whole = false
		try {
			await connector.pullBackup(host, {store: 'lxc', name}, async (buf) => {
				await fh.write(buf, 0, buf.length, offset)
				offset += buf.length
				if (onBytes) await onBytes(offset)
			})
			whole = true
		} catch (error) {
			if (!oldBackupChannel(error)) throw error
		} finally {
			await fh.close()
			if (!whole) await rm(part, {force: true}).catch(() => {})
		}
		if (!whole) return false
		await rename(part, dest)
		return true
	}
	async function pushLxcBackupFile(host, name, path, onBytes) {
		if (typeof connector.pushBackup !== 'function') return false
		const present = await stat(path).catch(() => null)
		if (!present) return false
		const size = present.size
		const fh = await open(path, 'r')
		let offset = 0
		try {
			await connector.pushBackup(host, {store: 'lxc', name}, size, async (n) => {
				const buf = Buffer.alloc(n)
				const {bytesRead} = await fh.read(buf, 0, n, offset)
				offset += bytesRead
				if (onBytes) await onBytes(offset)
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
	async function containerHashOk(host, file) {
		const want = await readContainerSidecar(host, file)
		if (!want) return true
		if (!/^[0-9a-f]{64}$/.test(want)) return false
		if (isServerDest(host)) {
			const remote = moveScratchRemote.get(file)
			if (remote) {
				const size = await remote.stat(file)
				if (!size) return false
				const hash = createHash('sha256')
				let offset = 0
				while (offset < size) {
					const chunk = await remote.readChunk(file, offset, Math.min(MOVE_CHUNK, size - offset))
					if (!chunk.length) return false
					hash.update(chunk)
					offset += chunk.length
				}
				return hash.digest('hex') === want
			}
			return (await fileSha256(join(serverCopyDir(file), file))) === want
		}
		const size = await containerBackupSize(host, file)
		if (!size) return false
		const hash = createHash('sha256')
		let streamed = false
		if (typeof connector.pullBackup === 'function') {
			try {
				await connector.pullBackup(host, {store: 'lxc', name: file}, async (buf) => {
					hash.update(buf)
				})
				streamed = true
			} catch (error) {
				if (!oldBackupChannel(error)) return false
			}
		}
		if (!streamed) {
			let offset = 0
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const chunk = await readContainerChunk(host, file, offset, length)
				if (!chunk.bytes) return false
				hash.update(Buffer.from(String(chunk.data ?? ''), 'base64'))
				offset += chunk.bytes
			}
		}
		return hash.digest('hex') === want
	}
	const hashSeen = new Map()
	const hashHealTried = new Map()
	function stampPart(size, mtimeMs) {
		return `${Number(size) || 0}:${Number(mtimeMs) || 0}`
	}
	function hasMtime(mtimeMs) {
		return Number(mtimeMs) > 0
	}
	async function containerCopyStamp(host, file) {
		if (isServerDest(host)) {
			const st = await stat(join(needBackups(), file))
			const side = await stat(join(needBackups(), `${file}.sha256`)).catch(() => null)
			return {stamp: `${stampPart(st.size, st.mtimeMs)}:${side ? stampPart(side.size, side.mtimeMs) : 'none'}`, timed: true}
		}
		const row = remoteJson(await remoteDo(host, 'lxc-backup-stat', {file}, 30_000))
		let side = 'none'
		let timed = hasMtime(row?.mtimeMs)
		try {
			const sideRow = remoteJson(await remoteDo(host, 'lxc-backup-stat', {file: `${file}.sha256`}, 30_000))
			side = stampPart(sideRow?.size, sideRow?.mtimeMs)
			if (!hasMtime(sideRow?.mtimeMs)) timed = false
		} catch {
			side = 'none'
		}
		return {stamp: `${stampPart(row?.size, row?.mtimeMs)}:${side}`, timed}
	}
	async function rememberContainerHash(host, file, ok) {
		try {
			const seen = await containerCopyStamp(host, file)
			if (!seen.timed) {
				hashSeen.delete(`${host}\0${file}`)
				return
			}
			hashSeen.set(`${host}\0${file}`, {stamp: seen.stamp, ok: !!ok})
		} catch {
			hashSeen.delete(`${host}\0${file}`)
		}
	}
	async function containerHashSeen(host, file) {
		const seen = await containerCopyStamp(host, file)
		const key = `${host}\0${file}`
		if (!seen.timed) return containerHashOk(host, file)
		const prev = hashSeen.get(key)
		if (prev && prev.stamp === seen.stamp) return prev.ok
		const ok = await containerHashOk(host, file)
		hashSeen.set(key, {stamp: seen.stamp, ok})
		return ok
	}
	function forgetContainerHash(file) {
		for (const key of [...hashSeen.keys()]) {
			if (key.endsWith(`\0${file}`)) hashSeen.delete(key)
		}
		for (const key of [...hashHealTried.keys()]) {
			if (key.endsWith(`\0${file}`)) hashHealTried.delete(key)
		}
	}
	async function copyContainerSidecar(source, dest, file) {
		const hash = await readContainerSidecar(source, file)
		if (!hash) return
		await writeContainerSidecar(dest, file, hash)
	}
	async function readContainerChunk(host, file, offset, length) {
		if (isServerDest(host)) {
			const remote = moveScratchRemote.get(file)
			if (remote) {
				const buf = await remote.readChunk(file, offset, length)
				return {data: buf.toString('base64'), bytes: buf.length}
			}
			const fh = await open(join(serverCopyDir(file), file), 'r')
			try {
				const buf = Buffer.alloc(length)
				const {bytesRead} = await fh.read(buf, 0, length, offset)
				return {data: buf.subarray(0, bytesRead).toString('base64'), bytes: bytesRead}
			} finally {
				await fh.close()
			}
		}
		const chunk = remoteJson(await remoteDo(host, 'lxc-backup-chunk', {file, offset, length}, 60_000))
		return {data: String(chunk?.data ?? ''), bytes: Number(chunk?.bytes) || 0}
	}
	async function writeContainerChunk(host, file, offset, data) {
		if (isServerDest(host)) {
			const dir = serverCopyDir(file)
			await mkdir(dir, {recursive: true, mode: 0o700})
			const path = join(dir, file)
			const buf = Buffer.from(String(data ?? ''), 'base64')
			const fh = await open(path, 'a+')
			try {
				await fh.write(buf, 0, buf.length, offset)
			} finally {
				await fh.close()
			}
			return
		}
		await remoteDo(host, 'lxc-backup-put', {file, offset, data}, 60_000)
	}
	async function relayContainerBackup(source, dest, file, onBytes) {
		const size = await containerBackupSize(source, file)
		if (!size) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		let offset = 0
		let reported = 0
		if (onBytes) await onBytes(0, size)
		const report = async (done) => {
			if (!onBytes) return
			if (done === size || done - reported >= 1024 * 1024) {
				reported = done
				await onBytes(done, size)
			}
		}
		let streamed = false
		if (isServerDest(source) && !isServerDest(dest)) {
			streamed = await pushLxcBackupFile(dest, file, join(serverCopyDir(file), file), report)
		} else if (!isServerDest(source) && isServerDest(dest)) {
			const dir = serverCopyDir(file)
			await mkdir(dir, {recursive: true, mode: 0o700})
			streamed = await pullLxcBackupFile(source, file, join(dir, file), report)
		} else if (!isServerDest(source) && !isServerDest(dest) && typeof connector.pullBackup === 'function' && typeof connector.pushBackup === 'function') {
			const temp = join(serverCopyDir(file), `${file}.relay`)
			try {
				streamed = await pullLxcBackupFile(source, file, temp, report) && await pushLxcBackupFile(dest, file, temp)
			} finally {
				await rm(temp, {force: true}).catch(() => {})
			}
		}
		if (streamed) {
			offset = size
			await report(size)
		}
		while (offset < size) {
			const length = Math.min(MOVE_CHUNK, size - offset)
			const chunk = await retryLink(() => readContainerChunk(source, file, offset, length))
			if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
			await retryLink(() => writeContainerChunk(dest, file, offset, chunk.data))
			offset += chunk.bytes
			await report(offset)
		}
		await copyContainerSidecar(source, dest, file)
		if (onBytes) await onBytes(size, size)
		const ok = await containerHashOk(dest, file)
		await rememberContainerHash(dest, file, ok)
		if (!ok) throw new RpcError('BAD_GATEWAY', 'That backup’s hash does not match')
	}
	async function dropContainerBackup(host, file) {
		if (isServerDest(host)) {
			const dir = moveCopyDirs.get(file) || backupsDir
			if (dir) {
				await rm(join(dir, file), {force: true}).catch(() => {})
				await rm(join(dir, `${file}.sha256`), {force: true}).catch(() => {})
			}
			if (backupsDir && dir !== backupsDir) {
				await rm(join(backupsDir, file), {force: true}).catch(() => {})
				await rm(join(backupsDir, `${file}.sha256`), {force: true}).catch(() => {})
			}
			moveCopyDirs.delete(file)
			const remote = moveScratchRemote.get(file)
			if (remote) {
				await remote.remove(file)
				await remote.remove(`${file}.sha256`)
				moveScratchRemote.delete(file)
			}
			return
		}
		await remoteDo(host, 'lxc-delete-backup', {file}, 30_000).catch(() => {})
	}
	const lastDestLists = new Map()
	let lastDestListsLoaded = false
	const lastDestListsFile = () => (dataDir ? join(dataDir, 'container-backup-dest-lists.json') : null)
	const backupMoves = new Map()
	const backupPlaces = new Map()
	let backupMovesLoaded = false
	let backupPlacesLoaded = false
	const placesFile = () => (dataDir ? join(dataDir, 'container-backup-places.json') : null)
	const backupMovesFile = () => (dataDir ? join(dataDir, 'container-backup-moves.json') : null)
	const placeKey = (hostId, containerName) => `${hostId && hostId !== 'server' ? hostId : 'server'}\0${containerName}`
	function assertOwner(ctx) {
		if (ctx?.auth && ctx.auth.role !== 'owner') throw new RpcError('FORBIDDEN', 'Only the owner can do that')
	}
	async function readSavedJson(file) {
		if (!file) return null
		let text
		try {
			text = await readFs(file, 'utf8')
		} catch (error) {
			if (error?.code === 'ENOENT') return null
			throw new RpcError('PRECONDITION_FAILED', `${basename(file)} could not be read and was left unchanged.`)
		}
		try {
			return JSON.parse(text)
		} catch {
			throw new RpcError('PRECONDITION_FAILED', `${basename(file)} is damaged and was left unchanged.`)
		}
	}
	async function loadBackupPlaces() {
		if (backupPlacesLoaded) return
		const file = placesFile()
		if (file) {
			const raw = await readSavedJson(file)
			const places = raw?.places && typeof raw.places === 'object' ? raw.places : {}
			for (const [hostId, names] of Object.entries(places)) {
				if (!names || typeof names !== 'object') continue
				for (const [containerName, place] of Object.entries(names)) {
					backupPlaces.set(placeKey(hostId, containerName), normalizePlace(place, hostId))
				}
			}
		}
		backupPlacesLoaded = true
	}
	async function saveBackupPlaces() {
		const file = placesFile()
		if (!file) return
		const places = {}
		for (const [key, place] of backupPlaces) {
			const cut = key.indexOf('\0')
			const hostId = cut < 0 ? 'server' : key.slice(0, cut)
			const containerName = cut < 0 ? key : key.slice(cut + 1)
			places[hostId] ??= {}
			places[hostId][containerName] = place
		}
		await mkdir(dataDir, {recursive: true, mode: 0o700})
		await writeAtomic(file, () => JSON.stringify({places}, null, 2))
	}
	async function backupPlaceOf(hostId, containerName) {
		await loadBackupPlaces()
		return normalizePlace(backupPlaces.get(placeKey(hostId, containerName)), hostId)
	}
	async function destAgent(dest) {
		if (isServerDest(dest)) return {id: dest === 'system' ? 'system' : 'server', name: dest === 'system' ? 'System Store' : 'This server', online: true, server: true}
		if (!connector?.list) return null
		try {
			const listed = await connector.list()
			return (Array.isArray(listed) ? listed : []).find((agent) => agent?.id === dest) ?? null
		} catch {
			return null
		}
	}
	async function destOnline(dest) {
		if (isServerDest(dest)) return true
		const agent = await destAgent(dest)
		return !destinationOffline(dest, agent)
	}
	async function hostIsGone(hostId) {
		if (!hostId || hostId === 'server') return false
		return !(await destOnline(hostId))
	}
	async function assertLinuxDest(dest) {
		if (isServerDest(dest)) return
		const agent = await destAgent(dest)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		if (!joinedLinuxDestination(agent)) throw new RpcError('BAD_REQUEST', 'Choose an online Linux computer as the destination')
	}
	async function listStoredContainerBackups(spot, onlyName) {
		if (isServerDest(spot)) {
			const dir = needBackups()
			const names = await readdir(dir).catch(() => [])
			const rows = []
			for (const file of names) {
				const m = BACKUP_FILE.exec(file)
				if (!m || (onlyName && m[1] !== onlyName)) continue
				const st = await stat(join(dir, file)).catch(() => null)
				if (!st) continue
				const iso = m[3].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
				rows.push({file, name: m[1], createdAt: iso, size: st.size})
			}
			if (spot === 'system' && systemStore?.listGuestBackups) {
				const seen = new Set(rows.map((row) => row.file))
				const remote = await systemStore.listGuestBackups({kind: 'container'}).catch(() => [])
				for (const row of Array.isArray(remote) ? remote : []) {
					const file = row?.file || row?.id
					const m = BACKUP_FILE.exec(file ?? '')
					if (!m || seen.has(file) || (onlyName && m[1] !== onlyName)) continue
					const iso = m[3].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
					rows.push({file, name: m[1], createdAt: iso, size: row.size ?? row.sizeBytes ?? 0})
				}
			}
			return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
		}
		await remoteAgent(spot)
		const rows = remoteJson(await remoteDo(spot, 'lxc-backups', onlyName ? {name: onlyName} : {}, 30_000))
		return Array.isArray(rows) ? rows : []
	}
	const lastLiveNamesFile = () => (dataDir ? join(dataDir, 'orphaned-live-container-names.json') : null)
	const lastLiveNames = new Map()
	let lastLiveNamesLoaded = false
	async function loadLastLiveNames() {
		if (lastLiveNamesLoaded) return
		const file = lastLiveNamesFile()
		if (file) {
			const raw = await readFs(file, 'utf8').then(JSON.parse, () => null)
			const lists = raw?.lists && typeof raw.lists === 'object' ? raw.lists : {}
			for (const [id, names] of Object.entries(lists)) if (Array.isArray(names)) lastLiveNames.set(id, names)
		}
		lastLiveNamesLoaded = true
	}
	async function saveLastLiveNames() {
		const file = lastLiveNamesFile()
		if (!file) return
		await writeAtomic(file, `${JSON.stringify({lists: Object.fromEntries(lastLiveNames)}, null, '\t')}\n`).catch(() => {})
	}
	async function liveContainerNames() {
		try {
			const found = await gatherContainers()
			await loadLastLiveNames().catch(() => {})
			const answered = found?.answeredHosts instanceof Set ? found.answeredHosts : found?.answered
			if (answered instanceof Set) {
				for (const hostId of answered) {
					lastLiveNames.set(hostId, (found.rows ?? []).filter((row) => (row.hostId || 'server') === hostId).map((row) => row.name).filter(Boolean))
				}
				await saveLastLiveNames()
			}
			const names = new Set()
			for (const row of found?.rows ?? []) if (row?.name) names.add(row.name)
			if (found?.complete) return names
			for (const agent of await listedAgents()) {
				if (answered instanceof Set && answered.has(agent.id)) continue
				if (!lastLiveNames.has(agent.id)) return null
				for (const name of lastLiveNames.get(agent.id) ?? []) names.add(name)
			}
			if (!(answered instanceof Set) || !answered.has('server')) {
				if (!lastLiveNames.has('server')) return null
				for (const name of lastLiveNames.get('server') ?? []) names.add(name)
			}
			return names
		} catch {
			return null
		}
	}
	function containerCopyTime(row, stamp) {
		const raw = row?.createdAt
		if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw)) return raw
		const value = String(raw || stamp || '')
		return value.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
	}
	let lastSystemContainers = []
	let lastSystemContainersLoaded = false
	const lastSystemContainersFile = () => (dataDir ? join(dataDir, 'orphaned-system-containers.json') : null)
	const lastJoinedContainersFile = () => (dataDir ? join(dataDir, 'orphaned-joined-containers.json') : null)
	const lastJoinedContainers = new Map()
	let lastJoinedContainersLoaded = false
	async function loadLastSystemContainers() {
		if (lastSystemContainersLoaded) return
		const file = lastSystemContainersFile()
		if (file) {
			const rows = await readFs(file, 'utf8').then(JSON.parse, () => null)
			if (Array.isArray(rows)) lastSystemContainers = rows
		}
		lastSystemContainersLoaded = true
	}
	async function saveLastSystemContainers() {
		const file = lastSystemContainersFile()
		if (!file) return
		await writeAtomic(file, `${JSON.stringify(lastSystemContainers, null, '\t')}\n`).catch(() => {})
	}
	async function loadLastJoinedContainers() {
		if (lastJoinedContainersLoaded) return
		const file = lastJoinedContainersFile()
		if (file) {
			const raw = await readFs(file, 'utf8').then(JSON.parse, () => null)
			const lists = raw?.lists && typeof raw.lists === 'object' ? raw.lists : {}
			for (const [id, rows] of Object.entries(lists)) if (Array.isArray(rows)) lastJoinedContainers.set(id, rows)
		}
		lastJoinedContainersLoaded = true
	}
	async function saveLastJoinedContainers() {
		const file = lastJoinedContainersFile()
		if (!file) return
		await writeAtomic(file, `${JSON.stringify({lists: Object.fromEntries(lastJoinedContainers)}, null, '\t')}\n`).catch(() => {})
	}
	async function scanContainerBackupCopies(onlyName = null) {
		const rows = []
		const seen = new Set()
		const take = (row, host) => {
			const file = row?.file || row?.id
			const match = BACKUP_FILE.exec(file ?? '')
			if (!match) return
			if (onlyName && match[1] !== onlyName) return
			const key = `${host}\0${file}`
			if (seen.has(key)) return
			seen.add(key)
			rows.push({file, name: match[1], createdAt: containerCopyTime(row, match[3]), host, stamp: match[3]})
		}
		if (backupsDir) {
			for (const row of await listStoredContainerBackups('server', onlyName).catch(() => [])) take(row, 'server')
		}
		if (systemStore?.listGuestBackups) {
			await loadLastSystemContainers().catch(() => {})
			try {
				lastSystemContainers = await systemStore.listGuestBackups({kind: 'container'})
				await saveLastSystemContainers()
			} catch {
			}
			for (const row of Array.isArray(lastSystemContainers) ? lastSystemContainers : []) take(row, 'system')
		}
		await loadLastJoinedContainers().catch(() => {})
		for (const agent of await listedAgents()) {
			if (!agent.allowed?.containers || !agent.on?.containers) continue
			if (agent.online === true) {
				const raw = await remoteDo(agent.id, 'lxc-backups', {}, 30_000).catch(() => null)
				const listed = raw == null ? null : remoteJson(raw)
				if (Array.isArray(listed)) {
					lastJoinedContainers.set(agent.id, listed)
					await saveLastJoinedContainers()
				}
			}
			for (const row of lastJoinedContainers.get(agent.id) ?? []) take(row, agent.id)
		}
		return rows
	}
	const orphanMovesFile = () => (dataDir ? join(dataDir, 'orphaned-container-moves.json') : null)
	async function readOrphanMoves() {
		const file = orphanMovesFile()
		if (!file) return []
		try {
			const rows = JSON.parse(await readFs(file, 'utf8'))
			return Array.isArray(rows) ? rows.filter((row) => row?.from && row?.to) : []
		} catch {
			return []
		}
	}
	async function writeOrphanMoves(rows) {
		const file = orphanMovesFile()
		if (!file) return
		await writeAtomic(file, `${JSON.stringify(rows, null, '\t')}\n`)
	}
	function renamedBackupFile(file, asName) {
		const match = BACKUP_FILE.exec(file)
		if (!match) return file
		return `${asName}--${match[3]}.tar.gz`
	}
	async function moveContainerCopies(from, to) {
		if (from === to) return false
		let left = false
		for (const row of await scanContainerBackupCopies(from)) {
			const next = renamedBackupFile(row.file, to)
			try {
				if (row.host === 'server' || row.host === 'system') {
					if (backupsDir && (await stat(join(backupsDir, row.file)).catch(() => null))) {
					if (await stat(join(backupsDir, next)).catch(() => null)) throw new Error('That backup already exists')
					await rename(join(backupsDir, row.file), join(backupsDir, next))
					if (await stat(join(backupsDir, `${row.file}.sha256`)).catch(() => null)) {
						await rename(join(backupsDir, `${row.file}.sha256`), join(backupsDir, `${next}.sha256`))
					}
				}
					if (row.host === 'system' && systemStore?.renameGuestBackup) await systemStore.renameGuestBackup({from: row.file, to: next})
				} else if (await destOnline(row.host)) {
					await remoteDo(row.host, 'lxc-rename-backup', {file: row.file, as: next}, 30_000)
				} else left = true
			} catch {
				left = true
			}
		}
		return left
	}
	async function retryOrphanMoves() {
		const pending = await readOrphanMoves()
		if (!pending.length) return
		const live = await liveContainerNames()
		if (!live) return
		const keep = []
		for (const rec of pending) {
			if (!live.has(rec.to)) continue
			if (await moveContainerCopies(rec.from, rec.to)) keep.push(rec)
		}
		await writeOrphanMoves(keep).catch(() => {})
	}
	function freeContainerName(wanted, taken) {
		if (!taken.has(wanted) && NAME.test(wanted)) return wanted
		for (let n = 2; n < 1000; n++) {
			const next = `${wanted}-${n}`
			if (NAME.test(next) && !taken.has(next)) return next
		}
		throw new RpcError('CONFLICT', 'Choose a name no other container has')
	}
	async function orphanedBackups() {
		await retryOrphanMoves().catch(() => {})
		const live = await liveContainerNames()
		if (!live) return []
		const rows = (await scanContainerBackupCopies()).filter((row) => !live.has(row.name))
		const groups = new Map()
		for (const row of rows) {
			const list = groups.get(row.name) ?? []
			list.push(row)
			groups.set(row.name, list)
		}
		const out = []
		for (const [name, list] of groups) {
			list.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
			const newest = list[0]
			out.push({kind: 'container', name, count: new Set(list.map((row) => row.file)).size, newestFile: newest.file, newestAt: newest.createdAt ?? ''})
		}
		return out.sort((a, b) => a.name.localeCompare(b.name))
	}
	async function orphanedBackupNotes() {
		return orphanedBackups()
	}
	async function remoteContainerSize(file) {
		if (!systemStore?.listGuestBackups) return 0
		const remote = await systemStore.listGuestBackups({kind: 'container'}).catch(() => [])
		const row = (Array.isArray(remote) ? remote : []).find((item) => (item?.file || item?.id) === file)
		return Number(row?.sizeBytes ?? row?.size) || 0
	}
	async function ensureLocalContainerCopy(file) {
		if (!systemStore?.fetchGuestBackup || !backupsDir) return
		const path = join(backupsDir, file)
		const have = await stat(path).then((st) => st.size, () => -1)
		const want = await remoteContainerSize(file)
		if (have < 0 || (want > 0 && have < want)) {
			await systemStore.fetchGuestBackup({kind: 'container', id: file, path})
		}
	}
	function hashHost(input) {
		const host = String(input?.host ?? 'server')
		return !host || host === 'system' ? 'server' : host
	}
	async function containerOtherCopy(file, exceptHost = 'server') {
		const copies = await scanContainerBackupCopies().catch(() => [])
		const seen = new Set()
		for (const row of copies) {
			if (row.file !== file) continue
			const host = row.host === 'system' ? 'system' : row.host
			if (host === exceptHost || (exceptHost === 'server' && host === 'server')) continue
			if (seen.has(host)) continue
			seen.add(host)
			if (host === 'system') {
				if (await containerSystemCopyVerified(file)) return {kind: 'system'}
				continue
			}
			if (host !== 'server' && !(await destOnline(host).catch(() => false))) continue
			if (await containerCopyVerified(host, file)) return host === 'server' ? {kind: 'server'} : {kind: 'joined', host}
		}
		return null
	}
	async function collectContainerHashMismatches() {
		const out = []
		if (backupsDir) {
			for (const file of await readdir(backupsDir).catch(() => [])) {
				const m = BACKUP_FILE.exec(file)
				if (!m) continue
				try {
					await withCopyLock(file, async () => {
						if (await containerHashSeen('server', file)) return
						const other = await containerOtherCopy(file)
						out.push({kind: 'container', file, name: m[1], host: 'server', canFetch: !!other})
					})
				} catch {
				}
			}
		}
		for (const agent of await listedAgents()) {
			if (!joinedLinuxDestination(agent)) continue
			let rows = []
			try {
				rows = await listStoredContainerBackups(agent.id)
			} catch {
				continue
			}
			for (const row of rows) {
				const file = row?.file
				const m = BACKUP_FILE.exec(file ?? '')
				if (!m) continue
				try {
					await withCopyLock(file, async () => {
						if (await containerHashSeen(agent.id, file)) return
						const other = await containerOtherCopy(file, agent.id)
						out.push({kind: 'container', file, name: m[1], host: agent.id, canFetch: !!other})
					})
				} catch {
				}
			}
		}
		return out.sort((a, b) => a.file.localeCompare(b.file) || String(a.host).localeCompare(String(b.host)))
	}
	let hashNoteRows = []
	let hashNoteJob = null
	const forgottenHash = new Set()
	let backupChain = Promise.resolve()
	let scanChain = Promise.resolve()
	function withScanLock(fn) {
		const run = scanChain.then(fn, fn)
		scanChain = run.then(() => {}, () => {})
		return run
	}
	function hashNoteForgotten(row) {
		return forgottenHash.has(row.file) || forgottenHash.has(`${row.host}\0${row.file}`)
	}
	function publishHashNotes(rows) {
		hashNoteRows = rows.filter((row) => !hashNoteForgotten(row))
		for (const key of [...forgottenHash]) {
			const gone = key.includes('\0')
				? !rows.some((row) => `${row.host}\0${row.file}` === key)
				: !rows.some((row) => row.file === key)
			if (gone) forgottenHash.delete(key)
		}
		return hashNoteRows
	}
	function withBackupLock(fn) {
		const run = backupChain.then(fn, fn)
		backupChain = run.then(() => {}, () => {})
		return run
	}
	const copyLock = createKeyedLock()
	const copyHeld = new AsyncLocalStorage()
	function withCopyLock(key, fn) {
		const held = copyHeld.getStore()
		if (held?.has(key)) return fn()
		return copyLock(key, () => {
			const next = new Set(held ?? [])
			next.add(key)
			return copyHeld.run(next, fn)
		})
	}
	async function holdCopyLock(key) {
		let release
		const gate = new Promise((resolve) => { release = resolve })
		let mark
		const ready = new Promise((resolve) => { mark = resolve })
		const done = withCopyLock(key, async () => {
			mark()
			await gate
		})
		await ready
		return () => {
			release()
			return done
		}
	}
	function forgetHashNote(file, host) {
		if (host) forgottenHash.add(`${host === 'system' ? 'server' : host}\0${file}`)
		else forgottenHash.add(file)
		hashNoteRows = hashNoteRows.filter((row) => row.file !== file || (host && row.host !== (host === 'system' ? 'server' : host)))
		forgetContainerHash(file)
	}
	async function hashMismatches() {
		return withScanLock(() => hashMismatchesNow())
	}
	async function hashMismatchesNow() {
		await scanContainerBackupCopies().catch(() => [])
		const listed = await collectContainerHashMismatches()
		const tried = new Set()
		for (const row of listed) {
			const key = `${row.host}\0${row.file}`
			if (!row.canFetch || tried.has(key)) continue
			tried.add(key)
			let seen = null
			try { seen = await containerCopyStamp(row.host, row.file) } catch {}
			const prior = hashHealTried.get(key)
			if (seen?.timed && seen.stamp && prior?.stamp === seen.stamp && prior.tries >= 3) continue
			try {
				await withCopyLock(row.file, () => fetchBackupCopyNow({file: row.file, host: row.host}))
				hashHealTried.delete(key)
			} catch {
				try {
					const after = await containerCopyStamp(row.host, row.file)
					if (after.timed && after.stamp) {
						const tries = prior && seen?.stamp && prior.stamp === seen.stamp ? prior.tries + 1 : 1
						hashHealTried.set(key, {stamp: after.stamp, tries})
					} else hashHealTried.delete(key)
				} catch {
					hashHealTried.delete(key)
				}
			}
		}
		return publishHashNotes(await collectContainerHashMismatches())
	}
	function refreshHashNotes() {
		if (!hashNoteJob) {
			hashNoteJob = hashMismatches()
				.then((rows) => publishHashNotes(rows))
				.finally(() => {
					hashNoteJob = null
				})
		}
		return hashNoteJob
	}
	async function hashMismatchNotes() {
		refreshHashNotes().catch(() => {})
		return hashNoteRows
	}
	async function retryBackupHash(input = {}) {
		return withBackupLock(() => withCopyLock(String(input.file ?? ''), async () => {
			forgetContainerHash(String(input.file ?? ''))
			const result = await retryBackupHashNow(input)
			return result
		}))
	}
	async function retryBackupHashNow(input = {}) {
		const file = String(input.file ?? '')
		const host = hashHost(input)
		if (!BACKUP_FILE.test(file)) throw new RpcError('BAD_REQUEST', 'No such backup')
		if (!(await hostBackupPresent(host, file))) throw new RpcError('NOT_FOUND', 'No such backup')
		const ok = await containerHashOk(host, file)
		await rememberContainerHash(host, file, ok)
		if (!ok) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		return {ok: true}
	}
	async function containerSystemCopyOk(file) {
		if (!systemStore?.fetchGuestBackup || !backupsDir) return null
		const remote = await systemStore.listGuestBackups?.({kind: 'container'}).catch(() => null)
		if (!Array.isArray(remote) || !remote.some((row) => (row?.file || row?.id) === file)) return null
		const temp = `${file}.repair`
		await rm(join(backupsDir, temp), {force: true}).catch(() => {})
		await rm(join(backupsDir, `${temp}.sha256`), {force: true}).catch(() => {})
		try {
			await systemStore.fetchGuestBackup({kind: 'container', id: file, path: join(backupsDir, temp)})
			return await containerHashOk('server', temp)
		} catch (error) {
			if (error instanceof RpcError && error.code === 'PRECONDITION_FAILED' && error.message === 'That backup does not match its hash') return false
			return null
		} finally {
			await rm(join(backupsDir, temp), {force: true}).catch(() => {})
			await rm(join(backupsDir, `${temp}.sha256`), {force: true}).catch(() => {})
		}
	}
	async function containerSystemCopyVerified(file) {
		if (!systemStore?.fetchGuestBackup || !backupsDir) return false
		const remote = await systemStore.listGuestBackups?.({kind: 'container'}).catch(() => null)
		if (!Array.isArray(remote) || !remote.some((row) => (row?.file || row?.id) === file)) return false
		const temp = `${file}.repair`
		await rm(join(backupsDir, temp), {force: true}).catch(() => {})
		await rm(join(backupsDir, `${temp}.sha256`), {force: true}).catch(() => {})
		try {
			await systemStore.fetchGuestBackup({kind: 'container', id: file, path: join(backupsDir, temp)})
			return await containerCopyVerified('server', temp)
		} catch {
			return false
		} finally {
			await rm(join(backupsDir, temp), {force: true}).catch(() => {})
			await rm(join(backupsDir, `${temp}.sha256`), {force: true}).catch(() => {})
		}
	}
	async function deleteBackupHash(input = {}) {
		return withBackupLock(() => withCopyLock(String(input.file ?? ''), async () => {
			const result = await deleteBackupHashNow(input)
			forgetHashNote(String(input.file ?? ''))
			return result
		}))
	}
	async function deleteBackupHashNow(input = {}) {
		const file = String(input.file ?? '')
		const host = hashHost(input)
		if (!BACKUP_FILE.test(file)) throw new RpcError('BAD_REQUEST', 'No such backup')
		const copies = (await scanContainerBackupCopies()).filter((row) => row.file === file)
		if (!copies.length) {
			if (!(await hostBackupPresent(host, file).catch(() => false))) throw new RpcError('NOT_FOUND', 'No such backup')
			copies.push({file, host, name: BACKUP_FILE.exec(file)?.[1] ?? file})
		}
		for (const row of copies) {
			if (row.host !== 'server' && row.host !== 'system' && !(await destOnline(row.host))) {
				throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			}
		}
		let sawMismatch = false
		for (const row of copies) {
			if (row.host === 'system') {
				const ok = await containerSystemCopyOk(file)
				if (ok === true) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
				if (ok === false) sawMismatch = true
				else throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
				continue
			}
			try {
				if (await containerHashOk(row.host, file)) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
				sawMismatch = true
			} catch (error) {
				if (error instanceof RpcError) throw error
				throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
			}
		}
		if (!sawMismatch && copies.length) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		for (const row of copies) {
			if (row.host === 'system') continue
			await dropContainerBackup(row.host, file)
		}
		if (backupsDir) {
			await rm(join(backupsDir, file), {force: true}).catch(() => {})
			await rm(join(backupsDir, `${file}.sha256`), {force: true}).catch(() => {})
		}
		if (systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'container', id: file})
		return {ok: true}
	}
	async function copyContainerInto(source, file, destFile) {
		const size = await containerBackupSize(source, file)
		if (!size) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		const dir = needBackups()
		await mkdir(dir, {recursive: true, mode: 0o700})
		await rm(join(dir, destFile), {force: true})
		if (isServerDest(source) || !(await pullLxcBackupFile(source, file, join(dir, destFile)))) {
			await writeFs(join(dir, destFile), Buffer.alloc(0))
			let offset = 0
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const chunk = await retryLink(() => readContainerChunk(source, file, offset, length))
				if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
				await writeContainerChunk('server', destFile, offset, chunk.data)
				offset += chunk.bytes
			}
		}
		const hash = await readContainerSidecar(source, file)
		if (hash) await writeFs(join(dir, `${destFile}.sha256`), `${hash}\n`, {mode: 0o600})
	}
	async function writeServerContainerToHost(host, destFile, sourceFile) {
		const size = (await stat(join(needBackups(), sourceFile))).size
		if (!size) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		if (!isServerDest(host) && await pushLxcBackupFile(host, destFile, join(needBackups(), sourceFile))) return
		let offset = 0
		while (offset < size) {
			const length = Math.min(MOVE_CHUNK, size - offset)
			const chunk = await retryLink(() => readContainerChunk('server', sourceFile, offset, length))
			if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
			await writeContainerChunk(host, destFile, offset, chunk.data)
			offset += chunk.bytes
		}
	}
	async function replaceJoinedContainerCopy(host, file, temp) {
		const dir = needBackups()
		const keep = `${file}.keep`
		const hadCopy = await hostBackupPresent(host, file).catch(() => false)
		let keepPresent = !!(await stat(join(dir, keep)).catch(() => null))
		if (keepPresent && hadCopy) {
			const currentOk = await containerHashOk(host, file).catch(() => false)
			if (currentOk) {
				await rm(join(dir, keep), {force: true}).catch(() => {})
				await rm(join(dir, `${keep}.sha256`), {force: true}).catch(() => {})
				keepPresent = false
			}
		}
		const had = hadCopy || keepPresent
		if (hadCopy && !keepPresent) {
			await copyContainerInto(host, file, keep)
			const side = await readContainerSidecar(host, file)
			if (side) await writeFs(join(dir, `${keep}.sha256`), `${side}\n`, {mode: 0o600})
		}
		const hash = await readContainerSidecar('server', temp)
		const want = (await stat(join(dir, temp))).size
		let restored = true
		try {
			if (had) restored = false
			await writeServerContainerToHost(host, file, temp)
			if (hash) await writeContainerSidecar(host, file, hash)
			const size = await containerBackupSize(host, file).catch(() => 0)
			if (size !== want || !(await containerHashOk(host, file))) {
				await dropContainerBackup(host, file)
				await writeServerContainerToHost(host, file, temp)
				if (hash) await writeContainerSidecar(host, file, hash)
				if ((await containerBackupSize(host, file).catch(() => 0)) !== want || !(await containerHashOk(host, file))) {
					throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
				}
			}
			restored = true
		} catch (error) {
			if (had && !restored) {
				try {
					const keepSize = (await stat(join(dir, keep))).size
					await writeServerContainerToHost(host, file, keep)
					if ((await containerBackupSize(host, file).catch(() => 0)) !== keepSize) {
						await dropContainerBackup(host, file)
						await writeServerContainerToHost(host, file, keep)
					}
					const keepHash = await readContainerSidecar('server', keep)
					if (keepHash) await writeContainerSidecar(host, file, keepHash)
					restored = true
				} catch {
				}
			}
			throw error
		} finally {
			if (restored) {
				await rm(join(dir, keep), {force: true}).catch(() => {})
				await rm(join(dir, `${keep}.sha256`), {force: true}).catch(() => {})
			}
			await rm(join(dir, temp), {force: true}).catch(() => {})
			await rm(join(dir, `${temp}.sha256`), {force: true}).catch(() => {})
		}
	}
	async function fetchBackupCopy(input = {}) {
		return withBackupLock(() => withCopyLock(String(input.file ?? ''), async () => {
			forgetContainerHash(String(input.file ?? ''))
			const result = await fetchBackupCopyNow(input)
			return result
		}))
	}
	async function fetchBackupCopyNow(input = {}) {
		const file = String(input.file ?? '')
		const host = hashHost(input)
		if (!BACKUP_FILE.test(file)) throw new RpcError('BAD_REQUEST', 'No such backup')
		const other = await containerOtherCopy(file, host)
		if (!other) throw new RpcError('PRECONDITION_FAILED', 'No other copy of that backup is available')
		const dir = needBackups()
		const temp = `${file}.repair`
		await rm(join(dir, temp), {force: true}).catch(() => {})
		await rm(join(dir, `${temp}.sha256`), {force: true}).catch(() => {})
		try {
			if (other.kind === 'system') {
				if (!systemStore?.fetchGuestBackup) throw new RpcError('PRECONDITION_FAILED', 'No other copy of that backup is available')
				await systemStore.fetchGuestBackup({kind: 'container', id: file, path: join(dir, temp)})
			} else if (other.kind === 'joined') {
				await copyContainerInto(other.host, file, temp)
			} else {
				await copyFile(join(dir, file), join(dir, temp))
				const side = await readFs(join(dir, `${file}.sha256`), 'utf8').catch(() => '')
				if (side) await writeFs(join(dir, `${temp}.sha256`), side, {mode: 0o600})
			}
			if (!(await containerHashOk('server', temp))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			if (host === 'server') {
				await rename(join(dir, temp), join(dir, file))
				if (await stat(join(dir, `${temp}.sha256`)).catch(() => null)) await rename(join(dir, `${temp}.sha256`), join(dir, `${file}.sha256`))
			} else {
				await replaceJoinedContainerCopy(host, file, temp)
			}
			return {ok: true}
		} catch (error) {
			await rm(join(dir, temp), {force: true}).catch(() => {})
			await rm(join(dir, `${temp}.sha256`), {force: true}).catch(() => {})
			throw error
		}
	}
	async function containerCopyReadable(row) {
		try {
			if ((row.host === 'server' || row.host === 'system') && backupsDir) {
				const st = await stat(join(backupsDir, row.file)).catch(() => null)
				if (!st?.isFile()) await ensureLocalContainerCopy(row.file)
			}
			if ((row.host === 'server' || row.host === 'system') && backupsDir) {
				const st = await stat(join(backupsDir, row.file)).catch(() => null)
				return !!st?.isFile() && st.size > 0 && await containerHashOk('server', row.file)
			}
			if (row.host && row.host !== 'server' && row.host !== 'system') {
				if (!(await destOnline(row.host))) return false
				return (await containerBackupSize(row.host, row.file).catch(() => 0)) > 0 && await containerHashOk(row.host, row.file)
			}
		} catch {
			return false
		}
		return false
	}
	async function restoreOrphaned(input = {}, ctx) {
		const from = name(input.name)
		if (orphanRestoring.has(from)) throw new RpcError('PRECONDITION_FAILED', 'Those backups are already being restored')
		orphanRestoring.add(from)
		try {
			const live = await liveContainerNames()
			if (!live || live.has(from)) throw new RpcError('PRECONDITION_FAILED', 'That backup belongs to a container that is still here')
			const copies = (await scanContainerBackupCopies(from)).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
			if (!copies.length) throw new RpcError('NOT_FOUND', 'No such backup')
			let chosen = null
			for (const row of copies) {
				if (await containerCopyReadable(row)) {
					chosen = row
					break
				}
			}
			if (!chosen) {
				const offline = copies.some((row) => row.host && row.host !== 'server' && row.host !== 'system')
				throw new RpcError('PRECONDITION_FAILED', offline ? 'The destination is off or not responding' : 'No such backup')
			}
			if (chosen.host !== 'server' && chosen.host !== 'system') {
				if (!(await hostBackupPresent('server', chosen.file))) await relayContainerBackup(chosen.host, 'server', chosen.file)
			}
			if (chosen.host === 'server' || chosen.host === 'system') await ensureLocalContainerCopy(chosen.file)
			const taken = (await liveContainerNames()) ?? new Set()
			const as = freeContainerName(from, taken)
			const restored = await restoreFromHostCopy('server', chosen.file, as, from)
			const left = await moveContainerCopies(from, restored.name)
			if (left) {
				const pending = await readOrphanMoves()
				if (!pending.some((row) => row.from === from && row.to === restored.name)) pending.push({kind: 'container', from, to: restored.name})
				await writeOrphanMoves(pending)
			}
			return restored
		} finally {
			orphanRestoring.delete(from)
		}
	}
	async function deleteOrphaned(input = {}) {
		const from = name(input.name)
		const live = await liveContainerNames()
		if (!live || live.has(from)) throw new RpcError('PRECONDITION_FAILED', 'That backup belongs to a container that is still here')
		const copies = await scanContainerBackupCopies(from)
		if (!copies.length) throw new RpcError('NOT_FOUND', 'No such backup')
		for (const row of copies) {
			if (row.host && row.host !== 'server' && row.host !== 'system' && !(await destOnline(row.host))) {
				throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			}
		}
		for (const row of copies) {
			if (row.host === 'server' || row.host === 'system') {
				if (backupsDir) {
				await rm(join(backupsDir, row.file), {force: true}).catch(() => {})
				await rm(join(backupsDir, `${row.file}.sha256`), {force: true}).catch(() => {})
			}
			} else {
				await remoteDo(row.host, 'lxc-delete-backup', {file: row.file}, 60_000)
				const cached = lastJoinedContainers.get(row.host)
				if (Array.isArray(cached)) {
					lastJoinedContainers.set(row.host, cached.filter((item) => (item?.file || item?.id) !== row.file))
					await saveLastJoinedContainers()
				}
			}
			if (systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'container', id: row.file})
		}
		return true
	}
	async function loadLastDestLists() {
		if (lastDestListsLoaded) return
		const file = lastDestListsFile()
		if (file) {
			const raw = await readSavedJson(file)
			const lists = raw?.lists && typeof raw.lists === 'object' ? raw.lists : {}
			for (const [key, rows] of Object.entries(lists)) {
				if (Array.isArray(rows)) lastDestLists.set(key, rows)
			}
		}
		lastDestListsLoaded = true
	}
	async function saveLastDestLists() {
		const file = lastDestListsFile()
		if (!file) return
		await mkdir(dataDir, {recursive: true, mode: 0o700})
		await writeAtomic(file, () => JSON.stringify({lists: Object.fromEntries(lastDestLists)}, null, 2))
	}
	async function lastDestRows(key) {
		await loadLastDestLists().catch(() => {})
		return lastDestLists.get(key) ?? []
	}
	async function rememberDestList(key, rows) {
		await loadLastDestLists().catch(() => {})
		lastDestLists.set(key, Array.isArray(rows) ? rows : [])
		await saveLastDestLists().catch(() => {})
	}
	async function loadBackupMoves() {
		if (!backupMovesLoaded) {
			const file = backupMovesFile()
			if (file) {
				const raw = await readSavedJson(file)
				const jobs = raw?.jobs && typeof raw.jobs === 'object' ? raw.jobs : {}
				let interrupted = false
				for (const [jobId, rec] of Object.entries(jobs)) {
					if (!rec || typeof rec !== 'object') continue
					const wasRunning = rec.running === true
					if (wasRunning) interrupted = true
					backupMoves.set(jobId, {...rec, running: false, interrupted: rec.interrupted === true || wasRunning})
				}
				if (interrupted) await saveBackupMoves().catch(() => {})
			}
			backupMovesLoaded = true
		}
		await cleanupInterruptedMoves()
	}
	async function cleanupInterruptedMoves() {
		let changed = false
		for (const rec of backupMoves.values()) {
			if (rec?.interrupted !== true) continue
			if (!(await destOnline(rec.dest))) continue
			if (rec.source && !(await destOnline(rec.source))) continue
			const sourceHas = rec.source ? await hostBackupPresent(rec.source, rec.file).catch(() => false) : false
			if (sourceHas && rec.dest && rec.file) {
				await dropContainerBackup(rec.dest, rec.file)
				if (await hostBackupPresent(rec.dest, rec.file).catch(() => true)) continue
			}
			rec.interrupted = false
			changed = true
		}
		if (changed) await saveBackupMoves().catch(() => {})
	}
	async function saveBackupMoves() {
		const file = backupMovesFile()
		if (!file) return
		await mkdir(dataDir, {recursive: true, mode: 0o700})
		await writeAtomic(file, () => JSON.stringify({jobs: Object.fromEntries(backupMoves)}, null, 2))
	}
	function runningBackupMoves(hostId, containerName) {
		return [...backupMoves.values()].filter((rec) => rec?.kind === 'container' && rec?.hostId === hostId && rec?.containerName === containerName && rec.running === true).length
	}
	function incomingBackupFiles(hostId, containerName, dest) {
		return new Set([...backupMoves.values()].filter((rec) => rec?.kind === 'container' && rec?.hostId === hostId && rec?.containerName === containerName && rec?.dest === dest && !sameBackupSpot(rec.source, rec.dest) && (rec.running === true || rec.interrupted === true)).map((rec) => rec.file))
	}
	function finishedDestRows(rows, hostId, containerName, dest) {
		const incoming = incomingBackupFiles(hostId, containerName, dest)
		return (Array.isArray(rows) ? rows : []).filter((row) => row?.file && !incoming.has(row.file))
	}
	async function leftoverBackups(hostId, containerName) {
		const place = await backupPlaceOf(hostId, containerName)
		const dest = currentDest(place, hostId)
		await loadBackupMoves().catch(() => {})
		const destRows = finishedDestRows((await destOnline(dest)) ? await listStoredContainerBackups(dest, containerName).catch(() => []) : await lastDestRows(placeKey(hostId, containerName)), hostId, containerName, dest)
		const onDest = new Set(destRows.map((row) => row.file))
		const leftovers = []
		const seen = new Set()
		const take = async (from) => {
			if (!from || sameBackupSpot(from, dest)) return
			if (!(await destOnline(from))) return
			const incoming = incomingBackupFiles(hostId, containerName, from)
			for (const row of await listStoredContainerBackups(from, containerName).catch(() => [])) {
				if (!row?.file || onDest.has(row.file) || seen.has(row.file) || incoming.has(row.file)) continue
				seen.add(row.file)
				leftovers.push({...row, from})
			}
		}
		await take(place.previous)
		if (!sameBackupSpot(dest, hostId)) await take(hostId)
		return leftovers
	}
	async function noteBackupMove(auth, file, mode) {
		if (transferJobs?.beginBackup) return transferJobs.beginBackup(auth, file, mode)
		if (transferJobs?.begin) return transferJobs.begin(auth, file)
		return null
	}
	async function runStoredMove({containerName, hostId, file, source, dest, mode, auth, jobId}) {
		const ctxAuth = auth
		let sent = 0
		let size = 0
		const note = async (done, total, step = 'Sending') => {
			if (Number.isFinite(done)) sent = done
			if (Number.isFinite(total) && total > 0) size = total
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctxAuth, jobId, done, total, step).catch(() => {})
		}
		const settle = async (ok, error) => {
			if (!jobId || !transferJobs?.finish) return
			await transferJobs.finish(ctxAuth, jobId, ok, error ? String(error.message || error) : undefined).catch(() => {})
		}
		// The job may already have a record from making the backup (host to host): this move is what a retry repeats.
		const rec = Object.assign(backupMoves.get(jobId) ?? {}, {kind: 'container', containerName, hostId, file, source, dest, mode})
		rec.running = true
		if (jobId) backupMoves.set(jobId, rec)
		await saveBackupMoves().catch(() => {})
		try {
			if (!(await destOnline(dest))) throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			if (!sameBackupSpot(source, dest) && !(await destOnline(source))) throw new RpcError('PRECONDITION_FAILED', 'The previous computer is off or not responding')
			if (!sameBackupSpot(source, dest)) {
				const sourceHas = await hostBackupPresent(source, file)
				const destHas = await hostBackupPresent(dest, file)
				if (!sourceHas && destHas) {
					rec.running = false
					rec.interrupted = false
					await saveBackupMoves().catch(() => {})
					await settle(true)
					return
				}
				await relayContainerBackup(source, dest, file, (done, total) => note(done, total, done === total ? 'Verifying' : 'Sending'))
			}
			if (mode !== 'copy' && !sameBackupSpot(source, dest)) await dropContainerBackup(source, file)
			rec.running = false
			await saveBackupMoves().catch(() => {})
			await settle(true)
		} catch (error) {
			rec.running = false
			await saveBackupMoves().catch(() => {})
			if (!sameBackupSpot(source, dest) && await hostBackupPresent(source, file).catch(() => false)) await dropContainerBackup(dest, file)
			await settle(false, error)
			throw error
		}
	}
	async function startStoredMove(hostId, containerName, {file, source, dest, mode = 'move', auth, wait = true, jobId = null}) {
		await loadBackupMoves().catch(() => {})
		if (!jobId) {
			const started = await noteBackupMove(auth, file, mode).catch(() => null)
			jobId = started?.id || null
		}
		if (jobId) {
			backupMoves.set(jobId, {kind: 'container', containerName, hostId, file, source, dest, mode, running: true})
			await saveBackupMoves().catch(() => {})
		}
		const run = runStoredMove({containerName, hostId, file, source, dest, mode, auth, jobId})
		if (wait) await run
		else {
			void run.catch(() => {
			})
		}
		return jobId
	}
	// A move or a System Store copy reports its own failure on the job. The backup that started it
	// mustn't report it again: by then a retry may already be running on that same job.
	const jobReported = new WeakSet()
	const reported = (error) => {
		if (error && typeof error === 'object') jobReported.add(error)
		throw error
	}
	async function placeFinishedBackup(containerName, hostId, file, ctx, jobId = null) {
		const place = await backupPlaceOf(hostId, containerName)
		const dest = currentDest(place, hostId)
		if (place.customize && !sameBackupSpot(dest, hostId)) {
			await startStoredMove(hostId, containerName, {file, source: hostId, dest, mode: 'move', auth: ctx?.auth, jobId}).catch(reported)
			return
		}
		if (dest === 'system' && systemStore?.storeGuestBackup) {
			await systemStore.storeGuestBackup({kind: 'container', id: file, path: join(needBackups(), file), auth: ctx?.auth, jobId}).catch(reported)
			await trimSystemGuestCopies(hostId, containerName)
		}
		if (jobId && transferJobs?.finish) await transferJobs.finish(ctx?.auth, jobId, true).catch(() => {})
	}
	async function trimSystemGuestCopies(hostId, containerName) {
		const keep = await systemStore?.localGuestKeep?.()
		if (keep == null) return
		const rows = (await listStoredContainerBackups('server', containerName)).filter((row) => existsSync(join(needBackups(), row.file)))
		if (rows.length <= keep) return
		const remote = await systemStore.listGuestBackups?.({kind: 'container'}).catch(() => [])
		const remoteIds = new Set((Array.isArray(remote) ? remote : []).map((row) => row.file || row.id))
		for (const row of rows.slice(keep)) {
			if (!remoteIds.has(row.file)) continue
			if (!(await Promise.resolve(systemStore.guestCopyWhole?.({kind: 'container', id: row.file, path: join(needBackups(), row.file)})).catch(() => false))) continue
			await rm(join(needBackups(), row.file), {force: true})
			await rm(join(needBackups(), `${row.file}.sha256`), {force: true})
		}
	}
	async function retryBackupTransfer(job) {
		await loadBackupMoves().catch(() => {})
		const rec = backupMoves.get(job?.id)
		if (!rec || rec.kind !== 'container') return false
		if (rec.mode === 'copy' && rec.restore) {
			await runRestoreCopy({...rec, auth: job.auth ?? rec.auth, jobId: job.id})
			return true
		}
		await runStoredMove({...rec, auth: job.auth ?? rec.auth, jobId: job.id})
		return true
	}
	async function resolveContainerHost(containerName, input) {
		const asked = askedHost(input)
		if (asked) return asked
		try {
			return await containerHost(containerName, input?.hostId)
		} catch (error) {
			if (!(error instanceof RpcError) || (error.code !== 'NOT_FOUND' && error.code !== 'CONFLICT')) throw error
			return 'server'
		}
	}
	async function setBackupPlace(input = {}, ctx) {
		const n = name(input.name)
		const hostId = await resolveContainerHost(n, input)
		if (hostId !== 'server') assertOwner(ctx)
		await loadBackupMoves().catch(() => {})
		try {
			refuseDestChange(runningBackupMoves(hostId, n))
		} catch (error) {
			throw new RpcError('PRECONDITION_FAILED', error.message)
		}
		const place = await backupPlaceOf(hostId, n)
		const left = currentDest(place, hostId)
		const destIn = String(input.dest ?? '').trim()
		const customize = input.customize === true || destIn === 'system'
		if (customize && !destIn) throw new RpcError('BAD_REQUEST', 'Choose a backup destination')
		const dest = customize ? destIn : hostId
		if (customize) await assertLinuxDest(dest)
		const previous = dest === left ? place.previous : left
		const next = normalizePlace({customize, dest, previous, previousCount: place.previousCount}, hostId)
		const key = placeKey(hostId, n)
		const had = backupPlaces.has(key)
		const prior = backupPlaces.get(key)
		backupPlaces.set(key, next)
		try {
			await saveBackupPlaces()
		} catch (error) {
			if (had) backupPlaces.set(key, prior)
			else backupPlaces.delete(key)
			throw error
		}
		return next
	}
	async function backupDestinations() {
		const rows = [{id: 'system', name: 'System Store', online: true}, {id: 'server', name: 'This server', online: true}]
		for (const agent of await listedAgents()) {
			if (!joinedLinuxDestination(agent)) continue
			rows.push({id: agent.id, name: agent.name || agent.id, online: true})
		}
		return rows
	}
	async function backupDestName(dest) {
		if (dest === 'system') return 'System Store'
		if (!dest || dest === 'server') return 'This server'
		const agent = await destAgent(dest)
		return agent?.name || dest
	}
	async function backupStatus(input = {}, ctx) {
		const n = name(input.name)
		const hostId = await resolveContainerHost(n, input)
		if (hostId !== 'server') assertOwner(ctx)
		const leftovers = await leftoverBackups(hostId, n)
		const place = await backupPlaceOf(hostId, n)
		const dest = currentDest(place, hostId)
		const previousOnline = !place.previous || (await destOnline(place.previous))
		const hostOnline = await destOnline(hostId)
		const noticeOnline = previousOnline && (dest === hostId || hostOnline)
		if (noticeOnline) {
			const latest = await backupPlaceOf(hostId, n)
			const next = normalizePlace({...latest, previousCount: leftovers.length}, hostId)
			backupPlaces.set(placeKey(hostId, n), next)
			await saveBackupPlaces()
		}
		const notice = previousNotice({previousRows: leftovers, previousOnline: noticeOnline, previousCount: place.previousCount})
		return {
			notice,
			destOffline: !(await destOnline(dest)),
			destinations: await backupDestinations(),
			customize: place.customize,
			dest,
			destName: await backupDestName(dest),
			previous: place.previous,
			previousOffline: !!place.previous && !(await destOnline(place.previous)),
			hostGone: await hostIsGone(hostId),
		}
	}
	async function offlineBackupNotes() {
		await loadBackupPlaces().catch(() => {})
		let live = null
		let answered = null
		try {
			const found = await gatherContainers()
			live = new Set(found.rows.map((row) => placeKey(row.hostId || 'server', row.name)))
			answered = found.answered instanceof Set ? found.answered : new Set()
		} catch {
			live = null
			answered = null
		}
		const notes = []
		for (const [key, place] of backupPlaces) {
			const cut = key.indexOf('\0')
			const hostId = cut < 0 ? 'server' : key.slice(0, cut)
			const containerName = cut < 0 ? key : key.slice(cut + 1)
			if (answered?.has(hostId) && live && !live.has(key)) continue
			if (place.customize !== true) continue
			const dest = currentDest(place, hostId)
			if (await destOnline(dest)) continue
			notes.push({id: containerName, name: containerName, kind: 'container', hostId})
		}
		return notes
	}
	async function movePreviousBackups(input = {}, ctx) {
		const n = name(input.name)
		const hostId = await resolveContainerHost(n, input)
		if (hostId !== 'server') assertOwner(ctx)
		const dest = currentDest(await backupPlaceOf(hostId, n), hostId)
		const leftovers = await leftoverBackups(hostId, n)
		const started = []
		for (const row of leftovers) {
			const jobId = await startStoredMove(hostId, n, {file: row.file, source: row.from, dest, mode: 'move', auth: ctx?.auth, wait: false})
			started.push({file: row.file, jobId})
		}
		return {started: started.length}
	}
	let transferJobs = null
	const movingContainers = new Set()
	const heldMovedConnectors = new Map()
	function holdMovedConnector(key) {
		heldMovedConnectors.set(key, (heldMovedConnectors.get(key) || 0) + 1)
	}
	function dropMovedConnectorHold(key) {
		const next = (heldMovedConnectors.get(key) || 0) - 1
		if (next > 0) heldMovedConnectors.set(key, next)
		else heldMovedConnectors.delete(key)
	}
	const heldMovedFinished = new Set()
	function bindJobs(next) {
		transferJobs = next || null
	}
	async function localBackupsAllowed() {
		const projects = ['default', `user-${os.userInfo().uid}`]
		for (const project of projects) {
			try {
				const out = await run(['project', 'get', project, 'restricted.backups'], {timeout: 20_000})
				if (String(out).trim() === 'allow') return true
			} catch {
			}
		}
		return false
	}
	async function ensureLocalBackups() {
		if (await localBackupsAllowed()) return
		try {
			await (allowBackups ?? defaultAllowBackups)()
		} catch {
			if (await localBackupsAllowed()) return
			throw new RpcError('PRECONDITION_FAILED', 'Run machines-add-lxc again on this server so containers can be moved.')
		}
	}
	async function localGuestFeaturesAllowed() {
		const project = `user-${os.userInfo().uid}`
		try {
			const snapshots = await run(['project', 'get', project, 'restricted.snapshots'], {timeout: 20_000})
			const proxy = await run(['project', 'get', project, 'restricted.devices.proxy'], {timeout: 20_000})
			return String(snapshots).trim() === 'allow' && String(proxy).trim() === 'allow'
		} catch {
			return false
		}
	}
	async function ensureLocalGuestFeatures() {
		if (await localGuestFeaturesAllowed()) return
		try {
			await (allowBackups ?? defaultAllowBackups)()
		} catch (error) {
			if (await localGuestFeaturesAllowed()) return
			const text = String(error?.message ?? error).trim()
			const line = text.split('\n').filter(Boolean).pop()
			throw new RpcError('PRECONDITION_FAILED', line || 'helper failed')
		}
		if (await localGuestFeaturesAllowed()) return
		throw new RpcError('PRECONDITION_FAILED', BACKUP_SETUP)
	}
	async function remoteMoveSetupError(host) {
		let who = 'That computer'
		try {
			const agent = (await listedAgents()).find((a) => a.id === host)
			if (agent?.name) who = String(agent.name)
		} catch {
		}
		return new RpcError('PRECONDITION_FAILED', `${who} has to allow container moves. Set it up here, then move again.`)
	}
	async function ensureRemoteBackups(host) {
		if (typeof connector?.prepareAgent === 'function') {
			try {
				await connector.prepareAgent(host)
			} catch {
			}
		}
		try {
			await remoteDo(host, 'lxc-allow-backups', {}, 30_000)
		} catch (error) {
			const msg = String(error?.message ?? error)
			if (/unknown action/i.test(msg)) return
			if (/has to allow container moves|machines-add-lxc|password is required|not allowed|No such file|not installed/i.test(msg)) {
				throw await remoteMoveSetupError(host)
			}
			throw new RpcError('PRECONDITION_FAILED', msg.slice(0, 300))
		}
	}
	function backupSetupError(error) {
		if (/doesn't allow for backup creation/i.test(String(error?.message ?? error))) return new RpcError('PRECONDITION_FAILED', BACKUP_SETUP)
		return null
	}
	async function nixosShareFiles(host, n) {
		if (host === 'server') {
			const root = nixosShare()
			const cfg = await readConfiguration(root, n)
			let cacheConf = ''
			try {
				cacheConf = await readFs(join(configDir(root, n), 'nix-cache.conf'), 'utf8')
			} catch (error) {
				if (error?.code !== 'ENOENT') throw error
			}
			return {configuration: cfg.config, cacheConf}
		}
		const body = remoteJson(await remoteDo(host, 'lxc-read-config', {name: n}, 30_000))
		return {configuration: String(body?.config ?? ''), cacheConf: String(body?.cacheConf ?? '')}
	}
	async function putNixosShare(host, n, files) {
		const configuration = String(files?.configuration ?? '')
		const cacheConf = String(files?.cacheConf ?? '')
		if (host === 'server') {
			const root = nixosShare()
			await ensureConfigDir(root, n)
			if (configuration.trim()) {
				try {
					await writeConfiguration(root, n, configuration)
				} catch {
					const body = configuration.endsWith('\n') ? configuration : `${configuration}\n`
					await writeFs(join(configDir(root, n), 'configuration.nix'), body)
				}
			}
			if (cacheConf.trim()) {
				const text = cacheConf.endsWith('\n') ? cacheConf : `${cacheConf}\n`
				await writeFs(join(configDir(root, n), 'nix-cache.conf'), text)
			}
			return
		}
		const body = {name: n}
		if (configuration) body.configuration = configuration
		if (cacheConf) body.cacheConf = cacheConf
		await remoteDo(host, 'lxc-write-config', body, 60_000)
	}
	async function attachLocalNixosShare(n) {
		const dir = await ensureConfigDir(nixosShare(), n)
		await incus(['config', 'device', 'add', n, 'modc-nixos-config', 'disk', `source=${dir}`, `path=${NIXOS_GUEST_MOUNT}`, 'readonly=true'])
	}
	async function attachMovedFolders(dest, n, preview) {
		const attached = new Map((preview?.storage?.attachments ?? []).map((item) => [item.id, item]))
		for (const item of preview?.lent ?? []) {
			if (item?.kind !== 'folder') continue
			const source = String(attached.get(item.id)?.path ?? '').replace(/\/+$/, '')
			const guestPath = String(item.guestPath ?? '')
			const device = String(item.device ?? '')
			if (!source.startsWith('/') || !guestPath.startsWith('/') || !device) continue
			if (dest === 'server') await incus(['config', 'device', 'add', n, device, 'disk', `source=${source}`, `path=${guestPath}`])
			else await remoteDo(dest, 'lxc-disk-add', {name: n, device, source, path: guestPath}, 60_000)
		}
	}
	async function openHostBackup(file, asName) {
		const dir = serverCopyDir(file)
		const work = await mkdtemp(join(dir, '.restore-'))
		const tmp = join(work, file)
		try {
			await copyFile(join(dir, file), tmp)
			const share = await scrubInstanceBackup(tmp)
			await importInstanceBackup(tmp, asName)
			return share
		} finally {
			await rm(work, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function importInstanceBackup(file, asName) {
		const plan = await planInstanceImport(file)
		if (!plan?.alias || !plan?.image) throw new RpcError('BAD_GATEWAY', 'That backup can’t be opened on this computer')
		try {
			await incus(['image', 'import', plan.image, '--alias', plan.alias], {timeout: 60 * 60_000})
			const args = ['init', plan.alias, asName]
			for (const cfg of plan.configs || []) {
				if (typeof cfg === 'string' && cfg && !cfg.includes('\n') && !cfg.startsWith('volatile.')) args.push('--config', cfg)
			}
			if (typeof plan.disk === 'string' && plan.disk) args.push('--device', `root,size=${plan.disk}`)
			await incus(args, {timeout: 60 * 60_000})
			try {
				await adoptLanIdentity(asName)
			} catch (error) {
				await incus(['delete', asName, '--force']).catch(() => {})
				await dropMacvlan(macvlanName(asName))
				throw error
			}
		} finally {
			await incus(['image', 'delete', plan.alias]).catch(() => {})
			await rm(plan.image, {force: true}).catch(() => {})
		}
	}
	async function move(input = {}, ctx) {
		const mode = String(input.mode ?? '')
		if (mode !== 'offline' && mode !== 'live') throw new RpcError('BAD_REQUEST', 'Choose Offline or Live')
		const n = name(input.name)
		const source = await containerHost(n, input.hostId)
		const dest = normalizeHostId(input.toHostId)
		if (dest === source) throw new RpcError('BAD_REQUEST', `${n} is already on that computer`)
		const moveKey = `${source}\0${n}`
		if (movingContainers.has(moveKey)) throw new RpcError('CONFLICT', `${n} is already moving`)
		movingContainers.add(moveKey)
		const holdKey = `${dest}\0${n}`
		holdMovedConnector(holdKey)
		const gate = startGate()
		const choice = input?.choice
		let preview
		try {
			preview = await movePreview({...input, resourceSequence: input.resourceSequence})
			if (mode === 'live' && !preview.live.ok) throw new RpcError('PRECONDITION_FAILED', preview.live.reason || 'That computer can’t take this container while it is running')
			if (mode === 'offline' && !preview.offline.ok) throw new RpcError('PRECONDITION_FAILED', preview.offline.warnings[0] || 'That computer can’t take this container')
		if (resourceGate && !input.resourceResume && !input.resourceSequence) {
			const row = (await list()).find((c) => c.name === n)
			input.resourceJob = await resourceGate.hold(containerMoveProposal({guestBytes: containerBytes(row), sourceId: source === 'server' ? 'server' : source, destId: dest === 'server' ? 'server' : dest}), () => move({...input, resourceResume: true}, ctx))
		}
			if ((choice === 'start' || choice === 'copy' || choice === 'relocate') && preview.lent?.length && preview.storage?.ready !== true) {
				const reason = preview.storage?.rows?.find((row) => row.reason)?.reason
				throw new RpcError('PRECONDITION_FAILED', reason || 'The new computer isn’t ready for that yet.')
			}
		} catch (error) {
			movingContainers.delete(moveKey)
			dropMovedConnectorHold(holdKey)
			if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
			throw error
		}
		const work = (async () => {
		const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
		const file = `${n}--${stamp}.tar.gz`
		const useScratch = input.useScratch === true || jobUsesScratch(input.resourceJob)
		if (useScratch) {
			const work = await scratchWork()
			if (!work) throw new RpcError('PRECONDITION_FAILED', 'Scratch is needed for this move, and no scratch place is ready.')
			if (work.kind === 'joined') moveScratchRemote.set(file, work)
			else {
				await mkdir(work.dir, {recursive: true, mode: 0o700})
				moveCopyDirs.set(file, work.dir)
			}
		}
		let backedUp = false
		let restored = false
		let sent = false
		let frozen = false
		let connectorMoved = false
		let movedOk = false
		let jobId = null
		const copied = []
		const note = async (step, done = 0, total = 0) => {
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctx?.auth, jobId, done, total, step).catch(() => {})
		}
		const settle = async (ok, error) => {
			if (!jobId || !transferJobs?.finish) return
			const id = jobId
			jobId = null
			await transferJobs.finish(ctx?.auth, id, ok, error ? String(error.message || error) : undefined).catch(() => {})
		}
		const freeze = async (host) => {
			if (host === 'server') await incus(['pause', n], {timeout: 60_000})
			else await remoteDo(host, 'lxc-pause', {name: n}, 60_000)
		}
		const wake = async (host) => {
			if (host === 'server') {
				await incus(['start', n])
				await afterLocalStart(n)
			} else await remoteDo(host, 'lxc-start', {name: n}, 120_000)
		}
		try {
			if (transferJobs?.begin) {
				const started = await transferJobs.begin(ctx?.auth, n)
				jobId = started?.id || null
			}
			gate.release({name: n, hostId: dest, jobId})
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === source)
			const wasRunning = row?.status === 'running'
			if (source === 'server' || dest === 'server') await ensureLocalBackups()
			if (source !== 'server') await ensureRemoteBackups(source)
			if (dest !== 'server') await ensureRemoteBackups(dest)
			const nixos = row?.nixos === true
			const share = nixos ? await nixosShareFiles(source, n) : null
			const sourceLan = lanMetaFrom(await containerRecord(n, source))
			if (sourceLan.lanIdentity) {
				if (dest === 'server') await assertLanIdentityCreate(n)
				else await assertLanIdentityCreate(n, await remoteHostStatus({connector, agents: await listedAgents(), hostId: dest}))
			}
			if (wasRunning && mode === 'live') {
				await note('Pausing it')
				await freeze(source)
				frozen = true
			} else if (wasRunning) {
				await note('Stopping it')
				if (source === 'server') await incus(['stop', n, '--timeout', '60'], {timeout: 90_000})
				else await remoteDo(source, 'lxc-stop', {name: n}, 120_000)
			}
			await note('Saving a copy')
			if (source === 'server') {
				const remote = moveScratchRemote.get(file)
				if (remote) await streamExportToJoined(n, file, remote)
				else {
					const dir = serverCopyDir(file)
					await mkdir(dir, {recursive: true, mode: 0o700})
					await incus(['export', n, join(dir, file), '--instance-only'], {timeout: 60 * 60_000})
				}
			} else {
				await remoteDo(source, 'lxc-backup', {name: n, file}, 30 * 60_000)
			}
			backedUp = true
			let sharePath = null
			if (nixos && share && dest !== 'server') {
				const written = remoteJson(await remoteDo(dest, 'lxc-write-config', {
					name: n,
					...(share.configuration ? {configuration: share.configuration} : {}),
					...(share.cacheConf ? {cacheConf: share.cacheConf} : {}),
				}, 60_000))
				sharePath = typeof written?.path === 'string' ? written.path : null
			} else if (nixos && share) {
				await putNixosShare(dest, n, share)
			}
			if (source === 'server' && moveScratchRemote.has(file)) {
				const remote = moveScratchRemote.get(file)
				await remote.scrub(file, sharePath)
				const size = await remote.stat(file)
				const hash = createHash('sha256')
				let offset = 0
				while (offset < size) {
					const chunk = await remote.readChunk(file, offset, Math.min(MOVE_CHUNK, size - offset))
					if (!chunk.length) throw new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
					hash.update(chunk)
					offset += chunk.length
				}
				await remote.writeChunk(`${file}.sha256`, 0, `${hash.digest('hex')}\n`)
			} else if (source === 'server') {
				await scrubInstanceBackup(join(serverCopyDir(file), file), sharePath)
				await writeContainerHash(serverCopyDir(file), file)
			}
			await note('Sending')
			await relayContainerBackup(source, dest, file, (done, total) => note(done === total ? 'Verifying' : 'Sending', done, total))
			sent = true
			await note('Opening it there')
			if (dest === 'server') {
				const hadShare = await openHostBackup(file, n)
				if (nixos || hadShare) await attachLocalNixosShare(n)
			} else {
				await remoteDo(dest, 'lxc-restore-backup', {file, as: n}, 30 * 60_000)
			}
			restored = true
			if (choice === 'copy') {
				await note('Copying the folders')
				await copyLentFolders({
					choice,
					lent: preview.lent,
					attachments: preview.storage?.attachments,
					sourceHost: source,
					destHost: dest,
					call: (host, verb, args) => remoteDo(host, verb, args, 60 * 60_000),
					onBytes: (done, total) => note('Copying the folders', done, total),
					copied,
				})
			}
			if (choice === 'copy' || choice === 'relocate') await attachMovedFolders(dest, n, preview)
			if (wasRunning && mode === 'live') await wake(dest)
			frozen = false
			if (typeof connector?.retargetContainerHost === 'function') {
				connectorMoved = true
				await connector.retargetContainerHost(n, source, dest)
			}
			if (source === 'server') {
				const lan = await localLanMeta(n)
				await incus(['delete', n, '--force'])
				if (lan.lanIdentity) await dropMacvlan(lan.lanMacvlan || macvlanName(n))
			} else await remoteDo(source, 'lxc-delete', {name: n}, 120_000)
			const fromPace = containerPaceId(n, source)
			const toPace = containerPaceId(n, dest)
			if (fromPace && toPace && fromPace !== toPace) await pace?.retarget?.(fromPace, toPace).catch(() => {})
			await settle(true)
			movedOk = true
			heldMovedFinished.add(holdKey)
			return {name: n, hostId: dest}
		} catch (error) {
			const chosen = choice === 'start' || choice === 'copy' || choice === 'relocate'
			if (choice === 'copy') await clearCopiedFolders(dest, copied, (host, verb, args) => remoteDo(host, verb, args, 60_000))
			if (connectorMoved && typeof connector?.retargetContainerHost === 'function') {
				try {
					await connector.retargetContainerHost(n, dest, source)
					connectorMoved = false
				} catch {
					// Keep the hold. The connector host was not saved back to the source.
				}
			}
			if (restored && dest !== 'server') await remoteDo(dest, 'lxc-delete', {name: n}, 120_000).catch(() => {})
			if (restored && dest === 'server') {
				const lan = await localLanMeta(n)
				await incus(['delete', n, '--force']).catch(() => {})
				if (lan.lanIdentity) await dropMacvlan(lan.lanMacvlan || macvlanName(n))
			}
			if (frozen) await wake(source).catch(() => {})
			else if (chosen && (copied.length || restored || sent)) await wake(source).catch(() => {})
			await settle(false, error)
			throw backupSetupError(error) ?? (error instanceof RpcError ? error : new RpcError('BAD_GATEWAY', String(error?.message ?? error).slice(0, 300)))
		} finally {
			movingContainers.delete(moveKey)
			if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
			if (!movedOk && !connectorMoved) dropMovedConnectorHold(holdKey)
			if (backedUp) {
				if (movedOk || !useScratch) await dropContainerBackup(source, file)
				await dropContainerBackup(dest, file)
			}
			if (useScratch && moveCopyDirs.has(file)) moveCopyDirs.delete(file)
		}
		})()
		work.catch((error) => gate.fail(error))
		return handOff(ctx, work, gate.ready)
	}

	function sameList(have, want) {
		return have.length === want.length && have.every((item, index) => item === want[index])
	}
	function expectedList(value) {
		return (Array.isArray(value) ? value : []).map((item) => String(item ?? '').replace(/\/+$/, '')).filter(Boolean).sort()
	}
	async function moveCancel(input = {}) {
		const n = name(input.name)
		const source = await containerHost(n, input.hostId)
		const expected = input?.expected && typeof input.expected === 'object' ? input.expected : {}
		try {
			if (source === 'server') await incus(['start', n])
			else await remoteDo(source, 'lxc-start', {name: n}, 120_000)
		} catch (error) {
			if (!/already running|already active/i.test(String(error?.message ?? error))) return {ok: false}
		}
		if (source === 'server') await afterLocalStart(n)
		const record = await containerRecord(n, source)
		const lent = previewStorage({
			kind: 'container',
			devices: hostDisks(record).filter((disk) => disk.name !== 'modc-nixos-config' && disk.path !== '/modc/nixos-config'),
		}).lent
		const havePaths = lent.map((item) => item.path).sort()
		const hostOk = !expected.hostId || expected.hostId === source
		return {ok: hostOk && sameList(havePaths, expectedList(expected.paths))}
	}

	async function applyNixosConfig(input = {}) {
		const n = name(input.name)
		if (input.config !== undefined && input.config !== null) await setNixosConfig({name: n, config: input.config, hostId: input.hostId})
		else await requireNixosContainer(n, input.hostId)
		return power('restart')(input)
	}

	return {
		ready,
		bindJobs,
		retryBackupTransfer,
		offlineBackupNotes,
		orphanedBackups,
		orphanedBackupNotes,
		hashMismatches,
		hashMismatchNotes,
		restoreOrphaned,
		deleteOrphaned,
		containerNames() {
			return knownContainers ? new Set(knownContainers) : null
		},
		forgetHostGuests,
		async previewHostGuests(hostId) {
			try {
				return await readHostGuests(normalizeHostId(hostId))
			} catch {
				return null
			}
		},
		shellFor,
		writeFile,
		statFile,
		pullToDisk,
		pushFromDisk,
		acceptUpload,
		openDownload,
		copyOutTo,
		copyInside,
		carry,
		pushServerFile,
		removeGuest,
		parseContainerPath,
		// A template import started from a file: null once it's done (or never started), else how it's going.
		templateImport: (t) => imports.get(t) ?? null,
		async movePlan(input = {}) {
			const n = name(input.name)
			const source = await containerHost(n, input.hostId)
			const dest = normalizeHostId(input.toHostId)
			const row = (await list()).find((c) => c.name === n && (c.hostId || 'server') === source)
			const guestBytes = containerBytes(row)
			const plain = moveClaims({guestBytes, sourceId: source === 'server' ? 'server' : source, destId: dest === 'server' ? 'server' : dest})
			const place = scratchPlace()
			return {
				kind: 'container',
				name: n,
				hostId: source,
				toHostId: dest,
				mode: input.mode || 'offline',
				plainSteps: plain.steps ?? [],
				scratchSteps: place ? (moveWorkClaims({guestBytes, sourceId: source === 'server' ? 'server' : source, destId: dest === 'server' ? 'server' : dest, scratch: place, needed: true}).steps ?? []) : [],
			}
		},
		procedures: {
			'containers.status': {kind: 'query', run: status},
			'containers.hostStatus': {kind: 'query', run: hostStatus},
			'containers.list': {kind: 'query', run: list},
			'containers.images': {kind: 'query', run: (input) => images(input ?? {})},
			'containers.templates': {kind: 'query', run: templates},
			'containers.stats': {kind: 'query', run: stats},
			'containers.backups': {kind: 'query', run: (input, ctx) => backups(input ?? {}, ctx)},
			'containers.orphanedBackups': {kind: 'query', run: () => orphanedBackups()},
			'containers.hashMismatches': {kind: 'query', run: () => hashMismatches()},
			'containers.retryBackupHash': {kind: 'mutation', run: retryBackupHash},
			'containers.deleteBackupHash': {kind: 'mutation', run: deleteBackupHash},
			'containers.fetchBackupCopy': {kind: 'mutation', run: fetchBackupCopy},
			'containers.files': {kind: 'query', run: listDir},
			'containers.rename': {kind: 'mutation', run: renamePath},
			'containers.trash': {kind: 'mutation', run: trashPath},
			'containers.mkdir': {kind: 'mutation', run: makeDir},
			'containers.create': {kind: 'mutation', run: create},
			'containers.start': {kind: 'mutation', run: power('start')},
			'containers.pause': {kind: 'mutation', run: power('pause')},
			'containers.stop': {kind: 'mutation', run: power('stop')},
			'containers.restart': {kind: 'mutation', run: power('restart')},
			'containers.forceStop': {kind: 'mutation', run: power('forceStop')},
			'containers.delete': {kind: 'mutation', run: (input, ctx) => remove({...input, force: false}, ctx)},
			'containers.snapshot': {kind: 'mutation', run: snapshot('create')},
			'containers.restoreSnapshot': {kind: 'mutation', run: snapshot('restore')},
			'containers.deleteSnapshot': {kind: 'mutation', run: snapshot('delete')},
			'containers.addPort': {kind: 'mutation', run: addPort},
			'containers.removePort': {kind: 'mutation', run: removePort},
			'containers.setResources': {kind: 'mutation', run: setResources},
			'containers.setOptions': {kind: 'mutation', run: setOptions},
			'containers.clone': {kind: 'mutation', run: clone},
			'containers.movePreview': {kind: 'query', run: movePreview},
			'containers.move': {kind: 'mutation', run: move},
			'containers.moveCancel': {kind: 'mutation', run: moveCancel},
			'containers.saveTemplate': {kind: 'mutation', run: saveTemplate},
			'containers.deleteTemplate': {kind: 'mutation', run: deleteTemplate},
			'containers.backup': {kind: 'mutation', run: backup},
			'containers.restoreBackup': {kind: 'mutation', run: restoreBackup},
			'containers.restoreOrphaned': {kind: 'mutation', run: restoreOrphaned},
			'containers.deleteOrphaned': {kind: 'mutation', run: deleteOrphaned},
			'containers.deleteBackup': {kind: 'mutation', run: deleteBackup},
			'containers.setBackupPlace': {kind: 'mutation', run: setBackupPlace},
			'containers.backupStatus': {kind: 'query', run: backupStatus},
			'containers.movePreviousBackups': {kind: 'mutation', run: movePreviousBackups},
			'containers.setRootPassword': {kind: 'mutation', run: setRootPassword},
			'containers.installConnector': {kind: 'mutation', run: installConnector},
			'containers.templateFiles': {kind: 'query', run: templateFiles},
			'containers.importTemplate': {kind: 'mutation', run: importTemplate},
			'containers.downloadTemplate': {kind: 'mutation', run: downloadTemplate},
			'containers.nixosConfig': {kind: 'query', run: nixosConfig},
			'containers.setNixosConfig': {kind: 'mutation', run: setNixosConfig},
			'containers.applyNixosConfig': {kind: 'mutation', run: applyNixosConfig},
		},
	}
}
