import {writeAtomic} from './atomic.mjs'
import {currentDest, destinationOffline, isServerDest, joinedLinuxDestination, listedBackups, normalizePlace, previousNotice, refuseDestChange, refuseRestore, sameBackupSpot} from './backupDest.mjs'
import {accountNotice} from './toasts.mjs'
import {retryLink, TOAST_LIFE_MS} from './transferRules.mjs'
import {AsyncLocalStorage} from 'node:async_hooks'
import {createKeyedLock} from './locks.mjs'
import {execFile, spawn} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import {constants, createReadStream, createWriteStream} from 'node:fs'
import {access, copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, statfs, stat, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {basename, dirname, join} from 'node:path'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {fileURLToPath} from 'node:url'

import {fetchErrorMessage, httpDownloadErrorMessage, isNetworkError} from './fetch-error.mjs'
import {connectorAllowList, connectorCloudInit, connectorKind, defaultConnectorAbilities, guestConnectorDialRefresh, guestConnectorExec, guestConnectorPrep, guestConnectorReadyCommand, guestDefaultGateway, guestDialAddress, guestGatewayFromIpRoute, guestOwnAddresses, guestReachableUrl, imageForExisting, isNixosGuest, nixosGuestBootstrap, nixosGuestExec, omarchyGuestAgentSeedCommand, readUntilGateway} from './guest-install.mjs'
import {PUBLIC_KEY, cloudMetaData, cloudUserData, hostnameFor, isWindowsClientLabel, isWindowsLabel, omarchySeedFiles, windowsAnswerFile} from './machine-media.mjs'
import {alpineGuest, alpineMdnsOffCommands, ethernetLanLink, guestHostnameAllowed, lanIdentityWanted, linuxMdnsOffCommands, macvtapName, vmNicXml, windowsMdnsOffCommands} from './guest-lan.mjs'
import {createQemuAgent} from './qemu-agent.mjs'
import {pointerLayoutCommand, pointerSpans} from './pointerLayout.mjs'
import {remoteGuestAgentRun} from './remote-guest-agent.mjs'
import {RpcError} from './rpc.mjs'
import {backupClaims, createWorkClaims, likeKindClaims, moveClaims, moveWorkClaims, resizeClaims, restoreClaims, startClaims, vmCreateClaims} from './resource/claims.mjs'
import {copyAcross, deleteScratchFile, openScratchWork} from './resource/scratch-files.mjs'
import {inspectDiskImage} from './machine-disk-image.mjs'
import {createDiskPlaces, SYSTEM_PLACE} from './disk-places.mjs'
import {hostdevXml, listHostUsb, parseUsbLive} from './usb.mjs'
import {stoppedMessage} from './exec-error.mjs'
import {checkLink, fileNameFor, listDownloads, startDownload} from './download.mjs'
import {nixCacheConfText, readNixCache} from './nix-cache.mjs'
import {configDir, ensureConfigDir, readConfiguration, validateNixosConfig, writeCacheFragment, writeConfiguration} from './nixos-config.mjs'
import {handOff, startGate} from './guest-handoff.mjs'
import {buildMovePreview, combineLiveCapabilities, connectorEndsCurrent, estimateVmBackupBytes, sessionLiveCapability} from './guest-move.mjs'
import {previewStorage} from './moveWalk.mjs'
import {askRecordedStorage, clearCopiedFolders, copyLentFolders, localStorageBody, reportCheckedStorage, usbFields} from './moveReady.mjs'
import {refusedMount} from './apps.mjs'

export const CATALOG_URL = 'https://raw.githubusercontent.com/MyOwnDataCenter/app-store/main/machines/catalog.json'
const BUNDLED_CATALOG = fileURLToPath(new URL('./machine-catalog.json', import.meta.url))
const CATALOG_TTL = 6 * 60 * 60 * 1000
const ADDRESS_TTL_MS = 20_000

// The IPv4 addresses `virsh domifaddr --source agent` lists, without loopback or link-local ones.
export function agentIpv4(out) {
	return [...new Set([...String(out ?? '').matchAll(/ipv4\s+(\d{1,3}(?:\.\d{1,3}){3})\//g)].map((x) => x[1]))].filter((ip) => !ip.startsWith('127.') && !ip.startsWith('169.254.'))
}
export const PORT_MIN = 40_000
export const PORT_MAX = 49_999
const LIBVIRT = 'qemu:///session'
const LAN_HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const WIRED_NEEDED = 'A wired connection is needed.'
const LAN_HELPER_NEEDED = 'To give its VMs their own address, run the connector installer again on that computer with storage or containers allowed.'
const ID = /^[a-f0-9]{8}$/
const SCREEN_ID = /^([a-f0-9]{8})(?:\.([2-4]))?$/
export const MONITOR_MAX = 4

const VIDEO_DEVICE = {vga: 'VGA', bochs: 'bochs-display', virtio: 'virtio-vga', qxl: 'qxl-vga', cirrus: 'cirrus-vga'}
const HEADS_FALLBACK = ['virtio', 'qxl']

function reportedHeads(status, videos) {
	const list = Array.isArray(videos) ? videos : []
	const known = (name) => list.includes(name) && VIDEO_DEVICE[name]
	if (Array.isArray(status?.multiHeadModels)) return status.multiHeadModels.filter(known)
	return HEADS_FALLBACK.filter(known)
}

export function monitorCount(m) {
	const n = m?.monitors
	return Number.isInteger(n) && n >= 1 && n <= MONITOR_MAX ? n : 1
}

export function parseScreen(raw) {
	const hit = SCREEN_ID.exec(String(raw ?? ''))
	if (!hit) return null
	return {id: hit[1], monitor: hit[2] ? Number(hit[2]) : 1}
}

export function vncSockName(monitor) {
	return monitor <= 1 ? 'vnc.sock' : `vnc-${monitor - 1}.sock`
}

function takeMonitors(input) {
	if (input?.monitors == null || input.monitors === '') return 1
	const n = input.monitors
	if (!Number.isInteger(n) || n < 1 || n > MONITOR_MAX) throw new RpcError('BAD_REQUEST', 'Monitors must be between 1 and 4')
	return n
}

function applyMonitors(m, count, videos, multiHead) {
	if (count <= 1) {
		delete m.monitors
		return
	}
	const capable = (Array.isArray(multiHead) ? multiHead : []).filter((v) => videos.includes(v) && VIDEO_DEVICE[v])
	const current = m.layout?.video
	if (current && capable.includes(current)) {
		m.monitors = count
		return
	}
	const pick = capable[0]
	if (!pick) throw new RpcError('BAD_REQUEST', 'Extra monitors need a display that can show more than one, and this computer doesn’t have one')
	m.layout.video = pick
	m.monitors = count
}

async function fileSha256(path) {
	const hash = createHash('sha256')
	await pipeline(createReadStream(path), hash)
	return hash.digest('hex')
}

async function cachedPinMatches(target, expected) {
	const stamp = `${target}.sha256`
	const stamped = await readFile(stamp, 'utf8').then((text) => text.trim().toLowerCase(), () => '')
	if (stamped === expected) return true
	if (stamped) return false
	const hash = createHash('sha256')
	await pipeline(createReadStream(target), hash)
	const got = hash.digest('hex')
	if (got !== expected) return false
	await writeFile(stamp, `${got}\n`, {mode: 0o600})
	return true
}

function execP(cmd, args, {input, cwd, timeout = 120_000} = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(cmd, args, {cwd, timeout, maxBuffer: 8 * 1024 * 1024, env: {...process.env, LC_ALL: 'C'}}, (error, stdout, stderr) => {
			if (error) {
				error.message = stoppedMessage(`${cmd} ${args[0] ?? ''}`.trim(), error, timeout) ?? `${cmd} ${args[0] ?? ''}: ${(stderr || error.message).toString().trim().split('\n').slice(-2).join(' ')}`
				return reject(error)
			}
			resolve(stdout.toString())
		})
		if (input !== undefined) child.stdin.end(input)
	})
}

const xml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;'})[c])
const NIXOS_CONFIG_SHARE_TARGET = 'modc-nixos-config'
const NIXOS_CONFIG_FS_SOURCE = 'nixos-config'
export function nixosConfigFilesystemXml(sourceDir) {
	return `<filesystem type='mount' accessmode='passthrough'>
  <driver type='path' wrpolicy='immediate'/>
  <source dir='${xml(sourceDir)}'/>
  <target dir='${NIXOS_CONFIG_SHARE_TARGET}'/>
  <readonly/>
</filesystem>`
}
function xmlChars(s) {
	for (const ch of String(s)) {
		const c = ch.codePointAt(0)
		if (c === 0x9 || c === 0xa || c === 0xd) continue
		if (c >= 0x20 && c <= 0xd7ff) continue
		if (c >= 0xe000 && c <= 0xfffd) continue
		if (c >= 0x10000 && c <= 0x10ffff) continue
		return false
	}
	return true
}
const UNIT_BYTES = {B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4}
export function backupProgress(info) {
	const m = /Data processed:\s+([\d.]+)\s*(\w+)[\s\S]*Data total:\s+([\d.]+)\s*(\w+)/.exec(info)
	if (!m || !UNIT_BYTES[m[2]] || !UNIT_BYTES[m[4]]) return null
	return Math.min(90, Math.round(((Number(m[1]) * UNIT_BYTES[m[2]]) / Math.max(1, Number(m[3]) * UNIT_BYTES[m[4]])) * 90))
}
const hostArch = () => (os.arch() === 'arm64' ? 'arm64' : 'amd64')

export function findChecksum(text, file, algorithm) {
	const len = algorithm === 'sha512' ? 128 : 64
	for (const raw of text.split('\n')) {
		const line = raw.trim()
		let m = /^([0-9a-fA-F]+)\s+\*?(.+)$/.exec(line)
		if (m && basename(m[2].trim()) === file && m[1].length === len) return m[1].toLowerCase()
		m = /^SHA\d+\s*\((.+)\)\s*=\s*([0-9a-fA-F]+)$/.exec(line)
		if (m && basename(m[1]) === file && m[2].length === len) return m[2].toLowerCase()
	}
	return null
}

function acceptCatalogImage(i) {
	return (
		i &&
		/^[a-z0-9][a-z0-9.-]{1,63}$/.test(i.id) &&
		typeof i.name === 'string' &&
		/^https:\/\//.test(i.url) &&
		((/^https:\/\//.test(i.checksums?.url ?? '') && ['sha256', 'sha512'].includes(i.checksums?.algorithm)) || /^[0-9a-f]{64}$/i.test(i.sha256 ?? '')) &&
		['amd64', 'arm64'].includes(i.arch) &&
		(i.kind === 'cloud' || (i.kind === 'iso' && (i.install === 'omarchy' || i.install === 'manual')))
	)
}

function validCatalog(data) {
	if (!data || data.version !== 1 || !Array.isArray(data.images)) return null
	const extra = (Array.isArray(data.encryptedImages) ? data.encryptedImages : []).filter(acceptCatalogImage)
	const seen = new Set()
	const ok = []
	const take = (image) => {
		if (seen.has(image.id)) return
		seen.add(image.id)
		ok.push(image)
	}
	for (const image of data.images) {
		if (!acceptCatalogImage(image)) continue
		for (const encrypted of extra) if (encrypted.name === image.name) take(encrypted)
		if (extra.some((encrypted) => encrypted.id === image.id)) continue
		take(image)
	}
	for (const encrypted of extra) take(encrypted)
	return ok.length ? ok : null
}

function catalogInstallKind(img) {
	if (img?.kind === 'windows') return 'windows'
	if (img?.kind === 'iso') return img.install === 'omarchy' ? 'omarchy' : 'manual'
	return 'cloud'
}

function diskEncryptionRequired(img, kind) {
	return kind === 'omarchy' && img?.requiresDiskEncryption === true
}

function requireDiskEncryptionPassword(input) {
	const password = String(input?.encryptionPassword ?? '')
	if (password.length < 1 || password.length > 256 || /[\x00-\x1f\x7f]/.test(password)) throw new RpcError('BAD_REQUEST', 'Enter a disk encryption password')
	return password
}

export function minDiskGb(kind, img) {
	const catalogMin = Number(img?.minDiskGb)
	if (Number.isInteger(catalogMin) && catalogMin >= 1 && catalogMin <= 4096) return catalogMin
	if (kind === 'windows') return 64
	if (kind === 'omarchy' || img?.kind === 'iso') return 20
	return 4
}

// The server's boot id: it changes every time the host boots (libvirt's domain ids start again from 1).
const hostBootId = () => readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((t) => t.trim() || null, () => null)

export function createMachines({dataDir, catalogUrl = CATALOG_URL, fetchImpl = fetch, run = execP, kvmDevice = '/dev/kvm', bundledCatalog = BUNDLED_CATALOG, files = null, arch = hostArch(), statsIntervalMs = 1_000, seriesIntervalMs = 10_000, watchIdleMs = 15_000, catalogTtlMs = CATALOG_TTL, connector, qemuAgent = createQemuAgent, connectorEnrollTimeoutMs = 10 * 60 * 1000, connectorAgentWaitMs = 60 * 60 * 1000, isOwner = () => true, usbReleased = null, taskActor = () => null, forgetGuests = null, pace = null, systemStore = null, resourceGate = null, resourceScratch = null, resourceScratchSecret = null, resourceFacts = null, mountScratchNas = null, shutdownGraceMs = 180_000, shutdownLongGraceMs = 600_000, shutdownPollMs = 2_000, bootId = hostBootId, serverHostname = () => os.hostname(), diskPlaces = null}) {
	const base = join(dataDir, 'machines')
	const imagesDir = join(base, 'images')
	const vmsDir = join(base, 'vms')
	const stateFile = join(base, 'machines.json')
	const virsh = (...args) => run('virsh', ['-c', LIBVIRT, ...args])
	const domain = (id) => `omarchy-${id}`
	const lanHelper = (verb, args) => run('sudo', ['-n', LAN_HELPER, verb, ...args])
	async function currentLanLink() {
		let route = ''
		try {
			route = String(await run('ip', ['-o', 'route', 'show', 'default']))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const iface = /^default\b.*\bdev\s+(\S+)/m.exec(route)?.[1]
		if (!iface) return {ok: false, reason: WIRED_NEEDED}
		let links
		try {
			links = JSON.parse(await run('ip', ['-j', 'link', 'show', 'dev', iface]))
		} catch {
			return {ok: false, reason: WIRED_NEEDED}
		}
		const link = Array.isArray(links) ? links.find((row) => row?.ifname === iface) ?? links[0] : null
		const type = link?.link_type === 'ether' ? 1 : Number(link?.type) || 0
		let wireless = false
		try {
			wireless = /\bwifi\b/i.test(String(await run('ip', ['-d', 'link', 'show', 'dev', iface])))
		} catch {
			wireless = false
		}
		if (!wireless) {
			try {
				await run('ls', [`/sys/class/net/${iface}/wireless`])
				wireless = true
			} catch {
				wireless = false
			}
		}
		if (!wireless) {
			try {
				const info = String(await run('iw', ['dev', iface, 'info']))
				wireless = /^\s*Interface\s+\S+/m.test(info) || /\btype\s+(managed|AP|IBSS|mesh point)\b/.test(info)
			} catch {
				wireless = false
			}
		}
		return ethernetLanLink({iface, type, wireless})
	}
	function publishedHostname(name, id) {
		return hostnameFor(name, id)
	}
	function hostnameTaken(published, host) {
		const server = String(host ?? '')
		if (!server) return false
		return !guestHostnameAllowed(published, server) || !guestHostnameAllowed(published, server.split('.')[0])
	}
	// A copy with its own address is on your network directly, as a new VM with one would be: the owner's call.
	function requireOwnerForLan(source, ctx) {
		if (lanIdentityWanted(source?.lanIdentity) && !isOwner(ctx)) throw new RpcError('FORBIDDEN', 'Only the server’s owner can give a virtual machine its own address on the network')
	}
	async function assertLanIdentityCreate(input, name, id, remoteStatus = null) {
		if (!lanIdentityWanted(input?.lanIdentity)) return false
		const published = publishedHostname(name, id)
		if (hostnameTaken(published, serverHostname())) throw new RpcError('PRECONDITION_FAILED', 'A guest cannot use this server’s name.')
		if (remoteStatus) {
			if (remoteStatus.wiredLan !== true) throw new RpcError('PRECONDITION_FAILED', WIRED_NEEDED)
			if (remoteStatus.lanHelper === false) throw new RpcError('PRECONDITION_FAILED', LAN_HELPER_NEEDED)
			if (hostnameTaken(published, remoteStatus.hostname)) throw new RpcError('PRECONDITION_FAILED', 'A guest cannot use this server’s name.')
			return true
		}
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
		return true
	}
	async function ensureMacvtap(m) {
		if (!lanIdentityWanted(m?.lanIdentity) || hostOf(m) !== 'server') return
		const tap = macvtapName(m.id)
		const mac = m.mac ? String(m.mac).toLowerCase() : ''
		try {
			const shown = String((await run('ip', ['link', 'show', 'dev', tap])) ?? '')
			// Reused only while it still carries the VM's MAC (the MAC can change in Settings); otherwise the
			// helper sets it, since a macvtap delivers by destination MAC.
			const have = /link\/ether\s+([0-9a-f:]{17})/i.exec(shown)?.[1]?.toLowerCase() ?? ''
			if (!mac || have === mac) {
				m.lanTap = tap
				return
			}
		} catch {}
		const link = await currentLanLink()
		if (!link.ok) throw new RpcError('PRECONDITION_FAILED', link.reason)
		// With the VM's own MAC: a macvtap delivers by destination MAC.
		await lanHelper('lan-macvtap-add', [link.iface, tap, os.userInfo().username, ...(mac ? [mac] : [])])
		m.lanTap = tap
	}
	async function dropLocalMacvtap(id) {
		await lanHelper('lan-macvtap-del', [macvtapName(id)]).catch(() => {})
	}
	async function dropMacvtap(m) {
		if (!lanIdentityWanted(m?.lanIdentity) || hostOf(m) !== 'server') return
		await dropLocalMacvtap(m.id)
	}

	let machines = []
	let guestTracesSwept = false
	let loaded = false
	const orphanRestoring = new Set()
	const busy = new Map()
	const lock = createKeyedLock()
	const isBusy = (id) => busy.has(id) && !busy.get(id).settling
	const downloads = new Map()
	const imageWaiters = new Map()
	const imageReaders = new Map()
	const imageIdle = new Map()
	const beginImageRead = (path) => imageReaders.set(path, (imageReaders.get(path) ?? 0) + 1)
	const endImageRead = (path) => {
		const left = (imageReaders.get(path) ?? 1) - 1
		if (left > 0) {
			imageReaders.set(path, left)
			return
		}
		imageReaders.delete(path)
		const waiters = imageIdle.get(path) ?? []
		imageIdle.delete(path)
		for (const resolve of waiters) resolve()
	}
	const waitUntilImageIdle = (path) => {
		if ((imageReaders.get(path) ?? 0) === 0) return
		return new Promise((resolve) => {
			const waiters = imageIdle.get(path) ?? []
			waiters.push(resolve)
			imageIdle.set(path, waiters)
		})
	}
	const failedImages = new Map()
	let catalog = {at: 0, images: null}

	const ready = (async () => {
		await mkdir(imagesDir, {recursive: true, mode: 0o700})
		await mkdir(vmsDir, {recursive: true, mode: 0o700})
		try {
			const text = await readFile(stateFile, 'utf8')
			let data
			try {
				data = JSON.parse(text)
			} catch {
				data = undefined
			}
			if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.machines)) {
				machines = data.machines
				loaded = true
			} else console.error('[omarchyd] couldn’t load machines.json; leaving it unchanged')
		} catch (error) {
			if (error.code === 'ENOENT') loaded = true
			else console.error('[omarchyd] couldn’t load machines.json; leaving it unchanged')
		}
		if (loaded) {
			const videos = await availableVideo()
			if (videos && headModels) {
				for (const m of machines) {
					if (hostOf(m) !== 'server') continue
					if (m.layout?.video === 'virtio' && !videos.includes('virtio')) m.layout.video = 'vga'
					if (monitorCount(m) > 1 && !headModels.includes(m.layout?.video)) delete m.monitors
				}
			}
			for (const m of machines) {
				const files = (m.layout?.disks ?? []).map((d) => d.file)
				normalize(m)
				const moved = hostOf(m) === 'server' && (m.layout?.disks ?? []).some((d, i) => d.file !== files[i])
				if (moved) await define(m).catch((error) => console.error('[omarchyd] redefine', m.name, error?.message ?? error))
			}
			for (const m of machines) {
				if (m.state !== 'installing') continue
				const interrupted = hostOf(m) === 'server' ? 'Setup was interrupted. Delete this machine and create it again.' : 'Creating it was interrupted. Delete it and create it again.'
				Object.assign(m, {state: 'error', errorMessage: interrupted})
			}
			const interruptedAt = Date.now()
			for (const m of machines) {
				for (const t of m.tasks ?? []) {
					if (t.status === 'running' && t.type !== 'cleanup') Object.assign(t, {status: 'error', endedAt: interruptedAt, message: 'Interrupted by a restart'})
				}
			}
			await save().catch(() => {})
			await retryMoveLeftovers()
		}
		await removeUnfinishedBackups()
		// Machines that were waiting to shut down when MODC stopped: the owner asked them to go off, so start
		// on boot leaves them alone, and the wait picks up where it was.
		const waiting = loaded ? machines.filter((m) => m.shutdownWait) : []
		autostart(new Set(waiting.map((m) => m.id)))
		await protectRunningGuests().catch((error) => console.error('[omarchyd] machine lan boot', error?.message ?? error))
		if (waiting.length) void resumeShutdownWaits(waiting)
	})()
	const save = () => {
		if (!loaded) throw new RpcError('PRECONDITION_FAILED', 'machines.json is damaged and was left unchanged')
		return writeAtomic(stateFile, () => JSON.stringify({machines}, null, 2))
	}
	const find = (id) => {
		const m = typeof id === 'string' && ID.test(id) ? machines.find((x) => x.id === id) : null
		if (!m) throw new RpcError('NOT_FOUND', 'That machine doesn’t exist')
		return m
	}

	async function images() {
		if (catalog.images && Date.now() - catalog.at < catalogTtlMs) return catalog.images
		let list = null
		try {
			if (/^file:\/\//.test(catalogUrl) || catalogUrl.startsWith('/')) {
				const p = catalogUrl.startsWith('/') ? catalogUrl : fileURLToPath(catalogUrl)
				list = validCatalog(JSON.parse(await readFile(p, 'utf8')))
			} else {
				const res = await fetchImpl(catalogUrl, {signal: AbortSignal.timeout(8000)})
				if (res.ok) list = validCatalog(await res.json())
			}
		} catch {}
		if (!list) list = validCatalog(JSON.parse(await readFile(bundledCatalog, 'utf8')))
		catalog = {at: Date.now(), images: list}
		return list
	}
	const imagePath = (img) => join(imagesDir, `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`)
	const exists = (p) => access(p).then(() => true, () => false)

	async function osImages() {
		const out = []
		for (const img of await images()) {
			const dl = downloads.get(`${img.id}\0local`) || downloads.get(`${img.id}\0scratch`)
			const state = dl ? 'downloading' : (await exists(imagePath(img))) ? 'downloaded' : failedImages.has(img.id) ? 'failed' : 'available'
			out.push({
				id: img.id,
				familyId: img.familyId ?? img.id.split('-')[0],
				name: img.name,
				...(img.variantName ? {variantName: img.variantName} : {}),
				version: String(img.version ?? ''),
				sizeMb: Number(img.sizeMb) || 0,
				arch: img.arch,
				platform: 'linux',
				requiresCredentials: img.install !== 'manual',
				...(img.requiresDiskEncryption === true ? {requiresDiskEncryption: true} : {}),
				...(img.install === 'omarchy' ? {manualSetup: false} : {}),
				...(img.install === 'manual' ? {manualSetup: true} : {}),
				state,
				...(dl ? {downloadProgress: dl.progress} : {}),
			})
		}
		return out
	}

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
			run,
		})
	}
	function diskPool(machineId) {
		return resourceFacts?.()?.machines?.[machineId]?.resources?.disk?.pool || ''
	}
	function scratchWithPool() {
		const place = scratchPlace()
		if (!place) return null
		return {...place, pool: place.pool || diskPool('scratch')}
	}
	function createProposal({img, diskSizeGb, memoryGb, cached, kind, machineId}) {
		const plain = resourceScratch ? createWorkClaims({img, diskSizeGb, memoryGb, cached, kind, scratch: {kind: 'none'}, machineId}) : vmCreateClaims({img, diskSizeGb, memoryGb, cached, kind})
		const place = scratchWithPool()
		const proposal = {operation: 'vm.create', machineId, ...plain}
		if (place) proposal.scratchProposal = createWorkClaims({img, diskSizeGb, memoryGb, cached, kind, scratch: place, destPool: diskPool(machineId), machineId, needed: true})
		return proposal
	}
	function moveProposal(m, dest) {
		const plain = moveClaims({guestBytes: guestBytes(m), sourceId: hostOf(m), destId: dest})
		const place = scratchPlace()
		const proposal = {operation: 'guest.move', machineId: dest, ...plain}
		if (place) proposal.scratchProposal = moveWorkClaims({guestBytes: guestBytes(m), sourceId: hostOf(m), destId: dest, scratch: scratchWithPool(), sourcePool: diskPool(hostOf(m)), needed: true, copies: hostOf(m) === 'server' && place.kind === 'joined' ? 2 : 1})
		return proposal
	}
	function jobUsesScratch(jobId) {
		return Boolean(jobId && resourceGate?.usesScratch?.(jobId))
	}
	async function clearRemoteScratch(name) {
		const place = scratchPlace()
		if (!place || place.kind === 'server' || !name) return
		await deleteScratchFile({
			place,
			password: resourceScratchSecret?.() ?? '',
			name,
			dataDir,
			run: (cmd, args) => run(cmd, args),
			dropJoined: async (computerId, path) => {
				const place = scratchPlace()
				if (connector?.call && place?.kind === 'joined') {
					await connector.call(computerId, 'scratch-delete', {folder: place.path, name: path.split('/').pop()}, 60_000).catch(() => {})
				}
			},
		}).catch(() => {})
	}
	function ensureImage(img, onProgress = () => {}, {scratch = false} = {}) {
		const pinned = img.sha256?.toLowerCase() ?? null
		const downloadKey = `${img.id}\0${scratch ? 'scratch' : 'local'}`
		const running = downloads.get(downloadKey)
		if (running) {
			if (running.pin === pinned) {
				running.listeners.push(onProgress)
				if (running.progress) onProgress(running.progress)
				return running.promise
			}
			return running.promise.then(() => ensureImage(img, onProgress, {scratch}), () => ensureImage(img, onProgress, {scratch}))
		}
		const entry = {progress: 0, listeners: [onProgress], promise: null, pin: pinned, fetching: false}
		entry.promise = (async () => {
			const target = imagePath(img)
			const downloadName = `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`
			if (await exists(target)) {
				if (!pinned || (await cachedPinMatches(target, pinned))) {
					if (!scratch) return target
					const cachedWork = await scratchWork()
					if (!cachedWork) throw new Error('Scratch is needed for this download, and no scratch place is ready.')
					if (cachedWork.kind === 'joined') {
						await cachedWork.putFile(downloadName, target)
						return `joined:${downloadName}`
					}
					const cachedDest = join(cachedWork.dir, downloadName)
					if (cachedDest !== target) await copyFile(target, cachedDest)
					return cachedDest
				}
				await waitUntilImageIdle(target)
				if (await exists(target) && (!pinned || (await cachedPinMatches(target, pinned)))) {
					if (!scratch) return target
					const cachedWork = await scratchWork()
					if (!cachedWork) throw new Error('Scratch is needed for this download, and no scratch place is ready.')
					if (cachedWork.kind === 'joined') {
						await cachedWork.putFile(downloadName, target)
						return `joined:${downloadName}`
					}
					const cachedDest = join(cachedWork.dir, downloadName)
					if (cachedDest !== target) await copyFile(target, cachedDest)
					return cachedDest
				}
				await rm(target, {force: true})
				await rm(`${target}.sha256`, {force: true})
			}
			const work = scratch ? await scratchWork() : null
			if (scratch && !work) throw new Error('Scratch is needed for this download, and no scratch place is ready.')
			const scratchDir = work?.kind === 'local' ? work.dir : null
			const downloadTarget = scratchDir ? join(scratchDir, downloadName) : target
			let expected = pinned
			const algorithm = expected ? 'sha256' : img.checksums.algorithm
			if (!expected) {
				let sums
				try {
					sums = await fetchImpl(img.checksums.url, {signal: AbortSignal.timeout(30_000)})
				} catch (error) {
					throw new Error(fetchErrorMessage(img.name, error))
				}
				if (!sums.ok) throw new Error(httpDownloadErrorMessage(img.name, sums.status))
				expected = findChecksum(await sums.text(), basename(new URL(img.url).pathname), algorithm)
				if (!expected) throw new Error(`${img.name}’s checksum list doesn’t include this image`)
			}
			entry.fetching = true
			let res
			try {
				res = await fetchImpl(img.url)
			} catch (error) {
				throw new Error(fetchErrorMessage(img.name, error))
			}
			if (!res.ok || !res.body) throw new Error(httpDownloadErrorMessage(img.name, res.status))
			const total = Number(res.headers.get('content-length')) || (Number(img.sizeMb) || 0) * 1024 * 1024
			const hash = createHash(algorithm)
			let got = 0
			const part = `${downloadTarget}.part`
			const body = Readable.fromWeb(res.body)
			body.on('data', (chunk) => {
				hash.update(chunk)
				got += chunk.length
				if (total) {
					entry.progress = Math.min(99, Math.floor((got / total) * 100))
					for (const listener of entry.listeners) listener(entry.progress)
				}
			})
			try {
				if (work?.kind === 'joined') {
					let offset = 0
					for await (const chunk of body) {
						await work.writeChunk(downloadName, offset, chunk)
						offset += chunk.length
					}
					if (hash.digest('hex') !== expected) {
						await work.remove(downloadName)
						throw new Error(`${img.name} didn’t match its publisher’s checksum, so it was discarded. Try again later.`)
					}
					return `joined:${downloadName}`
				}
				await pipeline(body, createWriteStream(part, {mode: 0o600}))
				if (hash.digest('hex') !== expected) throw new Error(`${img.name} didn’t match its publisher’s checksum, so it was discarded. Try again later.`)
				await rename(part, downloadTarget)
				if (downloadTarget !== target && !scratch) await copyFile(downloadTarget, target)
				if (pinned) await writeFile(`${target}.sha256`, `${expected}\n`, {mode: 0o600})
			} catch (error) {
				await rm(part, {force: true})
				if (isNetworkError(error)) throw new Error(fetchErrorMessage(img.name, error))
				throw error
			}
			return downloadTarget !== target && scratch ? downloadTarget : target
		})()
		downloads.set(downloadKey, entry)
		entry.promise.then(
			() => (downloads.delete(downloadKey), failedImages.delete(img.id)),
			(e) => (downloads.delete(downloadKey), failedImages.set(img.id, e.message)),
		)
		return entry.promise
	}

	function transferView(id) {
		const imageId = imageWaiters.get(id)
		if (!imageId) return null
		const dl = downloads.get(`${imageId}\0local`) || downloads.get(`${imageId}\0scratch`)
		if (!dl?.fetching) return null
		if (dl.progress > 0) return {state: 'downloading', progress: dl.progress}
		return {state: 'downloading'}
	}
	function downloadFor(machineId, img, scratch = false) {
		imageWaiters.set(machineId, img.id)
		return ensureImage(img, () => {}, {scratch}).finally(() => {
			if (imageWaiters.get(machineId) === img.id) imageWaiters.delete(machineId)
		})
	}

	async function localDiskImages() {
		if (!files) return []
		const {real: home} = await files.resolve('/Home')
		const found = []
		const walk = async (dir, depth) => {
			if (depth > 4 || found.length >= 50) return
			for (const entry of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
				if (entry.name.startsWith('.') || ['node_modules', 'Pools'].includes(entry.name)) continue
				const full = join(dir, entry.name)
				if (entry.isDirectory()) await walk(full, depth + 1)
				else if (entry.isFile() && /\.(raw|img|qcow2)$/i.test(entry.name) && found.length < 50) found.push({path: `/Home${full.slice(home.length)}`, name: entry.name})
			}
		}
		await walk(home, 0)
		return found.sort((a, b) => a.path.localeCompare(b.path))
	}
	async function localDisk(input) {
		if (!files || typeof input.path !== 'string' || !input.path.startsWith('/Home/') || input.path.split('/').some((part) => part.startsWith('.'))) throw new RpcError('BAD_REQUEST', 'Choose a disk image in Files → Home')
		const {real} = await files.resolve(input.path)
		return {real, ...await inspectDiskImage(real, run)}
	}
	async function inspectLocalDisk(input = {}) {
		const {real, ...info} = await localDisk(input)
		return info
	}
	async function importDiskImage(input = {}, ctx) {
		await ready
		if (!isOwner(ctx)) throw new RpcError('FORBIDDEN', 'Only the server’s owner can import disk images')
		if (input.hostId && input.hostId !== 'server') throw new RpcError('BAD_REQUEST', 'Import disk images on this server')
		const caps = await capabilities()
		if (!caps.libvirtAvailable) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines need libvirt and QEMU')
		const name = String(input.name ?? '').trim()
		if (!name || [...name].length > 64 || !xmlChars(name)) throw new RpcError('BAD_REQUEST', 'Enter a name up to 64 characters')
		return lock(`create:${name.toLowerCase()}`, async () => {
			if (machines.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'A machine with that name already exists')
			const cores = Number(input.cores)
			const memoryGb = Number(input.memoryGb)
			if (!Number.isInteger(cores) || cores < 1 || cores > (os.cpus().length || 1)) throw new RpcError('BAD_REQUEST', 'Choose an available number of CPU cores')
			if (!Number.isInteger(memoryGb) || memoryGb < 1 || memoryGb > Math.max(1, Math.floor(os.totalmem() / 1024 ** 3) - 1)) throw new RpcError('BAD_REQUEST', 'Choose an available amount of memory')
			if (!['efi', 'bios'].includes(input.firmware)) throw new RpcError('BAD_REQUEST', 'Choose UEFI or BIOS firmware')
			const image = await localDisk(input)
			const diskSizeGb = Number(input.diskSizeGb)
			if (!Number.isInteger(diskSizeGb) || diskSizeGb < Math.ceil(image.virtualSize / 1024 ** 3) || diskSizeGb > 4096) throw new RpcError('BAD_REQUEST', 'The new disk must fit the image and be no larger than 4096 GB')
			const fs = await statfs(vmsDir)
			if (fs.bavail * fs.bsize < image.virtualSize + 1024 ** 3) throw new RpcError('PRECONDITION_FAILED', 'Not enough free space to import that image')
			const source = {name, osId: 'imported', cores, memoryMb: memoryGb * 1024, memoryGb, diskSizeGb, options: {agent: false}, layout: {firmware: input.firmware, machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: image.real, device: 'disk', bus: 'virtio', format: image.format, sizeGb: diskSizeGb}]}}
			return adopt(source, {name, keepIds: false, taskType: 'import', copyDisk: async (d, dst) => {
				const part = `${dst}.part`
				try {
					await inspectDiskImage(d.file, run)
					await run('qemu-img', ['convert', '-f', image.format, '-O', 'qcow2', d.file, part], {timeout: 12 * 60 * 60_000})
					await run('qemu-img', ['resize', part, `${diskSizeGb}G`])
					await rename(part, dst)
				} finally {
					await rm(part, {force: true}).catch(() => {})
				}
			}})
		})
	}

	const kvmWarning = 'Hardware virtualization (KVM) isn’t available, so machines run much slower. Turn on VT-x/AMD-V in the BIOS, or nested virtualization if this is itself a VM.'
	async function hostStatus(hostId, ctx) {
		assertOwner(ctx)
		const agent = (await listedAgents()).find((a) => a.id === hostId)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		const hostName = agent.name || 'that computer'
		if (!agent.online) throw new RpcError('PRECONDITION_FAILED', `${hostName} is offline right now`)
		return {status: readVmStatus(await remoteCall(hostId, 'vm-status', {})), hostName, agent}
	}
	async function capabilities(input, ctx) {
		const hostId = String(input?.hostId ?? '').trim()
		if (hostId && hostId !== 'server') {
			if (!/^[0-9a-f]{12}$/.test(hostId)) throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
			const {status} = await hostStatus(hostId, ctx)
			const libvirtAvailable = status.libvirt === true
			const kvmAvailable = status.kvm === true
			return {
				hostArchitecture: status.arch === 'arm64' ? 'arm64' : 'amd64',
				libvirtAvailable,
				kvmAvailable,
				threads: Number(status.threads) || 1,
				memoryTotalMb: Number(status.memoryMb) || 0,
				wiredLan: status.wiredLan === true,
				...(libvirtAvailable && !kvmAvailable ? {performanceWarning: kvmWarning} : {}),
			}
		}
		const has = async (cmd, args) => run(cmd, args).then(() => true, () => false)
		const libvirtAvailable = (await has('virsh', ['--version'])) && (await has('qemu-img', ['--version']))
		const kvmAvailable = await access(kvmDevice, constants.R_OK | constants.W_OK).then(() => true, () => false)
		let wiredLan = false
		try {
			wiredLan = (await currentLanLink()).ok === true
		} catch {
			wiredLan = false
		}
		return {
			hostArchitecture: arch,
			libvirtAvailable,
			kvmAvailable,
			wiredLan,
			...(libvirtAvailable && !kvmAvailable ? {performanceWarning: kvmWarning} : {}),
		}
	}

	let domainCache = null
	const remoteStateCache = new Map()
	const hostSampleAt = new Map()
	const STEADY_MACHINE = new Set(['running', 'stopped', 'error', 'suspended', 'hibernated'])
	function hostIsBusy(hostId) {
		for (const m of machines) {
			if (hostOf(m) !== hostId) continue
			const b = busy.get(m.id)?.state
			if (b && !STEADY_MACHINE.has(b)) return true
			const remembered = hostId === 'server' ? m.state : (m.hostState ?? m.state)
			if (remembered && !STEADY_MACHINE.has(remembered)) return true
		}
		return false
	}
	function vmGap(hostId) {
		if (!pace) return 0
		const ids = [hostId === 'server' ? 'server' : hostId, ...machines.filter((m) => hostOf(m) === hostId).map((m) => m.id)]
		return hostIsBusy(hostId) ? 2_000 : pace.vm(pace.fastest(ids)).sample
	}
	function cacheLimit(entry, hostId) {
		const current = vmGap(hostId)
		const stored = Number.isFinite(entry?.gap) ? entry.gap : current
		return Math.min(stored, current)
	}
	function hostDue(hostId, stamp) {
		if (!pace) return true
		const last = hostSampleAt.get(hostId)
		if (last == null) return true
		const at = typeof last === 'number' ? last : last.at
		const gap = typeof last === 'number' ? vmGap(hostId) : Math.min(last.gap, vmGap(hostId))
		return stamp - at >= gap
	}
	function stampHost(hostId, stamp) {
		hostSampleAt.set(hostId, {at: stamp, gap: vmGap(hostId)})
	}
	if (pace && typeof pace.subscribe === 'function') {
		pace.subscribe(() => {
			domainCache = null
			remoteStateCache.clear()
			hostSampleAt.clear()
		})
	}
	async function domainStates(opts) {
		const paced = Boolean(opts?.paced && pace)
		if (paced && domainCache && Date.now() - domainCache.at < cacheLimit(domainCache, 'server')) {
			if (opts) {
				opts.failed = false
				opts.cached = true
			}
			return domainCache.map
		}
		const out = new Map()
		if (!machines.some((m) => hostOf(m) === 'server')) {
			if (opts) {
				opts.failed = false
				opts.cached = false
			}
			return out
		}
		let failed = false
		try {
			const text = await virsh('list', '--all')
			for (const line of text.split('\n').slice(2)) {
				const m = /^\s*(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
				if (m) out.set(m[2], m[3])
			}
		} catch {
			failed = true
		}
		if (opts) {
			opts.failed = failed
			opts.cached = false
		}
		if (failed) return domainCache?.map ?? out
		if (pace && opts?.cache !== false) domainCache = {at: Date.now(), map: out, gap: vmGap('server')}
		return out
	}
	const STATE = {running: 'running', 'shut off': 'stopped', paused: 'suspended', pmsuspended: 'suspended', 'in shutdown': 'stopping', crashed: 'error', blocked: 'running'}

	function layoutFor(kind, dir, img) {
		const disk = {id: 'disk0', file: join(dir, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2'}
		if (kind === 'cloud') return {firmware: img?.firmware === 'efi' ? 'efi' : 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [disk, {id: 'seed', role: 'seed', file: join(dir, 'seed.iso'), device: 'cdrom', bus: 'sata', format: 'raw'}]}
		if (kind === 'windows') return {firmware: 'efi', machineType: 'q35', nic: 'e1000e', video: 'vga', disks: [{...disk, bus: 'sata'}]}
		return {firmware: 'efi', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [disk]}
	}
	// Where disks can go on this server (disk-places.mjs). Without it, only this server's drive.
	function places() {
		return diskPlaces ?? createDiskPlaces({systemDir: base})
	}
	function isSystemPlace(placeId) {
		return placeId === undefined || placeId === null || placeId === '' || placeId === SYSTEM_PLACE
	}
	async function resolvePlace(placeId) {
		if (typeof placeId !== 'undefined' && placeId !== null && typeof placeId !== 'string') throw new RpcError('BAD_REQUEST', 'That drive isn’t valid')
		return places().resolve(placeId)
	}
	// The machine's folder on the pool, with the link to the disk made first, so a failed install
	// still leaves a link that deleting the machine follows.
	async function placedDir(place, id, file) {
		const real = join(place.root, id)
		await mkdir(real, {recursive: true, mode: 0o700})
		const link = join(vmsDir, id, file)
		await mkdir(dirname(link), {recursive: true, mode: 0o700})
		await rm(link, {force: true})
		await symlink(join(real, file), link)
		return real
	}
	async function removeGuestDir(id) {
		await places().removeGuest(id, join(vmsDir, id))
	}
	const randomMac = () => `52:54:00:${[...randomBytes(3)].map((b) => b.toString(16).padStart(2, '0')).join(':')}`
	const nextVmid = () => {
		let n = 100
		while (machines.some((x) => x.vmid === n)) n++
		return n
	}
	function hostOf(m) {
		return m?.hostId && m.hostId !== 'server' ? m.hostId : 'server'
	}
	function assertOwner(ctx) {
		if (!isOwner(ctx)) throw new RpcError('FORBIDDEN', 'Only the server’s owner can manage virtual machines on another computer.')
	}
	function assertLocal(m) {
		if (hostOf(m) !== 'server') throw new RpcError('PRECONDITION_FAILED', `${m.name} is on another computer. That action isn’t available there yet.`)
	}
	async function listedAgents() {
		try {
			const listed = await connector?.list?.()
			return Array.isArray(listed) ? listed : []
		} catch {
			return []
		}
	}
	async function hostAgent(m) {
		const hostId = hostOf(m)
		const agent = (await listedAgents()).find((a) => a.id === hostId)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		return {hostId, hostName: agent.name || 'that computer', agent}
	}
	async function requireRemote(m, ctx) {
		assertOwner(ctx)
		const info = await hostAgent(m)
		if (!info.agent.online) throw new RpcError('PRECONDITION_FAILED', `${info.hostName} is offline right now`)
		if (!info.agent.allowed?.vms || !info.agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${info.hostName} again with Virtual machines switched on.`)
		return info
	}
	// A connector's vm-state reply as {domain: state}, or null when it can't be read.
	function vmStateOrNull(raw) {
		if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
		try {
			const parsed = JSON.parse(String(raw ?? ''))
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
		} catch {}
		return null
	}
	const parseVmState = (raw) => vmStateOrNull(raw) ?? {}
	const LONG_VM = new Set(['vm-fetch', 'vm-disk-create', 'vm-disk-add', 'vm-disk-resize', 'vm-backup', 'vm-guest-copy', 'vm-backup-import', 'vm-snap-create', 'vm-snap-apply', 'vm-snap-delete'])
	const vmTimeout = (name) => {
		if (name === 'app-folder-pack' || name === 'app-folder-unpack') return 60 * 60_000
		return LONG_VM.has(name) ? 6 * 60 * 60_000 : name === 'vm-status' ? 30_000 : 120_000
	}
	const GUEST_FILE = /^[A-Za-z0-9._-]{1,64}$/
	const guestFile = (file) => {
		const name = basename(String(file ?? ''))
		return GUEST_FILE.test(name) && name !== '.' && name !== '..' ? name : ''
	}
	function readJson(raw, fallback = null) {
		if (raw && typeof raw === 'object') return raw
		try {
			const parsed = JSON.parse(String(raw ?? ''))
			return parsed && typeof parsed === 'object' ? parsed : fallback
		} catch {
			return fallback
		}
	}
	async function remoteCall(hostId, name, args = {}) {
		const timeout = vmTimeout(name)
		try {
			return await connector.call(hostId, name, args, timeout)
		} catch (error) {
			if (error instanceof RpcError) throw error
			throw new RpcError('BAD_GATEWAY', String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(0, 300))
		}
	}
	async function remoteLive(m) {
		try {
			const word = parseVmState(await remoteCall(hostOf(m), 'vm-state', {}))[domain(m.id)]
			if (word == null) return m.hostState ?? 'stopped'
			const live = STATE[word] ?? 'stopped'
			m.hostState = live
			return live
		} catch {
			return m.hostState ?? 'stopped'
		}
	}
	function normalize(m) {
		m.vmid ??= nextVmid()
		m.sockets ??= 1
		m.memoryMb ??= (Number(m.memoryGb) || 1) * 1024
		m.cpuType ??= 'host'
		m.options ??= {}
		m.tasks ??= []
		m.snapshots ??= []
		m.mac ??= randomMac()
		m.usbDevices = Array.isArray(m.usbDevices) ? m.usbDevices : []
		m.hostId = m.hostId === 'server' || /^[0-9a-f]{12}$/.test(String(m.hostId ?? '')) ? m.hostId : 'server'
		m.backupPlace = normalizePlace(m.backupPlace, m.hostId)
		if (!m.layout) m.layout = layoutFor('cloud', join(vmsDir, m.id))
		if (m.layout) {
			m.layout.machineType ??= 'q35'
			anchorLocalDisks(m)
			let disks = 0
			let cds = 0
			for (const d of m.layout.disks) {
				if (d.id) continue
				if (/seed\.iso$/.test(d.file)) Object.assign(d, {id: 'seed', role: 'seed'})
				else if (/answer\.iso$/.test(d.file)) Object.assign(d, {id: 'answer', role: 'answer'})
				else d.id = d.device === 'cdrom' ? `cd${cds++}` : `disk${disks++}`
			}
			if (!m.boot) {
				const ordered = m.layout.disks.filter((d) => d.bootOrder).sort((a, b) => a.bootOrder - b.bootOrder)
				m.boot = ordered.length ? ordered.map((d) => d.id) : [m.layout.disks.find((d) => d.device === 'disk')?.id ?? 'disk0']
			}
			for (const d of m.layout.disks) delete d.bootOrder
			const first = m.layout.disks.find((d) => d.device === 'disk')
			if (first && first.sizeGb === undefined) first.sizeGb = m.diskSizeGb
		}
		m.memoryGb = Math.max(1, Math.round(m.memoryMb / 1024))
		return m
	}
	function targets(layout) {
		let sd = 0
		let vd = 0
		let hd = 0
		const out = new Map()
		const letter = (n) => String.fromCharCode(97 + n)
		for (const d of layout.disks) out.set(d.id, d.bus === 'virtio' ? `vd${letter(vd++)}` : d.bus === 'ide' ? `hd${letter(hd++)}` : `sd${letter(sd++)}`)
		return out
	}
	const CPU_TYPES = ['host', 'host-model', 'max', 'qemu64']
	const LIST_NOTES_MAX = 500
const NICS = ['virtio', 'e1000e', 'e1000', 'rtl8139']
const CACHES = ['default', 'none', 'writeback', 'writethrough', 'directsync', 'unsafe']
const BUSES = ['virtio', 'sata', 'scsi', 'ide']
function domainXml(m, kvm, uuid = '') {
		const dir = join(vmsDir, m.id)
		const layout = m.layout ?? layoutFor('cloud', dir)
		const o = m.options ?? {}
		const useKvm = kvm && o.kvm !== false
		const boot = m.boot ?? [layout.disks.find((x) => x.device === 'disk')?.id]
		const order = (id) => (boot.includes(id) ? `<boot order='${boot.indexOf(id) + 1}'/>` : '')
		const arm = arch === 'arm64'
		const busOf = (d) => (arm && (d.bus === 'sata' || d.bus === 'ide') ? 'scsi' : d.bus)
		const names = targets({...layout, disks: layout.disks.map((d) => ({...d, bus: busOf(d)}))})
		const forwards = (m.portForwards ?? [])
			.map((f) => `<portForward proto='${f.protocol}'><range start='${f.hostPort}' to='${f.guestPort}'/></portForward>`)
			.join('')
		const disks = layout.disks
			.map((d) => {
				const cdrom = d.device === 'cdrom'
				const cache = d.cache && d.cache !== 'default' ? ` cache='${d.cache}'` : ''
				const discard = !cdrom && d.discard !== false ? " discard='unmap'" : ''
				const source = d.file ? `<source ${cdrom ? "startupPolicy='optional' " : ''}file='${xml(d.file)}'/>` : ''
				const iothread = !cdrom && busOf(d) === 'virtio' ? " iothread='1'" : ''
				return `<disk type='file' device='${d.device}'><driver name='qemu' type='${d.format}'${cache}${discard}${iothread}/>${source}<target dev='${names.get(d.id)}' bus='${busOf(d)}'/>${order(d.id)}${cdrom ? '<readonly/>' : ''}</disk>`
			})
			.join('\n    ')
		const scsi = layout.disks.some((d) => busOf(d) === 'scsi') ? "\n    <controller type='scsi' model='virtio-scsi'><driver iothread='1'/></controller>" : ''
		const iothreads = /iothread='1'/.test(disks + scsi) ? "\n  <iothreads>1</iothreads>" : ''
		const machine = arm ? 'virt' : layout.machineType === 'pc' ? 'pc' : 'q35'
		const cpuArch = arm ? 'aarch64' : 'x86_64'
		const bootmenu = o.bootMenu ? "<bootmenu enable='yes' timeout='3000'/>" : ''
		const nvramEl = layout.nvram ? `<nvram>${xml(layout.nvram)}</nvram>` : ''
		const os =
			layout.firmware === 'efi' || arm
				? `<os firmware='efi'><type arch='${cpuArch}' machine='${machine}'>hvm</type><firmware><feature enabled='no' name='secure-boot'/></firmware>${nvramEl}${bootmenu}</os>`
				: `<os><type arch='${cpuArch}' machine='${machine}'>hvm</type>${bootmenu}</os>`
		const sockets = m.sockets ?? 1
		const topology = `<topology sockets='${sockets}' dies='1' cores='${m.cores}' threads='1'/>`
		const cpuType = m.cpuType ?? 'host'
		const cpu =
			useKvm && cpuType === 'host'
				? `<cpu mode='host-passthrough'>${topology}</cpu>`
				: useKvm && cpuType === 'host-model'
					? `<cpu mode='host-model'>${topology}</cpu>`
					: cpuType === 'max'
						? `<cpu mode='maximum'>${topology}</cpu>`
						: cpuType === 'qemu64'
							? `<cpu mode='custom' match='exact'><model fallback='allow'>qemu64</model>${topology}</cpu>`
							: `<cpu>${topology}</cpu>`
		const memoryMb = m.memoryMb ?? (m.memoryGb ?? 1) * 1024
		const nic = vmNicXml({lanIdentity: m.lanIdentity, mac: m.mac, nic: layout.nic, linkDown: m.linkDown, forwards, tap: m.lanTap || macvtapName(m.id), order: order('net')})
		const videoModel = arm && layout.video !== 'none' ? 'virtio' : layout.video
		const heads = monitorCount(m) > 1 && (headModels ?? HEADS_FALLBACK).includes(videoModel) ? monitorCount(m) : 1
		const headsAttr = heads > 1 ? ` heads='${heads}'` : ''
		// max_outputs creates the scanouts, and QEMU leaves every head after the first
		// without a resolution, so the guest reports it disconnected. The wrapper fills
		// those resolutions in; libvirt cannot pass the list itself.
		const multiOutput = heads > 1 && videoModel === 'virtio'
			? `<emulator>${xml(fileURLToPath(new URL('./virtio-multi-output', import.meta.url)))}</emulator>\n    `
			: ''
		const extraDisplays = heads > 1
			? `\n  <qemu:commandline xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0'>\n${Array.from({length: heads - 1}, (_, i) => {
					const monitor = i + 2
					// head= is ignored unless display= names the video device, so every extra
					// server would show head 0 and the monitors would look mirrored.
					return `    <qemu:arg value='-display'/>\n    <qemu:arg value='vnc=unix:${xml(join(dir, vncSockName(monitor)))},display=video0,head=${monitor - 1}'/>`
				}).join('\n')}\n  </qemu:commandline>`
			: ''
		return `<domain type='${useKvm ? 'kvm' : 'qemu'}'>
  <name>${domain(m.id)}</name>${uuid ? `\n  <uuid>${uuid}</uuid>` : ''}
  <title>${xml(m.name)}</title>${o.notes ? `\n  <description>${xml(o.notes)}</description>` : ''}
  <memory unit='MiB'>${memoryMb}</memory>
  <vcpu>${sockets * m.cores}</vcpu>${iothreads}
  ${os}
  <features>${o.acpi === false ? '' : '<acpi/>'}${arm ? '' : '<apic/>'}</features>
  ${cpu}
  <on_reboot>restart</on_reboot>
  <devices>
    ${multiOutput}${disks}${scsi}
    ${nic}
    <serial type='pty'/><console type='pty'/>
    <graphics type='vnc' socket='${xml(join(dir, 'vnc.sock'))}'/>
    <video><model type='${videoModel}'${headsAttr}/></video>${arm && (o.tablet !== false || m.usbDevices?.length) ? "\n    <controller type='usb' model='qemu-xhci'/>" : ''}${o.tablet === false ? '' : "\n    <input type='tablet' bus='usb'/>"}${o.agent ? "\n    <channel type='unix'><target type='virtio' name='org.qemu.guest_agent.0'/></channel>" : ''}
    <rng model='virtio'><backend model='random'>/dev/urandom</backend></rng>
    ${(m.usbDevices ?? []).map((d) => hostdevXml(d)).join('\n    ')}${m.nixos ? `\n    ${nixosConfigFilesystemXml(configDir(dataDir, m.id))}` : ''}
  </devices>${extraDisplays}
</domain>
`
	}
	async function definedUuid(id) {
		try {
			const text = String(await virsh('domuuid', domain(id))).trim()
			return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) ? text.toLowerCase() : ''
		} catch {
			return ''
		}
	}
	async function define(m) {
		if (m.nixos) {
			if (hostOf(m) !== 'server') {
				await remoteCall(hostOf(m), 'vm-write-nixos-config', {guestId: m.id})
			} else {
				await ensureConfigDir(dataDir, m.id)
			}
		}
		if (hostOf(m) !== 'server') {
			const status = readVmStatus(await remoteCall(hostOf(m), 'vm-status', {}))
			await remoteCall(hostOf(m), 'vm-define', {guestId: m.id, spec: defineSpec(m, status)})
			return
		}
		await ensureMacvtap(m)
		const dir = join(vmsDir, m.id)
		await mkdir(dir, {recursive: true, mode: 0o700})
		const file = join(dir, 'domain.xml')
		const kvm = await access(kvmDevice, constants.R_OK | constants.W_OK).then(() => true, () => false)
		const uuid = await definedUuid(m.id)
		await writeFile(file, domainXml(m, kvm, uuid), {mode: 0o600})
		await virsh('define', file)
	}
	function engineFailure(error, name, action) {
		if (error instanceof RpcError) return error
		const detail = String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(-300)
		console.error(`[omarchyd] ${action} ${name}:`, error)
		return new RpcError('BAD_GATEWAY', `${name} couldn’t ${action}: ${detail}`)
	}
	const alreadyActive = (error) => /already (?:running|active)/i.test(String(error?.message ?? error))

	const hashPassword = async (password) => {
		const hash = (await run('openssl', ['passwd', '-6', '-stdin'], {input: `${password}\n`})).trim()
		if (!/^\$6\$/.test(hash)) throw new Error('Couldn’t hash the password')
		return hash
	}
	async function mediaIso(m, name, label, files) {
		const dir = join(vmsDir, m.id)
		const work = join(dir, `${name}.d`)
		await rm(work, {recursive: true, force: true})
		await mkdir(work, {recursive: true, mode: 0o700})
		for (const [f, text] of Object.entries(files)) await writeFile(join(work, f), text, {mode: 0o600})
		await run('xorriso', ['-as', 'mkisofs', '-quiet', '-output', join(dir, `${name}.iso`), '-volid', label, '-joliet', '-rock', ...Object.keys(files)], {cwd: work})
		await rm(work, {recursive: true, force: true})
		return join(dir, `${name}.iso`)
	}
	async function seed(m, img, {username, password}) {
		const host = hostnameFor(m.name, m.id)
		const hash = await hashPassword(password)
		await mediaIso(m, 'seed', 'cidata', {'user-data': cloudUserData({host, username, hash, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(host, serverHostname()), familyId: img.familyId, osId: img.osId ?? img.id, cloudInit: connectorCloudInit({...img, username, cloudInit: {adminGroup: img.adminGroup, ...img.cloudInit}})}), 'meta-data': cloudMetaData(host)})
	}

	const isoDownloads = new Map()
	async function downloadIso(input = {}) {
		if (!files) throw new RpcError('PRECONDITION_FAILED', 'Server file storage isn’t available')
		const url = await checkLink(input?.url)
		const name = fileNameFor(url, /\.iso$/i)
		if (!name) throw new RpcError('BAD_REQUEST', 'The link has to end in .iso')
		const {real: dir} = await files.resolve('/Home/Downloads', {mustExist: false})
		await mkdir(dir, {recursive: true})
		return startDownload({url, dir, name, jobs: isoDownloads})
	}

	const labels = new Map()
	async function isoLabel(real) {
		const st = await stat(real)
		const key = `${real}:${st.mtimeMs}`
		if (!labels.has(key)) {
			const out = await run('xorriso', ['-indev', real, '-pvd_info'], {timeout: 30_000}).catch(() => '')
			labels.set(key, (/Volume Id\s*:\s*(.+?)\s*$/im.exec(out)?.[1] ?? '').replace(/^'(.*)'$/, '$1'))
		}
		return {label: labels.get(key), size: st.size}
	}
	async function localIsos() {
		if (!files) return []
		const {real: home} = await files.resolve('/Home')
		const found = []
		const walk = async (dir, depth) => {
			if (depth > 4 || found.length >= 50) return
			for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
				if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'Pools') continue
				const full = join(dir, e.name)
				if (e.isDirectory()) await walk(full, depth + 1)
				else if (e.isFile() && /\.iso$/i.test(e.name) && found.length < 50) found.push(full)
			}
		}
		await walk(home, 0)
		const out = []
		for (const real of found) {
			const {label, size} = await isoLabel(real)
			const windowsAuto = isWindowsClientLabel(label)
			const windows = windowsAuto || isWindowsLabel(label) || /win/i.test(basename(real))
			out.push({
				id: `local:/Home${real.slice(home.length)}`,
				familyId: windows ? 'windows-11' : 'custom',
				name: windowsAuto ? 'Windows' : basename(real).replace(/\.iso$/i, ''),
				version: windowsAuto ? basename(real) : label || 'ISO',
				sizeMb: Math.round(size / 1e6),
				arch,
				platform: windows ? 'windows' : 'linux',
				requiresCredentials: windowsAuto,
				manualSetup: !windowsAuto,
				custom: true,
				state: 'downloaded',
			})
		}
		return out
	}

	const forwardKey = (f) => `${f.protocol}:${f.hostPort}->${f.guestPort}`
	const forwardsFor = (m, state) => (m.portForwards ?? []).map((f) => (state === 'running' && m.pending && Array.isArray(m.liveForwards) && !m.liveForwards.includes(forwardKey(f)) ? {...f, pending: true} : f))
	// Each running machine's addresses here, for the Machines list: read from its guest agent, all at
	// once, and kept a little while, since the list asks often.
	let addressCache = {at: 0, value: {}}
	let addressRead = null
	async function addresses() {
		await ready
		if (Date.now() - addressCache.at < ADDRESS_TTL_MS) return addressCache.value
		if (addressRead) return addressRead
		addressRead = (async () => {
			const states = await domainStates().catch(() => new Map())
			const rows = machines.filter((m) => hostOf(m) === 'server' && m.options?.agent && STATE[states.get(domain(m.id))] === 'running')
			const value = {}
			await Promise.all(
				rows.map(async (m) => {
					const out = await run('virsh', ['-c', LIBVIRT, 'domifaddr', domain(m.id), '--source', 'agent'], {timeout: 4_000}).catch(() => '')
					const ips = agentIpv4(out)
					// private: behind this server's network, not reachable from other devices without a port forward.
					if (ips.length) value[m.id] = {ips, private: !lanIdentityWanted(m.lanIdentity)}
				}),
			)
			addressCache = {at: Date.now(), value}
			return value
		})().finally(() => {
			addressRead = null
		})
		return addressRead
	}
	async function list() {
		await ready
		touchWatch()
		const states = await domainStates(pace ? {paced: true} : undefined)
		const agents = await listedAgents()
		const remoteState = new Map()
		const hosts = [...new Set(machines.map((m) => hostOf(m)).filter((h) => h !== 'server'))]
		let persist = false
		for (const hostId of hosts) {
			if (!agents.find((a) => a.id === hostId)?.online) continue
			try {
				if (pace) {
					const hit = remoteStateCache.get(hostId)
					const t = Date.now()
					if (hit && t - hit.at < cacheLimit(hit, hostId)) {
						remoteState.set(hostId, hit.value)
						continue
					}
				}
				const parsed = parseVmState(await remoteCall(hostId, 'vm-state', {}))
				if (pace) remoteStateCache.set(hostId, {at: Date.now(), gap: vmGap(hostId), value: parsed})
				remoteState.set(hostId, parsed)
			} catch {}
		}
		const rows = machines.map((m) => {
			const host = hostOf(m)
			const b = busy.get(m.id)
			const transfer = transferView(m.id)
			let live
			if (host === 'server') live = STATE[states.get(domain(m.id))]
			else if (remoteState.has(host)) {
				live = STATE[remoteState.get(host)[domain(m.id)]] ?? 'stopped'
				if (m.hostState !== live) persist = true
				m.hostState = live
			} else live = m.hostState ?? 'stopped'
			const state = transfer?.state ?? (b?.state ?? (m.state === 'error' ? 'error' : m.state === 'installing' ? 'installing' : (live ?? 'stopped')))
			const progress = transfer ? transfer.progress : b?.progress
			return {
				id: m.id,
				vmid: m.vmid,
				name: m.name,
				hostId: m.hostId,
				osId: m.osId,
				cores: m.cores * (m.sockets ?? 1),
				memoryGb: m.memoryGb,
				memoryMb: m.memoryMb,
				diskSizeGb: m.diskSizeGb,
				...(m.options?.notes ? {notes: m.options.notes.slice(0, LIST_NOTES_MAX)} : {}),
				state: state === 'stopped' && m.hibernated ? 'hibernated' : state,
				// Waiting for a Shut down, the machine is still on: changes waiting for a restart stay pending.
				...(m.pending && (state === 'running' || b?.graceful) ? {pending: true} : {}),
				...(b?.graceful ? {shutdownWait: true, shutdownBy: shutdownByOf(m.id)} : {}),
				...(m.options?.shutdownTimeout !== undefined ? {shutdownTimeout: m.options.shutdownTimeout} : {}),
				...(m.options?.protection ? {protected: true} : {}),
				...(m.options?.onBoot ? {onBoot: true} : {}),
				networkMode: lanIdentityWanted(m.lanIdentity) ? 'bridged' : 'nat',
				portForwards: forwardsFor(m, b?.graceful ? 'running' : state),
				...(progress !== undefined ? {installProgress: progress} : {}),
				...(state === 'error' && m.errorMessage ? {errorMessage: m.errorMessage} : {}),
				...(m.nixos ? {nixos: true} : {}),
				...(monitorCount(m) > 1 ? {monitors: monitorCount(m)} : {}),
			}
		})
		if (persist) await save().catch(() => {})
		if (loaded && typeof connector?.releaseAbsentGuests === 'function') {
			await connector.releaseAbsentGuests(new Set(machines.map((row) => row.id))).catch((error) => console.error('[omarchyd] guest connectors', error?.message ?? error))
		}
		if (loaded && !guestTracesSwept && typeof forgetGuests === 'function') {
			guestTracesSwept = true
			const liveIds = new Set(machines.map((row) => row.id))
			const ran = await Promise.resolve(forgetGuests({liveIds, liveNames: new Set(machines.map((row) => row.name))})).catch((error) => console.error('[omarchyd] guest traces', error?.message ?? error))
			if (ran === false) guestTracesSwept = false
			else await sweepNixosShares(liveIds)
		}
		return rows
	}

	function readVmStatus(raw) {
		if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
		try {
			const parsed = JSON.parse(String(raw ?? ''))
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
		} catch {}
		throw new RpcError('BAD_GATEWAY', 'That computer didn’t answer with a valid status')
	}
	function defineSpec(m, status) {
		const layout = m.layout
		const o = m.options ?? {}
		const disks = (layout.disks ?? []).map((d) => {
			const disk = {id: d.id, device: d.device, bus: d.bus, format: d.format}
			if (d.role) disk.role = d.role
			if (d.cache) disk.cache = d.cache
			if (typeof d.discard === 'boolean') disk.discard = d.discard
			if (d.device === 'cdrom' && !d.file) disk.file = ''
			else if (d.file) disk.file = String(d.file).startsWith('image:') ? d.file : basename(String(d.file))
			return disk
		})
		return {
			id: m.id,
			name: m.name,
			memoryMb: m.memoryMb,
			sockets: m.sockets ?? 1,
			cores: m.cores,
			cpuType: m.cpuType ?? 'host',
			mac: m.mac,
			linkDown: !!m.linkDown,
			firmware: layout.firmware === 'efi' ? 'efi' : 'bios',
			arch: status.arch === 'arm64' ? 'arm64' : 'amd64',
			machineType: layout.machineType === 'pc' ? 'pc' : 'q35',
			nic: layout.nic,
			video: layout.video,
			...(monitorCount(m) > 1 ? {monitors: monitorCount(m)} : {}),
			kvm: status.kvm === true && o.kvm !== false,
			tablet: o.tablet !== false,
			acpi: o.acpi !== false,
			agent: o.agent === true,
			bootMenu: !!o.bootMenu,
			notes: typeof o.notes === 'string' ? o.notes : '',
			boot: m.boot ?? [layout.disks.find((d) => d.device === 'disk')?.id ?? 'disk0'],
			disks,
			lanIdentity: lanIdentityWanted(m.lanIdentity),
			osId: String(m.osId ?? ''),
			...(m.nixos ? {nixos: true} : {}),
			portForwards: (m.portForwards ?? []).map((f) => ({protocol: f.protocol, hostPort: f.hostPort, guestPort: f.guestPort})),
			...(m.nixos
				? {
						filesystems: [{source: NIXOS_CONFIG_FS_SOURCE, target: NIXOS_CONFIG_SHARE_TARGET, readonly: true}],
					}
				: {}),
			...(Array.isArray(m.usbDevices) && m.usbDevices.length
				? {
						usbDevices: m.usbDevices.map((d) => {
							const row = {vendorId: String(d.vendorId ?? '').toLowerCase(), productId: String(d.productId ?? '').toLowerCase()}
							if (d.serial) row.serial = String(d.serial)
							return row
						}),
					}
				: {}),
		}
	}
	function layoutBasenames(kind, img) {
		const layout = layoutFor(kind, '', img)
		for (const d of layout.disks) if (d.file) d.file = basename(d.file)
		return layout
	}
	async function recordNixosOnCreate(input, img, id, {writeLocal = true} = {}) {
		const nixos = img?.nixos === true || img?.familyId === 'nixos'
		if (input.nixosConfig && !nixos) throw new RpcError('BAD_REQUEST', 'NixOS configuration is only for NixOS images.')
		if (nixos && input.nixosConfig) {
			const checked = validateNixosConfig(input.nixosConfig)
			if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
			if (checked.config.trim() && writeLocal) {
				await writeConfiguration(dataDir, id, checked.config)
				const cache = await readNixCache(dataDir)
				await writeCacheFragment(dataDir, id, cache)
			}
		}
		return nixos
	}
	async function hostCall(hostId, guestId, name, args) {
		const timeout = vmTimeout(name)
		const fetching = name === 'vm-fetch'
		let reported = null
		const apply = () => {
			if (!guestId) return
			const p = reported
			if (fetching) {
				const pct = p && p.step === 'download' && typeof p.percent === 'number' ? Math.round(p.percent * 100) : 0
				if (pct > 0 && pct < 100) busy.set(guestId, {state: 'downloading', progress: pct})
				else busy.set(guestId, {state: 'downloading'})
				return
			}
			if (p && typeof p.percent === 'number') busy.set(guestId, {state: 'installing', progress: Math.round((p.percent ?? 0) * 100)})
		}
		apply()
		const timer = setInterval(apply, 200)
		timer.unref?.()
		try {
			return await connector.call(hostId, name, args, timeout, (p) => {
				reported = p
				apply()
			})
		} finally {
			clearInterval(timer)
			apply()
		}
	}

	async function placeRemoteScratchDisk(hostId, guestId, img, diskSizeGb) {
		const work = await scratchWork()
		if (!work) throw new RpcError('PRECONDITION_FAILED', 'Scratch is needed for this create, and no scratch place is ready.')
		const imageName = `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`
		const src = await downloadFor(guestId, img, true)
		const backupId = `scratch-${guestId}`
		const diskName = 'disk0.qcow2'
		if (work.kind === 'joined') {
			await work.convert(imageName, diskName, diskSizeGb)
			const size = await work.stat(diskName)
			let offset = 0
			while (offset < size) {
				const chunk = await work.readChunk(diskName, offset, Math.min(MOVE_CHUNK, size - offset))
				if (!chunk.length) throw new RpcError('BAD_GATEWAY', 'The scratch disk copy stopped early.')
				await writeMoveChunk(hostId, backupId, {name: diskName}, offset, chunk.toString('base64'))
				offset += chunk.length
			}
			await work.remove(imageName)
			await work.remove(diskName)
		} else {
			const part = join(work.dir, `${guestId}-disk.qcow2`)
			await run('qemu-img', ['convert', '-O', 'qcow2', src, part], {timeout: 30 * 60_000})
			await run('qemu-img', ['resize', part, `${diskSizeGb}G`])
			if (!await pushVmBackupFile(hostId, backupId, diskName, part)) {
				const size = (await stat(part)).size
				let offset = 0
				const fh = await open(part, 'r')
				try {
					while (offset < size) {
						const buf = Buffer.alloc(Math.min(MOVE_CHUNK, size - offset))
						const {bytesRead} = await fh.read(buf, 0, buf.length, offset)
						if (!bytesRead) break
						await writeMoveChunk(hostId, backupId, {name: diskName}, offset, buf.subarray(0, bytesRead).toString('base64'))
						offset += bytesRead
					}
				} finally {
					await fh.close()
				}
			}
			await rm(part, {force: true}).catch(() => {})
			await rm(join(work.dir, imageName), {force: true}).catch(() => {})
		}
		await remoteCall(hostId, 'vm-backup-import', {guestId, backupId, disks: ['disk0']})
		await remoteCall(hostId, 'vm-backup-delete', {backupId}).catch(() => {})
	}
	async function createOnHost(input, ctx, hostId) {
		assertOwner(ctx)
		await ready
		const nameKey = String(input.name ?? '').trim().toLowerCase()
		const runCreate = async () => {
			let listed = []
			try {
				listed = await connector?.list?.()
			} catch {}
			const agents = Array.isArray(listed) ? listed : []
			const agent = agents.find((a) => a.id === hostId)
			if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
			const hostName = agent.name || 'that computer'
			if (!agent.online) throw new RpcError('PRECONDITION_FAILED', `${hostName} is offline right now`)
			if (!agent.allowed?.vms || !agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${hostName} again with Virtual machines switched on.`)
			let status
			try {
				status = readVmStatus(await hostCall(hostId, '', 'vm-status', {}))
			} catch (error) {
				if (error instanceof RpcError) throw error
				throw new RpcError('BAD_GATEWAY', String(error.message ?? error))
			}
			if (status.libvirt !== true) throw new RpcError('PRECONDITION_FAILED', `Virtual machines need libvirt and QEMU on ${hostName}. Run the connector install again with Virtual machines switched on.`)
			const osId = String(input.osId ?? '')
			if (osId.startsWith('local:')) throw new RpcError('PRECONDITION_FAILED', 'That ISO is on this server. Create this machine here.')
			const hostArch = status.arch === 'arm64' ? 'arm64' : 'amd64'
			const img = (await images()).find((i) => i.id === osId)
			if (!img || img.arch !== hostArch) throw new RpcError('BAD_REQUEST', `That operating system isn’t available on ${hostName}`)
			const kind = catalogInstallKind(img)
			if (kind === 'windows' && hostArch !== 'amd64') throw new RpcError('PRECONDITION_FAILED', `Installing Windows from its ISO needs an x86-64 computer`)
			const name = String(input.name ?? '').trim()
			if (!name || [...name].length > 64) throw new RpcError('BAD_REQUEST', 'Give the machine a name (up to 64 characters)')
			if (!xmlChars(name)) throw new RpcError('BAD_REQUEST', 'That name can’t be used')
			if (machines.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'A machine with that name already exists')
			const threads = Number(status.threads) || 1
			const totalGb = Math.max(1, Math.floor(Number(status.memoryMb) / 1024) - 1)
			const cores = Number(input.cores)
			const memoryGb = Number(input.memoryGb)
			const diskSizeGb = Number(input.diskSizeGb)
			const minDisk = minDiskGb(kind, img)
			if (!Number.isInteger(cores) || cores < 1 || cores > threads) throw new RpcError('BAD_REQUEST', `Cores must be between 1 and ${threads}`)
			if (!Number.isInteger(memoryGb) || memoryGb < 1 || memoryGb > totalGb) throw new RpcError('BAD_REQUEST', `Not enough memory on ${hostName} for that`)
			if (!Number.isInteger(diskSizeGb) || diskSizeGb < minDisk || diskSizeGb > 4096) throw new RpcError('BAD_REQUEST', `Disk size must be between ${minDisk} and 4096 GB`)
			const needsAccount = kind !== 'manual'
			const username = String(input.username ?? '').trim()
			const password = String(input.password ?? '')
			if (needsAccount) {
				const userOk = kind === 'windows' ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,19}$/.test(username) && !/^(administrator|guest)$/i.test(username) : /^[a-z_][a-z0-9_-]{0,31}$/.test(username) && username !== 'root'
				if (!userOk) throw new RpcError('BAD_REQUEST', kind === 'windows' ? 'Use a username of letters, numbers, - and _ (up to 20)' : 'Use a lower-case username: letters, numbers, - and _ (not root)')
				if (password.length < 1 || password.length > 256 || /[\x00-\x1f\x7f]/.test(password)) throw new RpcError('BAD_REQUEST', 'Enter a password for the machine')
			}
			const encryptionPassword = diskEncryptionRequired(img, kind) ? requireDiskEncryptionPassword(input) : ''
			let resourceJob = null
			let useScratch = false
			if (resourceGate && !input.resourceResume) {
				resourceJob = await resourceGate.hold(createProposal({img, diskSizeGb, memoryGb, cached: false, kind, machineId: hostId}), () => createOnHost({...input, resourceResume: true}, ctx, hostId))
				useScratch = jobUsesScratch(resourceJob)
			} else if (!resourceGate) {
				const freeGb = Number(status.freeGb) || 0
				const needGb = ((Number(img.sizeMb) || 1024) * 3) / 1024 + 2
				if (freeGb < needGb) throw new RpcError('PRECONDITION_FAILED', `Not enough free space: about ${Math.ceil(needGb)} GB is needed to set it up`)
			}

			let handedOff = false
			try {
			let id
			do id = randomBytes(4).toString('hex')
			while (machines.some((m) => m.id === id))
			const lanIdentity = await assertLanIdentityCreate(input, name, id, status)
			const nixos = await recordNixosOnCreate(input, img, id, {writeLocal: false})
			const layout = layoutBasenames(kind === 'cloud' ? 'cloud' : kind === 'windows' ? 'windows' : 'iso', img)
			if (kind === 'omarchy' || kind === 'windows' || kind === 'manual') {
				layout.disks.splice(1, 0, {id: 'cd0', file: `image:${img.id}`, device: 'cdrom', bus: 'sata', format: 'raw'})
				if (kind === 'omarchy') layout.disks.push({id: 'seed', role: 'seed', file: 'seed.iso', device: 'cdrom', bus: 'sata', format: 'raw'})
				else if (kind === 'windows') layout.disks.push({id: 'answer', role: 'answer', file: 'answer.iso', device: 'cdrom', bus: 'sata', format: 'raw'})
			}
			const m = normalize({
				id,
				name,
				osId,
				hostId,
				cores,
				memoryGb,
				memoryMb: memoryGb * 1024,
				diskSizeGb,
				portForwards: [],
				createdAt: Date.now(),
				state: 'installing',
				options: {agent: true},
				layout,
				...(kind === 'omarchy' || kind === 'windows' || kind === 'manual' ? {boot: ['disk0', 'cd0']} : {}),
			})
			if (nixos) m.nixos = true
			if (lanIdentity) m.lanIdentity = true
			if (kind === 'cloud' || kind === 'omarchy') m.cloudInit = {username, hostname: hostnameFor(name, id), sshKeys: []}
			if (kind === 'omarchy') m.installSeed = true
			if (input.connector === false) m.skipConnector = true
			const videos = Array.isArray(status.videoModels) ? status.videoModels.filter((v) => typeof v === 'string') : []
			applyMonitors(m, takeMonitors(input), videos, reportedHeads(status, videos))
			machines.push(m)
			try {
				await save()
			} catch (error) {
				machines = machines.filter((x) => x.id !== m.id)
				throw error
			}
			busy.set(id, {state: 'installing', progress: 0})
			const step = (progress) => busy.set(id, {state: 'installing', progress})
			const host = hostnameFor(name, id)
			const t = beginTask(m, 'create')

			;(async () => {
				try {
					const hash = kind === 'cloud' || kind === 'omarchy' ? await hashPassword(password) : null
					if (kind === 'cloud') {
						await hostCall(hostId, id, 'vm-seed', {
							guestId: id,
							name: 'seed',
							label: 'cidata',
							files: {
								'user-data': cloudUserData({host, username, hash, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(host, status.hostname), familyId: img.familyId, osId: img.osId ?? img.id, cloudInit: connectorCloudInit({...img, username, cloudInit: {adminGroup: img.adminGroup, ...img.cloudInit}})}),
								'meta-data': cloudMetaData(host),
							},
						})
						step(5)
						if (useScratch) await placeRemoteScratchDisk(hostId, id, img, diskSizeGb)
						else {
							await hostCall(hostId, id, 'vm-fetch', {imageId: img.id, catalogUrl})
							step(80)
							await hostCall(hostId, id, 'vm-disk-create', {guestId: id, sizeGb: diskSizeGb, imageId: img.id})
						}
					} else if (kind === 'omarchy') {
						await hostCall(hostId, id, 'vm-seed', {
							guestId: id,
							name: 'seed',
							label: 'cidata',
							files: omarchySeedFiles({host, diskSizeGb, username, hash, encryptionPassword}),
						})
						step(5)
						await hostCall(hostId, id, 'vm-fetch', {imageId: img.id, catalogUrl})
						step(80)
						await hostCall(hostId, id, 'vm-disk-create', {guestId: id, sizeGb: diskSizeGb})
					} else if (kind === 'manual') {
						await hostCall(hostId, id, 'vm-fetch', {imageId: img.id, catalogUrl})
						step(80)
						await hostCall(hostId, id, 'vm-disk-create', {guestId: id, sizeGb: diskSizeGb})
					} else {
						await hostCall(hostId, id, 'vm-seed', {
							guestId: id,
							name: 'answer',
							label: 'OMARCHY_ANSWER',
							files: {'autounattend.xml': windowsAnswerFile({computerName: host.toUpperCase(), username, password, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(host, status.hostname)})},
						})
						step(5)
						await hostCall(hostId, id, 'vm-fetch', {imageId: img.id, catalogUrl})
						step(80)
						await hostCall(hostId, id, 'vm-disk-create', {guestId: id, sizeGb: diskSizeGb})
					}
					if (nixos) {
						const writeBody = {guestId: id}
						if (input.nixosConfig) {
							const checked = validateNixosConfig(input.nixosConfig)
							if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
							if (checked.config.trim()) {
								writeBody.configuration = checked.config
								const cache = await readNixCache(dataDir)
								writeBody.cacheConf = nixCacheConfText(cache)
							}
						}
						await hostCall(hostId, id, 'vm-write-nixos-config', writeBody)
					}
					step(90)
					await hostCall(hostId, id, 'vm-define', {guestId: id, spec: defineSpec(m, status)})
					step(96)
					await hostCall(hostId, id, 'vm-start', {guestId: id})
					step(100)
					m.liveForwards = (m.portForwards ?? []).map(forwardKey)
					delete m.state
					delete m.errorMessage
					m.hostState = 'running'
					endTask(m, t)
					maybeProtectGuestLan(m)
				} catch (error) {
					Object.assign(m, {state: 'error', errorMessage: error.message})
					endTask(m, t, error)
				} finally {
					busy.delete(id)
					await save().catch(() => {})
					if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				}
				if (input.connector !== false && !m.state && username && connectorKind(osId) !== 'unsupported') waitForGuestConnector(id, username)
			})()
			handedOff = true
			return {id}
			} catch (error) {
				if (resourceJob && !handedOff) await resourceGate.finish(resourceJob).catch(() => {})
				throw error
			}
		}
		return nameKey ? lock(`create:${nameKey}`, runCreate) : runCreate()
	}

	async function create(input = {}, ctx) {
		const hostId = String(input.hostId ?? '').trim()
		if (hostId && hostId !== 'server') {
			if (!/^[0-9a-f]{12}$/.test(hostId)) throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
			if (!isSystemPlace(input.placeId)) throw new RpcError('BAD_REQUEST', 'Choosing a drive works for machines on this server only, for now.')
			return createOnHost(input, ctx, hostId)
		}
		await ready
		const nameKey = String(input.name ?? '').trim().toLowerCase()
		const runCreate = async () => {
			const caps = await capabilities()
			if (!caps.libvirtAvailable) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines need libvirt and QEMU. Run the installer again to add them.')
			if (!['amd64', 'arm64'].includes(caps.hostArchitecture)) throw new RpcError('PRECONDITION_FAILED', 'Machines need an x86-64 or ARM 64-bit server')
			const osId = String(input.osId ?? '')
			let img = null
			let local = null
			if (osId.startsWith('local:')) {
				local = (await localIsos()).find((i) => i.id === osId)
				if (!local) throw new RpcError('NOT_FOUND', 'That ISO isn’t in your Home folder any more')
				local.real = (await files.resolve(osId.slice('local:'.length))).real
			} else {
				img = (await images()).find((i) => i.id === osId)
				if (!img || img.arch !== caps.hostArchitecture) throw new RpcError('BAD_REQUEST', 'That operating system isn’t available here')
			}
			const kind = local ? (local.requiresCredentials ? 'windows' : 'manual') : catalogInstallKind(img)
			if (kind === 'windows' && caps.hostArchitecture !== 'amd64') throw new RpcError('PRECONDITION_FAILED', 'Installing Windows from its ISO needs an x86-64 server')
			const name = String(input.name ?? '').trim()
			if (!name || [...name].length > 64) throw new RpcError('BAD_REQUEST', 'Give the machine a name (up to 64 characters)')
			if (!xmlChars(name)) throw new RpcError('BAD_REQUEST', 'That name can’t be used')
			if (machines.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'A machine with that name already exists')
			const threads = os.cpus().length || 1
			const totalGb = Math.floor(os.totalmem() / 1024 ** 3)
			const cores = Number(input.cores)
			const memoryGb = Number(input.memoryGb)
			const diskSizeGb = Number(input.diskSizeGb)
			const minDisk = minDiskGb(kind, img)
			if (!Number.isInteger(cores) || cores < 1 || cores > threads) throw new RpcError('BAD_REQUEST', `Cores must be between 1 and ${threads}`)
			if (!Number.isInteger(memoryGb) || memoryGb < 1 || memoryGb > Math.max(1, totalGb - 1)) throw new RpcError('BAD_REQUEST', 'Not enough memory on the server for that')
			if (!Number.isInteger(diskSizeGb) || diskSizeGb < minDisk || diskSizeGb > 4096) throw new RpcError('BAD_REQUEST', `Disk size must be between ${minDisk} and 4096 GB`)
			const needsAccount = kind !== 'manual'
			const username = String(input.username ?? '').trim()
			const password = String(input.password ?? '')
			if (needsAccount) {
				const userOk = kind === 'windows' ? /^[A-Za-z0-9][A-Za-z0-9_.-]{0,19}$/.test(username) && !/^(administrator|guest)$/i.test(username) : /^[a-z_][a-z0-9_-]{0,31}$/.test(username) && username !== 'root'
				if (!userOk) throw new RpcError('BAD_REQUEST', kind === 'windows' ? 'Use a username of letters, numbers, - and _ (up to 20)' : 'Use a lower-case username: letters, numbers, - and _ (not root)')
				if (password.length < 1 || password.length > 256 || /[\x00-\x1f\x7f]/.test(password)) throw new RpcError('BAD_REQUEST', 'Enter a password for the machine')
			}
			const encryptionPassword = diskEncryptionRequired(img, kind) ? requireDiskEncryptionPassword(input) : ''
			const needGb = img ? ((Number(img.sizeMb) || 1024) * 3) / 1024 + 2 : 4
			let resourceJob = null
			let useScratch = false
			if (resourceGate && !input.resourceResume) {
				const cached = img ? await access(imagePath(img)).then(() => true, () => false) : true
				resourceJob = await resourceGate.hold(createProposal({img, diskSizeGb, memoryGb, cached, kind, machineId: 'server'}), () => create({...input, resourceResume: true}, ctx))
				useScratch = jobUsesScratch(resourceJob)
			} else if (!resourceGate) {
				const fs = await statfs(base)
				const freeGb = (fs.bavail * fs.bsize) / 1024 ** 3
				if (freeGb < needGb) throw new RpcError('PRECONDITION_FAILED', `Not enough free space: about ${Math.ceil(needGb)} GB is needed to set it up`)
			}
			let place
			try {
				place = await resolvePlace(input.placeId)
			} catch (error) {
				if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				throw error
			}
			const driveNeedGb = useScratch ? diskSizeGb : needGb
			if (place.root && place.free != null && place.free / 1024 ** 3 < driveNeedGb) {
				if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				throw new RpcError('PRECONDITION_FAILED', `Not enough free space on ${place.name}: about ${Math.ceil(driveNeedGb)} GB is needed to set it up`)
			}

			let handedOff = false
			try {
			let id
			do id = randomBytes(4).toString('hex')
			while (machines.some((m) => m.id === id))
			const lanIdentity = await assertLanIdentityCreate(input, name, id)
			const nixos = await recordNixosOnCreate(input, img, id)
			const dir = join(vmsDir, id)
			const m = normalize({id, name, osId, cores, memoryGb, memoryMb: memoryGb * 1024, diskSizeGb, portForwards: [], createdAt: Date.now(), state: 'installing', options: {agent: true}, layout: layoutFor(kind === 'cloud' ? 'cloud' : kind === 'windows' || local?.platform === 'windows' ? 'windows' : 'iso', dir, img)})
			if (nixos) m.nixos = true
			if (lanIdentity) m.lanIdentity = true
			if (kind === 'cloud' || kind === 'omarchy') m.cloudInit = {username, hostname: hostnameFor(name, id), sshKeys: []}
			if (kind === 'omarchy') m.installSeed = true
			if (input.connector === false) m.skipConnector = true
			const count = takeMonitors(input)
			const videos = await availableVideo()
			if (count > 1 && !videos) throw new RpcError('BAD_REQUEST', 'Couldn’t check this computer’s displays. Try again.')
			applyMonitors(m, count, videos ?? [], headModels ?? [])
			machines.push(m)
			try {
				await save()
			} catch (error) {
				machines = machines.filter((x) => x.id !== m.id)
				throw error
			}
			busy.set(id, {state: 'installing', progress: 0})
			const step = (progress) => busy.set(id, {state: 'installing', progress})
			const host = hostnameFor(name, id)
			const t = beginTask(m, 'create')

			;(async () => {
				try {
					await mkdir(dir, {recursive: true, mode: 0o700})
					if (kind === 'cloud') await seed(m, img, {username, password})
					else if (kind === 'omarchy') {
						const hash = await hashPassword(password)
						const seedIso = await mediaIso(m, 'seed', 'cidata', omarchySeedFiles({host, diskSizeGb, username, hash, encryptionPassword}))
						m.layout.disks.push({id: 'seed', role: 'seed', file: seedIso, device: 'cdrom', bus: 'sata', format: 'raw'})
					} else if (kind === 'windows') {
						const answer = await mediaIso(m, 'answer', 'OMARCHY_ANSWER', {'autounattend.xml': windowsAnswerFile({computerName: host.toUpperCase(), username, password, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(host, serverHostname())})})
						m.layout.disks.push({id: 'answer', role: 'answer', file: answer, device: 'cdrom', bus: 'sata', format: 'raw'})
						m.answerIso = answer
					}
					step(5)
					const work = useScratch ? await scratchWork() : null
					if (useScratch && !work) throw new RpcError('PRECONDITION_FAILED', 'Scratch is needed for this create, and no scratch place is ready.')
					const scratchDir = work?.kind === 'local' ? work.dir : null
					// On a pool the disk is a file there, with a link in this folder; see disk-places.mjs.
					const diskDir = place.root ? await placedDir(place, id, 'disk.qcow2') : dir
					const part = join(scratchDir || diskDir, scratchDir ? `${id}-disk.qcow2.part` : 'disk.qcow2.part')
					const disk = join(diskDir, 'disk.qcow2')
					let releaseImage = () => {}
					const finishImage = () => {
						releaseImage()
						releaseImage = () => {}
					}
					try {
						if (kind === 'cloud') {
							const src = await downloadFor(id, img, useScratch)
							step(82)
							if (work?.kind === 'joined') {
								const imageName = `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`
								const diskName = `${id}-disk.qcow2`
								await work.convert(imageName, diskName, diskSizeGb)
								await work.getFile(diskName, disk)
								await work.remove(imageName)
								await work.remove(diskName)
							} else {
								beginImageRead(src)
								releaseImage = () => endImageRead(src)
								await run('qemu-img', ['convert', '-O', 'qcow2', src, part], {timeout: 30 * 60_000})
								await run('qemu-img', ['resize', part, `${diskSizeGb}G`])
								if (scratchDir) await copyAcross(part, disk)
								else await rename(part, disk)
								if (scratchDir) {
									await rm(join(scratchDir, `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`), {force: true}).catch(() => {})
									await rm(part, {force: true}).catch(() => {})
								}
							}
							finishImage()
						} else {
							let iso = img ? await downloadFor(id, img, useScratch) : local.real
							if (img && useScratch && work?.kind === 'joined') {
								await mkdir(imagesDir, {recursive: true, mode: 0o700})
								await work.getFile(`${img.id}.iso`, imagePath(img))
								iso = imagePath(img)
							} else if (img && useScratch && iso !== imagePath(img)) {
								await mkdir(imagesDir, {recursive: true, mode: 0o700})
								await copyFile(iso, imagePath(img))
								iso = imagePath(img)
							}
							if (img) {
								beginImageRead(iso)
								releaseImage = () => endImageRead(iso)
							}
							step(88)
							await run('qemu-img', ['create', '-f', 'qcow2', part, `${diskSizeGb}G`])
							if (scratchDir) await copyAcross(part, disk)
							else await rename(part, disk)
							if (scratchDir) await rm(part, {force: true}).catch(() => {})
							m.layout.disks.splice(1, 0, {id: 'cd0', file: iso, device: 'cdrom', bus: 'sata', format: 'raw'})
							m.boot = ['disk0', 'cd0']
						}
						step(92)
						await define(m)
						step(97)
						await virsh('start', domain(id))
					} finally {
						finishImage()
					}
					m.liveForwards = (m.portForwards ?? []).map(forwardKey)
					delete m.state
					delete m.errorMessage
					endTask(m, t)
					maybeProtectGuestLan(m)
				} catch (error) {
					Object.assign(m, {state: 'error', errorMessage: error.message})
					endTask(m, t, error)
				} finally {
					busy.delete(id)
					await save().catch(() => {})
					if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
					if (useScratch && img && !m.state) {
						const imageName = `${img.id}.${img.kind === 'iso' ? 'iso' : 'qcow2'}`
						await clearRemoteScratch(imageName)
						const left = await scratchWork()
						if (left?.kind === 'local') await rm(join(left.dir, imageName), {force: true}).catch(() => {})
					}
				}
				if (input.connector !== false && !m.state && username && connectorKind(osId) !== 'unsupported') waitForGuestConnector(id, username)
			})()
			handedOff = true
			return {id}
			} catch (error) {
				if (resourceJob && !handedOff) await resourceGate.finish(resourceJob).catch(() => {})
				throw error
			}
		}
		return nameKey ? lock(`create:${nameKey}`, runCreate) : runCreate()
	}

	async function deleteInstallSeed(m) {
		if (hostOf(m) !== 'server') {
			await remoteCall(hostOf(m), 'vm-disk-delete', {guestId: m.id, file: 'seed.iso'})
			return
		}
		await rm(join(vmsDir, m.id, 'seed.iso'), {force: true})
	}
	async function dropAnswerFile(m) {
		const answer = m.answerIso
		const dropSeed = m.installSeed === true
		if (!answer && !dropSeed) return
		let answerGone = !answer
		let seedGone = !dropSeed
		try {
			if (answer) {
				await rm(answer, {force: true})
				answerGone = true
			}
		} catch {}
		try {
			if (dropSeed) {
				await deleteInstallSeed(m)
				seedGone = true
			}
		} catch {}
		if (!(answer && answerGone) && !(dropSeed && seedGone)) return
		m.layout.disks = m.layout.disks.filter((d) => {
			if (answerGone && answer && d.file === answer) return false
			if (seedGone && (d.role === 'seed' || d.id === 'seed')) return false
			return true
		})
		if (answerGone && answer) delete m.answerIso
		if (seedGone) delete m.installSeed
		await save()
		await define(m).catch(() => {})
	}

	const VERBS = {starting: 'start', stopping: 'shutdown', restarting: 'reboot', killing: 'stop', pausing: 'pause', resuming: 'resume', hibernating: 'hibernate'}
	const remotePowerName = (pending, verb, id) => {
		if (pending === 'starting') return 'vm-start'
		if (pending === 'restarting') return 'vm-reboot'
		if (pending === 'pausing') return 'vm-suspend'
		if (pending === 'resuming') return 'vm-resume'
		if (pending === 'hibernating') return 'vm-managedsave'
		if (pending === 'stopping') return verb(domain(id))[0] === 'destroy' ? 'vm-destroy' : 'vm-shutdown'
		if (pending === 'killing') return 'vm-destroy'
		return null
	}
	// Shut down asks the guest to power off (guest agent or ACPI) and libvirt returns at once. A guest that
	// ignores it (a locked Windows, a Linux without an ACPI handler, an installer or boot menu) would stay on.
	// So the machine shows Stopping while this watches it, and once its "If it ignores Shut down" time is up
	// (options.shutdownTimeout: 3 minutes by default, 10 minutes, or never) it is turned off, but only when
	// nothing else happened to it meanwhile. The watch ends without forcing anything if another action took
	// the machine (a backup, a move, a power action), a task that isn't a settings change started, its
	// host changed, its domain started again, it paused or suspended itself, or its state couldn't be read.
	// Whenever it ends for a reason the user didn't directly choose, its history says why.
	const SHUTDOWN_TIMEOUTS = [180, 600, 0]
	// Settings changes that don't touch a running domain's power state leave the wait alone.
	// Adding a drive only creates its file and waits for a restart (no hot-plug), so it counts as a setting.
	const CONFIG_TASKS = new Set(['options', 'hardware', 'boot', 'cloud-init', 'insert-media', 'eject-media', 'add-cdrom', 'edit-disk', 'add-disk', 'shutdown-wait'])
	// Power actions are the user's own choice: they end the wait without a note.
	const POWER_TASKS = new Set(['start', 'shutdown', 'reboot', 'stop', 'pause', 'resume', 'hibernate'])
	const TASK_WORDS = {backup: 'a backup started', snapshot: 'a snapshot started', rollback: 'it went back to a snapshot', 'delete-snapshot': 'a snapshot was being deleted', 'resize-disk': 'a drive was being resized', 'remove-drive': 'a drive was being removed', connector: 'the connector was being installed in it', clone: 'it was being cloned', restore: 'it was being restored'}
	const shutdownWatches = new Map()
	// Machines whose connector is being installed inside the guest: a turn-off would cut the install off.
	const connectorInstalls = new Map()
	const graceFor = (m) => {
		const t = m.options?.shutdownTimeout
		if (t === 0) return null
		return t === 600 ? shutdownLongGraceMs : shutdownGraceMs
	}
	// When a waiting machine is turned off, or null for Keep waiting. Its choice is read again every time, so
	// changing it during the wait counts at once.
	function shutdownByOf(id) {
		const w = shutdownWatches.get(id)
		if (!w) return null
		const g = graceFor(w.m)
		return g === null ? null : w.started + g
	}
	// libvirt gives a domain a new id each time it starts; null when it can't be read.
	async function localDomId(m) {
		try {
			return String(await virsh('domid', domain(m.id))).trim() || null
		} catch {
			return null
		}
	}
	// The wait is kept on the machine too, so a restart of MODC can pick it up again (resumeShutdownWaits).
	function keepWait(w) {
		w.m.shutdownWait = {started: w.started, host: w.host, domId: w.domId, bootId: w.bootId}
		return save().catch(() => {})
	}
	function dropWait(m) {
		if (!m.shutdownWait) return
		delete m.shutdownWait
		void save().catch(() => {})
	}
	const graceWords = (ms) => {
		const [n, unit] = ms >= 120_000 ? [Math.round(ms / 60_000), 'minute'] : [Math.max(1, Math.round(ms / 1000)), 'second']
		return `${n} ${unit}${n === 1 ? '' : 's'}`
	}
	async function shutdownNote(m, detail) {
		const t = beginTask(m, 'shutdown-wait', detail)
		endTask(m, t)
		await save().catch(() => {})
	}
	// Ends a Shut down wait. With a reason, the machine's history says why the turn-off didn't happen.
	function cancelShutdownWatch(id, why) {
		const w = shutdownWatches.get(id)
		if (!w) return
		w.cancelled = true
		clearTimeout(w.timer)
		shutdownWatches.delete(id)
		if (busy.get(id) === w.entry) busy.delete(id)
		dropWait(w.m)
		if (why) void shutdownNote(w.m, `Shut down wasn’t finished: ${why}`)
	}
	// True while the turn-off itself is running: nothing may start or cancel it then.
	const shutdownForcing = (id) => !!shutdownWatches.get(id)?.forcing
	// started: when Shut down was first pressed (pressing it again, or MODC restarting, keeps that time).
	// domId: the domain id seen then, when resuming after a restart of MODC.
	async function watchShutdown(m, {started, domId: knownDomId} = {}) {
		cancelShutdownWatch(m.id)
		const host = hostOf(m)
		const remote = host !== 'server'
		const entry = {state: 'stopping', settling: true, graceful: true}
		// Tasks already in its history when the wait began; any other task started since. (Ids, not times:
		// a task started in the same millisecond as the wait must still count.)
		const before = new Set((m.tasks ?? []).map((t) => t.id))
		const w = {m, host, started: started ?? Date.now(), cancelled: false, forcing: false, timer: null, entry, unsure: false, domId: null, bootId: null}
		busy.set(m.id, entry)
		shutdownWatches.set(m.id, w)
		const finish = () => {
			if (shutdownWatches.get(m.id) === w) {
				shutdownWatches.delete(m.id)
				dropWait(m)
			}
			if (busy.get(m.id) === entry) busy.delete(m.id)
		}
		// Why the wait must end now, or null. 'quiet' ends it without a note (the user chose to).
		const why = () => {
			if (w.cancelled || shutdownWatches.get(m.id) !== w || !machines.includes(m)) return 'quiet'
			if (hostOf(m) !== host) return 'it moved to another computer'
			if (connectorInstalls.has(m.id)) return TASK_WORDS.connector
			const other = (m.tasks ?? []).find((t) => !before.has(t.id) && !CONFIG_TASKS.has(t.type))
			if (other) return POWER_TASKS.has(other.type) ? 'quiet' : (TASK_WORDS[other.type] ?? 'another task started')
			if (busy.get(m.id) !== entry) return 'another action started on it'
			return null
		}
		const end = async (reason) => {
			const quiet = !reason || reason === 'quiet' || w.cancelled
			finish()
			if (!quiet) await shutdownNote(m, `Shut down wasn’t finished: ${reason}`)
		}
		// The domain's id changes every time it starts, so a guest that went off and came back is not forced.
		// A computer joined to this server reports no id: there the check is the poll itself, so a guest
		// started again there in the last poll interval (shutdownPollMs) before the turn-off isn't caught.
		const domId = async () => (remote ? null : localDomId(m))
		// undefined: couldn't tell. null: the machine is gone. Otherwise libvirt's state word.
		const read = async () => {
			if (!remote) {
				const opts = {}
				const map = await domainStates(opts)
				if (opts.failed) return undefined
				return map.get(domain(m.id)) ?? null
			}
			let raw
			try {
				raw = await remoteCall(host, 'vm-state', {})
			} catch {
				return undefined
			}
			const parsed = vmStateOrNull(raw)
			if (!parsed) return undefined
			return parsed[domain(m.id)] ?? null
		}
		w.domId = knownDomId ?? (await domId())
		w.bootId = remote ? null : await bootId().catch(() => null)
		if (shutdownWatches.get(m.id) === w) await keepWait(w)
		const later = () => {
			w.timer = setTimeout(run, shutdownPollMs)
			w.timer.unref?.()
		}
		const tick = async () => {
			let reason = why()
			if (reason) return end(reason)
			const now = await read()
			reason = why()
			if (reason) return end(reason)
			if (now === undefined) w.unsure = true
			else if (now === null || now === 'shut off') return end('quiet')
			else if (now === 'paused') return end('it was paused')
			else if (now === 'pmsuspended') return end('it suspended itself')
			// The machine's choice is read again on every check: changing it during the wait counts.
			const grace = graceFor(m)
			if (grace === null || Date.now() < w.started + grace) return later()
			const cant = 'its state couldn’t be checked, so it wasn’t turned off. Use Stop to turn it off'
			if (w.unsure) return end(cant)
			if (!remote) {
				const id = await domId()
				reason = why()
				if (reason) return end(reason)
				if (id === null || w.domId === null) return end(cant)
				if (id !== w.domId) return end('it started again')
			}
			// Its choice may have changed while that was checked.
			const now2 = graceFor(m)
			if (now2 === null || Date.now() < w.started + now2) return later()
			const waited = graceWords(now2)
			// From here the turn-off can't be undone: hold the machine busy so Start, Stop or a backup wait.
			const forcing = {state: 'stopping'}
			busy.set(m.id, forcing)
			w.forcing = true
			try {
				if (remote) await remoteCall(host, 'vm-destroy', {guestId: m.id})
				else await virsh('destroy', domain(m.id))
				delete m.liveForwards
				endTask(m, beginTask(m, 'stop', `It was still on ${waited} after Shut down, so it was turned off`))
			} catch (error) {
				const message = String(error?.message ?? error)
				// It powered off on its own just before the turn-off: nothing to note.
				if (!/not running|domain is not running|shut ?off/i.test(message)) endTask(m, beginTask(m, 'stop', `It was still on ${waited} after Shut down`), new Error(`It couldn’t be turned off: ${message}`))
			} finally {
				w.forcing = false
				if (busy.get(m.id) === forcing) busy.delete(m.id)
				if (shutdownWatches.get(m.id) === w) shutdownWatches.delete(m.id)
				delete m.shutdownWait
				await save().catch(() => {})
			}
		}
		const run = () =>
			tick().catch((error) => {
				console.error('[omarchyd] shut down wait', m.name, error?.message ?? error)
				finish()
			})
		// Something may have started on it while the wait was set up: that ends it, with its note.
		const first = why()
		if (first) return end(first)
		later()
	}
	// An action whose checks all passed takes a machine out of a Shut down wait. It was planned while the
	// machine ran: if the turn-off is happening right now, or happened since, the action can't go ahead.
	async function takeFromShutdownWait(m, wasRunning, why) {
		if (shutdownForcing(m.id)) throw new RpcError('CONFLICT', `${m.name} is being turned off`)
		const waiting = shutdownWatches.has(m.id)
		cancelShutdownWatch(m.id, waiting ? why : undefined)
		if (wasRunning && !(await domainOpen(m))) throw new RpcError('CONFLICT', `${m.name} was turned off just now. Try again.`)
	}
	// MODC restarted while machines were waiting to shut down. A wait goes on only for a machine still running
	// on this server with the same domain id (so the same boot); its time keeps counting from the first
	// press, and nothing is turned off before a fresh check. Otherwise its history says why it ended.
	async function resumeShutdownWaits(list) {
		// Taken off every machine first: a Shut down pressed while this runs saves a wait of its own.
		const saved = list.map((m) => [m, m.shutdownWait])
		for (const [m] of saved) delete m.shutdownWait
		for (const [m, s] of saved) {
			if (!s || typeof s !== 'object' || !machines.includes(m)) continue
			// Shut down was pressed again since MODC started: that wait counts, not the saved one.
			if (shutdownWatches.has(m.id)) continue
			const drop = (why) => shutdownNote(m, `Shut down wasn’t finished: ${why}`)
			try {
				if (hostOf(m) !== s.host) {
					await drop('it moved to another computer')
					continue
				}
				// A computer joined to this server reports no domain id, so the same boot can't be confirmed there.
				if (hostOf(m) !== 'server') {
					await drop('MODC restarted while it waited. Shut it down again if it’s still on')
					continue
				}
				const opts = {}
				const map = await domainStates(opts)
				if (opts.failed) {
					await drop('MODC restarted and its state couldn’t be checked. Shut it down again if it’s still on')
					continue
				}
				const now = map.get(domain(m.id)) ?? null
				if (now === null || now === 'shut off') {
					await save().catch(() => {})
					continue
				}
				if (now === 'paused') {
					await drop('it was paused')
					continue
				}
				// Domain ids start again from 1 when the server boots, so the boot id must match too.
				const boot = await bootId().catch(() => null)
				if (!boot || !s.bootId || boot !== s.bootId) {
					await drop('the server restarted while it waited. Shut it down again if it’s still on')
					continue
				}
				const id = await localDomId(m)
				if ((now !== 'running' && now !== 'blocked') || !id || !s.domId || id !== s.domId) {
					await drop('MODC restarted and it had started again')
					continue
				}
				// Shut down pressed again while this was checked: that wait counts.
				if (shutdownWatches.has(m.id)) continue
				if (isBusy(m.id)) {
					await drop('another action started on it')
					continue
				}
				await watchShutdown(m, {started: Number(s.started) || Date.now(), domId: s.domId})
			} catch (error) {
				console.error('[omarchyd] resume shut down wait', m.name, error?.message ?? error)
			}
		}
	}
	// "Keep it on": ends a Shut down wait without turning the machine off.
	async function cancelShutdown(input = {}, ctx) {
		await ready
		const m = find(input?.id)
		if (hostOf(m) !== 'server') assertOwner(ctx)
		const w = shutdownWatches.get(m.id)
		if (w?.forcing) throw new RpcError('CONFLICT', `${m.name} is being turned off`)
		if (!w) throw new RpcError('PRECONDITION_FAILED', `${m.name} isn’t waiting to shut down`)
		cancelShutdownWatch(m.id)
		await shutdownNote(m, 'Shut down cancelled')
		return true
	}
	async function remotePower(m, pending, verb, ctx) {
		await requireRemote(m, ctx)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		const callName = remotePowerName(pending, verb, m.id)
		if (!callName) throw new RpcError('PRECONDITION_FAILED', `${m.name} is on another computer. That action isn’t available there yet.`)
		if (m.state === 'error') {
			if (pending !== 'starting') throw new RpcError('PRECONDITION_FAILED', `${m.name} didn’t finish setting up. Delete it and create it again.`)
			let hasDisk = false
			try {
				const inspect = await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id})
				const parsed = inspect && typeof inspect === 'object' ? inspect : JSON.parse(String(inspect ?? 'null'))
				const disks = Array.isArray(parsed?.disks) ? parsed.disks : []
				hasDisk = disks.some((d) => /(^|\/)disk\.qcow2$/.test(String(d?.file ?? '')))
			} catch {}
			if (!hasDisk) throw new RpcError('PRECONDITION_FAILED', `${m.name} didn’t finish setting up. Delete it and create it again.`)
			try {
				await define(m)
			} catch (error) {
				throw engineFailure(error, m.name, 'start')
			}
			delete m.state
			delete m.errorMessage
			await save()
		}
		if (callName === 'vm-shutdown') {
			// A paused guest can't answer the power button, and Shut down would end in a turn-off.
			const now = vmStateOrNull(await remoteCall(hostOf(m), 'vm-state', {}).catch(() => null))?.[domain(m.id)]
			if (now === 'paused') throw new RpcError('PRECONDITION_FAILED', `${m.name} is paused. Resume it first, or use Stop.`)
		}
		if (shutdownForcing(m.id)) throw new RpcError('CONFLICT', `${m.name} is being turned off`)
		// The power button would shut it down part way through the install.
		if (callName === 'vm-shutdown' && connectorInstalls.has(m.id)) throw new RpcError('PRECONDITION_FAILED', `${m.name} is installing the connector. Wait for it to finish, or use Stop.`)
		const again = callName === 'vm-shutdown' ? shutdownWatches.get(m.id)?.started : undefined
		// Every check passed: this action replaces any Shut down still waiting.
		cancelShutdownWatch(m.id)
		const force = callName === 'vm-destroy'
		const action = force ? 'stop' : {starting: 'start', stopping: 'shut down', restarting: 'restart', pausing: 'pause', resuming: 'resume', hibernating: 'hibernate'}[pending] ?? pending
		const t = beginTask(m, force ? 'stop' : VERBS[pending] ?? pending)
		busy.set(m.id, {state: pending === 'hibernating' ? 'stopping' : pending})
		try {
			if (pending === 'restarting' && m.pending) {
				await remoteCall(hostOf(m), 'vm-shutdown', {guestId: m.id})
				const end = Date.now() + 180_000
				for (;;) {
					const word = parseVmState(await remoteCall(hostOf(m), 'vm-state', {}))[domain(m.id)]
					if (word === 'shut off' || word == null) break
					if (Date.now() > end) throw new Error(`${m.name} didn’t shut down within 3 minutes; use Stop, then Start`)
					await new Promise((r) => setTimeout(r, 1000))
				}
				await define(m)
				try {
					await remoteCall(hostOf(m), 'vm-start', {guestId: m.id})
				} catch (error) {
					if (!alreadyActive(error)) throw error
				}
			} else if (pending === 'starting') {
				try {
					await remoteCall(hostOf(m), 'vm-start', {guestId: m.id})
				} catch (error) {
					if (!alreadyActive(error)) throw error
				}
			} else {
				await remoteCall(hostOf(m), callName, {guestId: m.id})
			}
			if (pending === 'starting' || pending === 'restarting') {
				delete m.pending
				delete m.hibernated
				m.liveForwards = (m.portForwards ?? []).map(forwardKey)
			}
			if (pending === 'hibernating') m.hibernated = true
			if (force) delete m.liveForwards
			if (pending !== 'starting' && pending !== 'pausing' && pending !== 'resuming' && pending !== 'hibernating') await dropAnswerFile(m)
			endTask(m, t)
		} catch (error) {
			endTask(m, t, error)
			throw engineFailure(error, m.name, action)
		} finally {
			await save().catch(() => {})
			const entry = {...busy.get(m.id), settling: true}
			if (pending === 'pausing' || pending === 'resuming') busy.delete(m.id)
			else busy.set(m.id, entry)
			setTimeout(() => busy.get(m.id) === entry && busy.delete(m.id), pending === 'stopping' ? 0 : 1500)
		}
		if (callName === 'vm-shutdown' && pending === 'stopping') {
			// Set up before answering, so the wait is saved by the time Shut down returns.
			await watchShutdown(m, {started: again}).catch((error) => console.error('[omarchyd] shut down wait', m.name, error?.message ?? error))
		}
		if (pending === 'starting' || pending === 'restarting') {
			maybeResumeGuestConnector(m)
			maybeProtectGuestLan(m)
		}
		return true
	}
	// Resume on a hibernated machine: its memory is in a saved image and it's off, so it's started
	// (libvirt restores the image). libvirt's resume only un-pauses a machine that is running.
	const startOrRestore = (...a) => lifecycle((d) => ['start', d], 'starting')(...a)
	const unpause = (...a) => lifecycle((d) => ['resume', d], 'resuming')(...a)
	async function resumeOrRestore(input, ctx) {
		await ready
		const m = find(input?.id)
		return m?.hibernated ? startOrRestore(input, ctx) : unpause(input, ctx)
	}
	const lifecycle = (verb, pending) => async (input, ctx) => {
		await ready
		const m = find(input?.id)
		if (pending === 'starting' && resourceGate && !input?.resourceResume) {
			const job = await resourceGate.hold({operation: 'vm.start', machineId: hostOf(m), ...startClaims({memoryMb: m.memoryMb})}, () => lifecycle(verb, pending)({...input, resourceResume: true}, ctx))
			try {
				const started = await lifecycle(verb, pending)({...input, resourceResume: true}, ctx)
				await resourceGate.finish(job)
				return started
			} catch (error) {
				await resourceGate.finish(job).catch(() => {})
				throw error
			}
		}
		if (hostOf(m) !== 'server') return remotePower(m, pending, verb, ctx)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		if (pending === 'starting' || pending === 'restarting') {
			// A disk on a pool that isn't mounted: say so, instead of libvirt's missing-file error.
			for (const d of await places().linkedDisks(m.id, join(vmsDir, m.id)).catch(() => [])) {
				if (!(await exists(d.target))) throw new RpcError('PRECONDITION_FAILED', `${m.name} keeps a disk on a pool that isn’t connected. Mount it on Storage, then start again.`)
			}
		}
		let defined = false
		if (m.state === 'error') {
			const own = `${join(vmsDir, m.id)}/`
			const ownDisks = (m.layout?.disks ?? []).every((d) => d.device !== 'disk' || !d.file || d.file.startsWith(own))
			if (pending !== 'starting' || !ownDisks || !(await exists(join(vmsDir, m.id, 'disk.qcow2')))) throw new RpcError('PRECONDITION_FAILED', `${m.name} didn’t finish setting up. Delete it and create it again.`)
			try {
				await define(m)
			} catch (error) {
				throw engineFailure(error, m.name, 'start')
			}
			defined = true
			delete m.state
			delete m.errorMessage
			await save()
		}
		if (pending === 'stopping' && verb(domain(m.id))[0] === 'shutdown' && (await domainStates()).get(domain(m.id)) === 'paused')
			throw new RpcError('PRECONDITION_FAILED', `${m.name} is paused. Resume it first, or use Stop.`)
		// The checks above waited on libvirt: a turn-off that started meanwhile wins.
		if (shutdownForcing(m.id)) throw new RpcError('CONFLICT', `${m.name} is being turned off`)
		// The power button would shut it down part way through the install.
		if (pending === 'stopping' && verb(domain(m.id))[0] === 'shutdown' && connectorInstalls.has(m.id)) throw new RpcError('PRECONDITION_FAILED', `${m.name} is installing the connector. Wait for it to finish, or use Stop.`)
		// Pressing Shut down again keeps the time it was first pressed.
		const again = pending === 'stopping' && verb(domain(m.id))[0] === 'shutdown' ? shutdownWatches.get(m.id)?.started : undefined
		// Every check passed: this action replaces any Shut down still waiting.
		cancelShutdownWatch(m.id)
		const action = pending === 'stopping' && verb(domain(m.id))[0] === 'destroy' ? 'stop' : {starting: 'start', stopping: 'shut down', restarting: 'restart', pausing: 'pause', resuming: 'resume', hibernating: 'hibernate'}[pending] ?? pending
		const t = beginTask(m, pending === 'stopping' && verb(domain(m.id))[0] === 'destroy' ? 'stop' : VERBS[pending] ?? pending)
		const boot = async (name) => {
			try {
				await virsh('start', name)
			} catch (error) {
				if (!alreadyActive(error)) throw error
			}
		}
		busy.set(m.id, {state: pending === 'hibernating' ? 'stopping' : pending})
		try {
			if (pending === 'restarting' && m.pending) {
				await virsh('shutdown', domain(m.id))
				const end = Date.now() + 180_000
				while ((await domainStates()).get(domain(m.id)) !== 'shut off') {
					if (Date.now() > end) throw new Error(`${m.name} didn’t shut down within 3 minutes; use Stop, then Start`)
					await new Promise((r) => setTimeout(r, 1000))
				}
				await define(m)
				await boot(domain(m.id))
			} else {
				if (pending === 'starting' && !defined) await define(m)
				if (pending === 'starting') await boot(domain(m.id))
				else await virsh(...verb(domain(m.id)))
			}
			if (pending === 'starting' || pending === 'restarting') {
				delete m.pending
				delete m.hibernated
				m.liveForwards = (m.portForwards ?? []).map(forwardKey)
			}
			if (pending === 'stopping' && verb(domain(m.id))[0] === 'destroy') delete m.liveForwards
			if (pending === 'hibernating') m.hibernated = true
			if (pending !== 'starting' && pending !== 'pausing' && pending !== 'resuming' && pending !== 'hibernating') await dropAnswerFile(m)
			endTask(m, t)
		} catch (error) {
			endTask(m, t, error)
			throw engineFailure(error, m.name, action)
		} finally {
			await save().catch(() => {})
			const entry = {...busy.get(m.id), settling: true}
			if (pending === 'pausing' || pending === 'resuming') busy.delete(m.id)
			else busy.set(m.id, entry)
			setTimeout(() => busy.get(m.id) === entry && busy.delete(m.id), pending === 'stopping' ? 0 : 1500)
		}
		if (pending === 'stopping' && verb(domain(m.id))[0] === 'shutdown') {
			// Set up before answering, so the wait is saved by the time Shut down returns.
			await watchShutdown(m, {started: again}).catch((error) => console.error('[omarchyd] shut down wait', m.name, error?.message ?? error))
		}
		if (pending === 'starting' || pending === 'restarting') {
			maybeResumeGuestConnector(m)
			maybeProtectGuestLan(m)
		}
		return true
	}

	async function readDomainState(m, unreadable = `${m.name} was not deleted because its state could not be read`) {
		let text
		try {
			text = await virsh('list', '--all')
		} catch {
			throw new RpcError('BAD_GATEWAY', unreadable)
		}
		const name = domain(m.id)
		for (const line of text.split('\n').slice(2)) {
			const hit = /^\s*(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
			if (hit && hit[2] === name) return hit[3]
		}
		return null
	}
	async function undefineDomain(m) {
		const name = domain(m.id)
		const attempts = [
			['undefine', name, '--nvram', '--managed-save'],
			['undefine', name, '--nvram'],
			['undefine', name],
		]
		for (const args of attempts) {
			try {
				await virsh(...args)
				return
			} catch {}
		}
		throw new RpcError('BAD_GATEWAY', `${m.name} was not deleted because it could not be removed from libvirt`)
	}
	async function dropMovedDomain(m, {source = true} = {}) {
		const who = source ? 'the source guest' : 'the leftover guest'
		const live = await readDomainState(m, `${m.name}: ${who} could not be stopped`)
		if (live && live !== 'shut off') {
			try {
				await virsh('destroy', domain(m.id))
			} catch {
				throw new RpcError('BAD_GATEWAY', `${m.name}: ${who} could not be stopped`)
			}
		}
		if (live) {
			try {
				await undefineDomain(m)
			} catch {
				throw new RpcError('BAD_GATEWAY', `${m.name}: ${who} could not be removed`)
			}
		}
		if (await readDomainState(m, `${m.name}: ${who} could not be removed`)) throw new RpcError('BAD_GATEWAY', `${m.name}: ${who} could not be removed`)
	}

	async function releaseGuestConnectors(id) {
		if (typeof connector?.releaseGuests !== 'function') return
		await connector.releaseGuests(id).catch((error) => console.error('[omarchyd] guest connector', error?.message ?? error))
	}
	function forgetRuntime(id) {
		series.delete(id)
		seriesAt.delete(id)
		lastPoint.delete(id)
		lastRaw.delete(id)
		busy.delete(id)
	}
	async function dropNixosShare(id) {
		if (!/^[a-f0-9]{8}$/.test(String(id ?? ''))) return
		await rm(join(dataDir, 'nixos-configs', id), {recursive: true, force: true}).catch((error) => console.error('[omarchyd] nixos config', error?.message ?? error))
	}
	async function sweepNixosShares(liveIds) {
		const names = await readdir(join(dataDir, 'nixos-configs')).catch(() => [])
		for (const name of names) {
			if (!/^[a-f0-9]{8}$/.test(name) || liveIds.has(name)) continue
			await dropNixosShare(name)
		}
	}
	async function forgetMachineTraces(m) {
		void Promise.resolve(pace?.forget?.(m.id)).catch((error) => console.error('[omarchyd] check rate', error?.message ?? error))
		forgetRuntime(m.id)
		await dropNixosShare(m.id)
		await releaseGuestConnectors(m.id)
		if (typeof forgetGuests !== 'function') return
		const liveIds = new Set(machines.map((row) => row.id))
		const liveNames = new Set(machines.map((row) => row.name))
		await Promise.resolve(forgetGuests({id: m.id, name: liveNames.has(m.name) ? '' : m.name, liveIds, liveNames})).catch((error) => console.error('[omarchyd] guest traces', error?.message ?? error))
	}
	async function uninstall(input, ctx) {
		await ready
		const m = find(input?.id)
		if (busy.get(m.id)?.state === 'installing' || busy.get(m.id)?.state === 'downloading') throw new RpcError('CONFLICT', `${m.name} is still being set up`)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		if (m.options?.protection && !input?.force) throw new RpcError('PRECONDITION_FAILED', `${m.name} is protected. Turn off Protection in its options to delete it.`)
		if (hostOf(m) !== 'server') {
			assertOwner(ctx)
			let swarm = null
			try {
				swarm = await connector?.list?.()
			} catch {}
			if (Array.isArray(swarm) && !swarm.some((a) => a?.id === hostOf(m))) {
				machines = machines.filter((x) => x.id !== m.id)
				await save()
				await forgetMachineTraces(m)
				return true
			}
			const {hostId, hostName, agent} = await hostAgent(m)
			if (!agent.online) throw new RpcError('PRECONDITION_FAILED', `${hostName} is offline, so ${m.name} was not deleted.`)
			if (!agent.allowed?.vms || !agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${hostName} again with Virtual machines switched on.`)
			try {
				await remoteCall(hostId, 'vm-undefine', {guestId: m.id})
			} catch (error) {
				throw engineFailure(error, m.name, 'delete')
			}
			machines = machines.filter((x) => x.id !== m.id)
			await save()
			await forgetMachineTraces(m)
			return true
		}
		const live = await readDomainState(m)
		if (live && live !== 'shut off') {
			try {
				await virsh('destroy', domain(m.id))
			} catch {
				throw new RpcError('BAD_GATEWAY', `${m.name} was not deleted because it could not be shut down`)
			}
		}
		if (live) await undefineDomain(m)
		await dropMacvtap(m)
		await removeGuestDir(m.id)
		machines = machines.filter((x) => x.id !== m.id)
		await save()
		await forgetMachineTraces(m)
		await usbReleased?.(m.usbDevices ?? [])
		return true
	}

	async function forgetHostGuests(input = {}) {
		await ready
		const hostId = String(input?.hostId ?? '')
		if (!/^[0-9a-f]{12}$/.test(hostId)) throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
		const includeProtected = input?.includeProtected === true
		const chosen = machines.filter((m) => hostOf(m) === hostId && (includeProtected || !m.options?.protection))
		for (const m of chosen) cancelShutdownWatch(m.id)
		const removed = []
		let swarm = null
		try {
			swarm = await connector?.list?.()
		} catch {}
		const agent = Array.isArray(swarm) ? swarm.find((row) => row?.id === hostId) : null
		const online = agent?.online === true
		if (typeof input?.onPlanned === 'function') await input.onPlanned(chosen.map((m) => ({id: m.id, hostId})))
		for (const m of chosen) {
			if (busy.get(m.id)?.state === 'installing' || busy.get(m.id)?.state === 'downloading') throw new RpcError('CONFLICT', `${m.name} is still being set up`)
			if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
			if (online) {
				if (!agent.allowed?.vms || !agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${agent.name || 'that computer'} again with Virtual machines switched on.`)
				try {
					await remoteCall(hostId, 'vm-undefine', {guestId: m.id})
				} catch (error) {
					throw engineFailure(error, m.name, 'delete')
				}
			}
			machines = machines.filter((row) => row.id !== m.id)
			await save()
			await forgetMachineTraces(m)
			const gone = {id: m.id, hostId}
			removed.push(gone)
			if (typeof input?.onDropped === 'function') await input.onDropped(gone)
		}
		return {vms: removed}
	}

	async function updateSettings(input, ctx) {
		await ready
		const m = find(input?.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		refuseIfBusy(m)
		if (input.portForwards !== undefined) {
			if (!Array.isArray(input.portForwards) || input.portForwards.length > 32) throw new RpcError('BAD_REQUEST', 'Invalid port forwards')
			const seen = new Set()
			const used = new Set(machines.filter((x) => x.id !== m.id && hostOf(x) === hostOf(m)).flatMap((x) => (x.portForwards ?? []).map((f) => `${f.protocol}:${f.hostPort}`)))
			const next = input.portForwards.map((f) => {
				const protocol = f?.protocol === 'udp' ? 'udp' : 'tcp'
				const hostPort = Number(f?.hostPort)
				const guestPort = Number(f?.guestPort)
				if (!Number.isInteger(hostPort) || hostPort < PORT_MIN || hostPort > PORT_MAX) throw new RpcError('BAD_REQUEST', `Server ports must be between ${PORT_MIN} and ${PORT_MAX}`)
				if (!Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535) throw new RpcError('BAD_REQUEST', 'Machine ports must be between 1 and 65535')
				const key = `${protocol}:${hostPort}`
				if (seen.has(key) || used.has(key)) throw new RpcError('CONFLICT', `Port ${hostPort} is already forwarded`)
				seen.add(key)
				return {id: typeof f.id === 'string' && /^[\w-]{1,40}$/.test(f.id) ? f.id : randomBytes(4).toString('hex'), protocol, hostPort, guestPort}
			})
			const running = (await liveState(m)) !== 'stopped'
			if (running && m.liveForwards === undefined) m.liveForwards = (m.portForwards ?? []).map(forwardKey)
			else if (!running) delete m.liveForwards
			m.portForwards = next
			await markChanged(m)
		}
		return true
	}

	function beginTask(m, type, detail) {
		const by = String(taskActor() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64)
		const t = {id: randomBytes(4).toString('hex'), type, ...(detail ? {detail} : {}), ...(by ? {by} : {}), status: 'running', startedAt: Date.now()}
		m.tasks = [t, ...(m.tasks ?? [])].slice(0, 100)
		return t
	}
	function endTask(m, t, error) {
		Object.assign(t, {status: error ? 'error' : 'ok', endedAt: Date.now(), ...(error ? {message: String(error.message ?? error).slice(0, 500)} : {})})
	}
	async function task(m, type, detail, fn) {
		const t = beginTask(m, type, detail)
		await save().catch(() => {})
		try {
			const out = await fn()
			endTask(m, t)
			return out
		} catch (error) {
			endTask(m, t, error)
			throw error
		} finally {
			await save().catch(() => {})
		}
	}
	async function allTasks() {
		await ready
		return machines
			.flatMap((m) => (m.tasks ?? []).slice(0, 50).map((t) => ({...t, machineId: m.id, machineName: m.name, vmid: m.vmid})))
			.sort((a, b) => b.startedAt - a.startedAt)
			.slice(0, 100)
	}

	const liveState = async (m, opts) => (hostOf(m) === 'server' ? (STATE[(await domainStates(opts)).get(domain(m.id))] ?? 'stopped') : remoteLive(m))
	const domainOpen = async (m) => {
		if (hostOf(m) !== 'server') {
			try {
				const word = parseVmState(await remoteCall(hostOf(m), 'vm-state', {}))[domain(m.id)]
				return word != null && word !== 'shut off'
			} catch {
				return false
			}
		}
		const raw = (await domainStates()).get(domain(m.id))
		return raw != null && raw !== 'shut off'
	}
	const refuseIfBusy = (m) => {
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
	}
	async function requireStopped(m, what) {
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		if ((await liveState(m)) !== 'stopped') throw new RpcError('PRECONDITION_FAILED', `Shut down ${m.name} first to ${what}`)
	}
	async function markChanged(m, {markPending = true} = {}) {
		if (m.state !== 'error' && !isBusy(m.id)) {
			try {
				await define(m)
			} catch (error) {
				throw engineFailure(error, m.name, 'save that change')
			}
			if (markPending && (await liveState(m)) !== 'stopped') m.pending = true
		}
		await save()
	}
	const writable = (m) => {
		if (m.state === 'error' || busy.get(m.id)?.state === 'installing' || busy.get(m.id)?.state === 'downloading') throw new RpcError('PRECONDITION_FAILED', `${m.name} isn’t set up yet`)
	}

	function connectorAbilities(os, given) {
		const defaults = defaultConnectorAbilities(os)
		if (!given || typeof given !== 'object' || Array.isArray(given)) return defaults
		return Object.fromEntries(Object.keys(defaults).map((k) => [k, given[k] === true]))
	}

	function qemuAgentFor(m) {
		if (hostOf(m) === 'server') return qemuAgent({run, domain: domain(m.id)})
		return qemuAgent({run: remoteGuestAgentRun({call: (name, args) => remoteCall(hostOf(m), name, args), guestId: m.id}), domain: domain(m.id)})
	}

	const sleepUnref = (ms) => new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
	})
	async function guestExecExit(agent, m, cmd) {
		const tick = Math.min(1_000, Math.max(25, Math.floor(connectorEnrollTimeoutMs / 4)))
		const started = await agent.exec(cmd)
		if (!started?.pid) throw new RpcError('BAD_GATEWAY', `${m.name} didn’t start the connector installer`)
		const until = Date.now() + connectorEnrollTimeoutMs
		let result
		while (Date.now() < until) {
			result = await agent.status(started.pid)
			if (result?.exited) break
			await new Promise((r) => setTimeout(r, tick))
		}
		if (!result?.exited) throw new RpcError('PRECONDITION_FAILED', `${m.name} didn’t finish the connector installer`)
		return result
	}
	function guestAlreadyEnrolled(listed, id) {
		return (Array.isArray(listed) ? listed : []).some((a) => a?.guestOf === id)
	}
	function windowsGuest(m) {
		return /win/i.test(String(m?.osId ?? ''))
	}
	function windowsOsInfo(info = {}) {
		const id = String(info?.id ?? '').toLowerCase()
		const name = String(info?.name ?? '')
		return id === 'mswindows' || /win/i.test(id) || /windows/i.test(name)
	}
	async function guestIsWindows(agent, m) {
		if (windowsGuest(m)) return true
		try {
			return windowsOsInfo(await agent.osInfo?.() ?? {})
		} catch {
			return false
		}
	}
	function mdnsOffExecs(m, windows = windowsGuest(m)) {
		if (windows) return windowsMdnsOffCommands()
		const rows = alpineGuest(m.osId) ? alpineMdnsOffCommands() : linuxMdnsOffCommands()
		return rows.map(([path, ...args]) => ({path, args}))
	}
	async function waitGuestExec(agent, pid) {
		const tick = Math.min(1_000, Math.max(25, Math.floor(connectorEnrollTimeoutMs / 4)))
		const until = Date.now() + connectorEnrollTimeoutMs
		let result
		while (Date.now() < until) {
			result = await agent.status(pid)
			if (result?.exited) return result
			await sleepUnref(tick)
		}
		return result
	}
	// The name of the computer a VM runs on: this server's, or a joined computer's as it reported it.
	async function hostComputerName(m) {
		return hostOf(m) === 'server' ? serverHostname() : (await listedAgents().catch(() => [])).find((a) => a.id === hostOf(m))?.info?.hostname
	}
	function maybeProtectGuestLan(m) {
		if (!m || lanIdentityWanted(m.lanIdentity)) return
		if (!windowsGuest(m) && connectorKind(m.osId) === 'unsupported') return
		void protectGuestLan(m).catch(() => {})
	}
	async function protectGuestLan(m) {
		const agent = qemuAgentFor(m)
		const deadline = Date.now() + connectorAgentWaitMs
		let up = false
		while (Date.now() < deadline) {
			try {
				await agent.ping()
				up = true
				break
			} catch {
				const left = deadline - Date.now()
				if (left <= 0) break
				await sleepUnref(Math.min(200, left))
			}
		}
		if (!up) return
		const windows = await guestIsWindows(agent, m)
		const nixos = isNixosGuest(m.osId, m.nixos) && !windows
		for (const cmd of mdnsOffExecs(m, windows)) {
			try {
				const started = await agent.exec(nixos ? nixosGuestExec(cmd) : cmd)
				if (started?.pid) await waitGuestExec(agent, started.pid)
			} catch {}
		}
	}
	function maybeResumeGuestConnector(m) {
		if (!m || m.skipConnector) return
		const user = String(m.cloudInit?.username ?? '').trim()
		if (!user || connectorKind(m.osId) === 'unsupported') return
		if ((m.tasks ?? []).some((row) => row.type === 'connector' && row.status === 'running')) return
		const installIfMissing = isNixosGuest(m.osId, m.nixos) || /alpine/i.test(String(m.osId ?? ''))
		void reconcileGuestConnector(m, user, installIfMissing)
	}
	async function reconcileGuestConnector(m, username, installIfMissing) {
		const listed = await connector?.list?.().catch(() => [])
		const row = (Array.isArray(listed) ? listed : []).find((a) => a?.guestOf === m.id)
		if (row?.online) return
		if (row) {
			await refreshGuestConnectorDial(m, username).catch(() => {})
			return
		}
		if (installIfMissing) waitForGuestConnector(m.id, username)
	}
	async function readGuestGateway(agent, m) {
		try {
			const gateway = guestDefaultGateway(await agent.routes?.() ?? [])
			if (gateway) return gateway
		} catch {}
		try {
			const cmd = {path: 'bash', args: ['-lc', 'ip -4 route show default']}
			const route = await guestExecExit(agent, m, isNixosGuest(m.osId, m.nixos) ? nixosGuestExec(cmd) : cmd)
			if (route.exitcode === 0) return guestGatewayFromIpRoute(route.out)
		} catch {}
		return ''
	}
	async function refreshGuestConnectorDial(m, username) {
		const agent = qemuAgentFor(m)
		const deadline = Date.now() + connectorAgentWaitMs
		let up = false
		while (Date.now() < deadline) {
			try {
				await agent.ping()
				up = true
				break
			} catch {
				const left = deadline - Date.now()
				if (left <= 0) break
				await sleepUnref(Math.min(200, left))
			}
		}
		if (!up) return
		const routeDeadline = Date.now() + 3 * 60_000
		const gateway = await readUntilGateway(() => readGuestGateway(agent, m), {deadline: routeDeadline, sleep: sleepUnref})
		if (!gateway) {
			void accountNotice(null, {text: `${m.name}’s connector didn’t reconnect.`, href: '#/machines', level: 'problem', expireAt: null})
			return
		}
		const dial = hostOf(m) === 'server' ? gateway : ''
		const cmd = guestConnectorDialRefresh({username, dial})
		const result = await guestExecExit(agent, m, isNixosGuest(m.osId, m.nixos) ? nixosGuestExec(cmd) : cmd)
		if (result.exitcode !== 0) {
			void accountNotice(null, {text: `${m.name}’s connector didn’t reconnect.`, href: '#/machines', level: 'problem', expireAt: null})
		}
	}
	function waitForGuestConnector(id, username) {
		const m = machines.find((row) => row.id === id)
		if (!m) return
		const agent = qemuAgentFor(m)
		const deadline = Date.now() + connectorAgentWaitMs
		const gap = Math.min(2_000, Math.max(20, Math.floor(connectorAgentWaitMs / 8) || 20))
		const runWait = async () => {
			const listed = await connector?.list?.().catch(() => [])
			if (guestAlreadyEnrolled(listed, id)) return
			const t = beginTask(m, 'connector')
			await save().catch(() => {})
			let lastError = null
			let enrolled = false
			let installed = false
			const pause = async () => {
				const left = deadline - Date.now()
				if (left <= 0) return false
				await sleepUnref(Math.min(gap, left))
				return true
			}
			try {
				while (Date.now() < deadline) {
					const again = await connector?.list?.().catch(() => [])
					if (guestAlreadyEnrolled(again, id)) {
						enrolled = true
						return
					}
					let up = false
					try {
						await agent.ping()
						up = true
					} catch {
						up = false
					}
					if (!up) {
						if (!await pause()) return
						continue
					}
					const user = String(username ?? m.cloudInit?.username ?? '').trim()
					if (connectorKind(m.osId) === 'linux' && user) {
						try {
							const readyCmd = isNixosGuest(m.osId, m.nixos) ? nixosGuestBootstrap({username: user}) : guestConnectorReadyCommand({username: user})
							const ready = await guestExecExit(agent, m, readyCmd)
							if (ready.exitcode !== 0) {
								if (/omarchy/i.test(String(m.osId ?? ''))) {
									try { await guestExecExit(agent, m, omarchyGuestAgentSeedCommand()) } catch {}
								}
								if (!await pause()) return
								continue
							}
						} catch {
							if (!await pause()) return
							continue
						}
					}
					try {
						const out = await installConnector({id, username: user})
						if (out?.status === 'needs-agent') {
							if (!await pause()) return
							continue
						}
						if (out?.status === 'unsupported') return
						if (out?.status === 'started' || out?.status === 'joined') {
							installed = true
							enrolled = true
							return
						}
					} catch (error) {
						lastError = error
						if (!await pause()) return
					}
				}
			} finally {
				if (t.status === 'running') {
					if (installed) endTask(m, t)
					else if (enrolled) m.tasks = (m.tasks ?? []).filter((row) => row.id !== t.id)
					else {
						endTask(m, t, lastError || new Error('The guest agent didn’t come up in time'))
						void accountNotice(null, {text: `Couldn’t install the connector on ${m.name}.`, href: '#/machines', level: 'problem', expireAt: null})
					}
					await save().catch(() => {})
				}
			}
		}
		runWait().catch(() => {})
	}

	async function installConnector(input = {}, ctx) {
		await ready
		const m = find(input?.id)
		// busy 'stopping' covers a Shut down that pressed the power button but hasn't set up its wait yet.
		if (shutdownWatches.has(m.id) || shutdownForcing(m.id) || busy.get(m.id)?.state === 'stopping') throw new RpcError('PRECONDITION_FAILED', `${m.name} is shutting down. Choose Keep it on first, then install the connector.`)
		connectorInstalls.set(m.id, (connectorInstalls.get(m.id) ?? 0) + 1)
		try {
			return await installConnectorNow(m, input, ctx)
		} finally {
			const left = (connectorInstalls.get(m.id) ?? 1) - 1
			if (left > 0) connectorInstalls.set(m.id, left)
			else connectorInstalls.delete(m.id)
		}
	}
	async function installConnectorNow(m, input, ctx) {
		const os = connectorKind(m.osId)
		if (os === 'unsupported') return {status: 'unsupported', os: 'other', message: 'This operating system can’t run the connector.'}
		if (hostOf(m) !== 'server') {
			const info = await hostAgent(m)
			if (!info.agent.online) throw new RpcError('PRECONDITION_FAILED', `${info.hostName} is offline right now`)
			if (!info.agent.allowed?.vms || !info.agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${info.hostName} again with Virtual machines switched on.`)
		}
		if ((await liveState(m)) !== 'running') throw new RpcError('PRECONDITION_FAILED', 'Start the machine first.')
		const agent = qemuAgentFor(m)
		try {
			await agent.ping()
		} catch {
			return {status: 'needs-agent', os}
		}
		// A machine installed by hand (an ISO) has no account MODC made: ask for it, once, and keep it.
		const asked = String(input?.username ?? '').trim()
		const username = asked || String(m.cloudInit?.username ?? m.connectorUser ?? '').trim()
		if (os === 'linux' && !username) return {status: 'needs-username', os}
		if (os === 'linux' && (!/^[a-z_][a-z0-9_.-]{0,31}$/.test(username) || username === 'root')) throw new RpcError('BAD_REQUEST', 'Use the name of your account in the machine (not root).')
		if (os === 'linux' && asked) {
			const known = await guestExecExit(agent, m, isNixosGuest(m.osId, m.nixos) ? nixosGuestExec({path: 'id', args: ['-u', '--', username]}) : {path: 'id', args: ['-u', '--', username]}).catch(() => ({exitcode: 1}))
			if (known.exitcode !== 0) return {status: 'needs-username', os, message: `${m.name} has no account named ${username}.`}
			if (!m.cloudInit?.username && m.connectorUser !== username) {
				m.connectorUser = username
				await save()
			}
		}
		const tick = Math.min(1_000, Math.max(25, Math.floor(connectorEnrollTimeoutMs / 4)))
		const nixos = isNixosGuest(m.osId, m.nixos)
		if (os === 'linux' && nixos) {
			const boot = await guestExecExit(agent, m, nixosGuestBootstrap({username}))
			if (boot.exitcode !== 0) throw new RpcError('PRECONDITION_FAILED', `${m.name} couldn’t prepare the NixOS account for the connector.`)
		}
		if (os === 'linux') {
			for (const cmd of guestConnectorPrep({username, osId: m.osId})) {
				const prepared = await guestExecExit(agent, m, nixos ? nixosGuestExec(cmd) : cmd)
				if (prepared.exitcode !== 0) throw new RpcError('PRECONDITION_FAILED', `${m.name} couldn’t prepare the connector installer.`)
			}
		}
		const abilities = connectorAbilities(os, input?.abilities)
		const pair = await connector.pair({machineId: m.id, ...abilities})
		let exclude = []
		let gateway = ''
		try {
			exclude = guestOwnAddresses(await agent.interfaces?.() ?? [])
		} catch {}
		if (!nixos) {
			try {
				gateway = guestDefaultGateway(await agent.routes?.() ?? [])
			} catch {}
		}
		if (!gateway) {
			try {
				const cmd = {path: 'bash', args: ['-lc', 'ip -4 route show default']}
				const route = await guestExecExit(agent, m, nixos ? nixosGuestExec(cmd) : cmd)
				if (route.exitcode === 0) gateway = guestGatewayFromIpRoute(route.out)
			} catch {}
		}
		const url = guestReachableUrl({addresses: pair.addresses, port: pair.port, exclude, gateway})
		const dial = guestDialAddress({addresses: pair.addresses, port: pair.port, exclude, gateway})
		if (!url) throw new RpcError('PRECONDITION_FAILED', 'This server has no address the guest can reach.')
		const caPem = /^https:\/\//i.test(String(pair.source ?? '')) ? undefined : await connector.caCertificate()
		const enroll = guestConnectorExec({os, osId: m.osId, username, source: pair.source, server: url, ca: pair.ca, token: pair.token, allow: connectorAllowList(os, abilities), caPem, dial})
		const result = await guestExecExit(agent, m, nixos ? nixosGuestExec(enroll) : enroll)
		if (result.exitcode !== 0) throw new RpcError('PRECONDITION_FAILED', `${m.name} couldn’t install the connector.`)
		const poll = async () => {
			const joinUntil = Date.now() + connectorEnrollTimeoutMs
			while (Date.now() < joinUntil) {
				const agents = await connector.list().catch(() => [])
				if ((Array.isArray(agents) ? agents : []).some((a) => a?.guestOf === m.id)) return
				await new Promise((r) => setTimeout(r, tick))
			}
			throw new Error('The connector didn’t join in time')
		}
		const who = ctx?.auth?.userId ? ctx.auth : null
		const joined = () => accountNotice(who, {text: `${m.name} joined`, href: '#/machines', level: 'note', expireAt: Date.now() + TOAST_LIFE_MS})
		const existing = (m.tasks ?? []).find((row) => row.type === 'connector' && row.status === 'running')
		if (existing) {
			await poll()
			void joined()
			return {status: 'started', os, taskId: existing.id}
		}
		const work = task(m, 'connector', null, poll)
		const taskId = m.tasks[0].id
		work.then(
			() => joined(),
			() => {},
		)
		return {status: 'started', os, taskId}
	}

	const series = new Map()
	const seriesAt = new Map()
	const lastPoint = new Map()
	const lastRaw = new Map()
	const COUNTED = new Set(['running', 'paused', 'blocked', 'pmsuspended'])
	let inFlight = false
	function ingestDomstats(text, now, mono) {
		for (const block of text.split(/\n(?=Domain: )/)) {
			const name = /Domain: '([^']+)'/.exec(block)?.[1]
			const m = machines.find((x) => domain(x.id) === name)
			if (!m) continue
			const kv = {}
			for (const line of block.split('\n')) {
				const mm = /^\s*([\w.]+)=(\d+)/.exec(line)
				if (mm) kv[mm[1]] = Number(mm[2])
			}
			const sum = (re) => Object.entries(kv).reduce((a, [k, v]) => (re.test(k) ? a + v : a), 0)
			const raw = {t: mono, cpuNs: kv['cpu.time'] ?? 0, rx: sum(/^net\.\d+\.rx\.bytes$/), tx: sum(/^net\.\d+\.tx\.bytes$/), rd: sum(/^block\.\d+\.rd\.bytes$/), wr: sum(/^block\.\d+\.wr\.bytes$/)}
			const prev = lastRaw.get(m.id)
			lastRaw.set(m.id, raw)
			if (!prev || raw.cpuNs < prev.cpuNs || raw.t <= prev.t) continue
			const secs = (raw.t - prev.t) / 1000
			const vcpus = (m.sockets ?? 1) * m.cores
			const point = {
				t: now,
				cpu: Math.min(100, Math.round(((raw.cpuNs - prev.cpuNs) / (secs * 1e9 * vcpus)) * 1000) / 10),
				memMb: Math.round((kv['balloon.rss'] ?? 0) / 1024),
				netIn: Math.round((raw.rx - prev.rx) / secs),
				netOut: Math.round((raw.tx - prev.tx) / secs),
				diskRead: Math.round((raw.rd - prev.rd) / secs),
				diskWrite: Math.round((raw.wr - prev.wr) / secs),
			}
			lastPoint.set(m.id, point)
			const list = series.get(m.id) ?? []
			const keptAt = seriesAt.get(m.id)
			const seriesGap = pace ? pace.vm(pace.effective(m.id)).series : seriesIntervalMs
			if (keptAt === undefined || !list.length || mono - keptAt >= seriesGap) {
				seriesAt.set(m.id, mono)
				list.push(point)
				if (list.length > 360) list.splice(0, list.length - 360)
				series.set(m.id, list)
			}
		}
	}
	async function sample() {
		if (inFlight) return
		if (!machines.some((m) => !isBusy(m.id))) return
		inFlight = true
		try {
			const stamp = Date.now()
			const texts = []
			const localDue = hostDue('server', stamp)
			if (localDue) {
				const stateOpts = pace ? {paced: true} : undefined
				const states = await domainStates(stateOpts)
				let failed = Boolean(stateOpts?.failed)
				const counted = machines.some((m) => hostOf(m) === 'server' && !isBusy(m.id) && COUNTED.has(states.get(domain(m.id))))
				let got = false
				if (!failed && counted) {
					try {
						const now = Date.now()
						const mono = performance.now()
						const text = await virsh('domstats', '--list-running', '--cpu-total', '--balloon', '--interface', '--block')
						if (text) {
							texts.push({text, now, mono})
							got = true
						}
					} catch {
						failed = true
					}
				}
				if (pace && (got || (!failed && !counted && !stateOpts?.cached))) stampHost('server', stamp)
			}
			const remoteHosts = [...new Set(machines.filter((m) => hostOf(m) !== 'server' && !isBusy(m.id)).map((m) => hostOf(m)))]
			const dueRemote = pace ? remoteHosts.filter((hostId) => hostDue(hostId, stamp)) : remoteHosts
			if (!pace || dueRemote.length) {
				const agents = await listedAgents()
				for (const hostId of dueRemote) {
					const online = Boolean(agents.find((a) => a.id === hostId)?.online)
					let failed = !online
					let got = false
					if (online) {
						try {
							const now = Date.now()
							const mono = performance.now()
							const text = await remoteCall(hostId, 'vm-stats', {})
							if (text) {
								texts.push({text: String(text), now, mono})
								got = true
							}
						} catch {
							failed = true
						}
					}
					const counted = machines.some((m) => {
						if (hostOf(m) !== hostId || isBusy(m.id)) return false
						const live = m.hostState ?? m.state
						return live === 'running' || live === 'suspended'
					})
					if (pace && (got || (!failed && !counted))) stampHost(hostId, stamp)
				}
			}
			if (!texts.length) return
			for (const row of texts) ingestDomstats(row.text, row.now, row.mono)
		} finally {
			inFlight = false
		}
	}
	let sampler = null
	let watchedAt = 0
	function touchWatch() {
		watchedAt = Date.now()
		if (sampler) return
		void sample().catch(() => {})
		sampler = setInterval(() => {
			if (Date.now() - watchedAt >= watchIdleMs) {
				clearInterval(sampler)
				sampler = null
				return
			}
			void sample().catch(() => {})
		}, statsIntervalMs)
		sampler.unref?.()
	}
	function packStats(m) {
		const points = series.get(m.id) ?? []
		return {memoryMb: m.memoryMb, vcpus: (m.sockets ?? 1) * m.cores, points, last: lastPoint.get(m.id) ?? points.at(-1) ?? null}
	}
	async function statsFor(input) {
		await ready
		touchWatch()
		if (!input?.id) return Object.fromEntries(machines.map((m) => [m.id, packStats(m)]))
		return packStats(find(input.id))
	}

	async function protectRunningGuests() {
		const states = await domainStates({cache: false})
		for (const m of machines) {
			if (hostOf(m) !== 'server') continue
			if (states.get(domain(m.id)) !== 'running') continue
			maybeProtectGuestLan(m)
		}
		if (!machines.some((m) => hostOf(m) !== 'server')) return
		void protectJoinedRunningGuests()
	}

	async function protectJoinedRunningGuests() {
		const agents = await listedAgents().catch(() => [])
		for (const agent of agents) {
			if (!agent?.online || !agent.allowed?.vms || !agent.on?.vms) continue
			if (!machines.some((m) => hostOf(m) === agent.id)) continue
			let parsed
			try {
				parsed = parseVmState(await remoteCall(agent.id, 'vm-state', {}))
			} catch {
				continue
			}
			for (const m of machines) {
				if (hostOf(m) !== agent.id) continue
				if (parsed[domain(m.id)] !== 'running') continue
				maybeProtectGuestLan(m)
			}
		}
	}

	async function autostart(skip = new Set()) {
		const list = machines.filter((m) => hostOf(m) === 'server' && m.options?.onBoot && m.state !== 'error' && !skip.has(m.id)).sort((a, b) => (a.options.startupOrder ?? 999) - (b.options.startupOrder ?? 999) || a.vmid - b.vmid)
		if (!list.length) return
		const states = await domainStates({cache: false})
		for (const m of list) {
			if (states.get(domain(m.id)) === 'running') continue
			await lifecycle((d) => ['start', d], 'starting')({id: m.id}).catch((e) => console.error('[omarchyd] start on boot', m.name, e.message))
			domainCache = null
			const wait = Math.min(600, Math.max(0, Number(m.options.startupDelay) || 0))
			if (wait) await new Promise((r) => setTimeout(r, wait * 1000))
		}
		domainCache = null
	}

	const booting = new Set()
	async function bootRemote(hostId) {
		if (!/^[0-9a-f]{12}$/.test(String(hostId ?? ''))) return
		if (booting.has(hostId)) return
		booting.add(hostId)
		try {
			await ready
			const agent = (await listedAgents()).find((a) => a.id === hostId)
			if (!agent?.online || !agent.allowed?.vms || !agent.on?.vms) return
			const list = machines.filter((m) => hostOf(m) === hostId && m.options?.onBoot && m.state !== 'error' && m.state !== 'installing').sort((a, b) => (a.options.startupOrder ?? 999) - (b.options.startupOrder ?? 999) || a.vmid - b.vmid)
			for (const m of list) {
				// This runs on every hello from that computer, not only after it restarted. A machine waiting to
				// shut down (or being turned off) was asked to go off: it isn't started, and the wait's own checks
				// decide what happens (a computer that was unreachable makes it leave the machine on, with a note).
				if (shutdownForcing(m.id) || shutdownWatches.has(m.id)) continue
				try {
					await remoteCall(hostId, 'vm-start', {guestId: m.id})
					maybeProtectGuestLan(m)
				} catch (error) {
					const message = String(error?.message ?? error)
					if (/already (?:running|active)/i.test(message)) maybeProtectGuestLan(m)
					else console.error('[omarchyd] start on boot', m.name, message)
				}
				const wait = Math.min(600, Math.max(0, Number(m.options.startupDelay) || 0))
				if (wait) await new Promise((r) => setTimeout(r, wait * 1000))
			}
		} finally {
			booting.delete(hostId)
		}
	}

	let videoModels = null
	let headModels = null
	async function availableVideo() {
		if (videoModels) return videoModels
		if (arch === 'arm64') {
			headModels = ['virtio']
			return (videoModels = ['virtio', 'none'])
		}
		let out
		try {
			out = await run('qemu-system-x86_64', ['-device', 'help'], {timeout: 15_000})
		} catch {
			return null
		}
		const text = String(out ?? '')
		const has = (n) => text.includes(`"${n}"`)
		const models = ['vga', ...(has('bochs-display') ? ['bochs'] : []), ...(has('virtio-vga') ? ['virtio'] : []), ...(has('qxl-vga') ? ['qxl'] : []), ...(has('cirrus-vga') ? ['cirrus'] : []), 'none']
		const capable = []
		for (const model of models) {
			const device = VIDEO_DEVICE[model]
			if (!device) continue
			let help
			try {
				help = await run('qemu-system-x86_64', ['-device', `${device},help`], {timeout: 15_000})
			} catch {
				return null
			}
			if (String(help ?? '').includes('max_outputs=')) capable.push(model)
		}
		headModels = capable
		videoModels = models
		return videoModels
	}

	async function node(input, ctx) {
		await ready
		const machineId = String(input?.id ?? '').trim()
		if (machineId) {
			const m = find(machineId)
			if (hostOf(m) !== 'server') {
				const hostId = hostOf(m)
				const {status, hostName} = await hostStatus(hostId, ctx)
				const libvirtAvailable = status.libvirt === true
				const kvmAvailable = status.kvm === true
				const models = Array.isArray(status.videoModels) ? status.videoModels.filter((v) => v === 'vga' || v === 'virtio' || v === 'bochs' || v === 'qxl' || v === 'cirrus' || v === 'none') : []
				const videoModels = models.length ? models : status.arch === 'arm64' ? ['virtio', 'none'] : ['vga', 'none']
				const hostMachines = machines.filter((x) => hostOf(x) === hostId)
				return {
					hostname: hostName,
					cpuModel: '',
					threads: Number(status.threads) || 1,
					loadAverage: [],
					memoryTotalMb: Number(status.memoryMb) || 0,
					memoryFreeMb: Math.max(0, Math.round((Number(status.freeGb) || 0) * 1024)),
					uptimeSeconds: 0,
					storage: {totalGb: 0, freeGb: Number(status.freeGb) || 0},
					libvirtVersion: status.libvirtVersion ?? null,
					qemuVersion: status.qemu ?? null,
					hostArchitecture: status.arch === 'arm64' ? 'arm64' : 'amd64',
					libvirtAvailable,
					kvmAvailable,
					...(libvirtAvailable && !kvmAvailable ? {performanceWarning: kvmWarning} : {}),
					videoModels,
					multiHeadModels: reportedHeads(status, videoModels),
					cpuTypes: CPU_TYPES,
					nicModels: NICS,
					diskBuses: BUSES,
					diskCaches: CACHES,
					counts: {total: hostMachines.length, running: hostMachines.filter((x) => (x.hostState ?? x.state) === 'running').length},
				}
			}
		}
		const caps = await capabilities()
		const fs = await statfs(base).catch(() => null)
		const cpus = os.cpus()
		const versions = await run('virsh', ['-c', LIBVIRT, 'version']).catch(() => '')
		const states = await domainStates(pace ? {paced: true} : undefined)
		return {
			hostname: os.hostname(),
			cpuModel: cpus[0]?.model?.trim() ?? '',
			threads: cpus.length,
			loadAverage: os.loadavg(),
			memoryTotalMb: Math.round(os.totalmem() / 1024 ** 2),
			memoryFreeMb: Math.round(os.freemem() / 1024 ** 2),
			uptimeSeconds: Math.round(os.uptime()),
			storage: fs ? {totalGb: Math.round((fs.blocks * fs.bsize) / 1024 ** 3), freeGb: Math.round((fs.bavail * fs.bsize) / 1024 ** 3)} : null,
			libvirtVersion: /libvirt[^\d]*([\d.]+)/i.exec(versions)?.[1] ?? null,
			qemuVersion: /Running hypervisor:\s*QEMU\s+([\d.]+)/i.exec(versions)?.[1] ?? null,
			...caps,
			videoModels: (await availableVideo()) ?? ['vga', 'none'],
			...(headModels ? {multiHeadModels: headModels} : {}),
			cpuTypes: CPU_TYPES,
			nicModels: NICS,
			diskBuses: BUSES,
			diskCaches: CACHES,
			counts: {total: machines.length, running: machines.filter((m) => states.get(domain(m.id)) === 'running').length},
		}
	}

	async function copiedFormat(file, fallback) {
		const out = await run('qemu-img', ['info', '--output=json', '-U', file], {timeout: 20_000}).catch(() => null)
		try {
			const format = JSON.parse(out)?.format
			if (typeof format === 'string' && format) return format
		} catch {}
		return fallback
	}
	async function diskInfo(file) {
		const out = await run('qemu-img', ['info', '--output=json', '-U', file], {timeout: 20_000}).catch(() => null)
		try {
			const j = JSON.parse(out)
			return {virtualGb: Math.round((j['virtual-size'] / 1024 ** 3) * 10) / 10, usedGb: Math.round(((j['actual-size'] ?? 0) / 1024 ** 3) * 10) / 10}
		} catch {
			return {}
		}
	}
	async function mediaLabel(file) {
		if (!file) return null
		if (file.startsWith(imagesDir)) {
			const img = (await images().catch(() => [])).find((i) => imagePath(i) === file)
			return img ? `${img.name} ${img.version ?? ''}`.trim() : basename(file)
		}
		if (files) {
			const {real: home} = await files.resolve('/Home').catch(() => ({real: null}))
			if (home && file.startsWith(home)) return `Home${file.slice(home.length)}`
		}
		return basename(file)
	}

	async function details(input) {
		await ready
		const m = find(input?.id)
		const remote = hostOf(m) !== 'server'
		let inspect = null
		if (remote) {
			const agent = (await listedAgents()).find((a) => a.id === hostOf(m))
			if (agent?.online) {
				try {
					inspect = await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id})
					if (typeof inspect === 'string') {
						try {
							inspect = JSON.parse(inspect)
						} catch {
							inspect = null
						}
					}
				} catch {
					inspect = null
				}
			}
		}
		const transfer = transferView(m.id)
		const b = busy.get(m.id)
		const live = transfer?.state ?? (b?.state ?? (m.state === 'error' ? 'error' : remote ? (STATE[inspect?.state] ?? m.hostState ?? 'stopped') : await liveState(m, pace ? {paced: true} : undefined)))
		const names = m.layout ? targets(m.layout) : new Map()
		const disks = []
		const inspectDisks = Array.isArray(inspect?.disks) ? inspect.disks : []
		for (const d of m.layout?.disks ?? []) {
			let info = {}
			if (remote) {
				const hit = inspectDisks.find((x) => basename(String(x.file ?? '')) === basename(String(d.file ?? '')))
				if (hit) info = {virtualGb: hit.virtualGb, usedGb: hit.usedGb}
			} else if (d.device === 'disk') {
				info = await diskInfo(d.file)
				const onPool = await places().placeOf(m.id, join(vmsDir, m.id), d.file).catch(() => null)
				if (onPool) info.place = onPool
			}
			const offline = remote && !inspect
			disks.push({id: d.id, device: d.device, bus: d.bus, target: names.get(d.id), format: d.format, role: d.role ?? null, cache: d.cache ?? 'default', discard: d.device === 'disk' ? d.discard !== false : undefined, sizeGb: offline ? null : (info.virtualGb ?? d.sizeGb ?? null), usedGb: offline ? null : (info.usedGb ?? null), media: d.device === 'cdrom' ? (remote ? (d.file ? basename(d.file) : null) : await mediaLabel(d.file)) : null, inMachineFolder: d.file?.startsWith(join(vmsDir, m.id)) ?? false, drive: d.device === 'disk' && !remote ? (info.place ?? {name: 'This server’s drive', connected: true, system: true}) : null})
		}
		let guestIps = []
		if (!remote && live === 'running' && m.options?.agent) {
			const out = await virsh('domifaddr', domain(m.id), '--source', 'agent').catch(() => '')
			guestIps = agentIpv4(out)
		} else if (remote && live === 'running') {
			guestIps = (Array.isArray(inspect?.guestIps) ? inspect.guestIps : []).map(String).filter((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && !ip.startsWith('127.'))
		}
		return {
			id: m.id,
			vmid: m.vmid,
			name: m.name,
			osId: m.osId,
			state: live === 'stopped' && m.hibernated ? 'hibernated' : live,
			...(transfer ? (transfer.progress !== undefined ? {installProgress: transfer.progress} : {}) : (b?.progress !== undefined ? {installProgress: b.progress} : {})),
			pending: !!m.pending && (live === 'running' || !!b?.graceful),
			...(b?.graceful ? {shutdownWait: true, shutdownBy: shutdownByOf(m.id)} : {}),
			createdAt: m.createdAt,
			errorMessage: m.state === 'error' ? m.errorMessage : undefined,
			networkMode: lanIdentityWanted(m.lanIdentity) ? 'bridged' : 'nat',
			hardware: {
				sockets: m.sockets ?? 1,
				cores: m.cores,
				cpuType: m.cpuType ?? 'host',
				memoryMb: m.memoryMb,
				firmware: m.layout?.firmware ?? 'bios',
				machineType: m.layout?.machineType ?? 'q35',
				video: m.layout?.video ?? 'vga',
				monitors: monitorCount(m),
				nic: m.layout?.nic ?? 'virtio',
				mac: m.mac,
				linkDown: !!m.linkDown,
				disks,
			},
			boot: m.boot ?? [],
			options: {
				onBoot: !!m.options?.onBoot,
				startupOrder: m.options?.startupOrder ?? null,
				startupDelay: m.options?.startupDelay ?? 0,
				protection: !!m.options?.protection,
				tablet: m.options?.tablet !== false,
				acpi: m.options?.acpi !== false,
				kvm: m.options?.kvm !== false,
				agent: !!m.options?.agent,
				bootMenu: !!m.options?.bootMenu,
				notes: m.options?.notes ?? '',
				shutdownTimeout: SHUTDOWN_TIMEOUTS.includes(m.options?.shutdownTimeout) ? m.options.shutdownTimeout : 180,
			},
			cloudInit: m.cloudInit ? {username: m.cloudInit.username ?? '', hostname: m.cloudInit.hostname ?? hostnameFor(m.name, m.id), sshKeys: m.cloudInit.sshKeys ?? []} : null,
			portForwards: forwardsFor(m, b?.graceful ? 'running' : live),
			snapshots: m.snapshots ?? [],
			tasks: (m.tasks ?? []).slice(0, 50),
			guestIps,
			...(m.nixos ? {nixos: true} : {}),
		}
	}

	async function nixosConfig(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (!m.nixos) throw new RpcError('BAD_REQUEST', 'That machine isn’t a NixOS guest.')
		if (hostOf(m) !== 'server') {
			await requireRemote(m, ctx)
			const out = await remoteCall(hostOf(m), 'vm-read-nixos-config', {guestId: m.id})
			if (out && typeof out === 'object' && !Array.isArray(out)) return out
			try {
				const parsed = JSON.parse(String(out ?? ''))
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
			} catch {}
			throw new RpcError('BAD_GATEWAY', 'That computer didn’t answer with a valid NixOS config')
		}
		return readConfiguration(dataDir, m.id)
	}
	async function setNixosConfig(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (!m.nixos) throw new RpcError('BAD_REQUEST', 'That machine isn’t a NixOS guest.')
		const checked = validateNixosConfig(input.config ?? '')
		if (!checked.ok) throw new RpcError('BAD_REQUEST', checked.error)
		if (hostOf(m) !== 'server') {
			await requireRemote(m, ctx)
			const cache = await readNixCache(dataDir)
			await remoteCall(hostOf(m), 'vm-write-nixos-config', {
				guestId: m.id,
				configuration: checked.config,
				cacheConf: nixCacheConfText(cache),
			})
			return nixosConfig({id: m.id}, ctx)
		}
		try {
			await writeConfiguration(dataDir, m.id, checked.config)
		} catch (error) {
			throw new RpcError('BAD_REQUEST', String(error?.message ?? error))
		}
		const cache = await readNixCache(dataDir)
		await writeCacheFragment(dataDir, m.id, cache)
		return readConfiguration(dataDir, m.id)
	}
	async function applyNixosConfig(input = {}, ctx) {
		if (input.config !== undefined && input.config !== null) {
			await setNixosConfig({id: input.id, config: input.config}, ctx)
		}
		return lifecycle((d) => ['reboot', d], 'restarting')(input, ctx)
	}

	async function updateHardware(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		let threads = os.cpus().length || 1
		let totalMb = Math.floor(os.totalmem() / 1024 ** 2)
		let videos = null
		let multi = null
		if (hostOf(m) !== 'server') {
			const status = readVmStatus(await remoteCall(hostOf(m), 'vm-status', {}))
			threads = Number(status.threads) || 1
			totalMb = Number(status.memoryMb) || totalMb
			videos = Array.isArray(status.videoModels) ? status.videoModels.filter((v) => typeof v === 'string') : []
			multi = reportedHeads(status, videos)
		}
		const sockets = input.sockets ?? m.sockets ?? 1
		const cores = input.cores ?? m.cores
		if (!Number.isInteger(sockets) || sockets < 1 || sockets > 4) throw new RpcError('BAD_REQUEST', 'Sockets must be between 1 and 4')
		if (!Number.isInteger(cores) || cores < 1 || sockets * cores > threads) throw new RpcError('BAD_REQUEST', `Sockets × cores must be between 1 and ${threads}, the server’s threads`)
		const memoryMb = input.memoryMb ?? m.memoryMb
		if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > Math.max(512, totalMb - 512)) throw new RpcError('BAD_REQUEST', `Memory must be between 256 and ${Math.max(512, totalMb - 512)} MiB`)
		const cpuType = input.cpuType ?? m.cpuType ?? 'host'
		if (!CPU_TYPES.includes(cpuType)) throw new RpcError('BAD_REQUEST', 'Unknown CPU type')
		const machineType = input.machineType ?? m.layout.machineType
		if (!['q35', 'pc'].includes(machineType)) throw new RpcError('BAD_REQUEST', 'Machine type must be q35 or i440fx (pc)')
		if (machineType !== 'pc' && machineType !== m.layout.machineType && m.layout.disks.some((d) => d.bus === 'ide')) throw new RpcError('BAD_REQUEST', 'Move the IDE drives to another bus before switching to q35: it has no IDE controller')
		const firmware = input.firmware ?? m.layout.firmware
		if (!['bios', 'efi'].includes(firmware)) throw new RpcError('BAD_REQUEST', 'Firmware must be SeaBIOS (bios) or OVMF (efi)')
		let nextMonitors = monitorCount(m)
		if (input.monitors !== undefined && input.monitors !== null) {
			if (!Number.isInteger(input.monitors) || input.monitors < 1 || input.monitors > MONITOR_MAX) throw new RpcError('BAD_REQUEST', 'Monitors must be between 1 and 4')
			if (input.monitors !== monitorCount(m)) await requireStopped(m, 'change its monitors')
			nextMonitors = input.monitors
		}
		let video = input.video ?? m.layout.video
		let models = videos
		if (!models) models = await availableVideo()
		const probeFailed = !videos && !models
		if (probeFailed && (video !== m.layout.video || nextMonitors !== monitorCount(m))) throw new RpcError('BAD_REQUEST', 'Couldn’t check this computer’s displays. Try again.')
		if (!models) models = [video]
		const capable = multi ?? headModels ?? []
		if (!models.includes(video)) throw new RpcError('BAD_REQUEST', 'That display isn’t available on this server')
		if (nextMonitors > 1 && !probeFailed) {
			if (video === 'none') throw new RpcError('BAD_REQUEST', 'A machine with no display can’t have extra monitors')
			if (!capable.includes(video)) throw new RpcError('BAD_REQUEST', 'That display can’t show more than one monitor')
		}
		const nic = input.nic ?? m.layout.nic
		if (!NICS.includes(nic)) throw new RpcError('BAD_REQUEST', 'Unknown network model')
		if (input.linkDown !== undefined && input.linkDown !== null && typeof input.linkDown !== 'boolean') throw new RpcError('BAD_REQUEST', 'Disconnect must be true or false')
		const mac = String(input.mac ?? m.mac).toLowerCase()
		if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || parseInt(mac.slice(0, 2), 16) & 1) throw new RpcError('BAD_REQUEST', 'Enter a unicast MAC address like 52:54:00:12:34:56')
		if (machines.some((x) => x.id !== m.id && x.mac === mac)) throw new RpcError('CONFLICT', 'Another machine uses that MAC address')
		const changes = []
		if (sockets !== m.sockets || cores !== m.cores) changes.push(`CPU ${sockets}×${cores}`)
		if (memoryMb !== m.memoryMb) changes.push(`memory ${memoryMb} MiB`)
		if (nextMonitors !== monitorCount(m)) changes.push(nextMonitors === 1 ? '1 monitor' : `${nextMonitors} monitors`)
		return task(m, 'hardware', changes.join(', ') || 'settings', async () => {
			Object.assign(m, {sockets, cores, memoryMb, memoryGb: Math.max(1, Math.round(memoryMb / 1024)), cpuType, mac, linkDown: input.linkDown ?? !!m.linkDown})
			Object.assign(m.layout, {machineType, firmware, video, nic})
			if (nextMonitors > 1) m.monitors = nextMonitors
			else delete m.monitors
			await markChanged(m)
			return true
		})
	}

	const HARDWARE_OPTION_DEFAULTS = {tablet: true, acpi: true, kvm: true, agent: false, bootMenu: false}
	async function updateOptions(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		refuseIfBusy(m)
		const o = {...m.options}
		let nextName
		if (input.name !== undefined) {
			const name = typeof input.name === 'string' ? input.name.trim() : ''
			if (!name || [...name].length > 64) throw new RpcError('BAD_REQUEST', 'Give the machine a name (up to 64 characters)')
			if (!xmlChars(name)) throw new RpcError('BAD_REQUEST', 'That name can’t be used')
			if (machines.some((x) => x.id !== m.id && x.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'A machine with that name already exists')
			nextName = name
		}
		for (const k of ['onBoot', 'protection', 'tablet', 'acpi', 'kvm', 'agent', 'bootMenu']) if (input[k] !== undefined) o[k] = !!input[k]
		if (input.startupOrder !== undefined) {
			const n = input.startupOrder === null || input.startupOrder === '' ? null : input.startupOrder
			if (n !== null && (!Number.isInteger(n) || n < 0 || n > 999)) throw new RpcError('BAD_REQUEST', 'Start order must be between 0 and 999')
			o.startupOrder = n
		}
		if (input.startupDelay !== undefined) {
			const n = input.startupDelay
			if (!Number.isInteger(n) || n < 0 || n > 600) throw new RpcError('BAD_REQUEST', 'Start delay must be between 0 and 600 seconds')
			o.startupDelay = n
		}
		if (input.shutdownTimeout !== undefined) {
			if (!SHUTDOWN_TIMEOUTS.includes(input.shutdownTimeout)) throw new RpcError('BAD_REQUEST', 'Choose 3 minutes, 10 minutes, or keep waiting')
			o.shutdownTimeout = input.shutdownTimeout
		}
		if (input.notes !== undefined) {
			const notes = String(input.notes)
			if (notes.length > 8000) throw new RpcError('BAD_REQUEST', 'Notes are limited to 8,000 characters')
			if (!xmlChars(notes)) throw new RpcError('BAD_REQUEST', 'Those notes can’t be used')
			o.notes = notes
		}
		return task(m, 'options', null, async () => {
			const prevName = m.name
			const prevOptions = m.options
			const hardwareChanged = Object.entries(HARDWARE_OPTION_DEFAULTS).some(([k, def]) => {
				const before = prevOptions?.[k] === undefined ? def : !!prevOptions[k]
				const after = o[k] === undefined ? def : !!o[k]
				return before !== after
			})
			const effectiveName = nextName !== undefined ? nextName : prevName
			const xmlChanged = hardwareChanged || effectiveName !== prevName || (o.notes ?? '') !== (prevOptions?.notes ?? '')
			if (nextName !== undefined) m.name = nextName
			m.options = o
			try {
				if (m.state === 'error' || !xmlChanged) await save()
				else await markChanged(m, {markPending: hardwareChanged})
			} catch (error) {
				m.name = prevName
				m.options = prevOptions
				throw error
			}
			return true
		})
	}

	async function setBootOrder(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		const ids = new Set([...m.layout.disks.map((d) => d.id), 'net'])
		const order = Array.isArray(input.order) ? input.order.map(String) : []
		if (!order.length || order.some((x) => !ids.has(x)) || new Set(order).size !== order.length) throw new RpcError('BAD_REQUEST', 'Choose at least one boot device')
		return task(m, 'boot', order.join(', '), async () => {
			m.boot = order
			if (input.bootMenu !== undefined) m.options = {...m.options, bootMenu: !!input.bootMenu}
			await markChanged(m)
			return true
		})
	}

	const findDisk = (m, diskId) => {
		const d = m.layout.disks.find((x) => x.id === diskId)
		if (!d) throw new RpcError('NOT_FOUND', 'That drive doesn’t exist')
		return d
	}
	const nextId = (m, prefix) => {
		let n = 0
		while (m.layout.disks.some((d) => d.id === `${prefix}${n}`)) n++
		return `${prefix}${n}`
	}
	const IDE_NEEDS_PC = 'IDE is only available on the i440fx (pc) machine type'
	async function remoteFreeGb(m) {
		const status = readVmStatus(await remoteCall(hostOf(m), 'vm-status', {}))
		if (status.freeGb == null || status.freeGb === '') return null
		const n = Number(status.freeGb)
		return Number.isFinite(n) ? n : null
	}
	async function addDisk(input = {}, ctx) {
		await ready
		const first = find(input.id)
		const remote = hostOf(first) !== 'server'
		if (remote) await requireRemote(first, ctx)
		const idArg = first.id
		return lock(`drives:${idArg}`, async () => {
			const m = find(idArg)
			writable(m)
			refuseIfBusy(m)
			const sizeGb = input.sizeGb
			const bus = input.bus ?? 'virtio'
			if (!Number.isInteger(sizeGb) || sizeGb < 1 || sizeGb > 4096) throw new RpcError('BAD_REQUEST', 'Disk size must be between 1 and 4096 GB')
			if (!BUSES.includes(bus)) throw new RpcError('BAD_REQUEST', 'Unknown disk bus')
			if (bus === 'ide' && m.layout.machineType !== 'pc') throw new RpcError('BAD_REQUEST', IDE_NEEDS_PC)
			if (input.cache !== undefined && !CACHES.includes(input.cache)) throw new RpcError('BAD_REQUEST', 'Unknown cache mode')
			if (m.layout.disks.length >= 16) throw new RpcError('BAD_REQUEST', 'A machine can have up to 16 drives here')
			if (hostOf(m) !== 'server') {
				const free = await remoteFreeGb(m)
				if (free != null && free < 1) throw new RpcError('PRECONDITION_FAILED', 'Not enough free space on the server')
			} else {
				const fs = await statfs(base)
				if ((fs.bavail * fs.bsize) / 1024 ** 3 < 1) throw new RpcError('PRECONDITION_FAILED', 'Not enough free space on the server')
			}
			if (hostOf(m) !== 'server' && !isSystemPlace(input.placeId)) throw new RpcError('BAD_REQUEST', 'Choosing a drive works for machines on this server only, for now.')
			const place = hostOf(m) === 'server' ? await resolvePlace(input.placeId) : null
			if (place?.root && place.free != null && place.free / 1024 ** 3 < 1) throw new RpcError('PRECONDITION_FAILED', `Not enough free space on ${place.name}`)
			const id = nextId(m, 'disk')
			const file = hostOf(m) !== 'server' ? `${id}.qcow2` : join(vmsDir, m.id, `${id}.qcow2`)
			return task(m, 'add-disk', `${id} ${sizeGb} GB${place?.root ? ` on ${place.name}` : ''}`, async () => {
				if (hostOf(m) !== 'server') await remoteCall(hostOf(m), 'vm-disk-add', {guestId: m.id, file, sizeGb})
				else if (place?.root) {
					const real = join(await placedDir(place, m.id, `${id}.qcow2`), `${id}.qcow2`)
					await run('qemu-img', ['create', '-f', 'qcow2', `${real}.part`, `${sizeGb}G`])
					await rename(`${real}.part`, real)
				} else await run('qemu-img', ['create', '-f', 'qcow2', file, `${sizeGb}G`])
				m.layout.disks.push({id, file, device: 'disk', bus, format: 'qcow2', sizeGb, ...(input.cache && input.cache !== 'default' ? {cache: input.cache} : {}), ...(input.discard === false ? {discard: false} : {})})
				await markChanged(m)
				return {diskId: id}
			})
		})
	}
	async function updateDisk(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		const d = findDisk(m, input.diskId)
		if (input.bus !== undefined && !BUSES.includes(input.bus)) throw new RpcError('BAD_REQUEST', 'Unknown disk bus')
		if (input.bus === 'ide' && m.layout.machineType !== 'pc') throw new RpcError('BAD_REQUEST', IDE_NEEDS_PC)
		if (input.cache !== undefined && !CACHES.includes(input.cache)) throw new RpcError('BAD_REQUEST', 'Unknown cache mode')
		return task(m, 'edit-disk', d.id, async () => {
			if (input.bus !== undefined) d.bus = input.bus
			if (input.cache !== undefined) d.cache = input.cache
			if (input.discard !== undefined && d.device === 'disk') d.discard = !!input.discard
			await markChanged(m)
			return true
		})
	}
	async function resizeDisk(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		const d = findDisk(m, input.diskId)
		if (d.device !== 'disk') throw new RpcError('BAD_REQUEST', 'Only disks can be resized')
		const sizeGb = input.sizeGb
		let current = d.sizeGb ?? 0
		if (remote) {
			const inspect = readJson(await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id}), {})
			const hit = (Array.isArray(inspect.disks) ? inspect.disks : []).find((x) => basename(String(x?.file ?? '')) === guestFile(d.file))
			if (typeof hit?.virtualGb === 'number') current = hit.virtualGb
		} else current = (await diskInfo(d.file)).virtualGb ?? d.sizeGb ?? 0
		if (!Number.isInteger(sizeGb) || sizeGb > 4096) throw new RpcError('BAD_REQUEST', 'Disk size must be a whole number of GB, up to 4096')
		if (sizeGb <= current) throw new RpcError('BAD_REQUEST', `Disks can only grow: enter more than ${current} GB`)
		let resourceJob = null
		if (resourceGate && !input.resourceResume) {
			resourceJob = await resourceGate.hold({operation: 'vm.resize', machineId: hostOf(m), ...resizeClaims({currentGb: current, nextGb: sizeGb})}, () => resizeDisk({...input, resourceResume: true}, ctx))
		}
		if (remote) {
			const inspect = readJson(await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id}), {})
			const hit = (Array.isArray(inspect.disks) ? inspect.disks : []).find((x) => basename(String(x?.file ?? '')) === guestFile(d.file))
			if (typeof hit?.virtualGb === 'number') current = hit.virtualGb
		} else current = (await diskInfo(d.file)).virtualGb ?? d.sizeGb ?? 0
		if (sizeGb <= current) {
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			throw new RpcError('BAD_REQUEST', `Disks can only grow: enter more than ${current} GB`)
		}
		return task(m, 'resize-disk', `${d.id} to ${sizeGb} GB`, async () => {
			if (remote) {
				const args = {guestId: m.id, file: guestFile(d.file), sizeGb}
				if (await domainOpen(m)) args.target = targets(m.layout).get(d.id)
				await remoteCall(hostOf(m), 'vm-disk-resize', args)
			} else if (await domainOpen(m)) await virsh('blockresize', domain(m.id), targets(m.layout).get(d.id), `${sizeGb}G`)
			else await run('qemu-img', ['resize', d.file, `${sizeGb}G`])
			d.sizeGb = sizeGb
			if (d.id === 'disk0') m.diskSizeGb = sizeGb
			await save()
			return true
		}).finally(() => resourceJob ? resourceGate.finish(resourceJob).catch(() => {}) : null)
	}
	async function removeDisk(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		const d = findDisk(m, input.diskId)
		await requireStopped(m, 'remove a drive')
		if (d.device === 'disk' && m.layout.disks.filter((x) => x.device === 'disk').length === 1) throw new RpcError('PRECONDITION_FAILED', 'This is the machine’s only disk')
		return task(m, 'remove-drive', d.id, async () => {
			m.layout.disks = m.layout.disks.filter((x) => x !== d)
			m.boot = (m.boot ?? []).filter((x) => x !== d.id)
			if (!m.boot.length) m.boot = [m.layout.disks.find((x) => x.device === 'disk').id]
			if (input.deleteFile && remote) {
				const name = guestFile(d.file)
				if (name.endsWith('.qcow2') && !String(d.file).startsWith('image:') && !String(d.file).includes('/')) await remoteCall(hostOf(m), 'vm-disk-delete', {guestId: m.id, file: name})
			} else if (input.deleteFile && d.file?.startsWith(join(vmsDir, m.id) + '/')) {
				if (!(await places().removeLinked(m.id, join(vmsDir, m.id), d.file))) await rm(d.file, {force: true})
			}
			if (d.role === 'answer') delete m.answerIso
			await markChanged(m)
			return true
		})
	}
	async function addCdrom(input = {}, ctx) {
		await ready
		const first = find(input.id)
		if (hostOf(first) !== 'server') await requireRemote(first, ctx)
		const idArg = first.id
		return lock(`drives:${idArg}`, async () => {
			const m = find(idArg)
			writable(m)
			await requireStopped(m, 'add a CD/DVD drive')
			const id = nextId(m, 'cd')
			const remote = hostOf(m) !== 'server'
			return task(m, 'add-cdrom', id, async () => {
				const file = remote ? `${id}.iso` : ''
				if (remote) await remoteCall(hostOf(m), 'vm-blank-file', {guestId: m.id, file})
				m.layout.disks.push({id, file, device: 'cdrom', bus: input.bus === 'ide' && m.layout.machineType === 'pc' ? 'ide' : 'sata', format: 'raw'})
				await markChanged(m)
				return {diskId: id}
			})
		})
	}
	async function setMedia(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		const d = findDisk(m, input.diskId)
		if (d.device !== 'cdrom') throw new RpcError('BAD_REQUEST', 'That isn’t a CD/DVD drive')
		let file = ''
		let remoteSource = 'eject'
		if (input.iso) {
			const iso = String(input.iso)
			if (remote && (iso.startsWith('local:') || (iso.startsWith('/') && (await exists(iso))))) throw new RpcError('PRECONDITION_FAILED', 'That ISO is on this server. Create this machine here.')
			if (iso.startsWith('local:')) {
				if (!files) throw new RpcError('PRECONDITION_FAILED', 'Your files aren’t available')
				const {real} = await files.resolve(iso.slice('local:'.length))
				if (!/\.iso$/i.test(real)) throw new RpcError('BAD_REQUEST', 'Choose an .iso file')
				file = real
			} else if (remote) {
				const img = (await images()).find((i) => i.id === iso && i.kind === 'iso')
				if (!img) throw new RpcError('NOT_FOUND', 'That installer isn’t downloaded')
				file = `image:${iso}`
				remoteSource = file
			} else {
				const img = (await images()).find((i) => i.id === iso && i.kind === 'iso')
				if (!img || !(await exists(imagePath(img)))) throw new RpcError('NOT_FOUND', 'That installer isn’t downloaded')
				file = imagePath(img)
			}
		} else if (remote) {
			file = guestFile(d.file).endsWith('.iso') ? guestFile(d.file) : `${d.id}.iso`
			await remoteCall(hostOf(m), 'vm-blank-file', {guestId: m.id, file})
		}
		return task(m, file ? 'insert-media' : 'eject-media', `${d.id}${file ? ` ${basename(file)}` : ''}`, async () => {
			if ((await liveState(m)) === 'running') {
				const dev = targets(m.layout).get(d.id)
				if (remote) await remoteCall(hostOf(m), 'vm-change-media', {guestId: m.id, target: dev, source: remoteSource})
				else if (file) await virsh('change-media', domain(m.id), dev, file, '--update', '--live')
				else if (d.file) await virsh('change-media', domain(m.id), dev, '--eject', '--live')
			}
			const prevFile = d.file
			d.file = file
			try {
				if (m.state !== 'error') await define(m)
			} catch (error) {
				d.file = prevFile
				throw error
			}
			await save()
			return true
		})
	}

	async function updateCloudInit(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') await requireRemote(m, ctx)
		writable(m)
		refuseIfBusy(m)
		const seedDisk = m.layout.disks.find((d) => d.role === 'seed')
		if (!m.cloudInit || !seedDisk || /omarchy/i.test(String(m.osId))) throw new RpcError('PRECONDITION_FAILED', `${m.name} doesn’t use cloud-init`)
		const username = String(input.username ?? m.cloudInit?.username ?? '').trim()
		if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username) || username === 'root') throw new RpcError('BAD_REQUEST', 'Use a lower-case username: letters, numbers, - and _ (not root)')
		const hostname = String(input.hostname ?? m.cloudInit?.hostname ?? hostnameFor(m.name, m.id)).trim().toLowerCase()
		if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) throw new RpcError('BAD_REQUEST', 'Use a hostname of letters, numbers and - (up to 63)')
		if (lanIdentityWanted(m.lanIdentity)) {
			if (hostnameTaken(hostname, serverHostname())) throw new RpcError('PRECONDITION_FAILED', 'A guest cannot use this server’s name.')
			if (hostOf(m) !== 'server') {
				const status = readVmStatus(await remoteCall(hostOf(m), 'vm-status', {}))
				if (hostnameTaken(hostname, status.hostname)) throw new RpcError('PRECONDITION_FAILED', 'A guest cannot use this server’s name.')
			}
		}
		const sshKeys = (Array.isArray(input.sshKeys) ? input.sshKeys : (m.cloudInit?.sshKeys ?? [])).map((k) => String(k).trim()).filter(Boolean)
		if (sshKeys.length > 20) throw new RpcError('BAD_REQUEST', 'Up to 20 SSH keys')
		const bad = sshKeys.find((k) => !PUBLIC_KEY.test(k))
		if (bad) throw new RpcError('BAD_REQUEST', /PRIVATE KEY/.test(bad) ? 'That’s a private key. Paste the public key (the .pub file) instead.' : 'Each line must be an SSH public key, like “ssh-ed25519 AAAA… you@laptop”')
		const password = input.password ? String(input.password) : ''
		if (password && (password.length > 256 || /[\x00-\x1f\x7f]/.test(password))) throw new RpcError('BAD_REQUEST', 'That password can’t be used')
		const img = imageForExisting(await images().catch(() => []), m.osId)
		const catalog = img?.cloudInit && typeof img.cloudInit === 'object' ? img.cloudInit : {}
		const desktop = catalog.graphical === true
		const guestCloud = connectorCloudInit({
			familyId: img?.familyId,
			osId: m.osId,
			cloudInit: {
				adminGroup: img?.adminGroup ?? catalog.adminGroup,
				...(typeof catalog.shell === 'string' && catalog.shell ? {shell: catalog.shell} : {}),
				...(!desktop && Array.isArray(catalog.packages) ? {packages: catalog.packages} : {}),
				...(!desktop && Array.isArray(catalog.commands) ? {commands: catalog.commands} : {}),
			},
		})
		return task(m, 'cloud-init', null, async () => {
			const hash = password ? await hashPassword(password) : null
			if (hostOf(m) !== 'server') {
				const userData = cloudUserData({host: hostname, username, hash, sshKeys, changePassword: !!hash, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(hostname, await hostComputerName(m)), familyId: img?.familyId, osId: m.osId, cloudInit: guestCloud})
				await remoteCall(hostOf(m), 'vm-seed', {guestId: m.id, name: 'seed', label: 'cidata', files: {'user-data': userData, 'meta-data': cloudMetaData(hostname)}})
				seedDisk.file = 'seed.iso'
				m.cloudInit = {username, hostname, sshKeys}
				await define(m)
				if ((await liveState(m)) === 'running') m.pending = true
				await save()
				return true
			}
			const userData = cloudUserData({host: hostname, username, hash, sshKeys, changePassword: !!hash, lanIdentity: m.lanIdentity, nameTaken: hostnameTaken(hostname, serverHostname()), familyId: img?.familyId, osId: m.osId, cloudInit: guestCloud})
			const iso = await mediaIso(m, 'seed', 'cidata', {'user-data': userData, 'meta-data': cloudMetaData(hostname)})
			seedDisk.file = iso
			m.cloudInit = {username, hostname, sshKeys}
			await markChanged(m)
			if ((await liveState(m)) === 'running') m.pending = true
			await save()
			return true
		})
	}

	const SNAP = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/
	const qcowDisks = (m) => m.layout.disks.filter((d) => d.device === 'disk' && d.format === 'qcow2')
	async function snapshot(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		const name = String(input.name ?? '').trim()
		if (!SNAP.test(name)) throw new RpcError('BAD_REQUEST', 'Name the snapshot with letters, numbers, - _ and . (up to 40)')
		if ((m.snapshots ?? []).some((x) => x.name === name)) throw new RpcError('CONFLICT', 'A snapshot with that name already exists')
		if ((m.snapshots ?? []).length >= 32) throw new RpcError('BAD_REQUEST', 'Up to 32 snapshots per machine')
		await requireStopped(m, 'take a snapshot')
		const description = String(input.description ?? '').slice(0, 500)
		return task(m, 'snapshot', name, async () => {
			const files = qcowDisks(m).map((d) => (remote ? guestFile(d.file) : d.file))
			if (remote) await remoteCall(hostOf(m), 'vm-snap-create', {guestId: m.id, name, files})
			else {
				const done = []
				try {
					for (const file of files) {
						await run('qemu-img', ['snapshot', '-c', name, file], {timeout: 10 * 60_000})
						done.push(file)
					}
				} catch (error) {
					for (const file of done) await run('qemu-img', ['snapshot', '-d', name, file]).catch(() => {})
					throw error
				}
			}
			const config = {sockets: m.sockets, cores: m.cores, memoryMb: m.memoryMb, cpuType: m.cpuType, monitors: monitorCount(m), layout: {firmware: m.layout.firmware, machineType: m.layout.machineType, video: m.layout.video, nic: m.layout.nic}, disks: qcowDisks(m).map((d) => d.id), files}
			m.snapshots = [...(m.snapshots ?? []), {name, description, createdAt: Date.now(), config}]
			await save()
			return true
		})
	}
	async function revertSnapshot(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		const snap = (m.snapshots ?? []).find((x) => x.name === input.name)
		if (!snap) throw new RpcError('NOT_FOUND', 'That snapshot doesn’t exist')
		await requireStopped(m, 'go back to a snapshot')
		return task(m, 'rollback', snap.name, async () => {
			const qcow = qcowDisks(m)
			const targets = Array.isArray(snap.config.files) && snap.config.files.length
				? snap.config.files.map((file) => {
						const d = qcow.find((x) => x.file === file)
						if (!d) throw new RpcError('PRECONDITION_FAILED', `${snap.name} isn’t in every drive, so nothing was rolled back`)
						return d
					})
				: qcow.filter((d) => (snap.config.disks ?? []).includes(d.id))
			for (const d of targets) {
				const listed = remote ? await remoteCall(hostOf(m), 'vm-snap-list', {guestId: m.id, file: guestFile(d.file)}) : await run('qemu-img', ['snapshot', '-l', d.file], {timeout: 10 * 60_000})
				if (!/Snapshot list/i.test(listed ?? '')) continue
				const tags = String(listed)
					.split('\n')
					.map((line) => /^\s*\d+\s+(\S+)/.exec(line)?.[1])
					.filter(Boolean)
				if (!tags.includes(snap.name)) throw new RpcError('PRECONDITION_FAILED', `${snap.name} isn’t in every drive, so nothing was rolled back`)
			}
			if (remote) await remoteCall(hostOf(m), 'vm-snap-apply', {guestId: m.id, name: snap.name, files: targets.map((d) => guestFile(d.file))})
			else for (const d of targets) await run('qemu-img', ['snapshot', '-a', snap.name, d.file], {timeout: 10 * 60_000})
			try {
				if (remote) await remoteCall(hostOf(m), 'vm-managedsave-remove', {guestId: m.id})
				else await virsh('managedsave-remove', domain(m.id))
			} catch (error) {
				if (!/managed save/i.test(String(error?.message ?? error))) throw error
			}
			const c = snap.config
			Object.assign(m, {sockets: c.sockets, cores: c.cores, memoryMb: c.memoryMb, memoryGb: Math.max(1, Math.round(c.memoryMb / 1024)), cpuType: c.cpuType})
			if (Number.isInteger(c.monitors) && c.monitors > 1 && c.monitors <= MONITOR_MAX) m.monitors = c.monitors
			else delete m.monitors
			Object.assign(m.layout, c.layout)
			const inspected = remote ? readJson(await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id}).catch(() => null), {}) : null
			for (const t of targets) {
				const d = m.layout.disks.find((x) => x.id === t.id)
				const virtualGb = remote
					? (Array.isArray(inspected?.disks) ? inspected.disks : []).find((x) => basename(String(x?.file ?? '')) === guestFile(t.file))?.virtualGb
					: (await diskInfo(t.file)).virtualGb
				if (!d || virtualGb === undefined) continue
				d.sizeGb = virtualGb
				if (d.id === 'disk0') m.diskSizeGb = virtualGb
			}
			m.hibernated = false
			await markChanged(m)
			return true
		})
	}
	async function deleteSnapshot(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		const snap = (m.snapshots ?? []).find((x) => x.name === input.name)
		if (!snap) throw new RpcError('NOT_FOUND', 'That snapshot doesn’t exist')
		await requireStopped(m, 'delete a snapshot')
		return task(m, 'delete-snapshot', snap.name, async () => {
			const qcow = qcowDisks(m)
			const targets = Array.isArray(snap.config.files) && snap.config.files.length ? qcow.filter((d) => snap.config.files.includes(d.file)) : qcow.filter((d) => (snap.config.disks ?? []).includes(d.id))
			if (remote) {
				try {
					await remoteCall(hostOf(m), 'vm-snap-delete', {guestId: m.id, name: snap.name, files: targets.map((d) => guestFile(d.file))})
				} catch (error) {
					if (!/snapshot\b.*\bnot found/i.test(String(error?.message ?? error))) throw error
				}
			} else for (const d of targets) {
				try {
					await run('qemu-img', ['snapshot', '-d', snap.name, d.file], {timeout: 10 * 60_000})
				} catch (error) {
					if (!/snapshot\b.*\bnot found/i.test(String(error?.message ?? error))) throw error
				}
			}
			m.snapshots = m.snapshots.filter((x) => x !== snap)
			await save()
			return true
		})
	}

	function backupRows(raw) {
		const parsed = Array.isArray(raw) ? raw : readJson(raw, [])
		return Array.isArray(parsed) ? parsed : []
	}
	async function remoteBackupAgents(ctx) {
		if (!connector?.list) return []
		let listed = []
		try {
			listed = await connector.list()
		} catch {
			return []
		}
		const agents = (Array.isArray(listed) ? listed : []).filter((a) => a?.online === true && a.allowed?.vms && a.on?.vms && /^[0-9a-f]{12}$/.test(String(a.id ?? '')))
		if (!agents.length) return []
		assertOwner(ctx)
		return agents
	}
	async function backupOnHost(m, input, ctx) {
		await requireRemote(m, ctx)
		writable(m)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		const notes = String(input.notes ?? '').slice(0, 500)
		const disks = qcowDisks(m)
		if (!disks.length) throw new RpcError('PRECONDITION_FAILED', 'That machine has no disks')
		const running = await domainOpen(m)
		const inspect = readJson(await remoteCall(hostOf(m), 'vm-inspect', {guestId: m.id}).catch(() => null), {})
		const rows = Array.isArray(inspect?.disks) ? inspect.disks : []
		const need = disks.reduce((sum, d) => {
			const hit = rows.find((x) => basename(String(x?.file ?? '')) === guestFile(d.file))
			return sum + (Number(hit?.usedGb) || 1)
		}, 0)
		const required = running ? need * 2 : need
		let resourceJob = null
		if (resourceGate && !input.resourceResume) {
			resourceJob = await resourceGate.hold({operation: 'vm.backup', machineId: hostOf(m), ...backupClaims({usedBytes: need * 1024 ** 3, running})}, () => backupOnHost(m, {...input, resourceResume: true}, ctx))
		} else if (!resourceGate) {
			const free = await remoteFreeGb(m)
			if (free != null && free < required + 1) throw new RpcError('PRECONDITION_FAILED', `Not enough free space for the backup (about ${Math.ceil(required)} GB)`)
		}
		const runningNow = await domainOpen(m)
		if (runningNow !== running) {
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			return backupOnHost(m, {...input, resourceResume: false}, ctx)
		}
		let handedOff = false
		try {
		const listed = backupRows(await remoteCall(hostOf(m), 'vm-backup-list', {}))
		const stampOf = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
		let id = `${m.vmid}-${hostnameFor(m.name, m.id)}-${stampOf(Date.now())}`
		for (let n = 2; listed.some((row) => row.id === id) || (await backupIdTaken(m, id)); n++) id = `${m.vmid}-${hostnameFor(m.name, m.id)}-${stampOf(Date.now())}-${n}`
		const names = targets(m.layout)
		const payloadDisks = disks.map((d) => ({id: d.id, file: guestFile(d.file), target: names.get(d.id)}))
		const machine = {...m, tasks: undefined, snapshots: undefined, answerIso: undefined, state: undefined, errorMessage: undefined, pending: undefined, hibernated: undefined, liveForwards: undefined, shutdownWait: undefined}
		const meta = {format: 1, sourceId: m.id, createdAt: Date.now(), notes, live: running, machine, disks: disks.map((d) => d.id)}
		await takeFromShutdownWait(m, running, 'a backup started')
		busy.set(m.id, {state: running ? 'running' : 'stopped', progress: 0})
		const started = await noteBackupMove(ctx?.auth, id, 'copy').catch(() => null)
		const jobId = started?.id || null
		if (jobId) {
			await loadBackupMoves().catch(() => {})
			backupMoves.set(jobId, {kind: 'vm', machineId: m.id, backupId: id, source: hostOf(m), dest: hostOf(m), mode: 'copy', running: true})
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
		task(m, 'backup', id, async () => {
			try {
				await remoteCall(hostOf(m), 'vm-backup', {guestId: m.id, backupId: id, live: running, disks: payloadDisks, meta})
			} finally {
				busy.delete(m.id)
			}
		}).then(
			async () => {
				try {
					await noteJob('Hashing')
					await placeFinishedBackup(m, id, ctx, jobId)
					await dropCreate()
					return accountNotice(ctx?.auth, {text: `Backup of ${m.name} is ready`, href: '#/machines', level: 'note', expireAt: Date.now() + TOAST_LIFE_MS})
				} catch (error) {
					await dropCreate()
					if (!jobReported.has(error)) await finishBackupJob(ctx?.auth, jobId, false, error)
					return accountNotice(ctx?.auth, {text: `Backup of ${m.name} is on the host and waiting to move`, href: '#/machines', level: 'problem', expireAt: null})
				} finally {
					if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				}
			},
			async (error) => {
				await dropCreate()
				await finishBackupJob(ctx?.auth, jobId, false, error)
				if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
				return accountNotice(ctx?.auth, {text: `Backup of ${m.name} didn’t finish`, href: '#/machines', level: 'problem', expireAt: null})
			},
		)
		handedOff = true
		return {backupId: id}
		} catch (error) {
			if (resourceJob && !handedOff) await resourceGate.finish(resourceJob).catch(() => {})
			throw error
		}
	}
	function remoteCopyLayout(source, {cloneFrom}) {
		const disks = []
		for (const d of source.layout?.disks ?? []) {
			if (d.device === 'disk') disks.push({...d, file: d.id === 'disk0' ? 'disk.qcow2' : `${d.id}.qcow2`, format: 'qcow2'})
			else if (d.role === 'answer') continue
			else if (d.role === 'seed') {
				if (source.installSeed === true) continue
				if (cloneFrom && guestFile(d.file) === 'seed.iso') disks.push({...d, file: 'seed.iso'})
			} else if (String(d.file ?? '').startsWith('image:')) disks.push({...d})
			else if (d.device === 'cdrom') disks.push({...d, file: ''})
		}
		return disks
	}
	async function adoptOnHost(source, {name, hostId, keepIds, sourceTask, backupId, cloneFrom}) {
		let id
		do id = randomBytes(4).toString('hex')
		while (machines.some((x) => x.id === id))
		if (lanIdentityWanted(source?.lanIdentity)) {
			const status = readVmStatus(await remoteCall(hostId, 'vm-status', {}))
			await assertLanIdentityCreate({lanIdentity: true}, name, id, status)
		}
		const m = normalize({
			...JSON.parse(JSON.stringify(source)),
			id,
			vmid: undefined,
			name,
			mac: undefined,
			hostId,
			createdAt: Date.now(),
			tasks: [],
			snapshots: [],
			state: 'installing',
			portForwards: [],
			usbDevices: [],
			usbLive: undefined,
			lastUsbError: undefined,
			answerIso: undefined,
			pending: undefined,
			hibernated: undefined,
			liveForwards: undefined,
			shutdownWait: undefined,
		})
		m.layout.disks = remoteCopyLayout(source, {cloneFrom})
		m.boot = (m.boot ?? []).filter((b) => b === 'net' || m.layout.disks.some((d) => d.id === b))
		if (!m.boot.length) m.boot = [m.layout.disks.find((d) => d.device === 'disk')?.id ?? 'disk0']
		machines.push(m)
		busy.set(id, {state: 'installing', progress: 0})
		try {
			await save()
		} catch (error) {
			machines = machines.filter((x) => x !== m)
			busy.delete(id)
			throw error
		}
		const t = beginTask(m, keepIds ? 'restore' : 'clone', source.name)
		const liveSource = cloneFrom ? machines.find((x) => x.id === cloneFrom.id) : null
		const previous = liveSource ? busy.get(liveSource.id) : null
		const sourceHold = liveSource && (!previous || previous.settling) ? {state: 'stopped'} : null
		if (sourceHold) busy.set(liveSource.id, sourceHold)
		;(async () => {
			try {
				if (backupId) {
					const diskIds = m.layout.disks.filter((d) => d.device === 'disk').map((d) => d.id)
					await remoteCall(hostId, 'vm-backup-import', {guestId: id, backupId, disks: diskIds})
				} else if (cloneFrom) {
					const diskNames = qcowDisks(cloneFrom).map((d) => guestFile(d.file)).filter((n) => n.endsWith('.qcow2'))
					const copySeed = cloneFrom.installSeed !== true && (cloneFrom.layout?.disks ?? []).some((d) => d.role === 'seed' && guestFile(d.file) === 'seed.iso')
					const files = copySeed ? ['seed.iso'] : []
					await remoteCall(hostId, 'vm-guest-copy', {sourceId: cloneFrom.id, destId: id, disks: diskNames, files})
					if (isNixosGuest(cloneFrom.osId, cloneFrom.nixos)) {
						const parsed = readJson(await remoteCall(hostId, 'vm-read-nixos-config', {guestId: cloneFrom.id}), {})
						if (parsed?.config) await remoteCall(hostId, 'vm-write-nixos-config', {guestId: id, configuration: parsed.config, ...(parsed.cacheConf ? {cacheConf: parsed.cacheConf} : {})})
					}
				}
				await define(m)
				delete m.state
				endTask(m, t)
				if (sourceTask) endTask(sourceTask.m, sourceTask.t)
			} catch (error) {
				Object.assign(m, {state: 'error', errorMessage: error.message})
				endTask(m, t, error)
				if (sourceTask) endTask(sourceTask.m, sourceTask.t, error)
			} finally {
				busy.delete(id)
				if (sourceHold && busy.get(liveSource.id) === sourceHold) busy.delete(liveSource.id)
				await save().catch(() => {})
			}
		})()
		return {id}
	}
	async function backupsDir() {
		if (!files) throw new RpcError('PRECONDITION_FAILED', 'Your files aren’t available')
		const {real: home} = await files.resolve('/Home')
		const dir = join(home, 'Backups', 'Machines')
		await mkdir(dir, {recursive: true, mode: 0o700})
		return dir
	}
	const BACKUP_ID = /^[\w][\w.-]{0,150}$/
	const lastDestLists = new Map()
	let lastDestListsLoaded = false
	const lastDestListsFile = () => join(dataDir, 'machines', 'backup-dest-lists.json')
	const backupMoves = new Map()
	let backupMovesLoaded = false
	const backupMovesFile = () => join(dataDir, 'machines', 'backup-moves.json')
	function placeOf(m) {
		return normalizePlace(m?.backupPlace, hostOf(m))
	}
	async function backupIdTaken(m, backupId) {
		const host = hostOf(m)
		const place = placeOf(m)
		const spots = new Set([host, currentDest(place, host), place.previous, 'server', 'system'].filter(Boolean))
		for (const spot of spots) {
			if (isServerDest(spot)) {
				if (files && (await exists(join(await backupsDir(), backupId)))) return true
				continue
			}
			if (!(await destOnline(spot))) continue
			const rows = backupRows(await remoteCall(spot, 'vm-backup-list', {}).catch(() => []))
			if (rows.some((row) => row.id === backupId)) return true
		}
		return false
	}
	async function destAgent(dest) {
		if (isServerDest(dest)) return {id: dest === 'system' ? 'system' : 'server', name: dest === 'system' ? 'System Store' : 'This server', online: true, server: true}
		return (await listedAgents()).find((agent) => agent.id === dest) ?? null
	}
	async function destOnline(dest) {
		if (isServerDest(dest)) return true
		const agent = await destAgent(dest)
		return !destinationOffline(dest, agent)
	}
	async function assertLinuxDest(dest) {
		if (isServerDest(dest)) return
		const agent = await destAgent(dest)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		if (!joinedLinuxDestination(agent)) throw new RpcError('BAD_REQUEST', 'Choose an online Linux computer as the destination')
	}
	async function localBackupRows(machineId) {
		const dir = await backupsDir()
		const out = []
		for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
			if (!e.isDirectory() || !BACKUP_ID.test(e.name) || e.name.endsWith('.repair') || e.name.endsWith('.keep')) continue
			const meta = await readFile(join(dir, e.name, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta?.machine) continue
			if (machineId && meta.sourceId !== machineId) continue
			let bytes = 0
			for (const f of await readdir(join(dir, e.name)).catch(() => [])) bytes += (await stat(join(dir, e.name, f)).catch(() => ({size: 0}))).size
			out.push({id: e.name, name: meta.machine.name, vmid: meta.machine.vmid, sourceId: meta.sourceId, createdAt: meta.createdAt, notes: meta.notes ?? '', live: !!meta.live, sizeBytes: bytes, path: `/Home/Backups/Machines/${e.name}`})
		}
		return out.sort((a, b) => b.createdAt - a.createdAt)
	}
	async function remoteBackupRows(host, machineId) {
		return backupRows(await remoteCall(host, 'vm-backup-list', {}))
			.filter((row) => !machineId || row?.sourceId === machineId)
			.map((row) => ({id: row.id, name: row.name, vmid: row.vmid, sourceId: row.sourceId, createdAt: row.createdAt, notes: row.notes ?? '', live: !!row.live, sizeBytes: row.sizeBytes ?? 0, path: host === 'server' ? `/Home/Backups/Machines/${row.id}` : row.id}))
			.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
	}
	async function listStoredBackups(host, machineId) {
		if (isServerDest(host)) {
			const local = await localBackupRows(machineId)
			if (host !== 'system' || !systemStore?.listGuestBackups) return local
			const seen = new Set(local.map((row) => row.id))
			const remote = await systemStore.listGuestBackups({kind: 'vm'}).catch(() => [])
			for (const row of Array.isArray(remote) ? remote : []) {
				if (!row?.id || seen.has(row.id)) continue
				if (machineId && row.sourceId !== machineId) continue
				local.push({
					id: row.id,
					name: row.name,
					vmid: row.vmid,
					sourceId: row.sourceId,
					createdAt: row.createdAt,
					notes: row.notes ?? '',
					live: !!row.live,
					sizeBytes: row.sizeBytes ?? 0,
					path: `/Home/Backups/Machines/${row.id}`,
				})
			}
			return local.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
		}
		return remoteBackupRows(host, machineId)
	}
	let lastSystemVm = []
	let lastSystemVmLoaded = false
	const lastSystemVmFile = () => join(dataDir, 'orphaned-system-vm.json')
	const lastJoinedVmFile = () => join(dataDir, 'orphaned-joined-vm.json')
	const lastJoinedVm = new Map()
	let lastJoinedVmLoaded = false
	async function loadLastSystemVm() {
		if (lastSystemVmLoaded) return
		const rows = await readFile(lastSystemVmFile(), 'utf8').then(JSON.parse, () => null)
		if (Array.isArray(rows)) lastSystemVm = rows
		lastSystemVmLoaded = true
	}
	async function saveLastSystemVm() {
		await writeAtomic(lastSystemVmFile(), `${JSON.stringify(lastSystemVm, null, '\t')}\n`).catch(() => {})
	}
	async function loadLastJoinedVm() {
		if (lastJoinedVmLoaded) return
		const raw = await readFile(lastJoinedVmFile(), 'utf8').then(JSON.parse, () => null)
		const lists = raw?.lists && typeof raw.lists === 'object' ? raw.lists : {}
		for (const [id, rows] of Object.entries(lists)) if (Array.isArray(rows)) lastJoinedVm.set(id, rows)
		lastJoinedVmLoaded = true
	}
	async function saveLastJoinedVm() {
		await writeAtomic(lastJoinedVmFile(), `${JSON.stringify({lists: Object.fromEntries(lastJoinedVm)}, null, '\t')}\n`).catch(() => {})
	}
	async function scanGuestBackupCopies(sourceId = null) {
		const rows = []
		const seen = new Set()
		const take = (row, host) => {
			if (!row?.id) return
			if (sourceId && row.sourceId !== sourceId) return
			const key = `${host}\0${row.id}`
			if (seen.has(key)) return
			seen.add(key)
			rows.push({...row, host})
		}
		if (files) {
			for (const row of await localBackupRows(sourceId).catch(() => [])) take(row, 'server')
		}
		if (systemStore?.listGuestBackups) {
			await loadLastSystemVm().catch(() => {})
			try {
				lastSystemVm = await systemStore.listGuestBackups({kind: 'vm'})
				await saveLastSystemVm()
			} catch {
			}
			for (const row of Array.isArray(lastSystemVm) ? lastSystemVm : []) take(row, 'system')
		}
		await loadLastJoinedVm().catch(() => {})
		for (const agent of await listedAgents()) {
			if (!agent.allowed?.vms || !agent.on?.vms) continue
			if (!/^[0-9a-f]{12}$/.test(String(agent.id ?? ''))) continue
			if (agent.online === true) {
				const raw = await remoteCall(agent.id, 'vm-backup-list', {}).catch(() => null)
				if (raw != null) {
					lastJoinedVm.set(agent.id, backupRows(raw))
					await saveLastJoinedVm()
				}
			}
			for (const row of lastJoinedVm.get(agent.id) ?? []) take(row, agent.id)
		}
		return rows
	}
	const orphanMovesFile = () => join(dataDir, 'orphaned-vm-moves.json')
	async function readOrphanMoves() {
		try {
			const rows = JSON.parse(await readFile(orphanMovesFile(), 'utf8'))
			return Array.isArray(rows) ? rows.filter((row) => row?.from && row?.to) : []
		} catch {
			return []
		}
	}
	async function writeOrphanMoves(rows) {
		await writeAtomic(orphanMovesFile(), `${JSON.stringify(rows, null, '\t')}\n`)
	}
	async function retagLocalGuestBackup(backupId, sourceId) {
		const path = join(await backupsDir(), backupId, 'machine.json')
		const meta = await readFile(path, 'utf8').then(JSON.parse, () => null)
		if (!meta || typeof meta !== 'object') return false
		meta.sourceId = sourceId
		await writeAtomic(path, `${JSON.stringify(meta)}\n`)
		return true
	}
	async function moveGuestCopies(from, to) {
		let left = false
		for (const row of await scanGuestBackupCopies(from)) {
			try {
				if (row.host === 'server' || row.host === 'system') {
					if (files && (await exists(join(await backupsDir(), row.id, 'machine.json')))) await retagLocalGuestBackup(row.id, to)
					if (row.host === 'system' && systemStore?.retagGuestBackup) await systemStore.retagGuestBackup({kind: 'vm', id: row.id, sourceId: to})
				} else if (await destOnline(row.host)) {
					await remoteCall(row.host, 'vm-backup-retag', {backupId: row.id, sourceId: to})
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
		const keep = []
		for (const rec of pending) {
			if (!machines.some((row) => row.id === rec.to)) continue
			if (await moveGuestCopies(rec.from, rec.to)) keep.push(rec)
		}
		await writeOrphanMoves(keep).catch(() => {})
	}
	async function orphanedBackups() {
		await ready
		if (!loaded) return []
		await retryOrphanMoves().catch(() => {})
		const live = new Set(machines.map((row) => row.id))
		const rows = (await scanGuestBackupCopies()).filter((row) => row.sourceId && !live.has(row.sourceId))
		const groups = new Map()
		for (const row of rows) {
			const list = groups.get(row.sourceId) ?? []
			list.push(row)
			groups.set(row.sourceId, list)
		}
		const out = []
		for (const [id, list] of groups) {
			list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
			const newest = list[0]
			out.push({kind: 'guest', id, name: newest.name || id, count: new Set(list.map((row) => row.id)).size, newestId: newest.id, newestAt: newest.createdAt ?? 0})
		}
		return out.sort((a, b) => String(a.name).localeCompare(String(b.name)))
	}
	async function orphanedBackupNotes() {
		return orphanedBackups()
	}
	function hashHost(input) {
		const host = String(input?.host ?? 'server')
		return !host || host === 'system' ? 'server' : host
	}
	async function guestCopyVerified(host, backupId) {
		try {
			if (host === 'server') {
				if (!files) return false
				const path = join(await backupsDir(), backupId)
				const meta = await readFile(join(path, 'machine.json'), 'utf8').then(JSON.parse, () => null)
				if (!meta?.hashes) return false
				return await localGuestHashesOk(path, meta)
			}
			const meta = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
			if (!meta?.hashes) return false
			return await remoteGuestHashesOk(host, backupId, meta)
		} catch {
			return false
		}
	}
	async function guestSystemCopyVerified(backupId) {
		if (!systemStore?.fetchGuestBackup || !files) return false
		const remote = await systemStore.listGuestBackups?.({kind: 'vm'}).catch(() => null)
		if (!Array.isArray(remote) || !remote.some((row) => row?.id === backupId)) return false
		const temp = join(await backupsDir(), `${backupId}.repair`)
		await rm(temp, {recursive: true, force: true})
		try {
			await systemStore.fetchGuestBackup({kind: 'vm', id: backupId, path: temp})
			const meta = await readFile(join(temp, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta?.hashes) return false
			return await localGuestHashesOk(temp, meta)
		} catch {
			return false
		} finally {
			await rm(temp, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function guestOtherCopy(backupId, exceptHost = 'server') {
		if (exceptHost !== 'system' && (await guestSystemCopyVerified(backupId))) return {kind: 'system'}
		if (exceptHost !== 'server' && (await guestCopyVerified('server', backupId))) return {kind: 'server'}
		for (const agent of await listedAgents()) {
			if (!joinedLinuxDestination(agent) || !agent.allowed?.vms || !agent.on?.vms) continue
			if (agent.id === exceptHost) continue
			if (!(await destOnline(agent.id).catch(() => false))) continue
			const rows = await listStoredBackups(agent.id).catch(() => [])
			if (!rows.some((row) => row.id === backupId)) continue
			if (await guestCopyVerified(agent.id, backupId)) return {kind: 'joined', host: agent.id}
		}
		return null
	}
	async function collectGuestHashMismatches() {
		const out = []
		if (files) {
			const dir = await backupsDir()
			for (const ent of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
				if (!ent.isDirectory() || !BACKUP_ID.test(ent.name) || ent.name.endsWith('.repair') || ent.name.endsWith('.keep')) continue
				const path = join(dir, ent.name)
				try {
					await withCopyLock(ent.name, async () => {
						const meta = await readFile(join(path, 'machine.json'), 'utf8').then(JSON.parse, () => null)
						if (!meta?.hashes) return
						if (await localGuestHashesSeen(path, ent.name, meta)) return
						const other = await guestOtherCopy(ent.name)
						out.push({kind: 'guest', id: ent.name, name: meta.machine?.name || ent.name, host: 'server', canFetch: !!other})
					})
				} catch {
				}
			}
		}
		for (const agent of await listedAgents()) {
			if (!joinedLinuxDestination(agent) || !agent.allowed?.vms || !agent.on?.vms) continue
			let rows = []
			try {
				rows = await listStoredBackups(agent.id)
			} catch {
				continue
			}
			for (const row of rows) {
				if (!row?.id || !BACKUP_ID.test(row.id) || String(row.id).endsWith('.repair')) continue
				try {
					await withCopyLock(row.id, async () => {
						const meta = readJson(await remoteCall(agent.id, 'vm-backup-read', {backupId: row.id}), null)
						if (!meta?.hashes) return
						if (await remoteGuestHashesSeen(agent.id, row.id, meta)) return
						const other = await guestOtherCopy(row.id, agent.id)
						out.push({kind: 'guest', id: row.id, name: meta.machine?.name || row.name || row.id, host: agent.id, canFetch: !!other})
					})
				} catch {
				}
			}
		}
		return out.sort((a, b) => a.id.localeCompare(b.id) || String(a.host).localeCompare(String(b.host)))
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
		return forgottenHash.has(row.id) || forgottenHash.has(`${row.host}\0${row.id}`)
	}
	function publishHashNotes(rows) {
		hashNoteRows = rows.filter((row) => !hashNoteForgotten(row))
		for (const key of [...forgottenHash]) {
			const gone = key.includes('\0')
				? !rows.some((row) => `${row.host}\0${row.id}` === key)
				: !rows.some((row) => row.id === key)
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
	function forgetHashNote(backupId, host) {
		if (host) forgottenHash.add(`${host === 'system' ? 'server' : host}\0${backupId}`)
		else forgottenHash.add(backupId)
		hashNoteRows = hashNoteRows.filter((row) => row.id !== backupId || (host && row.host !== (host === 'system' ? 'server' : host)))
		forgetGuestHash(backupId)
	}
	async function hashMismatches() {
		return withScanLock(() => hashMismatchesNow())
	}
	async function hashMismatchesNow() {
		await ready
		await scanGuestBackupCopies().catch(() => [])
		const listed = await collectGuestHashMismatches()
		const tried = new Set()
		const stampOf = async (row) => {
			if (row.host === 'server' || row.host === 'system') {
				const path = join(await backupsDir(), row.id)
				const meta = await readFile(join(path, 'machine.json'), 'utf8').then(JSON.parse, () => null)
				return localGuestStamp(path, meta)
			}
			const meta = readJson(await remoteCall(row.host, 'vm-backup-read', {backupId: row.id}), null)
			return remoteGuestStamp(row.host, row.id, meta)
		}
		for (const row of listed) {
			const key = `${row.host}\0${row.id}`
			if (!row.canFetch || tried.has(key)) continue
			tried.add(key)
			let seen = null
			try { seen = await stampOf(row) } catch {}
			const prior = hashHealTried.get(key)
			if (seen?.timed && seen.stamp && prior?.stamp === seen.stamp && prior.tries >= 3) continue
			try {
				await withCopyLock(row.id, () => fetchBackupCopyNow({backupId: row.id, host: row.host}))
				hashHealTried.delete(key)
			} catch {
				try {
					const after = await stampOf(row)
					if (after.timed && after.stamp) {
						const tries = prior && seen?.stamp && prior.stamp === seen.stamp ? prior.tries + 1 : 1
						hashHealTried.set(key, {stamp: after.stamp, tries})
					} else hashHealTried.delete(key)
				} catch {
					hashHealTried.delete(key)
				}
			}
		}
		return publishHashNotes(await collectGuestHashMismatches())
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
		return withBackupLock(() => withCopyLock(String(input.backupId ?? ''), async () => {
			forgetGuestHash(String(input.backupId ?? ''))
			const result = await retryBackupHashNow(input)
			return result
		}))
	}
	async function retryBackupHashNow(input = {}) {
		await ready
		const backupId = String(input.backupId ?? '')
		const host = hashHost(input)
		if (!BACKUP_ID.test(backupId)) throw new RpcError('BAD_REQUEST', 'Bad backup')
		if (host === 'server') {
			const path = join(await backupsDir(), backupId)
			const meta = await readFile(join(path, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta || (!meta.machine?.layout && !meta.hashes)) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			const ok = await localGuestHashesOk(path, meta)
			await rememberGuestHash('server', backupId, ok, () => localGuestStamp(path, meta))
			if (!ok) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			return {ok: true}
		}
		const meta = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
		if (!meta || (!meta.machine?.layout && !meta.hashes)) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
		const ok = await remoteGuestHashesOk(host, backupId, meta)
		await rememberGuestHash(host, backupId, ok, () => remoteGuestStamp(host, backupId, meta))
		if (!ok) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		return {ok: true}
	}
	async function guestSystemCopyOk(backupId) {
		if (!systemStore?.fetchGuestBackup || !files) return null
		const remote = await systemStore.listGuestBackups?.({kind: 'vm'}).catch(() => null)
		if (!Array.isArray(remote) || !remote.some((row) => row?.id === backupId)) return null
		const temp = join(await backupsDir(), `${backupId}.repair`)
		await rm(temp, {recursive: true, force: true})
		try {
			await systemStore.fetchGuestBackup({kind: 'vm', id: backupId, path: temp})
			const meta = await readFile(join(temp, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta) return false
			if (!meta.hashes && !meta.machine?.layout) return false
			return await localGuestHashesOk(temp, meta)
		} catch {
			return null
		} finally {
			await rm(temp, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function deleteBackupHash(input = {}) {
		return withBackupLock(() => withCopyLock(String(input.backupId ?? ''), async () => {
			const result = await deleteBackupHashNow(input)
			forgetHashNote(String(input.backupId ?? ''))
			return result
		}))
	}
	async function deleteBackupHashNow(input = {}) {
		await ready
		const backupId = String(input.backupId ?? '')
		const host = hashHost(input)
		if (!BACKUP_ID.test(backupId)) throw new RpcError('BAD_REQUEST', 'Bad backup')
		const copies = (await scanGuestBackupCopies()).filter((row) => row.id === backupId)
		if (!copies.length) {
			if (host === 'server') {
				if (!(await stat(join(await backupsDir(), backupId)).catch(() => null))) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			} else if (!(await hostBackupPresent(host, backupId))) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			copies.push({id: backupId, host})
		}
		for (const row of copies) {
			if (row.host !== 'server' && row.host !== 'system' && !(await destOnline(row.host))) {
				throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			}
		}
		let sawMismatch = false
		for (const row of copies) {
			if (row.host === 'system') {
				const ok = await guestSystemCopyOk(backupId)
				if (ok === true) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
				if (ok === false) sawMismatch = true
				else throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
				continue
			}
			try {
				if (row.host === 'server') {
					const path = join(await backupsDir(), backupId)
					const meta = await readFile(join(path, 'machine.json'), 'utf8').then(JSON.parse, () => null)
					if (!meta) throw new Error('unreadable')
					if (!meta.hashes && !meta.machine?.layout) throw new Error('unreadable')
					if (await localGuestHashesOk(path, meta)) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
					sawMismatch = true
				} else {
					const meta = readJson(await remoteCall(row.host, 'vm-backup-read', {backupId}), null)
					if (!meta) throw new Error('unreadable')
					if (!meta.hashes && !meta.machine?.layout) throw new Error('unreadable')
					if (await remoteGuestHashesOk(row.host, backupId, meta)) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
					sawMismatch = true
				}
			} catch (error) {
				if (error instanceof RpcError) throw error
				throw new RpcError('PRECONDITION_FAILED', 'That backup could not be read')
			}
		}
		if (!sawMismatch && copies.length) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		for (const row of copies) {
			if (row.host === 'system') continue
			await deleteStoredBackup(row.host, backupId)
		}
		if (files) await rm(join(await backupsDir(), backupId), {recursive: true, force: true}).catch(() => {})
		if (systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'vm', id: backupId})
		return {ok: true}
	}
	function oldBackupChannel(error) {
		return /doesn’t allow the that|doesn’t know|Unknown action|isn’t switched on/.test(String(error?.message ?? error))
	}
	async function pullVmBackupFile(host, backupId, name, dest, onBytes) {
		if (!MOVE_FILE.test(name)) throw new RpcError('BAD_REQUEST', 'That file isn’t part of a backup')
		if (typeof connector.pullBackup !== 'function') return false
		// Written beside it and renamed when whole: a backup that's still arriving, or stopped halfway,
		// is never listed or taken for a finished one.
		const part = `${dest}.part`
		await writeFile(part, Buffer.alloc(0))
		const fh = await open(part, 'r+')
		let offset = 0
		let whole = false
		try {
			await connector.pullBackup(host, {store: 'vm', backupId, name}, async (buf) => {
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
	async function pushVmBackupFile(host, backupId, name, path, onBytes) {
		if (!MOVE_FILE.test(name)) throw new RpcError('BAD_REQUEST', 'That file isn’t part of a backup')
		if (typeof connector.pushBackup !== 'function') return false
		const present = await stat(path).catch(() => null)
		if (!present) return false
		const size = present.size
		const fh = await open(path, 'r')
		let offset = 0
		try {
			await connector.pushBackup(host, {store: 'vm', backupId, name}, size, async (n) => {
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
	async function copyGuestFolderToHost(host, backupId, folder) {
		for (const name of await readdir(folder)) {
			if (!MOVE_FILE.test(name)) continue
			const path = join(folder, name)
			if (await pushVmBackupFile(host, backupId, name, path)) continue
			const size = (await stat(path)).size
			let offset = 0
			if (!size) await writeBackupChunkAt(host, backupId, {name}, 0, '')
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const fh = await open(path, 'r')
				let buf
				try {
					buf = Buffer.alloc(length)
					const {bytesRead} = await fh.read(buf, 0, length, offset)
					buf = buf.subarray(0, bytesRead)
				} finally {
					await fh.close()
				}
				if (!buf.length) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
				await writeBackupChunkAt(host, backupId, {name}, offset, buf.toString('base64'))
				offset += buf.length
			}
		}
	}
	async function copyJoinedGuestToFolder(host, backupId, folder) {
		await mkdir(folder, {recursive: true})
		const listed = await listBackupFilesAt(host, backupId)
		for (const file of listed) {
			const dest = join(folder, file.name)
			if (await pullVmBackupFile(host, backupId, file.name, dest)) continue
			const size = Number(file.size) || 0
			let offset = 0
			await writeFile(dest, Buffer.alloc(0))
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const chunk = await retryLink(() => readBackupChunkAt(host, backupId, file.name, offset, length))
				if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
				const fh = await open(dest, 'a+')
				try {
					await fh.write(Buffer.from(String(chunk.data ?? ''), 'base64'), 0, chunk.bytes, offset)
				} finally {
					await fh.close()
				}
				offset += chunk.bytes
			}
		}
	}
	async function replaceJoinedGuestCopy(host, backupId, temp) {
		const keep = `${temp.replace(/\.repair$/, '')}.keep`
		const hadCopy = await hostBackupPresent(host, backupId).catch(() => false)
		let keepPresent = !!(await stat(keep).catch(() => null))
		if (keepPresent && hadCopy) {
			const meta = readJson(await remoteCall(host, 'vm-backup-read', {backupId}).catch(() => ''), null)
			const currentOk = !!(meta?.hashes && await remoteGuestHashesOk(host, backupId, meta).catch(() => false))
			if (currentOk) {
				await rm(keep, {recursive: true, force: true}).catch(() => {})
				keepPresent = false
			}
		}
		const had = hadCopy || keepPresent
		if (hadCopy && !keepPresent) await copyJoinedGuestToFolder(host, backupId, keep)
		let restored = true
		try {
			if (had) restored = false
			await copyGuestFolderToHost(host, backupId, temp)
			const remote = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
			if (!(await remoteGuestHashesOk(host, backupId, remote))) {
				await deleteStoredBackup(host, backupId)
				await copyGuestFolderToHost(host, backupId, temp)
				const again = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
				if (!(await remoteGuestHashesOk(host, backupId, again))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			}
			restored = true
		} catch (error) {
			if (had && !restored) {
				try {
					await copyGuestFolderToHost(host, backupId, keep)
					const kept = readJson(await readFile(join(keep, 'machine.json'), 'utf8'), null)
					if (!(await remoteGuestHashesOk(host, backupId, kept))) {
						await deleteStoredBackup(host, backupId)
						await copyGuestFolderToHost(host, backupId, keep)
					}
					restored = true
				} catch {
				}
			}
			throw error
		} finally {
			if (restored) await rm(keep, {recursive: true, force: true}).catch(() => {})
			await rm(temp, {recursive: true, force: true}).catch(() => {})
		}
	}
	async function fetchBackupCopy(input = {}) {
		return withBackupLock(() => withCopyLock(String(input.backupId ?? ''), async () => {
			forgetGuestHash(String(input.backupId ?? ''))
			const result = await fetchBackupCopyNow(input)
			return result
		}))
	}
	async function fetchBackupCopyNow(input = {}) {
		await ready
		const backupId = String(input.backupId ?? '')
		const host = hashHost(input)
		if (!BACKUP_ID.test(backupId)) throw new RpcError('BAD_REQUEST', 'Bad backup')
		const other = await guestOtherCopy(backupId, host)
		if (!other) throw new RpcError('PRECONDITION_FAILED', 'No other copy of that backup is available')
		const dir = join(await backupsDir(), backupId)
		const temp = `${dir}.repair`
		await rm(temp, {recursive: true, force: true})
		try {
			if (other.kind === 'system') {
				if (!systemStore?.fetchGuestBackup) throw new RpcError('PRECONDITION_FAILED', 'No other copy of that backup is available')
				await systemStore.fetchGuestBackup({kind: 'vm', id: backupId, path: temp})
			} else if (other.kind === 'server') {
				await mkdir(temp, {recursive: true})
				for (const name of await readdir(dir).catch(() => [])) {
					if (!MOVE_FILE.test(name)) continue
					await writeFile(join(temp, name), await readFile(join(dir, name)))
				}
			} else {
				await copyJoinedGuestToFolder(other.host, backupId, temp)
			}
			const meta = await readFile(join(temp, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta?.machine?.layout || !(await localGuestHashesOk(temp, meta))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			if (host === 'server') {
				const keep = `${dir}.keep`
				const kept = !!(await stat(keep).catch(() => null))
				let had = !!(await stat(dir).catch(() => null))
				if (!had && kept) {
					had = true
				} else {
					if (kept) await rm(keep, {recursive: true, force: true})
					if (had) await rename(dir, keep)
				}
				try {
					await rename(temp, dir)
				} catch (error) {
					if (had && !(await stat(dir).catch(() => null))) await rename(keep, dir).catch(() => {})
					throw error
				}
				await rm(keep, {recursive: true, force: true})
			} else {
				await replaceJoinedGuestCopy(host, backupId, temp)
			}
			return {ok: true}
		} catch (error) {
			await rm(temp, {recursive: true, force: true}).catch(() => {})
			throw error
		}
	}
	function backupDisksPresent(layout, names) {
		const disks = (layout?.disks ?? []).filter((disk) => disk?.device === 'disk')
		if (!disks.length) return false
		const have = new Set(names)
		return disks.every((disk) => disk?.id && have.has(`${disk.id}.qcow2`))
	}
	async function localGuestHashesOk(dir, meta) {
		const hashes = meta?.hashes
		if (!hashes || typeof hashes !== 'object') return true
		for (const [name, want] of Object.entries(hashes)) {
			if (!/^[a-z][a-z0-9]{0,15}\.qcow2$/.test(name)) return false
			if (typeof want !== 'string' || !/^[0-9a-f]{64}$/i.test(want)) return false
			const got = await fileSha256(join(dir, name))
			if (got !== want.toLowerCase()) return false
		}
		return true
	}
	async function remoteGuestHashesOk(host, backupId, meta) {
		const hashes = meta?.hashes
		if (!hashes || typeof hashes !== 'object') return true
		const listed = readJson(await remoteCall(host, 'vm-backup-files', {backupId}), {})
		const files = Array.isArray(listed?.files) ? listed.files : []
		for (const [name, want] of Object.entries(hashes)) {
			if (!/^[a-z][a-z0-9]{0,15}\.qcow2$/.test(name)) return false
			if (typeof want !== 'string' || !/^[0-9a-f]{64}$/i.test(want)) return false
			const row = files.find((file) => file?.name === name)
			const size = Number(row?.size) || 0
			if (!size) return false
			const hash = createHash('sha256')
			let streamed = false
			if (typeof connector.pullBackup === 'function') {
				try {
					await connector.pullBackup(host, {store: 'vm', backupId, name}, async (buf) => {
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
					const length = Math.min(256 * 1024, size - offset)
					const chunk = readJson(await remoteCall(host, 'vm-backup-chunk', {backupId, name, offset, length}), {})
					const bytes = Number(chunk?.bytes) || 0
					if (!bytes) return false
					hash.update(Buffer.from(String(chunk?.data ?? ''), 'base64'))
					offset += bytes
				}
			}
			if (hash.digest('hex') !== want.toLowerCase()) return false
		}
		return true
	}
	const hashSeen = new Map()
	const hashHealTried = new Map()
	function stampPart(size, mtimeMs) {
		return `${Number(size) || 0}:${Number(mtimeMs) || 0}`
	}
	function hasMtime(mtimeMs) {
		return Number(mtimeMs) > 0
	}
	async function localGuestStamp(dir, meta) {
		const parts = []
		const info = await stat(join(dir, 'machine.json'))
		parts.push(`machine.json:${stampPart(info.size, info.mtimeMs)}`)
		for (const name of Object.keys(meta?.hashes ?? {}).sort()) {
			const st = await stat(join(dir, name)).catch(() => null)
			parts.push(`${name}:${st ? stampPart(st.size, st.mtimeMs) : 'missing'}`)
		}
		return {stamp: parts.join('|'), timed: true}
	}
	async function remoteGuestStamp(host, backupId, meta) {
		const listed = readJson(await remoteCall(host, 'vm-backup-files', {backupId}), {})
		const files = Array.isArray(listed?.files) ? listed.files : []
		const parts = []
		let timed = true
		const names = ['machine.json', ...Object.keys(meta?.hashes ?? {}).sort()]
		for (const name of names) {
			const row = files.find((file) => file?.name === name)
			if (row && !hasMtime(row.mtimeMs)) timed = false
			parts.push(`${name}:${row ? stampPart(row.size, row.mtimeMs) : 'missing'}`)
		}
		return {stamp: parts.join('|'), timed}
	}
	async function rememberGuestHash(host, backupId, ok, stampOf) {
		try {
			const seen = await stampOf()
			if (!seen.timed) {
				hashSeen.delete(`${host}\0${backupId}`)
				return
			}
			hashSeen.set(`${host}\0${backupId}`, {stamp: seen.stamp, ok: !!ok})
		} catch {
			hashSeen.delete(`${host}\0${backupId}`)
		}
	}
	async function localGuestHashesSeen(dir, backupId, meta) {
		const seen = await localGuestStamp(dir, meta)
		const key = `server\0${backupId}`
		const prev = hashSeen.get(key)
		if (prev && prev.stamp === seen.stamp) return prev.ok
		const ok = await localGuestHashesOk(dir, meta)
		hashSeen.set(key, {stamp: seen.stamp, ok})
		return ok
	}
	async function remoteGuestHashesSeen(host, backupId, meta) {
		const seen = await remoteGuestStamp(host, backupId, meta)
		const key = `${host}\0${backupId}`
		if (!seen.timed) return remoteGuestHashesOk(host, backupId, meta)
		const prev = hashSeen.get(key)
		if (prev && prev.stamp === seen.stamp) return prev.ok
		const ok = await remoteGuestHashesOk(host, backupId, meta)
		hashSeen.set(key, {stamp: seen.stamp, ok})
		return ok
	}
	function forgetGuestHash(backupId) {
		for (const key of [...hashSeen.keys()]) {
			if (key.endsWith(`\0${backupId}`)) hashSeen.delete(key)
		}
		for (const key of [...hashHealTried.keys()]) {
			if (key.endsWith(`\0${backupId}`)) hashHealTried.delete(key)
		}
	}
	async function guestCopyReadable(row) {
		try {
			if (row.host === 'system' && systemStore?.fetchGuestBackup && files) {
				const dir = join(await backupsDir(), row.id)
				if (!(await stat(dir).catch(() => null))) await ensureSystemGuestCopy('vm', row.id, dir)
			}
			if ((row.host === 'server' || row.host === 'system') && files) {
				const dir = join(await backupsDir(), row.id)
				const meta = await readFile(join(dir, 'machine.json'), 'utf8').then(JSON.parse, () => null)
				if (!meta?.machine?.layout) return false
				return backupDisksPresent(meta.machine.layout, await readdir(dir).catch(() => [])) && await localGuestHashesOk(dir, meta)
			}
			if (row.host && row.host !== 'server' && row.host !== 'system') {
				if (!(await destOnline(row.host))) return false
				const meta = readJson(await remoteCall(row.host, 'vm-backup-read', {backupId: row.id}), null)
				if (!meta?.machine?.layout) return false
				const listed = readJson(await remoteCall(row.host, 'vm-backup-files', {backupId: row.id}), {})
				const names = Array.isArray(listed?.files) ? listed.files.map((file) => file?.name).filter(Boolean) : []
				return backupDisksPresent(meta.machine.layout, names) && await remoteGuestHashesOk(row.host, row.id, meta)
			}
		} catch {
			return false
		}
		return false
	}
	async function restoreOrphaned(input = {}, ctx) {
		await ready
		if (!loaded) throw new RpcError('PRECONDITION_FAILED', 'machines.json is damaged and was left unchanged')
		const sourceId = String(input.id ?? '')
		if (!sourceId) throw new RpcError('BAD_REQUEST', 'Bad backup')
		if (orphanRestoring.has(sourceId)) throw new RpcError('PRECONDITION_FAILED', 'Those backups are already being restored')
		orphanRestoring.add(sourceId)
		try {
			if (machines.some((row) => row.id === sourceId)) throw new RpcError('PRECONDITION_FAILED', 'That backup belongs to a machine that is still here')
			const copies = (await scanGuestBackupCopies(sourceId)).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
			if (!copies.length) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			let chosen = null
			for (const row of copies) {
				if (await guestCopyReadable(row)) {
					chosen = row
					break
				}
			}
			if (!chosen) {
				const offline = copies.some((row) => row.host && row.host !== 'server' && row.host !== 'system')
				throw new RpcError('PRECONDITION_FAILED', offline ? 'The destination is off or not responding' : 'That backup doesn’t exist')
			}
			if (chosen.host !== 'server' && chosen.host !== 'system') {
				if (!(await hostBackupPresent('server', chosen.id))) await relayStoredBackup(chosen.host, 'server', chosen.id)
			}
			if (chosen.host === 'system') await ensureSystemGuestCopy('vm', chosen.id, join(await backupsDir(), chosen.id))
			const restored = await restoreFromHostCopy('server', chosen.id, {}, ctx)
			await waitRestoreDone(restored.id)
			const left = await moveGuestCopies(sourceId, restored.id)
			if (left) {
				const pending = await readOrphanMoves()
				if (!pending.some((row) => row.from === sourceId && row.to === restored.id)) pending.push({kind: 'guest', from: sourceId, to: restored.id})
				await writeOrphanMoves(pending)
			}
			return restored
		} finally {
			orphanRestoring.delete(sourceId)
		}
	}
	async function deleteOrphaned(input = {}, ctx) {
		await ready
		if (!loaded) throw new RpcError('PRECONDITION_FAILED', 'machines.json is damaged and was left unchanged')
		const sourceId = String(input.id ?? '')
		if (!sourceId) throw new RpcError('BAD_REQUEST', 'Bad backup')
		if (machines.some((row) => row.id === sourceId)) throw new RpcError('PRECONDITION_FAILED', 'That backup belongs to a machine that is still here')
		const copies = await scanGuestBackupCopies(sourceId)
		if (!copies.length) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
		for (const row of copies) {
			if (row.host && row.host !== 'server' && row.host !== 'system' && !(await destOnline(row.host))) {
				throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			}
		}
		for (const row of copies) {
			if (row.host === 'server' || row.host === 'system') {
				if (files) await rm(join(await backupsDir(), row.id), {recursive: true, force: true}).catch(() => {})
			} else {
				await deleteStoredBackup(row.host, row.id)
				const cached = lastJoinedVm.get(row.host)
				if (Array.isArray(cached)) {
					lastJoinedVm.set(row.host, cached.filter((item) => item?.id !== row.id))
					await saveLastJoinedVm()
				}
			}
			if (systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'vm', id: row.id})
		}
		return true
	}
	async function listBackupFilesAt(host, backupId) {
		if (isServerDest(host)) {
			const dir = join(await backupsDir(), backupId)
			const filesOut = []
			for (const name of await readdir(dir).catch(() => [])) {
				if (!MOVE_FILE.test(name)) continue
				const st = await stat(join(dir, name)).catch(() => null)
				if (st?.isFile()) filesOut.push({name, size: st.size})
			}
			return filesOut
		}
		const listed = readJson(await remoteCall(host, 'vm-backup-files', {backupId}), {})
		if (!Array.isArray(listed?.files)) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		return listed.files.filter((file) => MOVE_FILE.test(String(file?.name ?? '')))
	}
	async function readBackupChunkAt(host, backupId, file, offset, length) {
		const name = typeof file === 'string' ? file : file?.name
		if (isServerDest(host)) {
			const fh = await open(join(await backupsDir(), backupId, name), 'r')
			try {
				const buf = Buffer.alloc(length)
				const {bytesRead} = await fh.read(buf, 0, length, offset)
				return {data: buf.subarray(0, bytesRead).toString('base64'), bytes: bytesRead}
			} finally {
				await fh.close()
			}
		}
		const chunk = readJson(await remoteCall(host, 'vm-backup-chunk', {backupId, name, offset, length}), {})
		return {data: String(chunk?.data ?? ''), bytes: Number(chunk?.bytes) || 0}
	}
	async function writeBackupChunkAt(host, backupId, file, offset, data) {
		if (!MOVE_FILE.test(file.name)) throw new RpcError('BAD_REQUEST', 'That file isn’t part of a backup')
		if (isServerDest(host)) {
			const dir = join(await backupsDir(), backupId)
			await mkdir(dir, {recursive: true, mode: 0o700})
			const path = join(dir, file.name)
			const buf = Buffer.from(String(data ?? ''), 'base64')
			const fh = await open(path, 'a+')
			try {
				await fh.write(buf, 0, buf.length, offset)
			} finally {
				await fh.close()
			}
			return
		}
		await remoteCall(host, 'vm-backup-put', {backupId, name: file.name, offset, data})
	}
	async function deleteStoredBackup(host, backupId) {
		if (isServerDest(host)) {
			await rm(join(await backupsDir(), backupId), {recursive: true, force: true})
			return
		}
		await remoteCall(host, 'vm-backup-delete', {backupId})
	}
	async function relayStoredBackup(source, dest, backupId, onBytes, onPhase) {
		const listed = await listBackupFilesAt(source, backupId)
		if (!listed.length) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		const stored = [...listed.filter((file) => file.name !== 'machine.json'), ...listed.filter((file) => file.name === 'machine.json')]
		const total = stored.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
		let done = 0
		let reported = 0
		const report = async (force) => {
			if (!onBytes || !total) return
			if (force || done === total || done - reported >= 256 * 1024) {
				reported = done
				await onBytes(done, total)
			}
		}
		const fileBytes = (base) => async (offset) => {
			done = base + offset
			await report(false)
		}
		await report(true)
		for (const file of stored) {
			const size = Number(file.size) || 0
			const base = done
			if (isServerDest(source) && !isServerDest(dest)) {
				const path = join(await backupsDir(), backupId, file.name)
				if (await pushVmBackupFile(dest, backupId, file.name, path, fileBytes(base))) {
					done = base + size
					await report(false)
					continue
				}
			} else if (!isServerDest(source) && isServerDest(dest)) {
				const dir = join(await backupsDir(), backupId)
				await mkdir(dir, {recursive: true, mode: 0o700})
				if (await pullVmBackupFile(source, backupId, file.name, join(dir, file.name), fileBytes(base))) {
					done = base + size
					await report(false)
					continue
				}
			} else if (!isServerDest(source) && !isServerDest(dest) && typeof connector.pullBackup === 'function' && typeof connector.pushBackup === 'function') {
				const temp = join(await backupsDir(), `${backupId}.relay`)
				await mkdir(temp, {recursive: true, mode: 0o700})
				try {
					if (await pullVmBackupFile(source, backupId, file.name, join(temp, file.name), fileBytes(base)) && await pushVmBackupFile(dest, backupId, file.name, join(temp, file.name))) {
						done = base + size
						await report(false)
						continue
					}
				} finally {
					await rm(temp, {recursive: true, force: true}).catch(() => {})
				}
			}
			if (!size) {
				await retryLink(() => writeBackupChunkAt(dest, backupId, file, 0, ''))
				continue
			}
			let offset = 0
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const chunk = await retryLink(() => readBackupChunkAt(source, backupId, file, offset, length))
				if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
				await retryLink(() => writeBackupChunkAt(dest, backupId, file, offset, chunk.data))
				offset += chunk.bytes
				done += chunk.bytes
				await report(false)
			}
		}
		if (onPhase) await onPhase('Verifying')
		if (isServerDest(dest)) {
			const dir = join(await backupsDir(), backupId)
			const meta = await readFile(join(dir, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			const ok = await localGuestHashesOk(dir, meta)
			await rememberGuestHash('server', backupId, ok, () => localGuestStamp(dir, meta))
			if (!ok) throw new RpcError('BAD_GATEWAY', 'That backup’s hash does not match')
		} else {
			const meta = readJson(await remoteCall(dest, 'vm-backup-read', {backupId}), null)
			const ok = await remoteGuestHashesOk(dest, backupId, meta)
			await rememberGuestHash(dest, backupId, ok, () => remoteGuestStamp(dest, backupId, meta))
			if (!ok) throw new RpcError('BAD_GATEWAY', 'That backup’s hash does not match')
		}
	}
	async function readSavedJson(file) {
		let text
		try {
			text = await readFile(file, 'utf8')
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
	async function loadLastDestLists() {
		if (lastDestListsLoaded) return
		const raw = await readSavedJson(lastDestListsFile())
		const lists = raw?.lists && typeof raw.lists === 'object' ? raw.lists : {}
		for (const [machineId, rows] of Object.entries(lists)) {
			if (Array.isArray(rows)) lastDestLists.set(machineId, rows)
		}
		lastDestListsLoaded = true
	}
	async function saveLastDestLists() {
		await mkdir(join(dataDir, 'machines'), {recursive: true, mode: 0o700})
		await writeAtomic(lastDestListsFile(), () => JSON.stringify({lists: Object.fromEntries(lastDestLists)}, null, 2))
	}
	async function lastDestRows(machineId) {
		await loadLastDestLists().catch(() => {})
		return lastDestLists.get(machineId) ?? []
	}
	async function rememberDestList(machineId, rows) {
		await loadLastDestLists().catch(() => {})
		lastDestLists.set(machineId, Array.isArray(rows) ? rows : [])
		await saveLastDestLists().catch(() => {})
	}
	async function loadBackupMoves() {
		if (!backupMovesLoaded) {
			const raw = await readSavedJson(backupMovesFile())
			const jobs = raw?.jobs && typeof raw.jobs === 'object' ? raw.jobs : {}
			let interrupted = false
			for (const [jobId, rec] of Object.entries(jobs)) {
				if (!rec || typeof rec !== 'object') continue
				const wasRunning = rec.running === true
				if (wasRunning) interrupted = true
				backupMoves.set(jobId, {...rec, running: false, interrupted: rec.interrupted === true || wasRunning})
			}
			if (interrupted) await saveBackupMoves().catch(() => {})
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
			const sourceHas = rec.source ? await hostBackupPresent(rec.source, rec.backupId).catch(() => false) : false
			if (sourceHas && rec.dest && rec.backupId) {
				await deleteStoredBackup(rec.dest, rec.backupId).catch(() => {})
				if (await hostBackupPresent(rec.dest, rec.backupId).catch(() => true)) continue
			}
			rec.interrupted = false
			changed = true
		}
		if (changed) await saveBackupMoves().catch(() => {})
	}
	async function saveBackupMoves() {
		await mkdir(join(dataDir, 'machines'), {recursive: true, mode: 0o700})
		await writeAtomic(backupMovesFile(), () => JSON.stringify({jobs: Object.fromEntries(backupMoves)}, null, 2))
	}
	function runningBackupMoves(machineId) {
		return [...backupMoves.values()].filter((rec) => rec?.machineId === machineId && rec.running === true).length
	}
	function incomingBackupIds(machineId, dest) {
		return new Set([...backupMoves.values()].filter((rec) => rec?.machineId === machineId && rec?.dest === dest && !sameBackupSpot(rec.source, rec.dest) && (rec.running === true || rec.interrupted === true)).map((rec) => rec.backupId))
	}
	function finishedDestRows(rows, machineId, dest) {
		const incoming = incomingBackupIds(machineId, dest)
		return (Array.isArray(rows) ? rows : []).filter((row) => row?.id && !incoming.has(row.id))
	}
	async function leftoverBackups(m) {
		const host = hostOf(m)
		const place = placeOf(m)
		const dest = currentDest(place, host)
		await loadBackupMoves().catch(() => {})
		const destRows = finishedDestRows((await destOnline(dest)) ? await listStoredBackups(dest, m.id).catch(() => []) : await lastDestRows(m.id), m.id, dest)
		const onDest = new Set(destRows.map((row) => row.id))
		const leftovers = []
		const seen = new Set()
		const take = async (from) => {
			if (!from || sameBackupSpot(from, dest)) return
			if (!(await destOnline(from))) return
			const incoming = incomingBackupIds(m.id, from)
			for (const row of await listStoredBackups(from, m.id).catch(() => [])) {
				if (!row?.id || onDest.has(row.id) || seen.has(row.id) || incoming.has(row.id)) continue
				seen.add(row.id)
				leftovers.push({...row, from})
			}
		}
		await take(place.previous)
		if (!sameBackupSpot(dest, host)) await take(host)
		return leftovers
	}
	async function noteBackupMove(auth, name, mode) {
		if (transferJobs?.beginBackup) return transferJobs.beginBackup(auth, name, mode)
		if (transferJobs?.begin) return transferJobs.begin(auth, name)
		return null
	}
	async function runStoredMove({machineId, backupId, source, dest, mode, auth, jobId}) {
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
		const rec = Object.assign(backupMoves.get(jobId) ?? {}, {machineId, backupId, source, dest, mode, kind: 'vm'})
		rec.running = true
		if (jobId) backupMoves.set(jobId, rec)
		await saveBackupMoves().catch(() => {})
		try {
			if (!(await destOnline(dest))) throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			if (!sameBackupSpot(source, dest) && !(await destOnline(source))) throw new RpcError('PRECONDITION_FAILED', 'The previous computer is off or not responding')
			if (!sameBackupSpot(source, dest)) {
				const sourceHas = await hostBackupPresent(source, backupId)
				const destHas = await hostBackupPresent(dest, backupId)
				if (!sourceHas && destHas) {
					rec.running = false
					rec.interrupted = false
					await saveBackupMoves().catch(() => {})
					await settle(true)
					return
				}
				await relayStoredBackup(source, dest, backupId, note, (step) => note(sent, size, step))
			}
			if (mode !== 'copy' && !sameBackupSpot(source, dest)) await deleteStoredBackup(source, backupId)
			rec.running = false
			await saveBackupMoves().catch(() => {})
			await settle(true)
		} catch (error) {
			rec.running = false
			await saveBackupMoves().catch(() => {})
			if (!sameBackupSpot(source, dest) && await hostBackupPresent(source, backupId).catch(() => false)) await deleteStoredBackup(dest, backupId).catch(() => {})
			await settle(false, error)
			throw error
		}
	}
	async function startStoredMove(m, {backupId, source, dest, mode = 'move', auth, wait = true, jobId = null}) {
		await loadBackupMoves().catch(() => {})
		if (!jobId) {
			const started = await noteBackupMove(auth, backupId, mode).catch(() => null)
			jobId = started?.id || null
		}
		if (jobId) {
			backupMoves.set(jobId, {kind: 'vm', machineId: m.id, backupId, source, dest, mode, running: true})
			await saveBackupMoves().catch(() => {})
		}
		const run = runStoredMove({machineId: m.id, backupId, source, dest, mode, auth, jobId})
		if (wait) await run
		else {
			void run.catch(() => {
			})
		}
		return jobId
	}
	async function finishBackupJob(auth, jobId, ok, error) {
		if (!jobId || !transferJobs?.finish) return
		await transferJobs.finish(auth, jobId, ok, error ? String(error.message || error) : undefined).catch(() => {})
	}
	// A move or a System Store copy reports its own failure on the job. The backup that started it
	// mustn't report it again: by then a retry may already be running on that same job.
	const jobReported = new WeakSet()
	const reported = (error) => {
		if (error && typeof error === 'object') jobReported.add(error)
		throw error
	}
	async function placeFinishedBackup(m, backupId, ctx, jobId = null) {
		const host = hostOf(m)
		const place = placeOf(m)
		const dest = currentDest(place, host)
		if (place.customize && !sameBackupSpot(dest, host)) {
			await startStoredMove(m, {backupId, source: host, dest, mode: 'move', auth: ctx?.auth, jobId}).catch(reported)
			return
		}
		if (dest === 'system' && systemStore?.storeGuestBackup) {
			await systemStore.storeGuestBackup({kind: 'vm', id: backupId, path: join(await backupsDir(), backupId), auth: ctx?.auth, jobId}).catch(reported)
			await trimSystemGuestCopies(m)
		}
		await finishBackupJob(ctx?.auth, jobId, true)
	}
	async function trimSystemGuestCopies(m) {
		const keep = await systemStore?.localGuestKeep?.()
		if (keep == null) return
		const rows = await localBackupRows(m.id)
		if (rows.length <= keep) return
		const remote = await systemStore.listGuestBackups?.({kind: 'vm'}).catch(() => [])
		const remoteIds = new Set((Array.isArray(remote) ? remote : []).map((row) => row.id))
		for (const row of rows.slice(keep)) {
			if (!remoteIds.has(row.id)) continue
			const path = join(await backupsDir(), row.id)
			// Listed isn't enough: an upload that stopped halfway leaves its name behind.
			if (!(await Promise.resolve(systemStore.guestCopyWhole?.({kind: 'vm', id: row.id, path})).catch(() => false))) continue
			await rm(path, {recursive: true, force: true})
		}
	}
	async function retryBackupTransfer(job) {
		await loadBackupMoves().catch(() => {})
		const rec = backupMoves.get(job?.id)
		if (!rec || rec.kind !== 'vm') return false
		if (rec.mode === 'copy' && rec.restore) {
			await runRestoreCopy({...rec, auth: job.auth ?? rec.auth, jobId: job.id, input: rec.input ?? {}})
			return true
		}
		await runStoredMove({...rec, auth: job.auth ?? rec.auth, jobId: job.id})
		return true
	}
	async function listBackups(input = {}, ctx) {
		await ready
		if (!input.id) return localBackupRows()
		const m = find(input.id)
		const host = hostOf(m)
		const dest = currentDest(placeOf(m), host)
		if (!isServerDest(dest)) assertOwner(ctx)
		if (!isServerDest(dest) && dest === host && (await destOnline(dest))) await requireRemote(m, ctx)
		if (!(await destOnline(dest))) return lastDestRows(m.id)
		await loadBackupMoves().catch(() => {})
		const rows = finishedDestRows(await listStoredBackups(dest, m.id), m.id, dest)
		await rememberDestList(m.id, rows)
		return listedBackups(rows, rows)
	}
	const stamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
	async function backup(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') return backupOnHost(m, input, ctx)
		writable(m)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		const notes = String(input.notes ?? '').slice(0, 500)
		const dir = await backupsDir()
		let id = `${m.vmid}-${hostnameFor(m.name, m.id)}-${stamp(Date.now())}`
		for (let n = 2; (await exists(join(dir, id))) || (await backupIdTaken(m, id)); n++) id = `${m.vmid}-${hostnameFor(m.name, m.id)}-${stamp(Date.now())}-${n}`
		const target = join(dir, id)
		const disks = qcowDisks(m)
		const need = (await Promise.all(disks.map((d) => diskInfo(d.file)))).reduce((a, i) => a + (i.usedGb ?? 1), 0)
		const running = await domainOpen(m)
		const required = running ? need * 2 : need
		let resourceJob = null
		if (resourceGate && !input.resourceResume) {
			resourceJob = await resourceGate.hold({operation: 'vm.backup', machineId: 'server', ...backupClaims({usedBytes: need * 1024 ** 3, running})}, () => backup({...input, resourceResume: true}, ctx))
		} else if (!resourceGate) {
			const fs = await statfs(dir)
			if ((fs.bavail * fs.bsize) / 1024 ** 3 < required + 1) throw new RpcError('PRECONDITION_FAILED', `Not enough free space for the backup (about ${Math.ceil(required)} GB)`)
		}
		const runningNow = await domainOpen(m)
		if (runningNow !== running) {
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			return backup({...input, resourceResume: false}, ctx)
		}
		let handedOff = false
		try {
		await takeFromShutdownWait(m, running, 'a backup started')
		await mkdir(target, {mode: 0o700})
		busy.set(m.id, {state: running ? 'running' : 'stopped', progress: 0})
		const started = await noteBackupMove(ctx?.auth, id, 'copy').catch(() => null)
		const jobId = started?.id || null
		if (jobId) {
			await loadBackupMoves().catch(() => {})
			backupMoves.set(jobId, {kind: 'vm', machineId: m.id, backupId: id, source: 'server', dest: 'server', mode: 'copy', running: true})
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
		// Runs in the background (large disks take a while); progress shows on the machine, the
		// result in its task history, and the backup is listed once complete.
		task(m, 'backup', id, async () => {
			try {
				if (running) {
					const tmp = join(target, '.live')
					await mkdir(tmp)
					const names = targets(m.layout)
					const bxml = `<domainbackup mode='push'><disks>${m.layout.disks
						.map((d) => (disks.includes(d) ? `<disk name='${names.get(d.id)}' backup='yes' type='file'><target file='${xml(join(tmp, `${d.id}.qcow2`))}'/><driver type='qcow2'/></disk>` : `<disk name='${names.get(d.id)}' backup='no'/>`))
						.join('')}</disks></domainbackup>`
					await writeFile(join(tmp, 'backup.xml'), bxml)
					await virsh('backup-begin', domain(m.id), '--backupxml', join(tmp, 'backup.xml'))
					const end = Date.now() + 6 * 60 * 60_000
					const abortJob = () => virsh('domjobabort', domain(m.id)).catch(() => {})
					for (;;) {
						let info
						try {
							info = await virsh('domjobinfo', domain(m.id))
						} catch (error) {
							await abortJob()
							throw error
						}
						const progress = backupProgress(info)
						if (progress !== null) {
							busy.set(m.id, {state: 'running', progress})
							await noteJob('Creating', progress, 100)
						}
						// A failed query is not "job finished". Only a real reply that the job is idle ends the wait.
						if (!/Job type:\s+(Unbounded|Bounded)/.test(info)) break
						if (Date.now() > end) {
							await abortJob()
							throw new Error('The backup took too long and was stopped')
						}
						await new Promise((r) => setTimeout(r, 1000))
					}
					let done
					try {
						done = await virsh('domjobinfo', domain(m.id), '--completed')
					} catch (error) {
						await abortJob()
						throw error
					}
					if (!/Job type:\s+Completed/.test(done)) {
						await abortJob()
						throw new Error('QEMU couldn’t finish the backup')
					}
					for (const d of disks) {
						const liveFile = join(tmp, `${d.id}.qcow2`)
						await run('qemu-img', ['convert', '-c', '-O', 'qcow2', liveFile, join(target, `${d.id}.qcow2`)], {timeout: 6 * 60 * 60_000})
						await rm(liveFile, {force: true})
					}
					await rm(tmp, {recursive: true, force: true})
				} else {
					let i = 0
					for (const d of disks) {
						const progress = Math.round((i++ / disks.length) * 100)
						busy.set(m.id, {state: 'stopped', progress})
						await noteJob('Creating', progress, 100)
						await run('qemu-img', ['convert', '-c', '-O', 'qcow2', d.file, join(target, `${d.id}.qcow2`)], {timeout: 6 * 60 * 60_000})
					}
				}
				const machine = {...m, tasks: undefined, snapshots: undefined, answerIso: undefined, state: undefined, errorMessage: undefined, pending: undefined, hibernated: undefined, liveForwards: undefined, shutdownWait: undefined}
				await noteJob('Hashing')
				const hashes = {}
				for (const d of disks) hashes[`${d.id}.qcow2`] = await fileSha256(join(target, `${d.id}.qcow2`))
				await writeFile(join(target, 'machine.json'), JSON.stringify({format: 1, sourceId: m.id, createdAt: Date.now(), notes, live: running, machine, disks: disks.map((d) => d.id), hashes}, null, 2), {mode: 0o600})
			} catch (error) {
				await rm(target, {recursive: true, force: true})
				throw error
			} finally {
				busy.delete(m.id)
				if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			}
		}).then(
			async () => {
				try {
					await placeFinishedBackup(m, id, ctx, jobId)
					await dropCreate()
					return accountNotice(ctx?.auth, {text: `Backup of ${m.name} is ready`, href: '#/machines', level: 'note', expireAt: Date.now() + TOAST_LIFE_MS})
				} catch (error) {
					await dropCreate()
					if (!jobReported.has(error)) await finishBackupJob(ctx?.auth, jobId, false, error)
					return accountNotice(ctx?.auth, {text: `Backup of ${m.name} is on the host and waiting to move`, href: '#/machines', level: 'problem', expireAt: null})
				}
			},
			async (error) => {
				await dropCreate()
				await finishBackupJob(ctx?.auth, jobId, false, error)
				return accountNotice(ctx?.auth, {text: `Backup of ${m.name} didn’t finish`, href: '#/machines', level: 'problem', expireAt: null})
			},
		)
		handedOff = true
		return {backupId: id}
		} catch (error) {
			if (resourceJob && !handedOff) await resourceGate.finish(resourceJob).catch(() => {})
			throw error
		}
	}
	async function ownerOfBackup(backupId, ctx) {
		if (files) {
			const meta = await readFile(join(await backupsDir(), backupId, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (meta?.sourceId) {
				const m = machines.find((row) => row.id === meta.sourceId)
				if (m) return m
			}
		}
		if (systemStore?.listGuestBackups) {
			const rows = await systemStore.listGuestBackups({kind: 'vm'}).catch(() => [])
			const hit = (Array.isArray(rows) ? rows : []).find((row) => row?.id === backupId)
			if (hit?.sourceId) {
				const m = machines.find((row) => row.id === hit.sourceId)
				if (m) return m
			}
		}
		for (const m of machines) {
			const dest = currentDest(placeOf(m), hostOf(m))
			if (isServerDest(dest)) continue
			if (!(await destOnline(dest))) {
				const last = await lastDestRows(m.id)
				if (last.some((row) => row.id === backupId)) return m
				continue
			}
			const rows = await listStoredBackups(dest, m.id).catch(() => [])
			if (rows.some((row) => row.id === backupId)) return m
		}
		for (const agent of await remoteBackupAgents(ctx).catch(() => [])) {
			const rows = backupRows(await remoteCall(agent.id, 'vm-backup-list', {}).catch(() => []))
			const hit = rows.find((row) => row.id === backupId)
			if (!hit?.sourceId) continue
			const m = machines.find((row) => row.id === hit.sourceId)
			if (m) return m
		}
		return null
	}
	async function deleteBackup(input = {}, ctx) {
		const backupId = String(input.backupId ?? '')
		return withCopyLock(backupId, () => deleteBackupNow(input, ctx))
	}
	async function deleteBackupNow(input = {}, ctx) {
		await ready
		const id = String(input.backupId ?? '')
		if (!BACKUP_ID.test(id)) throw new RpcError('BAD_REQUEST', 'Bad backup')
		const ownerMachine = await ownerOfBackup(id, ctx)
		if (ownerMachine) {
			const dest = currentDest(placeOf(ownerMachine), hostOf(ownerMachine))
			if (!(await destOnline(dest))) throw new RpcError('PRECONDITION_FAILED', 'The destination is off or not responding')
			const rows = await listStoredBackups(dest, ownerMachine.id).catch(() => [])
			if (!rows.some((row) => row.id === id)) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			if (!isServerDest(dest)) assertOwner(ctx)
			await deleteStoredBackup(dest, id)
			if (isServerDest(dest) && systemStore?.deleteGuestBackup) await systemStore.deleteGuestBackup({kind: 'vm', id})
			forgetHashNote(id, dest)
			return true
		}
		if (files) {
			const dir = join(await backupsDir(), id)
			const folder = await stat(dir).catch(() => null)
			if (folder?.isDirectory()) {
				await rm(dir, {recursive: true, force: true})
				forgetHashNote(id, 'server')
				return true
			}
		} else if (!connector?.list) throw new RpcError('PRECONDITION_FAILED', 'Your files aren’t available')
		throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
	}
	async function setBackupPlace(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') assertOwner(ctx)
		await loadBackupMoves().catch(() => {})
		try {
			refuseDestChange(runningBackupMoves(m.id))
		} catch (error) {
			throw new RpcError('PRECONDITION_FAILED', error.message)
		}
		const host = hostOf(m)
		const place = placeOf(m)
		const left = currentDest(place, host)
		const destIn = String(input.dest ?? '').trim()
		const customize = input.customize === true || destIn === 'system'
		if (customize && !destIn) throw new RpcError('BAD_REQUEST', 'Choose a backup destination')
		const dest = customize ? destIn : host
		if (customize) await assertLinuxDest(dest)
		const previous = dest === left ? place.previous : left
		const prior = m.backupPlace
		m.backupPlace = normalizePlace({customize, dest, previous, previousCount: place.previousCount}, host)
		try {
			await save()
		} catch (error) {
			m.backupPlace = prior
			throw error
		}
		return m.backupPlace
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
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') assertOwner(ctx)
		const host = hostOf(m)
		const leftovers = await leftoverBackups(m)
		const place = placeOf(m)
		const dest = currentDest(place, host)
		const previousOnline = !place.previous || (await destOnline(place.previous))
		const hostOnline = await destOnline(host)
		const noticeOnline = previousOnline && (dest === host || hostOnline)
		if (noticeOnline) {
			const latest = placeOf(m)
			m.backupPlace = normalizePlace({...latest, previousCount: leftovers.length}, host)
			await save().catch(() => {})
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
			hostGone: await hostIsGone(host),
		}
	}
	async function offlineBackupNotes() {
		await ready
		const notes = []
		for (const m of machines) {
			const host = hostOf(m)
			const place = placeOf(m)
			if (place.customize !== true) continue
			const dest = currentDest(place, host)
			if (await destOnline(dest)) continue
			notes.push({id: m.id, name: m.name || m.id, kind: 'guest'})
		}
		return notes
	}
	async function movePreviousBackups(input = {}, ctx) {
		await ready
		const m = find(input.id)
		if (hostOf(m) !== 'server') assertOwner(ctx)
		const dest = currentDest(placeOf(m), hostOf(m))
		const leftovers = await leftoverBackups(m)
		const started = []
		for (const row of leftovers) {
			const jobId = await startStoredMove(m, {backupId: row.id, source: row.from, dest, mode: 'move', auth: ctx?.auth, wait: false})
			started.push({backupId: row.id, jobId})
		}
		return {started: started.length}
	}
	async function removeUnfinishedBackups() {
		if (!files) return
		let home
		try {
			;({real: home} = await files.resolve('/Home'))
		} catch {
			return
		}
		const dir = join(home, 'Backups', 'Machines')
		for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
			if (!e.isDirectory()) continue
			const folder = join(dir, e.name)
			try {
				await readFile(join(folder, 'machine.json'))
			} catch (error) {
				if (error?.code === 'ENOENT') await rm(folder, {recursive: true, force: true})
			}
		}
	}
	async function adopt(source, {name, copyDisk, keepIds, sourceTask, taskType}) {
		let id
		do id = randomBytes(4).toString('hex')
		while (machines.some((x) => x.id === id))
		if (lanIdentityWanted(source?.lanIdentity)) await assertLanIdentityCreate({lanIdentity: true}, name, id)
		const dir = join(vmsDir, id)
		const m = normalize({
			...JSON.parse(JSON.stringify(source)),
			id,
			vmid: undefined,
			name,
			mac: undefined,
			hostId: 'server',
			createdAt: Date.now(),
			tasks: [],
			snapshots: [],
			state: 'installing',
			portForwards: [],
			usbDevices: [],
			usbLive: undefined,
			lastUsbError: undefined,
			answerIso: undefined,
			pending: undefined,
			hibernated: undefined,
			liveForwards: undefined,
			shutdownWait: undefined,
		})
		machines.push(m)
		busy.set(id, {state: 'installing', progress: 0})
		try {
			await save()
		} catch (error) {
			machines = machines.filter((x) => x !== m)
			busy.delete(id)
			throw error
		}
		const liveSource = machines.find((x) => x === source)
		const previous = liveSource ? busy.get(liveSource.id) : null
		const sourceHold = liveSource && (!previous || previous.settling) ? {state: 'stopped'} : null
		if (sourceHold) busy.set(liveSource.id, sourceHold)
		const t = beginTask(m, taskType ?? (keepIds ? 'restore' : 'clone'), source.name)
		;(async () => {
			try {
				await mkdir(dir, {recursive: true, mode: 0o700})
				const kept = []
				let i = 0
				for (const d of m.layout.disks) {
					busy.set(id, {state: 'installing', progress: Math.round((i++ / m.layout.disks.length) * 95)})
					if (d.device === 'disk') {
						const dst = join(dir, d.id === 'disk0' ? 'disk.qcow2' : `${d.id}.qcow2`)
						await copyDisk(d, dst)
						const copied = {...d, file: dst, format: await copiedFormat(dst, d.format)}
						if (copied.sizeGb === undefined) {
							const {virtualGb} = await diskInfo(dst)
							if (virtualGb !== undefined) {
								copied.sizeGb = Math.max(1, Math.round(virtualGb))
								if (copied.id === 'disk0' && m.diskSizeGb === undefined) m.diskSizeGb = copied.sizeGb
							}
						}
						kept.push(copied)
					} else if (d.role === 'answer') continue
					else if (d.role === 'seed') {
						if (m.installSeed === true) continue
						const src = d.file
						if (src && (await exists(src))) {
							const dst = join(dir, 'seed.iso')
							await copyFile(src, dst)
							kept.push({...d, file: dst})
						}
					} else kept.push({...d, file: d.file && (await exists(d.file)) ? d.file : ''})
				}
				m.layout.disks = kept
				if (m.layout.firmware === 'efi' && source.layout?.nvram && (await exists(source.layout.nvram))) {
					const srcSize = (await stat(source.layout.nvram).catch(() => null))?.size ?? 0
					const ovmfCandidates = ['/usr/share/edk2/x64/OVMF_VARS.4m.fd', '/usr/share/edk2-ovmf/x64/OVMF_VARS.4m.fd', '/usr/share/OVMF/OVMF_VARS_4M.fd', '/usr/share/OVMF/OVMF_VARS.fd']
					const localSizes = []
					for (const p of ovmfCandidates) {
						const st = await stat(p).catch(() => null)
						if (st?.size) localSizes.push(st.size)
					}
					if (srcSize > 0 && (!localSizes.length || localSizes.includes(srcSize))) {
						const dstNvram = join(dir, 'VARS.fd')
						await copyFile(source.layout.nvram, dstNvram)
						m.layout.nvram = dstNvram
					} else {
						delete m.layout.nvram
					}
				}
				m.boot = (m.boot ?? []).filter((b) => b === 'net' || kept.some((d) => d.id === b))
				if (!m.boot.length) m.boot = [kept.find((d) => d.device === 'disk')?.id ?? 'disk0']
				await define(m)
				delete m.state
				endTask(m, t)
				if (sourceTask) endTask(sourceTask.m, sourceTask.t)
			} catch (error) {
				Object.assign(m, {state: 'error', errorMessage: error.message})
				endTask(m, t, error)
				if (sourceTask) endTask(sourceTask.m, sourceTask.t, error)
				if (taskType === 'import') await rm(dir, {recursive: true, force: true}).catch(() => {})
			} finally {
				busy.delete(id)
				if (sourceHold && busy.get(liveSource.id) === sourceHold) busy.delete(liveSource.id)
				await save().catch(() => {})
			}
		})()
		return {id}
	}
	const uniqueName = (wanted) => {
		let name = [...wanted].slice(0, 64).join('')
		for (let n = 2; machines.some((x) => x.name.toLowerCase() === name.toLowerCase()); n++) name = `${[...wanted].slice(0, 58).join('')} (${n})`
		return name
	}
	function restoreName(input, machine) {
		const name = input.name ? String(input.name).trim() : uniqueName(machine.name)
		if (!name || [...name].length > 64 || machines.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'Choose a name no other machine has')
		if (!xmlChars(name)) throw new RpcError('BAD_REQUEST', 'That name can’t be used')
		return name
	}
	async function hostIsGone(host) {
		if (!host || host === 'server') return false
		const agent = await destAgent(host)
		return !agent || agent.online !== true
	}
	async function ensureSystemGuestCopy(kind, id, path) {
		if (!systemStore?.fetchGuestBackup) return
		const present = await stat(path).catch(() => null)
		if (present) return
		await systemStore.fetchGuestBackup({kind, id, path})
	}
	async function backupBytesOf(host, backupId) {
		if (host === 'server') {
			const dir = join(await backupsDir(), backupId)
			let total = 0
			for (const name of await readdir(dir).catch(() => [])) {
				if (!name.endsWith('.qcow2')) continue
				total += (await stat(join(dir, name))).size
			}
			return total
		}
		const listed = readJson(await remoteCall(host, 'vm-backup-files', {backupId}), null)
		const files = Array.isArray(listed?.files) ? listed.files : []
		return files.filter((file) => String(file?.name ?? '').endsWith('.qcow2')).reduce((sum, file) => sum + (Number(file.size) || 0), 0)
	}
	async function restoreFromHostCopy(host, backupId, input, ctx) {
		const release = await holdCopyLock(backupId)
		let resourceJob = null
		try {
			if (resourceGate && !input?.resourceResume) {
				const backupBytes = await backupBytesOf(host, backupId)
				resourceJob = await resourceGate.hold({operation: 'vm.restore', machineId: host === 'server' ? 'server' : host, ...restoreClaims({backupBytes, hostCopy: host !== 'server'})}, () => restoreFromHostCopy(host, backupId, {...input, resourceResume: true}, ctx))
			}
			const restored = await restoreFromHostCopyNow(host, backupId, input, ctx)
			void waitRestoreDone(restored.id).catch(() => {}).finally(() => {
				release()
				if (resourceJob) resourceGate.finish(resourceJob).catch(() => {})
			})
			return restored
		} catch (error) {
			await release()
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
			throw error
		}
	}
	async function restoreFromHostCopyNow(host, backupId, input, ctx) {
		if (host === 'server') {
			if (!files) throw new RpcError('PRECONDITION_FAILED', 'Your files aren’t available')
			const dir = join(await backupsDir(), backupId)
			const meta = await readFile(join(dir, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (!meta?.machine?.layout) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			if (!(await localGuestHashesOk(dir, meta))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			requireOwnerForLan(meta.machine, ctx)
			const name = restoreName(input, meta.machine)
			return adopt(meta.machine, {name, keepIds: true, copyDisk: (d, dst) => run('qemu-img', ['convert', '-O', 'qcow2', join(dir, `${d.id}.qcow2`), dst], {timeout: 6 * 60 * 60_000})})
		}
		if (ctx) assertOwner(ctx)
		const meta = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
		if (!meta?.machine?.layout) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
		if (!(await remoteGuestHashesOk(host, backupId, meta))) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
		requireOwnerForLan(meta.machine, ctx)
		const name = restoreName(input, meta.machine)
		return adoptOnHost(meta.machine, {name, hostId: host, keepIds: true, backupId})
	}
	async function waitRestoreDone(restoredId) {
		const end = Date.now() + 6 * 60 * 60_000
		for (;;) {
			const m = machines.find((row) => row.id === restoredId)
			if (!m) throw new RpcError('NOT_FOUND', 'The restored machine is gone')
			if (m.state === 'error') throw new RpcError('BAD_GATEWAY', m.errorMessage || 'Restore failed')
			if (!busy.has(restoredId) && m.state !== 'installing') return m
			if (Date.now() > end) throw new RpcError('PRECONDITION_FAILED', 'Restore took too long')
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
	}
	function backupBelongsTo(m, backupId) {
		return String(backupId).startsWith(`${m.vmid}-`)
	}
	async function hostBackupPresent(host, backupId) {
		if (host === 'server') {
			if (!files) return false
			try {
				await access(join(await backupsDir(), backupId, 'machine.json'))
				return true
			} catch (error) {
				if (error?.code === 'ENOENT') return false
				throw error
			}
		}
		const rows = await listStoredBackups(host)
		return rows.some((row) => row.id === backupId)
	}
	async function dropFailedRestore(machineId) {
		const m = machines.find((row) => row.id === machineId)
		if (!m || m.state !== 'error') return
		const host = hostOf(m)
		if (host !== 'server') await remoteCall(host, 'vm-undefine', {guestId: m.id})
		machines = machines.filter((row) => row.id !== machineId)
		busy.delete(machineId)
		await removeGuestDir(machineId).catch(() => {})
		await save().catch(() => {})
		await forgetMachineTraces(m)
	}
	async function dropEarlierFailedRestore(backupId) {
		await loadBackupMoves().catch(() => {})
		for (const rec of backupMoves.values()) {
			if (rec?.kind !== 'vm' || rec.restore !== true || rec.backupId !== backupId || !rec.restoredId) continue
			await dropFailedRestore(rec.restoredId)
		}
	}
	async function machineForRestore(backupId) {
		for (const m of machines) {
			const dest = currentDest(placeOf(m), hostOf(m))
			if (await destOnline(dest)) {
				const rows = finishedDestRows(await listStoredBackups(dest, m.id).catch(() => []), m.id, dest)
				if (rows.some((row) => row.id === backupId)) {
					await rememberDestList(m.id, rows)
					return m
				}
			} else {
				const last = await lastDestRows(m.id)
				if (last.some((row) => row.id === backupId) || (last.length === 0 && backupBelongsTo(m, backupId))) return m
			}
		}
		if (files) {
			const meta = await readFile(join(await backupsDir(), backupId, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (meta?.sourceId) {
				const m = machines.find((row) => row.id === meta.sourceId)
				if (m) return m
			}
		}
		for (const m of machines) {
			const host = hostOf(m)
			if (host === 'server' || !(await destOnline(host))) continue
			const rows = await listStoredBackups(host, m.id).catch(() => [])
			if (rows.some((row) => row.id === backupId)) return m
		}
		return null
	}
	async function runRestoreCopy(args) {
		return withCopyLock(args.backupId, () => runRestoreCopyNow(args))
	}
	async function runRestoreCopyNow({machineId, backupId, source, dest, auth, jobId, input}) {
		const host = dest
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
		const rec = backupMoves.get(jobId) ?? {machineId, backupId, source, dest: host, mode: 'copy', restore: true, kind: 'vm', input}
		rec.running = true
		if (jobId) backupMoves.set(jobId, rec)
		await saveBackupMoves().catch(() => {})
		try {
			if (rec.restoredId) {
				const existing = machines.find((row) => row.id === rec.restoredId)
				if (existing && existing.state !== 'error') {
					await deleteStoredBackup(host, backupId)
					rec.running = false
					await saveBackupMoves().catch(() => {})
					await settle(true)
					return {id: rec.restoredId}
				}
				if (existing?.state === 'error') await dropFailedRestore(rec.restoredId)
			}
			try {
				refuseRestore({hostGone: await hostIsGone(host), destOffline: false})
			} catch (error) {
				throw new RpcError('PRECONDITION_FAILED', error.message)
			}
			let haveHost = await hostBackupPresent(host, backupId)
			if (haveHost) {
				let hashesOk = false
				if (host === 'server') {
					const dir = join(await backupsDir(), backupId)
					const meta = await readFile(join(dir, 'machine.json'), 'utf8').then(JSON.parse, () => null)
					hashesOk = await localGuestHashesOk(dir, meta)
				} else {
					const meta = readJson(await remoteCall(host, 'vm-backup-read', {backupId}), null)
					hashesOk = await remoteGuestHashesOk(host, backupId, meta)
				}
				if (!hashesOk) throw new RpcError('PRECONDITION_FAILED', 'That backup’s hash does not match')
			}
			if (!haveHost) {
				try {
					refuseRestore({hostGone: false, destOffline: !(await destOnline(source))})
				} catch (error) {
					throw new RpcError('PRECONDITION_FAILED', error.message)
				}
				await deleteStoredBackup(host, backupId).catch(() => {})
				try {
					await relayStoredBackup(source, host, backupId, note, (step) => note(sent, size, step))
				} catch (error) {
					await deleteStoredBackup(host, backupId).catch(() => {})
					const message = String(error?.message || error)
					if (/host|space|write/i.test(message)) throw error
					throw new RpcError('PRECONDITION_FAILED', `Couldn't write the restore copy to the host: ${message}`)
				}
			}
			let restored
			try {
				restored = await restoreFromHostCopyNow(host, backupId, input ?? {}, {auth})
				rec.restoredId = restored.id
				await saveBackupMoves().catch(() => {})
				await waitRestoreDone(restored.id)
			} catch (error) {
				rec.running = false
				await saveBackupMoves().catch(() => {})
				await settle(false, error)
				throw error
			}
			rec.restoredId = restored.id
			await saveBackupMoves().catch(() => {})
			await deleteStoredBackup(host, backupId)
			rec.running = false
			await saveBackupMoves().catch(() => {})
			await settle(true)
			return restored
		} catch (error) {
			if (rec.running !== false) {
				rec.running = false
				await saveBackupMoves().catch(() => {})
				await settle(false, error)
			}
			throw error
		}
	}
	async function restoreBackup(input = {}, ctx) {
		await ready
		const backupId = String(input.backupId ?? '')
		if (!BACKUP_ID.test(backupId)) throw new RpcError('BAD_REQUEST', 'Bad backup')
		await loadBackupMoves().catch(() => {})
		const ownerMachine = await machineForRestore(backupId)
		if (ownerMachine) {
			const host = hostOf(ownerMachine)
			const dest = currentDest(placeOf(ownerMachine), host)
			try {
				refuseRestore({hostGone: await hostIsGone(host), destOffline: !(await destOnline(dest))})
			} catch (error) {
				throw new RpcError('PRECONDITION_FAILED', error.message)
			}
			if (!isServerDest(dest)) assertOwner(ctx)
			if (host !== 'server') await requireRemote(ownerMachine, ctx)
			const rows = finishedDestRows(await listStoredBackups(dest, ownerMachine.id).catch(() => []), ownerMachine.id, dest)
			if (!rows.some((row) => row.id === backupId)) throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
			if (dest === 'system') await ensureSystemGuestCopy('vm', backupId, join(await backupsDir(), backupId))
			if (sameBackupSpot(dest, host)) return restoreFromHostCopy(host, backupId, input, ctx)
			await dropEarlierFailedRestore(backupId)
			const started = await noteBackupMove(ctx?.auth, backupId, 'copy').catch(() => null)
			const jobId = started?.id || null
			if (jobId) {
				backupMoves.set(jobId, {kind: 'vm', machineId: ownerMachine.id, backupId, source: dest, dest: host, mode: 'copy', restore: true, input: {name: input.name}, running: true})
				await saveBackupMoves().catch(() => {})
			}
			runRestoreCopy({machineId: ownerMachine.id, backupId, source: dest, dest: host, auth: ctx?.auth, jobId, input}).catch(() => {})
			return {backupId}
		}
		if (files) {
			const dir = join(await backupsDir(), backupId)
			const meta = await readFile(join(dir, 'machine.json'), 'utf8').then(JSON.parse, () => null)
			if (meta?.machine?.layout) return restoreFromHostCopy('server', backupId, input, ctx)
		} else if (!connector?.list) throw new RpcError('PRECONDITION_FAILED', 'Your files aren’t available')
		throw new RpcError('NOT_FOUND', 'That backup doesn’t exist')
	}
	async function importVm(spec = {}) {
		await ready
		const requested = [...String(spec.name ?? 'Imported').trim()].slice(0, 64).join('') || 'Imported'
		const name = uniqueName(requested)
		const disks = (spec.disks ?? []).map((d, i) => ({id: i === 0 ? 'disk0' : `disk${i}`, file: String(d.file), device: 'disk', bus: ['virtio', 'sata', 'scsi'].includes(d.bus) ? (d.bus === 'scsi' ? 'sata' : d.bus) : 'sata', format: d.format === 'qcow2' ? 'qcow2' : 'raw'}))
		if (!disks.length) throw new RpcError('BAD_REQUEST', 'That VM has no disks to bring over')
		const memoryMb = Math.max(256, Math.min(Number(spec.memoryMb) || 2048, 1024 * 1024))
		const source = {
			name,
			importedFrom: requested,
			osId: 'imported',
			hostId: 'server',
			cores: Math.max(1, Math.min(Number(spec.cores) || 2, os.cpus().length || 2)),
			memoryMb,
			memoryGb: Math.max(1, Math.round(memoryMb / 1024)),
			layout: {firmware: spec.firmware === 'efi' ? 'efi' : 'bios', machineType: spec.machineType === 'pc' ? 'pc' : 'q35', nic: spec.nic === 'e1000e' ? 'e1000e' : 'virtio', video: 'vga', ...(spec.nvram ? {nvram: String(spec.nvram)} : {}), disks},
		}
		return adopt(source, {name, keepIds: false, copyDisk: (d, dst) => run('qemu-img', ['convert', '-f', d.format, '-O', 'qcow2', d.file, dst], {timeout: 12 * 60 * 60_000})})
	}
	async function clone(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		writable(m)
		requireOwnerForLan(m, ctx)
		await requireStopped(m, 'clone it')
		const name = input.name ? String(input.name).trim() : uniqueName(`${m.name} copy`)
		if (!name || [...name].length > 64 || machines.some((x) => x.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'Choose a name no other machine has')
		if (!xmlChars(name)) throw new RpcError('BAD_REQUEST', 'That name can’t be used')
		if (remote) {
			const sourceTask = beginTask(m, 'clone', name)
			try {
				return await adoptOnHost(m, {name, hostId: hostOf(m), keepIds: false, sourceTask: {m, t: sourceTask}, cloneFrom: m})
			} catch (error) {
				endTask(m, sourceTask, error)
				await save().catch(() => {})
				throw error
			}
		}
		const sourceTask = beginTask(m, 'clone', name)
		try {
			return await adopt(m, {name, keepIds: false, sourceTask: {m, t: sourceTask}, copyDisk: (d, dst) => run('qemu-img', ['convert', '-O', 'qcow2', d.file, dst], {timeout: 6 * 60 * 60_000})})
		} catch (error) {
			endTask(m, sourceTask, error)
			await save().catch(() => {})
			throw error
		}
	}

	const MONITOR_COMMANDS = new Set(['info', 'help', '?', 'system_reset', 'system_powerdown', 'system_wakeup', 'sendkey', 'stop', 'cont', 'c', 'nmi', 'mouse_move', 'mouse_button', 'balloon', 'set_link'])
	async function monitor(input = {}, ctx) {
		await ready
		const m = find(input.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		const command = String(input.command ?? '').trim()
		if (!command || command.length > 500 || /[\r\n]/.test(command)) throw new RpcError('BAD_REQUEST', 'Enter one monitor command')
		const verb = command.split(/\s+/)[0].toLowerCase()
		if (!MONITOR_COMMANDS.has(verb)) throw new RpcError('FORBIDDEN', `“${verb}” isn’t available here. You can use: ${[...MONITOR_COMMANDS].filter((c) => c.length > 2).join(', ')}.`)
		if ((await liveState(m)) === 'stopped') throw new RpcError('PRECONDITION_FAILED', `${m.name} isn’t running`)
		const out = remote
			? await remoteCall(hostOf(m), 'vm-monitor', {guestId: m.id, command}).catch((e) => e.message)
			: await virsh('qemu-monitor-command', domain(m.id), '--hmp', command).catch((e) => e.message)
		return {output: String(out).slice(0, 64_000)}
	}

	const pointerLayouts = new Map()
	const pauseLayout = (ms) => new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
	})
	async function readPointerSpans(agent, pid) {
		const until = Date.now() + 2500
		while (Date.now() < until) {
			const result = await agent.status(pid)
			if (result?.exited) return {done: true, spans: result.exitcode === 0 ? pointerSpans(result.out) : []}
			await pauseLayout(40)
		}
		return {done: false, spans: []}
	}
	async function finishPointerLayout(id, agent, pid) {
		try {
			for (let i = 0; i < 250; i++) {
				const result = await agent.status(pid)
				if (result?.exited) {
					pointerLayouts.set(id, {at: Date.now(), spans: result.exitcode === 0 ? pointerSpans(result.out) : [], pending: null, busy: false})
					return
				}
				await pauseLayout(40)
			}
		} catch {
		}
		const prev = pointerLayouts.get(id)
		pointerLayouts.set(id, {at: Date.now(), spans: prev?.spans ?? [], pending: null, busy: false})
	}
	async function pointerLayout(input) {
		await ready
		const screen = parseScreen(input?.id)
		let m
		try {
			m = find(screen?.id ?? input?.id)
		} catch {
			return {spans: []}
		}
		if ((await liveState(m)) !== 'running') return {spans: []}
		const hit = pointerLayouts.get(m.id)
		if (hit?.pending) return hit.pending
		if (hit?.busy) return {spans: hit.spans ?? []}
		if (hit && Date.now() - hit.at < 3000) return {spans: hit.spans}
		const pending = (async () => {
			try {
				const agent = qemuAgentFor(m)
				const started = await agent.exec(pointerLayoutCommand())
				if (!started?.pid) {
					pointerLayouts.set(m.id, {at: Date.now(), spans: [], pending: null, busy: false})
					return {spans: []}
				}
				const read = await readPointerSpans(agent, started.pid)
				if (!read.done) {
					pointerLayouts.set(m.id, {at: Date.now(), spans: hit?.spans ?? [], pending: null, busy: true})
					void finishPointerLayout(m.id, agent, started.pid)
					return {spans: hit?.spans ?? []}
				}
				pointerLayouts.set(m.id, {at: Date.now(), spans: read.spans, pending: null, busy: false})
				return {spans: read.spans}
			} catch {
				pointerLayouts.set(m.id, {at: Date.now(), spans: hit?.spans ?? [], pending: null, busy: false})
				return {spans: hit?.spans ?? []}
			}
		})()
		pointerLayouts.set(m.id, {at: hit?.at ?? 0, spans: hit?.spans ?? [], pending, busy: true})
		return pending
	}

	async function vncSocket(id) {
		await ready
		const screen = parseScreen(id)
		if (!screen) throw new RpcError('NOT_FOUND', 'That machine doesn’t exist')
		const m = find(screen.id)
		if (screen.monitor > monitorCount(m)) throw new RpcError('PRECONDITION_FAILED', `${m.name} doesn’t have that monitor`)
		const hostId = hostOf(m)
		const guest = screen.monitor === 1 ? m.id : `${m.id}.${screen.monitor}`
		if (hostId !== 'server') {
			const listed = await connector.list()
			const agent = (Array.isArray(listed) ? listed : []).find((a) => a.id === hostId)
			const name = agent?.name || 'that computer'
			if (!agent || agent.online !== true) throw new RpcError('PRECONDITION_FAILED', `${name} is offline right now`)
			if (!agent.allowed?.vms || !agent.on?.vms) throw new RpcError('FORBIDDEN', `Pair ${name} again with Virtual machines switched on.`)
			return {agentId: hostId, guest}
		}
		const sock = join(vmsDir, m.id, vncSockName(screen.monitor))
		const s = await stat(sock).catch(() => null)
		if (!s?.isSocket()) throw new RpcError('PRECONDITION_FAILED', `${m.name} isn’t running`)
		return sock
	}

	async function uninstallAll() {
		await ready
		for (const m of [...machines]) {
			busy.delete(m.id)
			await uninstall({id: m.id, force: true}).catch((error) => console.error('[omarchyd] uninstall', m.name, error.message))
		}
	}

	function usage() {
		touchWatch()
		const out = []
		for (const m of machines) {
			const last = lastPoint.get(m.id) ?? (series.get(m.id) ?? []).at(-1)
			const freshFor = pace ? pace.pointFreshMs(m.id) : 30_000
			if (!last || Date.now() - last.t > freshFor) continue
			out.push({id: `machine:${m.id}`, name: m.name, cpuShare: (last.cpu / 100) * (m.sockets ?? 1) * m.cores, memBytes: last.memMb * 1024 * 1024})
		}
		return out
	}

	async function usbBindings() {
		await ready
		const states = await domainStates()
		const out = []
		for (const m of machines) {
			const remote = hostOf(m) !== 'server'
			let running = false
			if (remote) {
				try {
					const word = parseVmState(await remoteCall(hostOf(m), 'vm-state', {}))[domain(m.id)]
					running = STATE[word] === 'running'
				} catch {
					running = false
				}
			} else running = STATE[states.get(domain(m.id))] === 'running'
			let liveIds = m.usbLive ?? []
			if (running) {
				try {
					const xml = remote ? await remoteCall(hostOf(m), 'vm-dumpxml', {guestId: m.id}) : await virsh('dumpxml', domain(m.id))
					liveIds = parseUsbLive(String(xml ?? ''), m.usbDevices ?? [])
					if (!liveIds.length && (m.usbLive ?? []).length) liveIds = m.usbLive
				} catch {
					liveIds = m.usbLive ?? []
				}
			}
			out.push({kind: 'machine', id: m.id, name: m.name, ...(remote ? {hostId: hostOf(m)} : {}), devices: m.usbDevices ?? [], running, liveIds})
		}
		return out
	}
	function usbCallArgs(m, rec) {
		const args = {guestId: m.id, vendorId: String(rec.vendorId ?? '').toLowerCase(), productId: String(rec.productId ?? '').toLowerCase()}
		if (rec.serial) args.serial = String(rec.serial)
		return args
	}
	async function remoteUsbDevices(m) {
		const raw = readJson(await remoteCall(hostOf(m), 'vm-usb-list', {}), {})
		const rows = Array.isArray(raw?.devices) ? raw.devices : []
		return rows.flatMap((d) => {
			const vendorId = String(d?.vendorId ?? '').trim().toLowerCase()
			const productId = String(d?.productId ?? '').trim().toLowerCase()
			if (!/^[0-9a-f]{4}$/.test(vendorId) || !/^[0-9a-f]{4}$/.test(productId)) return []
			const serial = String(d?.serial ?? '').trim()
			const name = String(d?.name || d?.product || '').trim() || `${vendorId}:${productId}`
			return [{id: serial ? `${vendorId}-${productId}-${serial}` : `${vendorId}-${productId}`, name, vendorId, productId, serial: serial || null, path: null, node: null, bus: String(d?.bus ?? '').trim(), device: String(d?.device ?? '').trim(), present: true}]
		})
	}
	function decorateHostDevice(d, bindings) {
		const owner = bindings.find((b) => (b.devices ?? []).some((x) => x.id === d.id))
		return {...d, bound: owner ? {kind: 'machine', id: owner.id, name: owner.name} : null, needsRestart: !!(owner?.running && !(owner.liveIds ?? []).includes(d.id)), present: d.present !== false}
	}
	async function hostUsb(input, ctx) {
		await ready
		const m = find(input?.id)
		const remote = hostOf(m) !== 'server'
		if (remote) await requireRemote(m, ctx)
		const rows = remote ? await remoteUsbDevices(m) : (await listHostUsb()).map((d) => ({...d, bus: '', device: '', present: true}))
		const bindings = (await usbBindings()).filter((b) => (remote ? b.hostId === hostOf(m) : !b.hostId || b.hostId === 'server'))
		return {devices: rows.map((d) => decorateHostDevice(d, bindings))}
	}
	async function attachUsb(input, ctx) {
		await ready
		const m = find(input?.id)
		if (hostOf(m) === 'server') throw new RpcError('PRECONDITION_FAILED', 'Plug that stick into this server and use it from Devices')
		await requireRemote(m, ctx)
		const deviceId = String(input?.deviceId ?? '')
		if (!deviceId) throw new RpcError('BAD_REQUEST', 'Choose a USB device')
		const rec = (await remoteUsbDevices(m)).find((d) => d.id === deviceId)
		if (!rec) throw new RpcError('PRECONDITION_FAILED', 'Plug that stick in, then try again')
		const current = machines.find((x) => hostOf(x) === hostOf(m) && (x.usbDevices ?? []).some((d) => d.id === deviceId))
		if (current && current.id !== m.id) throw new RpcError('CONFLICT', `That stick is already used by ${current.name}`)
		if (!current) await bindUsb(m.id, {id: rec.id, vendorId: rec.vendorId, productId: rec.productId, serial: rec.serial, path: null, name: rec.name})
		if ((await liveState(m)) !== 'running') return {needsRestart: false}
		const live = await attachHostdev(m.id, rec)
		if (live === true) return {needsRestart: false}
		const qemu = typeof live === 'string' ? live : ''
		return {needsRestart: true, message: `Restart ${m.name} to use this stick.${qemu ? ` ${qemu}` : ''}`}
	}
	async function detachUsb(input, ctx) {
		await ready
		const deviceId = String(input?.deviceId ?? '')
		if (!deviceId) throw new RpcError('BAD_REQUEST', 'Choose a USB device')
		const m = input?.id ? find(input.id) : machines.find((x) => (x.usbDevices ?? []).some((d) => d.id === deviceId))
		if (!m || !(m.usbDevices ?? []).some((d) => d.id === deviceId)) return {needsRestart: false}
		if (hostOf(m) === 'server') throw new RpcError('PRECONDITION_FAILED', 'Plug that stick into this server and use it from Devices')
		await requireRemote(m, ctx)
		const rec = m.usbDevices.find((d) => d.id === deviceId)
		const running = (await liveState(m)) === 'running'
		const live = running ? await detachHostdev(m.id, rec) : false
		await unbindUsb(m.id, deviceId)
		const needsRestart = running && live !== true
		return {needsRestart, ...(needsRestart ? {message: `Restart ${m.name} to apply`} : {})}
	}
	async function bindUsb(id, rec) {
		await ready
		const m = find(id)
		if (!(m.usbDevices ?? []).some((d) => d.id === rec.id)) m.usbDevices = [...(m.usbDevices ?? []), rec]
		await save()
		await define(m).catch(() => {})
		return m
	}
	async function unbindUsb(id, deviceId) {
		await ready
		const m = find(id)
		m.usbDevices = (m.usbDevices ?? []).filter((d) => d.id !== deviceId)
		m.usbLive = (m.usbLive ?? []).filter((x) => x !== deviceId)
		await save()
		await define(m).catch(() => {})
		return m
	}
	async function attachHostdev(id, rec) {
		await ready
		const m = find(id)
		if (hostOf(m) !== 'server') {
			try {
				await remoteCall(hostOf(m), 'vm-attach-device', usbCallArgs(m, rec))
				m.usbLive = [...new Set([...(m.usbLive ?? []), rec.id])]
				delete m.lastUsbError
				await save()
				return true
			} catch (error) {
				m.lastUsbError = error.message
				await save()
				return error.message || false
			}
		}
		const file = join(vmsDir, m.id, 'usb-hostdev.xml')
		await writeFile(file, hostdevXml(rec), {mode: 0o600})
		try {
			await virsh('attach-device', domain(m.id), file, '--live')
			m.usbLive = [...new Set([...(m.usbLive ?? []), rec.id])]
			delete m.lastUsbError
			await save()
			return true
		} catch (error) {
			m.lastUsbError = error.message
			await save()
			return error.message || false
		}
	}
	async function detachHostdev(id, rec) {
		await ready
		const m = find(id)
		if (hostOf(m) !== 'server') {
			try {
				await remoteCall(hostOf(m), 'vm-detach-device', usbCallArgs(m, rec))
				m.usbLive = (m.usbLive ?? []).filter((x) => x !== rec.id)
				await save()
				return true
			} catch {
				return false
			}
		}
		const file = join(vmsDir, m.id, 'usb-hostdev.xml')
		await writeFile(file, hostdevXml(rec), {mode: 0o600})
		try {
			await virsh('detach-device', domain(m.id), file, '--live')
			m.usbLive = (m.usbLive ?? []).filter((x) => x !== rec.id)
			await save()
			return true
		} catch {
			return false
		}
	}

	const HOST_ID = /^[0-9a-f]{12}$/
	function guestBytes(m) {
		const disks = (m.layout?.disks ?? []).filter((d) => d.device === 'disk')
		if (disks.length) return estimateVmBackupBytes(disks.map((d) => ({sizeBytes: d.sizeBytes ?? (Number(d.sizeGb) || 0) * 1024 ** 3}))) || (Number(m.diskSizeGb) || 0) * 1024 ** 3
		return (Number(m.diskSizeGb) || 0) * 1024 ** 3
	}
	async function destinationVm(hostId) {
		if (hostId === 'server') {
			let runtimeOk = true
			try {
				await run('virsh', ['--version'])
			} catch {
				runtimeOk = false
			}
			let freeBytes = null
			try {
				const fs = await statfs(dataDir)
				freeBytes = fs.bavail * fs.bsize
			} catch {
			}
			return {destOnline: true, grantOk: true, runtimeOk, freeBytes}
		}
		if (!HOST_ID.test(hostId)) throw new RpcError('BAD_REQUEST', 'That computer isn’t valid.')
		const agent = (await listedAgents()).find((a) => a.id === hostId)
		if (!agent) throw new RpcError('NOT_FOUND', 'That computer isn’t joined to this server')
		const grantOk = !!(agent.allowed?.vms && agent.on?.vms)
		let runtimeOk = false
		let freeBytes = null
		if (agent.online && grantOk && connector?.call) {
			try {
				const status = parseVmState(await connector.call(hostId, 'vm-status', {}))
				runtimeOk = status.libvirt !== false
				if (status.freeGb != null) freeBytes = Number(status.freeGb) * 1024 ** 3
			} catch {
				runtimeOk = false
			}
		}
		return {destOnline: !!agent.online, grantOk, runtimeOk, freeBytes}
	}
	async function liveProbeVm(hostId) {
		if (hostId === 'server') return sessionLiveCapability()
		try {
			const body = readJson(await remoteCall(hostId, 'vm-migrate-probe', {}), null)
			if (body?.ok === true) return {ok: true, needsRamMb: body.needsRamMb}
			return {ok: false, reason: typeof body?.reason === 'string' ? body.reason : sessionLiveCapability().reason}
		} catch {
			return sessionLiveCapability()
		}
	}
	async function movePreview(input = {}, ctx) {
		assertOwner(ctx)
		const m = find(input.id)
		const dest = String(input.hostId ?? '').trim()
		if (!dest) throw new RpcError('BAD_REQUEST', 'Choose a computer')
		if (dest === hostOf(m)) throw new RpcError('BAD_REQUEST', `${m.name} is already on that computer`)
		const destInfo = await destinationVm(dest)
		const ends = connectorEndsCurrent(await listedAgents(), [hostOf(m), dest])
		let liveCapable = null
		if (destInfo.destOnline && destInfo.grantOk && destInfo.runtimeOk && ends.ok) {
			liveCapable = combineLiveCapabilities(await Promise.all([liveProbeVm(hostOf(m)), liveProbeVm(dest)]))
		}
		const shares = [
			...(Array.isArray(m.filesystems) ? m.filesystems : []),
			...(Array.isArray(m.layout?.filesystems) ? m.layout.filesystems : []),
		]
		const storage = previewStorage({
			kind: 'vm',
			guestDir: join(vmsDir, m.id),
			disks: m.layout?.disks ?? [],
			filesystems: shares,
			usbDevices: m.usbDevices ?? [],
		})
		const preview = buildMovePreview({
			destOnline: destInfo.destOnline,
			grantOk: destInfo.grantOk,
			runtimeOk: destInfo.runtimeOk,
			connectorCurrent: ends.ok,
			connectorReason: ends.reason,
			requiredBytes: guestBytes(m),
			freeBytes: destInfo.freeBytes,
			liveCapable,
		})
		if (resourceGate && !input?.resourceSequence) {
			const verdict = await resourceGate.preview(moveProposal(m, dest))
			if (verdict.verdict === 'reject') preview.offline = {ok: false, warnings: [verdict.reasons.join(' ')]}
		}
		const choice = input?.choice
		let checked = null
		if ((choice === 'start' || choice === 'copy' || choice === 'relocate') && storage.lent.length) {
			const deny = (path) => refusedMount(path, os.homedir())
			checked = await reportCheckedStorage({
				choice,
				items: storage.lent,
				destinations: input?.destinations,
				ask: (role, query) => askRecordedStorage(role === 'source' ? hostOf(m) : dest, query, {
					local: (body) => localStorageBody(body, deny),
					call: (...args) => connector?.call?.(...args),
				}),
			})
		}
		return {...preview, ...(storage.lent.length ? {lent: storage.lent} : {}), ...(checked ? {storage: checked} : {})}
	}

	const MOVE_CHUNK = 256 * 1024
	const MOVE_FILE = /^(?:[a-z][a-z0-9]{0,15}\.qcow2|machine\.json|seed\.iso)$/
	const moveScratchDirs = new Map()
	const moveScratchRemote = new Map()
	function moveStage(backupId) {
		if (!BACKUP_ID.test(backupId)) throw new RpcError('BAD_REQUEST', 'That backup isn’t valid')
		return join(moveScratchDirs.get(backupId) || join(dataDir, 'machines', 'move'), backupId)
	}
	async function rememberMoveScratch(backupId, useScratch) {
		moveScratchDirs.delete(backupId)
		moveScratchRemote.delete(backupId)
		if (!useScratch) return
		const work = await scratchWork()
		if (!work) throw new RpcError('PRECONDITION_FAILED', 'Scratch is needed for this move, and no scratch place is ready.')
		if (work.kind === 'joined') moveScratchRemote.set(backupId, {work, files: []})
		else moveScratchDirs.set(backupId, work.dir)
	}
	async function writeRemoteBytes(work, name, data) {
		const buf = Buffer.from(data)
		let offset = 0
		while (offset < buf.length) {
			const chunk = buf.subarray(offset, offset + MOVE_CHUNK)
			await work.writeChunk(name, offset, chunk)
			offset += chunk.length
		}
	}
	async function remoteSha256(work, name) {
		const hash = createHash('sha256')
		const size = await work.stat(name)
		let offset = 0
		while (offset < size) {
			const chunk = await work.readChunk(name, offset, Math.min(MOVE_CHUNK, size - offset))
			if (!chunk.length) break
			hash.update(chunk)
			offset += chunk.length
		}
		return hash.digest('hex')
	}
	// paused: this move paused the VM, so its disks are settled and may be read under a shared lock (-U).
	// Otherwise qemu-img's lock keeps a copy from reading a disk a running VM is writing.
	async function streamConvertToJoined(source, name, work, paused) {
		const info = JSON.parse(await run('qemu-img', ['info', '--output=json', ...(paused ? ['-U'] : []), source]))
		if (info?.['backing-filename']) {
			throw new RpcError('PRECONDITION_FAILED', 'That disk has a backing file, so it can’t be copied through joined scratch.')
		}
		const srcName = name.replace(/\.qcow2$/, '.src.qcow2')
		await work.putFile(srcName, source)
		try {
			await work.convert(srcName, name, 0)
		} finally {
			await work.remove(srcName)
		}
	}
	async function createMoveBackup(m, backupId, {paused = false} = {}) {
		const disks = qcowDisks(m)
		if (!disks.length) throw new RpcError('PRECONDITION_FAILED', `${m.name} has no disks`)
		const source = hostOf(m)
		if (source === 'server') {
			const machine = {...m, tasks: undefined, snapshots: undefined, answerIso: undefined, state: undefined, errorMessage: undefined, pending: undefined, hibernated: undefined, liveForwards: undefined, shutdownWait: undefined}
			const meta = JSON.stringify({format: 1, sourceId: m.id, createdAt: Date.now(), notes: '', live: false, machine, disks: disks.map((d) => d.id)})
			const remote = moveScratchRemote.get(backupId)
			if (remote) {
				remote.files = []
				for (const d of disks) {
					const name = `${d.id}.qcow2`
					await streamConvertToJoined(d.file, name, remote.work, paused)
					remote.files.push(name)
				}
				await writeRemoteBytes(remote.work, 'machine.json', meta)
				remote.files.push('machine.json')
				return
			}
			const dir = moveStage(backupId)
			await rm(dir, {recursive: true, force: true})
			await mkdir(dir, {recursive: true, mode: 0o700})
			for (const d of disks) await run('qemu-img', ['convert', ...(paused ? ['-U'] : []), '-O', 'qcow2', d.file, join(dir, `${d.id}.qcow2`)], {timeout: 6 * 60 * 60_000})
			await writeFile(join(dir, 'machine.json'), meta, {mode: 0o600})
			return
		}
		const names = targets(m.layout)
		const payloadDisks = disks.map((d) => ({id: d.id, file: guestFile(d.file), target: names.get(d.id)}))
		const machine = {...m, tasks: undefined, snapshots: undefined, answerIso: undefined, state: undefined, errorMessage: undefined, pending: undefined, hibernated: undefined, liveForwards: undefined, shutdownWait: undefined}
		await remoteCall(source, 'vm-backup', {guestId: m.id, backupId, live: false, ...(paused ? {paused: true} : {}), disks: payloadDisks, meta: {format: 1, sourceId: m.id, createdAt: Date.now(), notes: '', live: false, machine, disks: disks.map((d) => d.id)}})
		if (!moveScratchRemote.has(backupId) && !moveScratchDirs.has(backupId)) return
		const files = await listMoveFiles(source, backupId)
		const remote = moveScratchRemote.get(backupId)
		if (remote) remote.files = []
		else await mkdir(moveStage(backupId), {recursive: true, mode: 0o700})
		for (const file of files) {
			if (remote) {
				let offset = 0
				const size = Number(file.size) || 0
				while (offset < size) {
					const chunk = await readMoveChunk(source, backupId, file, offset, Math.min(MOVE_CHUNK, size - offset))
					if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The scratch disk copy stopped early.')
					await remote.work.writeChunk(file.name, offset, Buffer.from(chunk.data, 'base64'))
					offset += chunk.bytes
				}
				remote.files.push(file.name)
			} else {
				const dest = join(moveStage(backupId), file.name)
				const pulled = await pullVmBackupFile(source, backupId, file.name, dest)
				if (!pulled) {
					let offset = 0
					const size = Number(file.size) || 0
					const fh = await open(dest, 'w', 0o600)
					try {
						while (offset < size) {
							const chunk = await readMoveChunk(source, backupId, file, offset, Math.min(MOVE_CHUNK, size - offset))
							if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The scratch disk copy stopped early.')
							await fh.write(Buffer.from(chunk.data, 'base64'), 0, chunk.bytes, offset)
							offset += chunk.bytes
						}
					} finally {
						await fh.close()
					}
				}
				const wrote = await stat(dest).catch(() => null)
				if (!wrote || wrote.size !== (Number(file.size) || 0)) throw new RpcError('BAD_GATEWAY', 'The scratch disk copy did not finish.')
			}
		}
		await remoteCall(source, 'vm-backup-delete', {backupId}).catch(() => {})
	}
	async function listMoveFiles(host, backupId) {
		if (host === 'server') {
			const remote = moveScratchRemote.get(backupId)
			if (remote) {
				const files = []
				for (const name of remote.files) {
					if (!MOVE_FILE.test(name)) continue
					const size = await remote.work.stat(name)
					if (size) files.push({name, size})
				}
				return files
			}
			const dir = moveStage(backupId)
			const files = []
			for (const name of await readdir(dir).catch(() => [])) {
				if (!MOVE_FILE.test(name)) continue
				const st = await stat(join(dir, name))
				if (st.isFile()) files.push({name, size: st.size})
			}
			return files
		}
		const listed = readJson(await remoteCall(host, 'vm-backup-files', {backupId}), {})
		if (!Array.isArray(listed?.files)) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		return listed.files.filter((file) => MOVE_FILE.test(String(file?.name ?? '')))
	}
	async function readMoveChunk(host, backupId, file, offset, length) {
		if (host === 'server') {
			const remote = moveScratchRemote.get(backupId)
			if (remote) {
				const buf = await remote.work.readChunk(file.name, offset, length)
				return {data: buf.toString('base64'), bytes: buf.length}
			}
			const fh = await open(join(moveStage(backupId), file.name), 'r')
			try {
				const buf = Buffer.alloc(length)
				const {bytesRead} = await fh.read(buf, 0, length, offset)
				return {data: buf.subarray(0, bytesRead).toString('base64'), bytes: bytesRead}
			} finally {
				await fh.close()
			}
		}
		const chunk = readJson(await remoteCall(host, 'vm-backup-chunk', {backupId, name: file.name, offset, length}), {})
		return {data: String(chunk?.data ?? ''), bytes: Number(chunk?.bytes) || 0}
	}
	async function writeMoveChunk(host, backupId, file, offset, data) {
		if (!MOVE_FILE.test(file.name)) throw new RpcError('BAD_REQUEST', 'That file isn’t part of a backup')
		if (host === 'server') {
			const dir = moveStage(backupId)
			await mkdir(dir, {recursive: true, mode: 0o700})
			const path = join(dir, file.name)
			const buf = Buffer.from(String(data ?? ''), 'base64')
			const fh = await open(path, 'a+')
			try {
				await fh.write(buf, 0, buf.length, offset)
			} finally {
				await fh.close()
			}
			return
		}
		await remoteCall(host, 'vm-backup-put', {backupId, name: file.name, offset, data})
	}
	async function relayBackup(source, dest, backupId, onBytes) {
		const files = await listMoveFiles(source, backupId)
		if (!files.length) throw new RpcError('BAD_GATEWAY', 'That backup has no files')
		const total = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0)
		let done = 0
		let reported = 0
		const report = async (force) => {
			if (!onBytes || !total) return
			if (force || done === total || done - reported >= 256 * 1024) {
				reported = done
				await onBytes(done, total)
			}
		}
		const fileBytes = (base) => async (offset) => {
			done = base + offset
			await report(false)
		}
		await report(true)
		for (const file of files) {
			const size = Number(file.size) || 0
			const base = done
			if (source === 'server' && dest !== 'server') {
				if (await pushVmBackupFile(dest, backupId, file.name, join(moveStage(backupId), file.name), fileBytes(base))) {
					done = base + size
					await report(false)
					continue
				}
			} else if (source !== 'server' && dest === 'server') {
				await mkdir(moveStage(backupId), {recursive: true, mode: 0o700})
				if (await pullVmBackupFile(source, backupId, file.name, join(moveStage(backupId), file.name), fileBytes(base))) {
					done = base + size
					await report(false)
					continue
				}
			} else if (source !== 'server' && dest !== 'server' && typeof connector.pullBackup === 'function' && typeof connector.pushBackup === 'function') {
				const temp = `${moveStage(backupId)}.relay`
				await mkdir(temp, {recursive: true, mode: 0o700})
				try {
					if (await pullVmBackupFile(source, backupId, file.name, join(temp, file.name), fileBytes(base)) && await pushVmBackupFile(dest, backupId, file.name, join(temp, file.name))) {
						done = base + size
						await report(false)
						continue
					}
				} finally {
					await rm(temp, {recursive: true, force: true}).catch(() => {})
				}
			}
			done = base
			if (!size) {
				await retryLink(() => writeMoveChunk(dest, backupId, file, 0, ''))
				continue
			}
			let offset = 0
			while (offset < size) {
				const length = Math.min(MOVE_CHUNK, size - offset)
				const chunk = await retryLink(() => readMoveChunk(source, backupId, file, offset, length))
				if (!chunk.bytes) throw new RpcError('BAD_GATEWAY', 'The backup stopped early')
				await retryLink(() => writeMoveChunk(dest, backupId, file, offset, chunk.data))
				offset += chunk.bytes
				done += chunk.bytes
				await report(false)
			}
		}
	}
	async function importMoveBackup(m, dest, backupId) {
		if (dest !== 'server') {
			await remoteCall(dest, 'vm-backup-import', {guestId: m.id, backupId, disks: qcowDisks(m).map((d) => d.id)})
			return
		}
		const dir = moveStage(backupId)
		const guest = join(vmsDir, m.id)
		await mkdir(guest, {recursive: true, mode: 0o700})
		for (const d of qcowDisks(m)) {
			const destName = d.id === 'disk0' ? 'disk.qcow2' : `${d.id}.qcow2`
			await run('qemu-img', ['convert', '-O', 'qcow2', join(dir, `${d.id}.qcow2`), join(guest, destName)], {timeout: 6 * 60 * 60_000})
		}
	}
	function anchorLocalDisks(m, host = hostOf(m)) {
		if (host !== 'server' || !m.layout?.disks) return
		const dir = join(vmsDir, m.id)
		for (const d of m.layout.disks) {
			const file = String(d.file ?? '')
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(file) || file.startsWith('image:')) continue
			if (d.device !== 'disk' && d.role !== 'seed') continue
			d.file = join(dir, file)
		}
	}
	function applyMovedGuest(m, preview, choice) {
		if ((choice !== 'start' && choice !== 'copy' && choice !== 'relocate') || !preview?.lent?.length) return
		const path = (value) => String(value ?? '').replace(/\/+$/, '')
		const lent = preview.lent
		const disks = new Set(lent.filter((item) => item.kind === 'disk').map((item) => path(item.path)))
		const folders = new Set(lent.filter((item) => item.kind === 'folder').map((item) => path(item.path)))
		const attached = new Map((preview.storage?.attachments ?? []).map((item) => [item.id, item]))
		if (m.layout?.disks) m.layout.disks = m.layout.disks.filter((disk) => !disks.has(path(disk.file)))
		if (choice === 'start') {
			m.usbDevices = []
			if (Array.isArray(m.filesystems)) m.filesystems = m.filesystems.filter((share) => !folders.has(path(share?.source)))
			if (Array.isArray(m.layout?.filesystems)) m.layout.filesystems = m.layout.filesystems.filter((share) => !folders.has(path(share?.source)))
			return
		}
		const usbIds = new Set(lent.filter((item) => item.kind === 'usb').map((item) => item.id))
		m.usbDevices = (m.usbDevices ?? []).filter((device) => !usbIds.has(`usb:${device.id}`))
		for (const item of lent) {
			if (item.kind !== 'usb') continue
			const saved = attached.get(item.id)
			const device = saved?.device
			if (device) m.usbDevices.push({id: device, ...usbFields(saved)})
		}
		const rewrite = (list) => list.map((share) => {
			const match = lent.find((item) => item.kind === 'folder' && path(item.path) === path(share?.source))
			const next = match ? attached.get(match.id)?.path : ''
			return next ? {...share, source: next} : share
		})
		if (Array.isArray(m.filesystems)) m.filesystems = rewrite(m.filesystems)
		if (Array.isArray(m.layout?.filesystems)) m.layout.filesystems = rewrite(m.layout.filesystems)
		if (!Array.isArray(m.filesystems)) m.filesystems = []
		for (const item of lent) {
			if (item.kind !== 'disk') continue
			const next = attached.get(item.id)?.path
			if (next) m.filesystems.push({source: next})
		}
	}
	function retargetLayout(m, dest) {
		m.layout.disks = remoteCopyLayout(m, {cloneFrom: m})
		if (dest === 'server') anchorLocalDisks(m, 'server')
		m.boot = (m.boot ?? []).filter((b) => b === 'net' || m.layout.disks.some((d) => d.id === b))
		if (!m.boot.length) m.boot = [m.layout.disks.find((d) => d.device === 'disk')?.id ?? 'disk0']
	}
	async function dropMoveBackup(host, backupId) {
		if (host === 'server') {
			await rm(moveStage(backupId), {recursive: true, force: true})
			return
		}
		await remoteCall(host, 'vm-backup-delete', {backupId})
	}
	let transferJobs = null
	function bindJobs(next) {
		transferJobs = next || null
	}
	async function exchange(input = {}, ctx) {
		assertOwner(ctx)
		if (!input?.firstId || input.firstId === input.secondId) throw new RpcError('BAD_REQUEST', 'Choose two different machines to exchange.')
		const first = find(input?.firstId)
		const second = find(input?.secondId)
		if (hostOf(first) !== 'server' || hostOf(second) !== 'server') throw new RpcError('PRECONDITION_FAILED', 'A like-kind exchange runs on this server.')
		if (isBusy(first.id) || isBusy(second.id)) throw new RpcError('CONFLICT', 'One of those machines is busy')
		busy.set(first.id, {state: 'stopped', progress: 0})
		busy.set(second.id, {state: 'stopped', progress: 0})
		try {
		if ((await liveState(first)) !== 'stopped' || (await liveState(second)) !== 'stopped') throw new RpcError('PRECONDITION_FAILED', 'Shut down both machines first to exchange them.')
		const disksOf = (machine) => (machine.layout?.disks ?? []).filter((disk) => disk.device === 'disk' && disk.file)
		const firstDisks = disksOf(first)
		const secondDisks = disksOf(second)
		if (!firstDisks.length || firstDisks.length !== secondDisks.length) throw new RpcError('PRECONDITION_FAILED', 'Both machines need the same disks to exchange.')
		const pairs = firstDisks.map((disk) => {
			const other = secondDisks.find((row) => row.id === disk.id)
			if (!other) throw new RpcError('PRECONDITION_FAILED', 'Both machines need the same disks to exchange.')
			return [disk, other]
		})
		let firstTotal = 0
		let secondTotal = 0
		for (const [left, right] of pairs) {
			firstTotal += (await stat(left.file).catch(() => null))?.size || guestBytes(first)
			secondTotal += (await stat(right.file).catch(() => null))?.size || guestBytes(second)
		}
		const size = Math.max(firstTotal, secondTotal, 1)
		const scratchHold = firstTotal + secondTotal
		const fs = await statfs(dataDir)
		const free = fs.bavail * fs.bsize
		const place = scratchPlace()
		const pools = {server: diskPool('server'), scratch: scratchWithPool()?.pool || ''}
		let built = likeKindClaims({
			guestBytes: size,
			firstBytes: firstTotal,
			secondBytes: secondTotal,
			scratchBytes: scratchHold,
			firstHost: 'server',
			secondHost: 'server',
			scratch: Boolean(place),
			pools,
			free: {server: free},
		})
		if (built.refused) throw new RpcError('PRECONDITION_FAILED', built.reason)
		if (resourceGate) {
			const verdict = await resourceGate.preview({steps: built.steps})
			if (verdict.verdict === 'reject' && place && !(built.steps ?? []).some((step) => step.machineId === 'scratch')) {
				built = likeKindClaims({guestBytes: size, firstBytes: firstTotal, secondBytes: secondTotal, scratchBytes: scratchHold, firstHost: 'server', secondHost: 'server', scratch: true, pools, free: {server: 0}})
				if (built.refused) throw new RpcError('PRECONDITION_FAILED', built.reason)
			}
		}
		let resourceJob = null
		let work = null
		const verified = []
		try {
		if (resourceGate && !input.resourceResume) {
			resourceJob = await resourceGate.hold({steps: built.steps}, () => exchange({...input, resourceResume: true}, ctx))
		}
		if ((await liveState(first)) !== 'stopped' || (await liveState(second)) !== 'stopped') {
			throw new RpcError('PRECONDITION_FAILED', 'Shut down both machines first to exchange them.')
		}
		const useScratch = (built.steps ?? []).some((step) => step.machineId === 'scratch')
		work = useScratch ? await scratchWork() : null
		const holdRoot = work?.kind === 'local' ? work.dir : join(dataDir, 'machines', 'move')
		const held = join(holdRoot, `exchange-${first.id}-${second.id}`)
			if (useScratch && !work) throw new RpcError('PRECONDITION_FAILED', 'This scratch place can’t hold the exchange yet.')
			if (work?.kind !== 'joined') await mkdir(held, {recursive: true, mode: 0o700})
			for (const [left, right] of pairs) {
				const leftHash = await fileSha256(left.file)
				const rightHash = await fileSha256(right.file)
				if (work?.kind === 'joined') {
					const leftName = `${first.id}-${left.id}.qcow2`
					const rightName = `${second.id}-${right.id}.qcow2`
					await work.putFile(leftName, left.file)
					await work.putFile(rightName, right.file)
					if (await remoteSha256(work, leftName) !== leftHash || await remoteSha256(work, rightName) !== rightHash) {
						throw new RpcError('PRECONDITION_FAILED', 'The scratch copy did not verify.')
					}
					verified.push({left, right, leftHash, rightHash, leftName, rightName})
					await work.getFile(rightName, left.file)
					await work.getFile(leftName, right.file)
				} else {
					const heldLeft = join(held, `${left.id}-first.qcow2`)
					const heldRight = join(held, `${right.id}-second.qcow2`)
					await copyFile(left.file, heldLeft)
					await copyFile(right.file, heldRight)
					if (await fileSha256(heldLeft) !== leftHash || await fileSha256(heldRight) !== rightHash) {
						throw new RpcError('PRECONDITION_FAILED', useScratch ? 'The scratch copy did not verify.' : 'The working copy did not verify.')
					}
					verified.push({left, right, leftHash, rightHash, heldLeft, heldRight})
					await copyFile(heldRight, left.file)
					await copyFile(heldLeft, right.file)
				}
				if (await fileSha256(left.file) !== rightHash || await fileSha256(right.file) !== leftHash) {
					throw new RpcError('PRECONDITION_FAILED', 'The final copy did not verify.')
				}
			}
			if (work?.kind === 'joined') {
				for (const row of verified) {
					await work.remove(row.leftName)
					await work.remove(row.rightName)
				}
			} else await rm(held, {recursive: true, force: true})
			return true
		} catch (error) {
			for (const row of verified) {
				if (row.heldLeft && await fileSha256(row.heldLeft).catch(() => '') === row.leftHash) {
					await copyFile(row.heldLeft, row.left.file).catch(() => {})
				}
				if (row.heldRight && await fileSha256(row.heldRight).catch(() => '') === row.rightHash) {
					await copyFile(row.heldRight, row.right.file).catch(() => {})
				}
				if (row.leftName && work?.kind === 'joined' && await remoteSha256(work, row.leftName).catch(() => '') === row.leftHash) {
					await work.getFile(row.leftName, row.left.file).catch(() => {})
				}
				if (row.rightName && work?.kind === 'joined' && await remoteSha256(work, row.rightName).catch(() => '') === row.rightHash) {
					await work.getFile(row.rightName, row.right.file).catch(() => {})
				}
			}
			throw error
		} finally {
			busy.delete(first.id)
			busy.delete(second.id)
			if (resourceJob) await resourceGate.finish(resourceJob).catch(() => {})
		}
		} catch (error) {
			busy.delete(first.id)
			busy.delete(second.id)
			throw error
		}
	}

	async function move(input = {}, ctx) {
		assertOwner(ctx)
		const m = find(input.id)
		const mode = String(input.mode ?? '')
		if (mode !== 'offline' && mode !== 'live') throw new RpcError('BAD_REQUEST', 'Choose Offline or Live')
		const dest = String(input.hostId ?? '').trim()
		const choice = input?.choice
		const preview = await movePreview({id: m.id, hostId: dest, mode, choice, destinations: input?.destinations, resourceSequence: input.resourceSequence}, ctx)
		if ((choice === 'start' || choice === 'copy' || choice === 'relocate') && preview.lent?.length && preview.storage?.ready !== true) {
			const reason = preview.storage?.rows?.find((row) => row.reason)?.reason
			throw new RpcError('PRECONDITION_FAILED', reason || 'The new computer isn’t ready for that yet.')
		}
		if (mode === 'live' && !preview.live.ok) throw new RpcError('PRECONDITION_FAILED', preview.live.reason || 'That computer can’t take this machine while it is running')
		if (mode === 'offline' && !preview.offline.ok) throw new RpcError('PRECONDITION_FAILED', preview.offline.warnings[0] || 'That computer can’t take this machine')
		if (resourceGate && !input.resourceResume && !input.resourceSequence) {
			input.resourceJob = await resourceGate.hold(moveProposal(m, dest), () => move({...input, resourceResume: true}, ctx))
		}
		try {
		await rememberMoveScratch(`move-${m.id}`, input.useScratch === true || jobUsesScratch(input.resourceJob))
		writable(m)
		if (isBusy(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		if (mode === 'offline') await requireStopped(m, 'move it')
		if (mode === 'live') await takeFromShutdownWait(m, false, 'it’s being moved to another computer')
		} catch (error) {
			if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
			throw error
		}
		const source = hostOf(m)
		const wasRunning = mode === 'live' && (await liveState(m)) !== 'stopped'
		const backupId = `move-${m.id}`
		const savedHost = m.hostId
		const savedLayout = JSON.parse(JSON.stringify(m.layout))
		const savedBoot = [...(m.boot ?? [])]
		const savedUsb = JSON.parse(JSON.stringify(m.usbDevices ?? []))
		const savedShares = JSON.parse(JSON.stringify(m.filesystems ?? []))
		const guestPower = async (host, verb) => {
			if (host === 'server') await virsh(verb, domain(m.id))
			else await remoteCall(host, `vm-${verb}`, {guestId: m.id})
		}
		const gate = startGate()
		const work = (async () => {
		busy.set(m.id, {state: 'moving', progress: 0})
		let relayed = false
		let moveOk = false
		let suspended = false
		let sourceDropped = false
		let jobId = null
		const copied = []
		const note = async (step, done = 0, total = 0) => {
			if (!jobId || !transferJobs?.progress) return
			await transferJobs.progress(ctx.auth, jobId, done, total, step).catch(() => {})
		}
		const settle = async (ok, error) => {
			if (!jobId || !transferJobs?.finish) return
			const id = jobId
			jobId = null
			await transferJobs.finish(ctx.auth, id, ok, error ? String(error.message || error) : undefined).catch(() => {})
		}
		try {
			if (transferJobs?.begin) {
				const started = await transferJobs.begin(ctx.auth, m.name).catch(() => null)
				jobId = started?.id || null
			}
			gate.release({id: m.id, hostId: dest, jobId})
			if (wasRunning) {
				await note('Pausing it')
				await guestPower(source, 'suspend')
				suspended = true
			}
			await note('Saving a copy')
			await createMoveBackup(m, backupId, {paused: suspended})
			await note('Sending')
			const relaySource = source !== 'server' && (moveScratchRemote.has(backupId) || moveScratchDirs.has(backupId)) ? 'server' : source
			await relayBackup(relaySource, dest, backupId, (done, total) => note('Sending', done, total))
			relayed = true
			await note('Opening it there')
			if (dest === 'server') await dropMovedDomain(m, {source: false})
			else {
				try {
					await remoteCall(dest, 'vm-drop-domain', {guestId: m.id})
				} catch (error) {
					if (!/Unknown action|doesn’t know|doesn't know/i.test(String(error?.message ?? error))) throw error
				}
			}
			await importMoveBackup(m, dest, backupId)
			if (choice === 'copy') {
				await note('Copying the folders')
				await copyLentFolders({
					choice,
					lent: preview.lent,
					attachments: preview.storage?.attachments,
					sourceHost: source,
					destHost: dest,
					call: (host, verb, args) => remoteCall(host, verb, args),
					onBytes: (done, total) => note('Copying the folders', done, total),
					copied,
				})
			}
			applyMovedGuest(m, preview, choice)
			retargetLayout(m, dest)
			m.hostId = dest
			try {
				if (isNixosGuest(m.osId, m.nixos) && source !== 'server' && dest !== 'server') {
					const parsed = readJson(await remoteCall(source, 'vm-read-nixos-config', {guestId: m.id}), {})
					if (parsed?.config) await remoteCall(dest, 'vm-write-nixos-config', {guestId: m.id, configuration: parsed.config, ...(parsed.cacheConf ? {cacheConf: parsed.cacheConf} : {})})
				}
				await define(m)
				if (wasRunning) {
					try {
						await guestPower(dest, 'start')
					} catch (error) {
						if (!alreadyActive(error)) throw error
					}
				}
				await save()
				if (wasRunning) {
					maybeResumeGuestConnector(m)
					maybeProtectGuestLan(m)
				}
			} catch (error) {
				m.hostId = savedHost
				m.layout = savedLayout
				m.boot = savedBoot
				m.usbDevices = savedUsb
				m.filesystems = savedShares
				throw error
			}
			const sourceStillUp = async () => {
				if (source === 'server') {
					try {
						const live = await readDomainState(m, `${m.name}: the source guest could not be read`)
						return !!live && live !== 'shut off'
					} catch {
						return true
					}
				}
				try {
					const word = parseVmState(await remoteCall(source, 'vm-state', {}))[domain(m.id)]
					return !!word && word !== 'shut off'
				} catch {
					return true
				}
			}
			if (source === 'server') {
				try {
					await dropMovedDomain(m)
					sourceDropped = true
					if (lanIdentityWanted(m.lanIdentity)) await dropLocalMacvtap(m.id)
					try {
						await removeGuestDir(m.id)
					} catch {
						keepMoveLeftover(m, source)
					}
				} catch (error) {
					if (await sourceStillUp()) throw error
					sourceDropped = true
					keepMoveLeftover(m, source)
				}
			} else {
				try {
					await remoteCall(source, 'vm-undefine', {guestId: m.id})
					sourceDropped = true
				} catch (error) {
					if (await sourceStillUp()) throw error
					sourceDropped = true
					keepMoveLeftover(m, source)
				}
			}
			if (m.moveLeftover && dest === (m.moveLeftoverFrom || 'server')) finishMoveLeftover(m)
			suspended = false
			await settle(true)
			moveOk = true
			return {id: m.id, hostId: dest}
		} catch (error) {
			if (!sourceDropped) {
				m.hostId = savedHost
				m.layout = savedLayout
				m.boot = savedBoot
				m.usbDevices = savedUsb
				m.filesystems = savedShares
				const chosen = choice === 'start' || choice === 'copy' || choice === 'relocate'
				if (choice === 'copy') await clearCopiedFolders(dest, copied, (host, verb, args) => remoteCall(host, verb, args))
				if (suspended) {
					try {
						await guestPower(source, 'resume')
					} catch {
						await guestPower(source, 'start').catch(() => {})
					}
				} else if (chosen && (copied.length || relayed)) {
					await guestPower(source, 'start').catch(() => {})
					if (source === 'server') maybeProtectGuestLan(m)
				}
				if (relayed) {
					if (dest === 'server') {
						await dropMovedDomain(m, {source: false}).catch(() => {})
						if (lanIdentityWanted(m.lanIdentity)) await dropLocalMacvtap(m.id)
						await removeGuestDir(m.id).catch(() => {})
					} else {
						await remoteCall(dest, 'vm-undefine', {guestId: m.id}).catch(() => {})
					}
				}
			}
			await settle(false, error)
			throw error instanceof RpcError ? error : engineFailure(error, m.name, 'move')
		} finally {
			if (moveOk || !moveScratchRemote.has(backupId) && !moveScratchDirs.has(backupId)) {
				await dropMoveBackup(source, backupId).catch(() => {})
			}
			await dropMoveBackup(dest, backupId).catch(() => {})
			if (moveOk) {
				moveScratchDirs.delete(backupId)
				const remote = moveScratchRemote.get(backupId)
				if (remote) {
					for (const name of remote.files) await remote.work.remove(name)
					moveScratchRemote.delete(backupId)
				}
			}
			busy.delete(m.id)
			await save().catch(() => {})
			if (input.resourceJob) await resourceGate.finish(input.resourceJob).catch(() => {})
		}
		})()
		work.catch((error) => gate.fail(error))
		return handOff(ctx, work, gate.ready)
	}

	function ensureCleanupTask(m) {
		if ((m.tasks ?? []).some((t) => t.type === 'cleanup' && t.status === 'running')) return false
		beginTask(m, 'cleanup', 'Source files could not be removed')
		return true
	}
	function keepMoveLeftover(m, from = 'server') {
		m.moveLeftover = true
		m.moveLeftoverFrom = from
		ensureCleanupTask(m)
	}
	function finishMoveLeftover(m) {
		delete m.moveLeftover
		delete m.moveLeftoverFrom
		for (const t of m.tasks ?? []) {
			if (t.type === 'cleanup' && t.status === 'running') endTask(m, t)
		}
	}
	async function dropMoveLeftover(m) {
		const from = m.moveLeftoverFrom || 'server'
		if (hostOf(m) === from) return
		if (from === 'server') {
			await dropMovedDomain(m)
			if (lanIdentityWanted(m.lanIdentity)) await dropLocalMacvtap(m.id)
			await removeGuestDir(m.id)
			return
		}
		await remoteCall(from, 'vm-undefine', {guestId: m.id})
	}
	async function retryMoveLeftovers() {
		if (!loaded) return
		let changed = false
		for (const m of machines) {
			if (!m.moveLeftover) continue
			if (busy.has(m.id)) continue
			if (hostOf(m) === (m.moveLeftoverFrom || 'server')) {
				finishMoveLeftover(m)
				changed = true
				continue
			}
			try {
				await dropMoveLeftover(m)
				finishMoveLeftover(m)
				changed = true
			} catch {
				if (ensureCleanupTask(m)) changed = true
			}
		}
		if (changed) await save().catch(() => {})
	}
	async function moveLeftovers() {
		await ready
		return machines.filter((m) => m.moveLeftover && hostOf(m) !== (m.moveLeftoverFrom || 'server')).map((m) => ({id: m.id, name: m.name}))
	}
	async function moveLeftoverNotes() {
		return moveLeftovers()
	}
	async function cleanupMoveLeftover(input = {}, ctx) {
		assertOwner(ctx)
		await ready
		const m = find(input?.id)
		if (!m.moveLeftover) return true
		if (busy.has(m.id)) throw new RpcError('CONFLICT', `${m.name} is busy`)
		busy.set(m.id, {state: 'cleanup'})
		try {
			if (hostOf(m) === (m.moveLeftoverFrom || 'server')) {
				finishMoveLeftover(m)
				await save()
				return true
			}
			try {
				await dropMoveLeftover(m)
			} catch {
				throw new RpcError('BAD_GATEWAY', 'The source files could not be removed')
			}
			finishMoveLeftover(m)
			await save()
			return true
		} finally {
			busy.delete(m.id)
		}
	}

	function sameList(have, want) {
		return have.length === want.length && have.every((item, index) => item === want[index])
	}
	function expectedList(value) {
		return (Array.isArray(value) ? value : []).map((item) => String(item ?? '').replace(/\/+$/, '')).filter(Boolean).sort()
	}
	async function moveCancel(input = {}, ctx) {
		assertOwner(ctx)
		const m = find(input.id)
		const host = hostOf(m)
		if (shutdownForcing(m.id)) throw new RpcError('CONFLICT', `${m.name} is being turned off`)
		cancelShutdownWatch(m.id)
		const expected = input?.expected && typeof input.expected === 'object' ? input.expected : {}
		try {
			if (host === 'server') await virsh('start', domain(m.id))
			else await remoteCall(host, 'vm-start', {guestId: m.id})
		} catch (error) {
			if (!alreadyActive(error)) return {ok: false}
		}
		if (host === 'server') maybeProtectGuestLan(m)
		let running = false
		try {
			if (host === 'server') running = (await liveState(m)) !== 'stopped'
			else {
				const word = parseVmState(await remoteCall(host, 'vm-state', {}))[domain(m.id)]
				running = !!word && word !== 'shut off'
			}
		} catch {
			return {ok: false}
		}
		const shares = [
			...(Array.isArray(m.filesystems) ? m.filesystems : []),
			...(Array.isArray(m.layout?.filesystems) ? m.layout.filesystems : []),
		]
		const lent = previewStorage({
			kind: 'vm',
			guestDir: join(vmsDir, m.id),
			disks: m.layout?.disks ?? [],
			filesystems: shares,
			usbDevices: m.usbDevices ?? [],
		}).lent
		const havePaths = lent.filter((item) => item.kind !== 'usb').map((item) => item.path).sort()
		const haveDevices = lent.filter((item) => item.kind === 'usb').map((item) => item.id).sort()
		const hostOk = !expected.hostId || expected.hostId === host
		return {ok: running && hostOk && sameList(havePaths, expectedList(expected.paths)) && sameList(haveDevices, expectedList(expected.devices))}
	}

	return {
		// The names of this server's machines with a disk under one of these folders.
		diskUsers: (dirs) => places().usersOf(dirs, machines.filter((m) => hostOf(m) === 'server'), (m) => join(vmsDir, m.id)),
		bindJobs,
		retryBackupTransfer,
		offlineBackupNotes,
		orphanedBackups,
		orphanedBackupNotes,
		hashMismatches,
		hashMismatchNotes,
		moveLeftoverNotes,
		restoreOrphaned,
		deleteOrphaned,
		ready,
		machineLabels() {
			if (!loaded) return null
			return {ids: new Set(machines.map((row) => row.id)), names: new Set(machines.map((row) => row.name).filter(Boolean))}
		},
		forgetHostGuests,
		usage,
		async netbootSource(id) {
			await ready
			const m = machines.find((x) => x.id === id)
			if (!m) throw new RpcError('NOT_FOUND', 'That machine is gone')
			if (hostOf(m) !== 'server') throw new RpcError('PRECONDITION_FAILED', 'Only machines on this server can be published')
			const layout = m.layout ?? layoutFor('cloud', join(vmsDir, m.id))
			const disk = layout.disks.find((d) => d.device === 'disk' && d.role !== 'seed')
			if (!disk?.file) throw new RpcError('PRECONDITION_FAILED', `${m.name} has no disk to publish`)
			const state = async () => {
				const b = busy.get(m.id)?.state
				if (b) return b
				const states = await domainStates()
				return STATE[states.get(domain(m.id))] ?? 'stopped'
			}
			return {
				name: m.name,
				firmware: layout.firmware === 'bios' ? 'bios' : 'efi',
				disk: {file: disk.file, format: disk.format ?? 'qcow2'},
				agent: qemuAgentFor(m),
				state,
				shutdown: () => virsh('shutdown', domain(m.id)),
				start: () => virsh('start', domain(m.id)),
			}
		},
		async netbootSink({name, firmware, file, like}) {
			await ready
			const caps = await capabilities()
			if (!caps.libvirtAvailable) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines need libvirt and QEMU')
			const clean = String(name ?? '').trim()
			if (!clean || [...clean].length > 64 || !xmlChars(clean)) throw new RpcError('BAD_REQUEST', 'Enter a name up to 64 characters')
			return lock(`create:${clean.toLowerCase()}`, async () => {
				if (machines.some((m) => m.name.toLowerCase() === clean.toLowerCase())) throw new RpcError('CONFLICT', 'A machine with that name already exists')
				const base = like ? machines.find((m) => m.id === like) : null
				const baseDisk = base?.layout?.disks?.find((d) => d.device === 'disk' && d.role !== 'seed')
				const {virtualGb} = await diskInfo(file)
				const sizeGb = Math.max(1, Math.ceil(virtualGb ?? base?.diskSizeGb ?? 1))
				const memoryMb = base?.memoryMb ?? 4096
				const source = {
					name: clean,
					osId: base?.osId ?? 'imported',
					cores: base?.cores ?? 2,
					memoryMb,
					memoryGb: Math.max(1, Math.round(memoryMb / 1024)),
					diskSizeGb: sizeGb,
					options: {agent: base?.options?.agent ?? false},
					layout: {
						firmware: firmware === 'bios' ? 'bios' : 'efi',
						machineType: base?.layout?.machineType ?? 'q35',
						nic: base?.layout?.nic ?? 'virtio',
						video: base?.layout?.video ?? 'vga',
						disks: [{id: 'disk0', file, device: 'disk', bus: baseDisk?.bus ?? 'virtio', format: 'qcow2', sizeGb}],
					},
				}
				return adopt(source, {
					name: clean,
					keepIds: false,
					taskType: 'import',
					copyDisk: async (d, dst) => {
						try {
							await rename(d.file, dst)
						} catch {
							const part = `${dst}.part`
							try {
								await run('qemu-img', ['convert', '-O', 'qcow2', d.file, part], {timeout: 12 * 60 * 60_000})
								await rename(part, dst)
							} finally {
								await rm(part, {force: true}).catch(() => {})
							}
							await rm(d.file, {force: true}).catch(() => {})
						}
					},
				})
			})
		},
		uninstallAll,
		importVm,
		importedVm(name) {
			const want = String(name ?? '').trim().toLowerCase()
			if (!want) return false
			return machines.some((m) => m.osId === 'imported' && m.state !== 'error' && (String(m.importedFrom ?? m.name).toLowerCase() === want || m.name.toLowerCase() === want))
		},
		importState(id) {
			const m = machines.find((x) => x.id === id)
			if (!m) return {done: true, error: 'It was removed'}
			return {done: !busy.has(id) && m.state !== 'installing', error: m.state === 'error' ? m.errorMessage || 'It didn’t work' : null, name: m.name}
		},
		vncSocket,
		bootRemote,
		usbBindings,
		bindUsb,
		unbindUsb,
		attachHostdev,
		detachHostdev,
		async movePlan(input = {}) {
			await ready
			const m = find(input.id)
			const dest = String(input.hostId ?? '').trim()
			const plain = moveClaims({guestBytes: guestBytes(m), sourceId: hostOf(m), destId: dest})
			const place = scratchPlace()
			return {
				kind: 'machine',
				id: m.id,
				hostId: dest,
				mode: input.mode || 'offline',
				plainSteps: plain.steps ?? [],
				scratchSteps: place ? (moveWorkClaims({guestBytes: guestBytes(m), sourceId: hostOf(m), destId: dest, scratch: place, needed: true, copies: hostOf(m) === 'server' && place.kind === 'joined' ? 2 : 1}).steps ?? []) : [],
			}
		},
		procedures: {
			'machines.capabilities': {kind: 'query', run: capabilities},
			'machines.osImages': {kind: 'query', run: osImages},
			'machines.localIsos': {kind: 'query', run: localIsos},
			'machines.localDiskImages': {kind: 'query', run: localDiskImages},
			'machines.inspectDiskImage': {kind: 'query', run: inspectLocalDisk},
			'machines.importDiskImage': {kind: 'mutation', run: importDiskImage},
			'machines.isoDownloads': {kind: 'query', run: async () => listDownloads(isoDownloads)},
			'machines.downloadIso': {kind: 'mutation', run: downloadIso},
			'machines.list': {kind: 'query', run: list},
			'machines.create': {kind: 'mutation', run: create},
			'machines.diskPlaces': {kind: 'query', run: () => places().list()},
			'machines.addresses': {kind: 'query', run: () => addresses()},
			'machines.start': {kind: 'mutation', run: lifecycle((d) => ['start', d], 'starting')},
			'machines.stop': {kind: 'mutation', run: lifecycle((d) => ['shutdown', d], 'stopping')},
			'machines.restart': {kind: 'mutation', run: lifecycle((d) => ['reboot', d], 'restarting')},
			'machines.forceStop': {kind: 'mutation', run: lifecycle((d) => ['destroy', d], 'stopping')},
			'machines.uninstall': {kind: 'mutation', run: uninstall},
			'machines.updateSettings': {kind: 'mutation', run: updateSettings},
			'machines.pause': {kind: 'mutation', run: lifecycle((d) => ['suspend', d], 'pausing')},
			'machines.resume': {kind: 'mutation', run: resumeOrRestore},
			'machines.hibernate': {kind: 'mutation', run: lifecycle((d) => ['managedsave', d], 'hibernating')},
			'machines.node': {kind: 'query', run: node},
			'machines.details': {kind: 'query', run: details},
			'machines.stats': {kind: 'query', run: statsFor},
			'machines.pointerLayout': {kind: 'query', run: pointerLayout},
			'machines.tasks': {kind: 'query', run: allTasks},
			'machines.updateHardware': {kind: 'mutation', run: updateHardware},
			'machines.updateOptions': {kind: 'mutation', run: updateOptions},
			'machines.cancelShutdown': {kind: 'mutation', run: cancelShutdown},
			'machines.setBootOrder': {kind: 'mutation', run: setBootOrder},
			'machines.addDisk': {kind: 'mutation', run: addDisk},
			'machines.updateDisk': {kind: 'mutation', run: updateDisk},
			'machines.resizeDisk': {kind: 'mutation', run: resizeDisk},
			'machines.removeDisk': {kind: 'mutation', run: removeDisk},
			'machines.addCdrom': {kind: 'mutation', run: addCdrom},
			'machines.setMedia': {kind: 'mutation', run: setMedia},
			'machines.updateCloudInit': {kind: 'mutation', run: updateCloudInit},
			'machines.snapshot': {kind: 'mutation', run: snapshot},
			'machines.revertSnapshot': {kind: 'mutation', run: revertSnapshot},
			'machines.deleteSnapshot': {kind: 'mutation', run: deleteSnapshot},
			'machines.backups': {kind: 'query', run: listBackups},
			'machines.orphanedBackups': {kind: 'query', run: orphanedBackups},
			'machines.hashMismatches': {kind: 'query', run: hashMismatches},
			'machines.retryBackupHash': {kind: 'mutation', run: retryBackupHash},
			'machines.deleteBackupHash': {kind: 'mutation', run: deleteBackupHash},
			'machines.fetchBackupCopy': {kind: 'mutation', run: fetchBackupCopy},
			'machines.restoreOrphaned': {kind: 'mutation', run: restoreOrphaned},
			'machines.deleteOrphaned': {kind: 'mutation', run: deleteOrphaned},
			'machines.backup': {kind: 'mutation', run: backup},
			'machines.restoreBackup': {kind: 'mutation', run: restoreBackup},
			'machines.deleteBackup': {kind: 'mutation', run: deleteBackup},
			'machines.setBackupPlace': {kind: 'mutation', run: setBackupPlace},
			'machines.backupStatus': {kind: 'query', run: backupStatus},
			'machines.movePreviousBackups': {kind: 'mutation', run: movePreviousBackups},
			'machines.clone': {kind: 'mutation', run: clone},
			'machines.movePreview': {kind: 'query', run: movePreview},
			'machines.move': {kind: 'mutation', run: move},
			'machines.exchange': {kind: 'mutation', run: exchange},
			'machines.moveCancel': {kind: 'mutation', run: moveCancel},
			'machines.moveLeftovers': {kind: 'query', run: moveLeftovers},
			'machines.cleanupMoveLeftover': {kind: 'mutation', run: cleanupMoveLeftover},
			'machines.monitor': {kind: 'mutation', run: monitor},
			'machines.hostUsb': {kind: 'query', run: hostUsb},
			'machines.attachUsb': {kind: 'mutation', run: attachUsb},
			'machines.detachUsb': {kind: 'mutation', run: detachUsb},
			'machines.installConnector': {kind: 'mutation', run: installConnector},
			'machines.nixosConfig': {kind: 'query', run: nixosConfig},
			'machines.setNixosConfig': {kind: 'mutation', run: setNixosConfig},
			'machines.applyNixosConfig': {kind: 'mutation', run: applyNixosConfig},
		},
	}
}
