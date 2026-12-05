// This server's own posture: whether it needs a restart, how many system services have failed,
// and which ports it listens on beyond itself. A joined computer's connector reports the same
// readings (connector/agent.py host_posture), so this server's machine page can show what theirs do.
// Reads only: two /proc files, two paths and one `systemctl list-units`. Nothing here needs root.
import {execFile} from 'node:child_process'
import {access, readdir, readFile} from 'node:fs/promises'
import os from 'node:os'

const FAILED_TTL_MS = 60_000
const SERVICE_NAME = /^[A-Za-z0-9@._:-]{1,120}\.service$/
const MAX_PORTS = 50

const execRun = (cmd, args, {timeout = 2000} = {}) =>
	new Promise((resolve) => execFile(cmd, args, {timeout, maxBuffer: 1024 * 1024}, (error, stdout) => resolve({code: error ? 1 : 0, stdout: String(stdout ?? '')})))

/**
 * TCP ports listening on something other than this machine alone, from /proc/net/tcp and tcp6.
 * `addr` is '0.0.0.0' or '::' for every address, and 'lan' for one address of this machine.
 */
export function listeningPorts(tcp = '', tcp6 = '') {
	const seen = new Set()
	const out = []
	for (const [raw, proto] of [[tcp, 'tcp'], [tcp6, 'tcp6']]) {
		for (const line of String(raw ?? '').split('\n').slice(1)) {
			const parts = line.trim().split(/\s+/)
			// 0A is TCP_LISTEN.
			if (parts.length < 4 || parts[3] !== '0A') continue
			const at = parts[1].lastIndexOf(':')
			if (at < 0) continue
			const ip = parts[1].slice(0, at).toUpperCase()
			const port = parseInt(parts[1].slice(at + 1), 16)
			if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
			let addr
			if (proto === 'tcp') {
				// The address is little-endian hex, so 127.x.x.x ends in 7F.
				if (ip.endsWith('7F')) continue
				addr = ip === '00000000' ? '0.0.0.0' : 'lan'
			} else {
				// ::1, and 127.0.0.1 written as an IPv6 address.
				if (ip === '00000000000000000000000001000000' || ip === '0000000000000000FFFF00000100007F') continue
				addr = ip === '0'.repeat(32) ? '::' : 'lan'
			}
			const key = `${port}/${proto}/${addr}`
			if (seen.has(key)) continue
			seen.add(key)
			out.push({port, proto, addr})
		}
	}
	return out.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto)).slice(0, MAX_PORTS)
}

/** Failed system services in `systemctl list-units --plain --no-legend` output. */
export function failedUnits(stdout = '') {
	return String(stdout)
		.split('\n')
		.map((line) => line.trim().split(/\s+/))
		.filter((parts) => parts.length >= 4 && SERVICE_NAME.test(parts[0])).length
}

const fileExists = (path) => access(path).then(() => true, () => false)
const fileText = (path) => readFile(path, 'utf8').catch(() => '')

export function createPosture({read = fileText, exists = fileExists, listDir = readdir, kernel = os.release(), run = execRun, now = Date.now} = {}) {
	let failed = {at: -Infinity, count: 0}

	// A restart is needed when the system says so (Debian, Ubuntu), or when the running kernel's
	// modules are gone because a newer kernel replaced them (Arch, Omarchy).
	async function restart() {
		if (await exists('/var/run/reboot-required')) return {rebootRequired: true, rebootReason: 'System updates require a restart'}
		if (kernel && (await exists('/usr/lib/modules'))) {
			const mods = await Promise.resolve(listDir('/usr/lib/modules')).catch(() => [])
			if (mods.length && !mods.includes(kernel)) return {rebootRequired: true, rebootReason: `Kernel updated (running ${kernel})`}
		}
		return {rebootRequired: false, rebootReason: ''}
	}
	async function failedCount() {
		if (now() - failed.at < FAILED_TTL_MS) return failed.count
		const r = await run('systemctl', ['--system', 'list-units', '--type=service', '--state=failed', '--no-pager', '--no-legend', '--plain'])
		// A machine without systemd, or a systemctl that didn't answer, keeps the last count.
		failed = {at: now(), count: r.code === 0 ? failedUnits(r.stdout) : failed.count}
		return failed.count
	}
	return {
		async get() {
			const [state, count, tcp, tcp6] = await Promise.all([restart(), failedCount(), read('/proc/net/tcp'), read('/proc/net/tcp6')])
			// This server's waiting updates are not split into security and other, so that reading is absent.
			return {...state, securityUpdates: null, listeningPorts: listeningPorts(tcp, tcp6), failedUnits: count}
		},
	}
}
