// Whether this server is ready for an operating-system update. A check that did not run is named,
// never filled in. Ready means every check ran and passed. Not ready means one of them failed.
// Check first means nothing failed, and something still needs a person to look.

import {execFile} from 'node:child_process'
import {readFile, readdir, stat, statfs} from 'node:fs/promises'
import os from 'node:os'

import {failedUnits} from './posture.mjs'

export const DISK_FLOOR = 2 * 1024 ** 3
export const BOOT_FLOOR = 100 * 1024 ** 2
const WEEK = 7 * 24 * 60 * 60 * 1000
const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const SNAPSHOT_DIRS = ['/timeshift/snapshots', '/run/timeshift/backup/timeshift/snapshots', '/.snapshots']

function space(bytes) {
	if (bytes < 1024 ** 3) return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
	return `${Math.round(bytes / 1024 ** 3)} GB`
}

export function judgeUpdateReady(input) {
	const reasons = []
	const missing = []
	let hard = false
	let soft = false
	const fail = (text) => {
		hard = true
		reasons.push(text)
	}
	const look = (text) => {
		soft = true
		reasons.push(text)
	}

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

	const answer = hard ? 'not-ready' : soft || missing.length ? 'check' : 'ready'
	return {answer, reasons, missing}
}

const KERNEL = /^(linux|linux-lts|linux-zen|linux-hardened|linux-rt|grub|limine|systemd-boot)([ -]|$)/

function kernelWaiting(text) {
	return text.split('\n').some((line) => KERNEL.test(line.trim().split(/\s+/)[0] ?? ''))
}

const PACMAN_ARCH = {x64: 'x86_64', arm64: 'aarch64', arm: 'armv7h'}

function firstMirror(text, arch) {
	for (const line of text.split('\n')) {
		const match = line.match(/^\s*Server\s*=\s*(\S+)/)
		if (match) return `${match[1].replace(/\$repo/g, 'core').replace(/\$arch/g, arch).replace(/\/$/, '')}/core.db`
	}
	return null
}

// newest mtime in milliseconds, or null when the directory cannot be read, or 0 when it is empty.
async function newest(readdir, stat, dir) {
	let names
	try {
		names = await readdir(dir)
	} catch {
		return null
	}
	let best = 0
	for (const name of names) {
		if (name.startsWith('.')) continue
		try {
			const info = await stat(`${dir}/${name}`)
			best = Math.max(best, info.mtimeMs)
		} catch {
			/* one unreadable entry is not the whole snapshot history */
		}
	}
	return best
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

export function createUpdateReady({statfs, stat, run, readFile, probe, readdir, smart, arch = 'x86_64', now = () => Date.now()}) {
	let cache = {at: 0, value: null}
	let pending = null
	async function collect() {
		const disk = await statfs('/').then(
			(s) => Number(s.bavail) * Number(s.bsize),
			() => null,
		)
		let bootSeparate = false
		let bootFree = null
		try {
			const root = await stat('/')
			const boot = await stat('/boot')
			bootSeparate = root.dev !== boot.dev
			if (bootSeparate) {
				bootFree = await statfs('/boot').then(
					(s) => Number(s.bavail) * Number(s.bsize),
					() => null,
				)
			}
		} catch {
			bootSeparate = false
		}

		const services = await run('systemctl', ['--system', 'list-units', '--type=service', '--state=failed', '--no-pager', '--no-legend', '--plain'])
		const failed = services && services.code === 0 ? failedUnits(services.stdout) : null

		const updates = await run('checkupdates', [])
		// checkupdates exits 2 when nothing is waiting. Any other failure was not a reading.
		const kernel = !updates || (updates.code !== 0 && updates.code !== 2) ? null : kernelWaiting(updates.stdout)

		let mirrors = null
		try {
			const url = firstMirror(await readFile('/etc/pacman.d/mirrorlist', 'utf8'), arch)
			if (url) {
				try {
					mirrors = (await probe(url)) ? 'ok' : 'down'
				} catch {
					mirrors = null
				}
			}
		} catch {
			mirrors = null
		}

		const stamps = []
		for (const dir of SNAPSHOT_DIRS) stamps.push(await newest(readdir, stat, dir))
		const found = stamps.filter((t) => t != null)
		let snapshot = null
		if (found.length === 0) snapshot = null
		else if (found.every((t) => t === 0)) snapshot = 'none'
		else snapshot = now() - Math.max(...found) > WEEK ? 'old' : 'recent'

		const health = await Promise.resolve()
			.then(() => smart())
			.catch(() => null)

		const value = judgeUpdateReady({
			diskFree: disk,
			bootSeparate,
			bootFree,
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

const execResult = (cmd, args, timeout = 4_000) =>
	new Promise((resolve) => {
		execFile(cmd, args, {timeout, maxBuffer: 1024 * 1024}, (error, stdout) => {
			if (error?.code === 'ENOENT') return resolve(null)
			const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
			resolve({code, stdout: String(stdout ?? '')})
		})
	})

async function probeMirror(url) {
	try {
		const res = await fetch(url, {signal: AbortSignal.timeout(4_000), redirect: 'follow'})
		await res.body?.cancel()
		return res.ok
	} catch {
		return false
	}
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
		readdir,
		readFile: (path) => readFile(path, 'utf8'),
		run: (cmd, args) => execResult(cmd, args, cmd === 'checkupdates' ? 20_000 : 4_000),
		probe: probeMirror,
		smart: rootSmart,
		arch: PACMAN_ARCH[os.arch()] ?? os.arch(),
	})
}
