import {execFile} from 'node:child_process'
import {access} from 'node:fs/promises'
import os from 'node:os'
import {delimiter, join} from 'node:path'

const CHECK_TTL_MS = 30 * 60 * 1000
const CHECK_TIMEOUT_MS = 60_000
const MAX_LISTED = 20

const execRun = (cmd, args, {env, timeout = CHECK_TIMEOUT_MS} = {}) =>
	new Promise((resolve) =>
		execFile(cmd, args, {env, timeout, maxBuffer: 4 * 1024 * 1024}, (error, stdout) =>
			resolve({code: error ? (error.code === 'ENOENT' ? 127 : typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? '')}),
		),
	)
const exists = (p) => access(p).then(() => true, () => false)
const lines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean)

export function createOsInfo({release, home = os.homedir(), env = process.env, run = execRun, now = Date.now, kernel = os.release(), dirs} = {}) {
	const omarchyPath = env.OMARCHY_PATH || '/usr/share/omarchy'
	const bins = dirs ?? [...new Set([join(omarchyPath, 'bin'), '/usr/share/omarchy/bin', join(home, '.local', 'share', 'omarchy', 'bin')])]
	let cache = null
	let pending = null

	async function omarchyBin() {
		for (const dir of bins) if (await exists(join(dir, 'omarchy-version'))) return dir
		return null
	}
	async function check() {
		const dir = await omarchyBin()
		const childEnv = {...env, OMARCHY_PATH: env.OMARCHY_PATH || omarchyPath, PATH: [dir, env.PATH].filter(Boolean).join(delimiter)}
		const out = {os: release?.pretty ?? 'Linux', kernel, omarchy: null, packages: null, checkedAt: now()}
		if (dir) {
			const version = await run(join(dir, 'omarchy-version'), [], {env: childEnv})
			const update = await run(join(dir, 'omarchy-update-available'), [], {env: childEnv})
			out.omarchy = {
				version: version.code === 0 ? lines(version.stdout)[0] ?? null : null,
				updateAvailable: update.code === 0 ? true : update.code === 1 ? false : null,
				...(update.code === 0 ? {waiting: lines(update.stdout).slice(0, MAX_LISTED)} : {}),
			}
		}
		const pkgs = await run('checkupdates', ['--nocolor'], {env: childEnv})
		if (pkgs.code === 0 || pkgs.code === 2) {
			const list = pkgs.code === 0 ? lines(pkgs.stdout) : []
			out.packages = {waiting: list.length, sample: list.slice(0, MAX_LISTED)}
		}
		return out
	}
	async function get() {
		if (cache && now() - cache.checkedAt < CHECK_TTL_MS) return cache
		pending ??= check().then(
			(value) => ((cache = value), (pending = null), value),
			(error) => ((pending = null), Promise.reject(error)),
		)
		return pending
	}
	return {get}
}
