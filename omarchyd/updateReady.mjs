// Whether this server is ready for an operating-system update. A check that did not run is named,
// never filled in. Ready means every check ran and passed. Not ready means one of them failed.
// Check first means nothing failed, and something still needs a person to look.

import {execFile} from 'node:child_process'
import {readFile, stat, statfs} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'

import {failedUnits} from './posture.mjs'

export const DISK_FLOOR = 2 * 1024 ** 3
export const BOOT_FLOOR = 100 * 1024 ** 2
export const CHECKUPDATES_MS = 60_000

/** A database only this check uses, so it does not lock the one the operating-system reading uses. */
export function checkupdatesRunEnv(base = process.env) {
	return {...base, CHECKUPDATES_DB: `${join(os.tmpdir(), 'modc-update-ready-db')}/`}
}

const WEEK = 7 * 24 * 60 * 60 * 1000
const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'

function space(bytes) {
	if (bytes < 1024 ** 2) return `${Math.floor(bytes / 1024)} KB`
	if (bytes < 1024 ** 3) return `${Math.floor(bytes / 1024 ** 2)} MB`
	const gb = Math.floor((bytes / 1024 ** 3) * 10) / 10
	return `${gb} GB`
}

export function judgeUpdateReady(input) {
	const blocking = []
	const waiting = []
	const missing = []
	const fail = (text) => blocking.push(text)
	const look = (text) => waiting.push(text)

	if (input.diskFree == null) missing.push('main disk space')
	else if (input.diskFree < DISK_FLOOR) fail(`The main disk has ${space(input.diskFree)} free. An update needs 2 GB.`)

	if (input.bootSeparate) {
		if (input.bootFree == null) missing.push('boot disk space')
		else if (input.bootFree < BOOT_FLOOR) fail('The boot disk is too full for a kernel update.')
	}

	if (input.failedUnits == null) missing.push('failed system services')
	else if (input.failedUnits > 0) fail(`${input.failedUnits} failed system service${input.failedUnits === 1 ? '' : 's'}.`)

	if (input.kernelUpdate == null) missing.push('waiting kernel and boot loader updates')
	else if (input.kernelUpdate) look('The waiting updates include the kernel or the boot loader.')

	if (input.mirrors == null) missing.push('package mirrors')
	else if (input.mirrors === 'down') fail('The package mirrors did not answer.')

	if (input.snapshot == null) missing.push('a recent snapshot')
	else if (input.snapshot === 'none') look('There is no snapshot to go back to.')
	else if (input.snapshot === 'old') look('The newest snapshot is more than a week old.')

	if (input.smart == null) missing.push('disk health')
	else if (input.smart === 'bad') fail('A disk reports failing health.')

	const answer = blocking.length ? 'not-ready' : waiting.length || missing.length ? 'check' : 'ready'
	return {answer, reasons: [...blocking, ...waiting], missing}
}

const KERNEL = new Set(['linux', 'linux-lts', 'linux-zen', 'linux-hardened', 'linux-rt', 'grub', 'limine', 'systemd-boot'])

export function kernelWaiting(text) {
	return text.split('\n').some((line) => KERNEL.has(line.trim().split(/\s+/)[0] ?? ''))
}

const PACMAN_ARCH = {x64: 'x86_64', arm64: 'aarch64', arm: 'armv7h'}

function mirrorUrls(text, arch) {
	const urls = []
	for (const line of text.split('\n')) {
		const match = line.match(/^\s*Server\s*=\s*(\S+)/)
		if (!match) continue
		urls.push(`${match[1].replace(/\$repo/g, 'core').replace(/\$arch/g, arch).replace(/\/$/, '')}/core.db`)
		if (urls.length === 3) break
	}
	return urls
}

async function readMirrors(readFile, probe, arch) {
	let urls = []
	try {
		urls = mirrorUrls(await readFile('/etc/pacman.d/mirrorlist', 'utf8'), arch)
	} catch {
		return null
	}
	if (urls.length === 0) return null
	let failures = 0
	for (const url of urls) {
		try {
			if (await probe(url)) return 'ok'
			failures += 1
		} catch {
			/* this mirror could not be asked; try the next one */
		}
	}
	return failures > 0 ? 'down' : null
}

// The disk that holds `/`, from `lsblk -J` output. A partition's health is the disk's health.
export function diskHoldingRoot(devices) {
	function walk(node, disk) {
		const mounts = node.mountpoints ?? node.mountpoint ?? []
		const list = Array.isArray(mounts) ? mounts : [mounts]
		if (list.includes('/')) return disk ?? node.path ?? null
		for (const child of node.children ?? []) {
			const found = walk(child, disk)
			if (found) return found
		}
		return null
	}
	for (const device of devices ?? []) {
		const found = walk(device, device.type === 'disk' ? device.path : null)
		if (found) return found
	}
	return null
}

// smartctl's passed flag. Standby, a missing flag, or no reading stays unchecked.
export function smartAnswer(raw) {
	const passed = raw?.smart_status?.passed
	if (passed === true) return 'ok'
	if (passed === false) return 'bad'
	return null
}

const BOOT_PATHS = ['/boot', '/boot/efi', '/efi']

async function readBoot(stat, statfs) {
	let root
	try {
		root = await stat('/')
	} catch {
		return {bootSeparate: true, bootFree: null}
	}
	let unreadable = false
	for (const path of BOOT_PATHS) {
		try {
			const info = await stat(path)
			if (info.dev === root.dev) continue
			const free = await statfs(path).then(
				(s) => Number(s.bavail) * Number(s.bsize),
				() => null,
			)
			return {bootSeparate: true, bootFree: free}
		} catch (error) {
			if (error?.code !== 'ENOENT') unreadable = true
		}
	}
	return unreadable ? {bootSeparate: true, bootFree: null} : {bootSeparate: false, bootFree: null}
}

export function createUpdateReady({statfs, stat, run, readFile, probe, snapshots = async () => null, smart, arch = 'x86_64', now = () => Date.now()}) {
	let cache = {at: 0, value: null}
	let pending = null
	async function collect() {
		const [disk, boot, services, updates, mirrors, snapshot, health] = await Promise.all([
			statfs('/').then(
				(s) => Number(s.bavail) * Number(s.bsize),
				() => null,
			),
			readBoot(stat, statfs),
			run('systemctl', ['--system', 'list-units', '--type=service', '--state=failed', '--no-pager', '--no-legend', '--plain']),
			run('checkupdates', []),
			readMirrors(readFile, probe, arch),
			Promise.resolve()
				.then(() => snapshots())
				.catch(() => null),
			Promise.resolve()
				.then(() => smart())
				.catch(() => null),
		])
		const failed = services && services.code === 0 ? failedUnits(services.stdout) : null
		// checkupdates exits 2 when nothing is waiting. Any other failure was not a reading.
		const kernel = !updates || (updates.code !== 0 && updates.code !== 2) ? null : kernelWaiting(updates.stdout)

		const value = judgeUpdateReady({
			diskFree: disk,
			bootSeparate: boot.bootSeparate,
			bootFree: boot.bootFree,
			failedUnits: failed,
			kernelUpdate: kernel,
			mirrors,
			snapshot,
			smart: health === 'ok' || health === 'bad' ? health : null,
		})
		cache = {at: now(), value}
		return value
	}
	return async function updateReady() {
		if (cache.value && now() - cache.at < 5 * 60 * 1000) return cache.value
		if (pending) return pending
		pending = collect().finally(() => {
			pending = null
		})
		return pending
	}
}

const execResult = (cmd, args, timeout = 4_000, env) =>
	new Promise((resolve) => {
		execFile(cmd, args, {timeout, maxBuffer: 1024 * 1024, ...(env ? {env} : {})}, (error, stdout) => {
			if (error?.code === 'ENOENT') return resolve(null)
			const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
			resolve({code, stdout: String(stdout ?? '')})
		})
	})

export async function probeMirror(url) {
	try {
		const res = await fetch(url, {signal: AbortSignal.timeout(4_000), redirect: 'follow'})
		const ok = res.ok
		try {
			await res.body?.cancel()
		} catch {
			// The mirror already answered. Closing the unread body is optional.
		}
		return ok
	} catch {
		return false
	}
}

async function snapshotReading(now) {
	const raw = await execResult('sudo', ['-n', HELPER, 'snapshot-age'], 4_000)
	if (!raw || raw.code !== 0) return null
	const text = raw.stdout.trim()
	if (text === 'none') return 'none'
	const ms = Number(text)
	if (!Number.isFinite(ms) || ms <= 0) return null
	return now() - ms > WEEK ? 'old' : 'recent'
}

async function rootSmart() {
	const listed = await execResult('lsblk', ['-J', '-o', 'NAME,PATH,TYPE,MOUNTPOINTS'])
	if (!listed || listed.code !== 0) return null
	let path
	try {
		path = diskHoldingRoot(JSON.parse(listed.stdout).blockdevices)
	} catch {
		return null
	}
	if (!path || !path.startsWith('/dev/')) return null
	const raw = await execResult('sudo', ['-n', HELPER, 'smart', path], 15_000)
	if (!raw || raw.code !== 0) return null
	try {
		return smartAnswer(JSON.parse(raw.stdout))
	} catch {
		return null
	}
}

// The reading this server shows. The same result is reused for five minutes.
export function liveUpdateReady() {
	return createUpdateReady({
		statfs,
		stat,
		readFile: (path) => readFile(path, 'utf8'),
		run: (cmd, args) => execResult(cmd, args, cmd === 'checkupdates' ? CHECKUPDATES_MS : 4_000, cmd === 'checkupdates' ? checkupdatesRunEnv() : undefined),
		probe: probeMirror,
		snapshots: () => snapshotReading(Date.now),
		smart: rootSmart,
		arch: PACMAN_ARCH[os.arch()] ?? os.arch(),
	})
}
