import {movedGithubUrl} from './moved.mjs'
import {removeAtomic, writeAtomic} from './atomic.mjs'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readdir, readFile, stat} from 'node:fs/promises'
import {dirname, join} from 'node:path'

import {RpcError} from './rpc.mjs'
import {stoppedMessage} from './exec-error.mjs'

export const REPO_RAW = 'https://raw.githubusercontent.com/MyOwnDataCenter/server'
export const PRERELEASE_BRANCH = 'prerelease'
export const INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/MyOwnDataCenter/server/main/install.sh | bash'
const shQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`
export function installerPromptCommand({sourceDir, appStoreDir, port, curl}) {
	if (!sourceDir) return curl
	const env = [`OMARCHY_SERVER_SOURCE=${shQuote(sourceDir)}`]
	if (appStoreDir) env.push(`OMARCHY_SERVER_APP_STORE=${shQuote(appStoreDir)}`)
	env.push(`OMARCHY_SERVER_REPO=${shQuote(sourceDir)}`, 'OMARCHY_SERVER_FROM_APP=1', `OMARCHY_SERVER_PORT=${port}`)
	return `${env.join(' ')} bash ${shQuote(join(sourceDir, 'install.sh'))}`
}
export function rawFromOrigin(url) {
	const text = String(url ?? '').trim()
	if (!text) return null
	let host = ''
	let path = ''
	const proto = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/]+)(\/.*)?$/.exec(text)
	if (proto) {
		let authority = proto[1]
		const at = authority.lastIndexOf('@')
		if (at !== -1) authority = authority.slice(at + 1)
		host = authority.replace(/:\d+$/, '')
		path = proto[2] ?? ''
	} else {
		const scp = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(text)
		if (!scp) return null
		host = scp[1]
		path = scp[2]
	}
	if (!/^(?:www\.)?github\.com$/i.test(host)) return null
	path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
	const parts = path.split('/')
	if (parts.length !== 2) return null
	const [owner, repo] = parts
	if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null
	return `https://raw.githubusercontent.com/${owner}/${repo}`
}
const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const helperHash = (text) => createHash('sha256').update(text).digest('hex')
const helperImports = (text) => [...String(text ?? '').matchAll(/from ['"]\.\/([A-Za-z0-9._-]+\.mjs)['"]/g)].map((match) => match[1])

function execP(cmd, args, {cwd, env, timeout = 15 * 60_000} = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, {cwd, env, timeout, maxBuffer: 32 * 1024 * 1024}, (error, stdout, stderr) => {
			if (error) {
				error.message = stoppedMessage(`${cmd} ${args[0] ?? ''}`.trim(), error, timeout) ?? `${cmd} ${args[0] ?? ''}: ${(stderr || error.message).toString().trim().split('\n').slice(-3).join(' ')}`
				return reject(error)
			}
			resolve(stdout.toString())
		})
	})
}

// A version is its numbers, then, after a "-", an optional pre-release:
// - A letter right after a number is a hotfix that comes after it: 0.9.93 < 0.9.93A < 0.9.93B < 0.9.94.
// - A pre-release comes before the release it leads to: 1.0.0-RC1 < 1.0.0-RC2 < 1.0.0 (and any 0.9.x
//   is before both). Its parts compare as numbers where they are numbers, so RC10 is after RC9.
const versionParts = (core) =>
	String(core)
		.split('.')
		.map((x) => {
			const m = /^(\d*)([A-Za-z]*)/.exec(x) ?? []
			return [Number.parseInt(m[1], 10) || 0, (m[2] ?? '').toUpperCase()]
		})
const preParts = (pre) => (String(pre).toUpperCase().match(/[A-Z]+|\d+/g) ?? []).map((t) => (/^\d/.test(t) ? Number(t) : t))
function splitVersion(v) {
	const text = String(v ?? '').trim()
	const dash = text.indexOf('-')
	return dash < 0 ? [text, ''] : [text.slice(0, dash), text.slice(dash + 1)]
}
export function compareVersions(a, b) {
	const [ca, ra] = splitVersion(a)
	const [cb, rb] = splitVersion(b)
	const pa = versionParts(ca)
	const pb = versionParts(cb)
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const [na, la] = pa[i] ?? [0, '']
		const [nb, lb] = pb[i] ?? [0, '']
		if (na !== nb) return na > nb ? 1 : -1
		if (la !== lb) return la.length !== lb.length ? (la.length > lb.length ? 1 : -1) : la > lb ? 1 : -1
	}
	// Same numbers: the release itself is after any of its pre-releases.
	if (!ra || !rb) return ra === rb ? 0 : ra ? -1 : 1
	const xa = preParts(ra)
	const xb = preParts(rb)
	for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
		if (i >= xa.length) return -1
		if (i >= xb.length) return 1
		const x = xa[i]
		const y = xb[i]
		if (x === y) continue
		// A number sorts before letters (RC1 < RCA), as in semver.
		if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1
		return x > y ? 1 : -1
	}
	return 0
}

export function releaseNotes(changelogSource, since) {
	const strings = (block) => [...block.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"))
	const out = []
	for (const part of String(changelogSource).split(/\bversion:\s*'/).slice(1)) {
		const version = part.slice(0, part.indexOf("'"))
		if (compareVersions(version, since) <= 0) continue
		const title = /\btitle:\s*'((?:[^'\\]|\\.)*)'/.exec(part)?.[1]
		const added = /\badded:\s*\[([\s\S]*?)\]/.exec(part)?.[1]
		const fixed = /\bfixed:\s*\[([\s\S]*?)\]/.exec(part)?.[1]
		out.push(
			[`**${version}${title ? ` · ${title}` : ''}**`, ...(added ? strings(added).map((s) => `- ${s}`) : []), ...(fixed ? strings(fixed).map((s) => `- Fixed: ${s}`) : [])].join('\n'),
		)
	}
	return out.join('\n\n')
}

export const BETA_INSTALLER_PROMPT = true

export function installerRevision(script) {
	const m = /^INSTALLER_REVISION=(\d+)\s*$/m.exec(String(script ?? ''))
	return m ? Number(m[1]) : 0
}
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+._-]*$/
export const installerPackages = (script) => (/for pkg in ([^;]+);/.exec(String(script ?? ''))?.[1] ?? '').trim().split(/\s+/).filter((p) => PACKAGE_NAME.test(p))

export function createUpdater({
	autoCheck = true,
	appDir,
	dataDir,
	currentVersion,
	run = execP,
	fetchImpl = fetch,
	raw = null,
	branch = 'main',
	helperPath = HELPER,
	restartDelay = '2s',
	webPort = 7780,
	sourceDir,
	appStoreDir,
	installerCheck = BETA_INSTALLER_PROMPT && !!process.env.INVOCATION_ID,
}) {
	let resolved = null
	async function resolveSource() {
		if (resolved) return resolved
		if (raw) return (resolved = {raw, origin: null})
		let origin = ''
		try {
			origin = String(await run('git', ['-C', appDir, 'remote', 'get-url', 'origin'], {timeout: 10_000})).trim()
		} catch {
			origin = ''
		}
		if (!origin) return (resolved = {raw: REPO_RAW, origin: null})
		const moved = movedGithubUrl(origin)
		if (moved) {
			await run('git', ['-C', appDir, 'remote', 'set-url', 'origin', moved], {timeout: 10_000}).catch(() => {})
			origin = moved
		}
		const parsed = rawFromOrigin(origin)
		return (resolved = parsed ? {raw: parsed, origin} : {raw: null, origin})
	}
	const source = async () => {
		const where = await resolveSource()
		return where.raw ?? where.origin ?? REPO_RAW
	}
	const branchEnv = (name) => (name === 'main' ? '' : `OMARCHY_SERVER_BRANCH=${/^[A-Za-z0-9._/-]+$/.test(name) ? name : shQuote(name)} `)
	const installerHint = async () => {
		const port = Number(webPort) || 7780
		await useChannel()
		const where = await resolveSource()
		const curl = where.raw
			? `curl -fsSL ${where.raw}/${branch}/install.sh | ${branchEnv(branch)}bash`
			: `OMARCHY_SERVER_REPO=${shQuote(where.origin)} ${branchEnv(branch)}bash ${shQuote(join(appDir, 'install.sh'))}`
		return installerPromptCommand({sourceDir, appStoreDir, port, curl})
	}
	let originTree = null
	let originFetch = null
	const forgetOrigin = () => {
		originTree = null
		originFetch = null
	}
	async function readGitFile(origin, path, from) {
		if (!origin) throw new Error("this install's source cannot be checked")
		if (from !== branch) throw new Error('the update channel changed')
		if (!originTree) {
			originFetch ??= (async () => {
				const listed = await run('git', ['-C', appDir, 'ls-remote', origin, `refs/heads/${from}`], {timeout: 20_000})
				if (!String(listed).trim()) throw new Error("this install's source cannot be checked")
				await run('git', ['-C', appDir, 'fetch', '--depth', '1', origin, `+refs/heads/${from}:refs/remotes/origin/${from}`], {timeout: 15 * 60_000})
				return `origin/${from}`
			})()
			const job = originFetch
			try {
				const tree = await job
				if (originFetch === job) originTree = tree
			} catch (error) {
				if (originFetch === job) originFetch = null
				throw error
			}
		}
		return await run('git', ['-C', appDir, 'show', `origin/${from}:${path}`], {timeout: 10_000})
	}
	const statusFile = join(dataDir, 'update.json')
	let status = {running: false, progress: 0, description: '', error: false}
	let cache = null
	let busy = false

	const save = async () => {
		await writeAtomic(statusFile, JSON.stringify(status))
	}
	const ready = (async () => {
		try {
			const saved = JSON.parse(await readFile(statusFile, 'utf8'))
			if (saved.running && saved.target) {
				status =
					compareVersions(currentVersion, saved.target) >= 0
						? {running: false, progress: 100, description: `Updated to ${saved.target}`, error: false}
						: {running: false, progress: 0, description: '', error: `The update to ${saved.target} didn’t take effect. Run the installer: ${await installerHint()}`}
				await save()
			}
		} catch {}
	})()

	const get = async (path, from) => {
		if (sourceDir) {
			try {
				return await readFile(join(sourceDir, path), 'utf8')
			} catch (error) {
				throw new Error(`${join(sourceDir, path)}: ${error.message}`)
			}
		}
		const where = await resolveSource()
		if (!where.raw) return readGitFile(where.origin, path, from)
		const res = await fetchImpl(`${where.raw}/${from}/${path}?t=${Date.now()}`, {signal: AbortSignal.timeout(15_000), headers: {'cache-control': 'no-cache'}})
		if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
		return res.text()
	}
	const head = async (dir) => (await run('git', ['-C', dir, 'rev-parse', 'HEAD'], {timeout: 10_000})).trim()

	async function needsInstaller(read) {
		const reasons = []
		try {
			const remoteHelper = await read('helper/helper.mjs')
			const local = await readFile(helperPath, 'utf8').catch(() => null)
			let changed = local !== null && helperHash(local) !== helperHash(remoteHelper)
			if (local !== null && !changed) {
				const installedDir = dirname(helperPath)
				for (const name of helperImports(remoteHelper)) {
					const remoteMod = await read(`helper/${name}`).catch(() => null)
					const localMod = await readFile(join(installedDir, name), 'utf8').catch(() => null)
					if (remoteMod !== null && (localMod === null || helperHash(localMod) !== helperHash(remoteMod))) changed = true
				}
			}
			if (changed) reasons.push('the storage helper changed')
		} catch {}
		try {
			const install = await read('install.sh')
			const pkgs = installerPackages(install)
			const missing = []
			for (const p of pkgs) if (!(await run('pacman', ['-Q', p], {timeout: 10_000}).then(() => true, () => false))) missing.push(p)
			if (missing.length) reasons.push(`it needs new packages (${missing.join(', ')})`)
		} catch {}
		return reasons
	}

	const holdFile = dataDir ? join(dataDir, 'update-hold') : null
	const held = async () => !!holdFile && !!(await stat(holdFile).catch(() => null))
	const HELD = 'Updates are paused on this server while a development build is tested. To update again, remove ~/.local/share/omarchy-server/omarchyd/update-hold.'

	const channelFile = dataDir && !sourceDir ? join(dataDir, 'update-channel') : null
	const defaultBranch = branch
	let channel = 'stable'
	let switches = 0
	let reading = Promise.resolve()
	async function readChannel() {
		const text = channelFile ? await readFile(channelFile, 'utf8').catch(() => '') : ''
		const pre = text.trim().toLowerCase() === PRERELEASE_BRANCH
		channel = pre ? 'prerelease' : 'stable'
		const next = pre ? PRERELEASE_BRANCH : defaultBranch
		if (next !== branch) {
			branch = next
			switches++
			cache = null
			known = null
			installerCache = null
			forgetOrigin()
		}
	}
	const useChannel = () => (reading = reading.then(readChannel))
	async function prereleaseExists() {
		const where = await resolveSource()
		try {
			if (where.raw) {
				const res = await fetchImpl(`${where.raw}/${PRERELEASE_BRANCH}/package.json?t=${Date.now()}`, {signal: AbortSignal.timeout(15_000), headers: {'cache-control': 'no-cache'}})
				if (res.status === 404) return false
				if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
				return true
			}
			return !!String(await run('git', ['-C', appDir, 'ls-remote', where.origin, `refs/heads/${PRERELEASE_BRANCH}`], {timeout: 15_000})).trim()
		} catch (error) {
			throw new RpcError('BAD_GATEWAY', `Couldn’t reach the pre-release channel: ${error.message}`)
		}
	}
	let switching = null
	const refuseWhileUpdating = () => {
		if (busy) throw new RpcError('CONFLICT', 'An update is running. Change the channel after it finishes.')
	}
	async function setChannel(input) {
		const next = input?.channel
		if (next !== 'stable' && next !== 'prerelease') throw new RpcError('BAD_REQUEST', 'Choose the stable or the pre-release channel')
		if (!channelFile) throw new RpcError('PRECONDITION_FAILED', 'This server updates from a local copy, so it has no update channel')
		refuseWhileUpdating()
		while (switching) await switching.catch(() => {})
		await useChannel()
		refuseWhileUpdating()
		if (next === channel) return true
		if (next === 'prerelease' && !(await prereleaseExists())) throw new RpcError('PRECONDITION_FAILED', 'The place this server updates from has no pre-release channel')
		while (switching) await switching.catch(() => {})
		refuseWhileUpdating()
		const job = (async () => {
			if (next === 'prerelease') await writeAtomic(channelFile, `${PRERELEASE_BRANCH}\n`)
			else await removeAtomic(channelFile)
			await useChannel()
		})().finally(() => (switching = null))
		switching = job
		await job
		return true
	}
	const label = (v) => `MODC ${v}${channel === 'prerelease' ? ' (pre-release)' : ''}`

	const checkedOn = new WeakMap()
	async function check({force = false, remember = false} = {}) {
		await ready
		if (await held()) {
			if (remember) known = null
			return {available: false, held: true, version: currentVersion, name: `MODC ${currentVersion}`, releaseNotes: HELD}
		}
		await useChannel()
		if (!force && cache && Date.now() - cache.at < 10_000) return cache.value
		const asked = branch
		const turn = switches
		const read = (path) => get(path, asked)
		forgetOrigin()
		let pkg
		try {
			pkg = JSON.parse(await read('package.json'))
		} catch (error) {
			if (turn !== switches) return check({force, remember})
			throw new RpcError('BAD_GATEWAY', `Couldn’t check for updates: ${error.message}`)
		}
		const latest = String(pkg.version ?? '')
		let available = compareVersions(latest, currentVersion) > 0
		if (!available && sourceDir && compareVersions(latest, currentVersion) === 0) {
			const [src, app] = await Promise.all([head(sourceDir).catch(() => ''), head(appDir).catch(() => '')])
			if (src && app && src !== app) available = true
		}
		let notes = ''
		if (available) {
			notes = await read('web/src/changelog.ts').then((t) => releaseNotes(t, currentVersion), () => '')
			const reasons = await needsInstaller(read)
			if (reasons.length) notes = `**After updating, run the installer on the server** (${reasons.join('; ')}):\n\n    ${await installerHint()}\n\n${notes}`
		}
		if (turn !== switches) return check({force, remember})
		const value = {available, version: available ? latest : currentVersion, name: label(available ? latest : currentVersion), channel, ...(notes ? {releaseNotes: notes} : {})}
		checkedOn.set(value, asked)
		cache = {at: Date.now(), value}
		if (remember) known = available ? latest : null
		return value
	}

	const step = async (progress, description) => {
		status = {...status, running: true, progress, description, error: false}
		await save()
	}

	async function update() {
		if (await held()) throw new RpcError('PRECONDITION_FAILED', HELD)
		await ready
		while (switching) await switching.catch(() => {})
		if (busy) throw new RpcError('CONFLICT', 'An update is already running')
		busy = true
		let version
		let from
		try {
			const checked = await check({force: true})
			version = checked.version
			from = checkedOn.get(checked)
			if (!checked.available) throw new RpcError('BAD_REQUEST', 'My Own Data Center is already up to date')
			if (!(await run('git', ['-C', appDir, 'rev-parse', 'HEAD']).then(() => true, () => false))) throw new RpcError('PRECONDITION_FAILED', `This copy can’t update itself. Run the installer: ${await installerHint()}`)
		} catch (error) {
			busy = false
			throw error
		}
		const previousStatus = status
		status = {running: true, progress: 2, description: 'Starting', error: false, target: version}
		try {
			await save()
		} catch (error) {
			busy = false
			status = previousStatus
			throw error
		}
		;(async () => {
			let previous = ''
			let treeChanged = false
			try {
				previous = (await run('git', ['-C', appDir, 'rev-parse', 'HEAD'])).trim()
				await step(10, 'Downloading')
				if (sourceDir) {
					await run('git', ['-C', appDir, 'fetch', '--depth', '1', sourceDir, 'HEAD'])
					treeChanged = true
					await run('git', ['-C', appDir, 'reset', '--hard', 'FETCH_HEAD'])
				} else {
					await run('git', ['-C', appDir, 'fetch', '--depth', '1', 'origin', `+refs/heads/${from}:refs/remotes/origin/${from}`])
					treeChanged = true
					await run('git', ['-C', appDir, 'reset', '--hard', `origin/${from}`])
				}
				await step(35, 'Installing parts')
				await run(process.execPath, ['scripts/deps.mjs'], {cwd: appDir})
				await step(70, 'Building')
				await run('npm', ['run', 'build'], {cwd: appDir, env: {...process.env, NODE_OPTIONS: '--max-old-space-size=1024'}})
				await step(95, 'Restarting')
				await run('systemd-run', ['--user', '--collect', `--on-active=${restartDelay}`, `--unit=omarchy-server-update-${Date.now()}`, 'systemctl', '--user', 'restart', 'omarchyd.service', 'omarchy-server-web.service'])
			} catch (error) {
				let restored = true
				if (previous && treeChanged) {
					await step(10, 'Restoring').catch(() => {})
					const back = (p) => p.then(() => true, () => false)
					restored = (await back(run('git', ['-C', appDir, 'reset', '--hard', previous]))) && (await back(run(process.execPath, ['scripts/deps.mjs'], {cwd: appDir}))) && (await back(run('npm', ['run', 'build'], {cwd: appDir, env: {...process.env, NODE_OPTIONS: '--max-old-space-size=1024'}})))
				}
				status = {running: false, progress: 0, description: '', error: restored ? `The update failed and nothing changed: ${error.message}` : `The update failed, and putting the previous version back failed too. Run the installer: ${await installerHint().catch(() => 'see the README')}. (${error.message})`}
				await save().catch(() => {})
			} finally {
				busy = false
			}
		})()
		return true
	}

	const installerCommand = async () => {
		const port = Number(webPort) || 7780
		await useChannel()
		const where = await resolveSource()
		const curl = where.raw
			? `curl -fsSL ${where.raw}/${branch}/install.sh | ${branchEnv(branch)}OMARCHY_SERVER_FROM_APP=1 OMARCHY_SERVER_PORT=${port} bash`
			: `OMARCHY_SERVER_REPO=${shQuote(where.origin)} ${branchEnv(branch)}OMARCHY_SERVER_FROM_APP=1 OMARCHY_SERVER_PORT=${port} bash ${shQuote(join(appDir, 'install.sh'))}`
		return installerPromptCommand({sourceDir, appStoreDir, port, curl})
	}
	let installerCache = null
	async function installerStatus() {
		if (!installerCheck) return {needed: false, reasons: [], command: await installerCommand()}
		await useChannel()
		if (installerCache && Date.now() - installerCache.at < 30_000) return installerCache.value
		const script = await readFile(join(appDir, 'install.sh'), 'utf8').catch(() => null)
		const reasons = []
		if (script !== null) {
			const ran = Number.parseInt(await readFile(join(dataDir, 'installer-revision'), 'utf8').catch(() => '0'), 10) || 0
			if (installerRevision(script) > ran) reasons.push('This update changed what the installer sets up.')
			const shipped = await readFile(join(appDir, 'helper', 'helper.mjs'), 'utf8').catch(() => null)
			const installed = await readFile(helperPath, 'utf8').catch(() => null)
			if (shipped !== null && installed === null) reasons.push('The storage helper isn’t installed.')
			else if (shipped !== null && helperHash(shipped) !== helperHash(installed)) reasons.push('The storage helper changed.')
			else if (shipped !== null && installed !== null) {
				const shippedDir = join(appDir, 'helper')
				const installedDir = dirname(helperPath)
				const names = (await readdir(shippedDir).catch(() => [])).filter((name) => name.endsWith('.mjs') && name !== 'helper.mjs')
				let moduleChanged = false
				for (const name of names) {
					const shippedMod = await readFile(join(shippedDir, name), 'utf8').catch(() => null)
					const installedMod = await readFile(join(installedDir, name), 'utf8').catch(() => null)
					if (shippedMod !== null && (installedMod === null || helperHash(shippedMod) !== helperHash(installedMod))) moduleChanged = true
				}
				if (moduleChanged) reasons.push('The storage helper changed.')
			}
			const missing = []
			for (const p of installerPackages(script)) if (!(await run('pacman', ['-Q', p], {timeout: 10_000}).then(() => true, () => false))) missing.push(p)
			if (missing.length) reasons.push(`New system packages are needed: ${missing.join(', ')}.`)
		}
		const value = {needed: reasons.length > 0, reasons, command: await installerCommand()}
		installerCache = {at: Date.now(), value}
		return value
	}

	let known = null
	const background = async () => {
		await check({force: true, remember: true}).catch(() => {})
	}
	const timers = autoCheck ? [setTimeout(background, 60_000), setInterval(background, 30 * 60_000)] : []
	for (const t of timers) t.unref?.()

	return {
		ready,
		updateWaiting: () => (cache?.value?.available ? cache.value.version : known),
		source,
		stop: () => timers.forEach((t) => (clearTimeout(t), clearInterval(t))),
		procedures: {
			'system.checkUpdate': {kind: 'query', run: () => check()},
			'system.update': {kind: 'mutation', run: update},
			'system.updateStatus': {kind: 'query', run: async () => (await ready, {running: status.running, progress: status.progress, description: status.description, error: status.error})},
			'system.installerStatus': {kind: 'query', run: () => installerStatus()},
			'system.getReleaseChannel': {kind: 'query', run: async () => (sourceDir ? null : (await useChannel(), channel))},
			'system.setReleaseChannel': {kind: 'mutation', run: setChannel},
		},
	}
}
