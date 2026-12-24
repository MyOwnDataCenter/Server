import {execFile} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {readFile, readdir, rename, rm, mkdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {readJsonState, writeAtomic} from './atomic.mjs'
import {stoppedMessage} from './exec-error.mjs'

export const CATALOG_URLS = ['https://plugins.omarchy.org/catalog.json', 'https://raw.githubusercontent.com/omacom/omarchy-plugin-marketplace/main/site/catalog.json']
export const SITE = 'https://plugins.omarchy.org'
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA = /^[0-9a-f]{40}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const execRun = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) =>
		execFile(cmd, args, {timeout: 120_000, maxBuffer: 8 << 20, ...opts}, (e, out, err) => (e ? reject(new Error(stoppedMessage(cmd, e, opts.timeout ?? 120_000) ?? String(err || e.message).trim().split('\n').pop())) : resolve(String(out)))),
	)

export function pluginPage(rows, input = {}) {
	const offset = Math.max(0, Math.floor(Number(input?.offset) || 0))
	const limit = Math.min(60, Math.max(1, Math.floor(Number(input?.limit) || 30)))
	return {offset, limit, slice: rows.slice(offset, offset + limit)}
}

export function toListing(p) {
	if (!p || p.sourceType !== 'community' || !p.installAvailable) return null
	if (p.repositoryLayout !== 'root-plugin' || !REPO.test(String(p.repo)) || !ID.test(String(p.id)) || p.id.includes('..')) return null
	const img = (path) => (typeof path === 'string' && /^assets\/[A-Za-z0-9_./-]+$/.test(path) && !path.includes('..') ? `${SITE}/${path}` : null)
	return {
		id: p.id,
		name: String(p.name ?? p.id).slice(0, 80),
		description: String(p.description ?? '').slice(0, 600),
		author: String(p.author ?? '').slice(0, 80),
		category: String(p.category ?? 'Other').slice(0, 40),
		tags: Array.isArray(p.tags) ? p.tags.slice(0, 5).map((t) => String(t).slice(0, 30)) : [],
		kind: String(p.kind ?? '').slice(0, 40),
		version: String(p.version ?? '').slice(0, 30),
		stars: Number(p.stars) || 0,
		repo: p.repo,
		reviewed: p.verificationStatus === 'verified' && p.verificationCoverage === 'snapshot-verified',
		checked: p.upstreamCheckStatus === 'passed',
		image: img(p.previewThumbnail),
		page: `${SITE}/plugin.html?id=${encodeURIComponent(p.id)}`,
		addedAt: String(p.listedAt ?? p.addedAt ?? ''),
	}
}

export const launchable = (manifest) => Array.isArray(manifest?.kinds) && manifest.kinds.some((k) => k === 'panel' || k === 'overlay')

export function createOmarchyPlugins({home, theme, tiny = null, run = execRun, fetchImpl = fetch, catalogUrls = CATALOG_URLS, stateFile = null, scheduleFile = null, updateEveryMs, firstUpdateMs = 10 * 60_000, now = () => Date.now()}) {
	const DIR = join(home, '.config', 'omarchy', 'plugins')
	let updates = {}
	const updatesReady = stateFile ? readFile(stateFile, 'utf8').then((t) => (updates = JSON.parse(t) ?? {}), () => {}) : Promise.resolve()
	const saveUpdates = () => (stateFile ? writeFile(stateFile, JSON.stringify(updates, null, 1), {mode: 0o600}).catch(() => {}) : Promise.resolve())
	let cache = null
	let loading = null
	const jobs = new Map()

	async function load({refresh = false} = {}) {
		if (cache && !refresh && Date.now() - cache.at < 60 * 60_000) return cache.list
		loading ??= (async () => {
			let lastError = null
			for (const url of catalogUrls) {
				try {
					const r = await fetchImpl(url, {signal: AbortSignal.timeout(60_000), headers: {accept: 'application/json'}})
					if (!r.ok) throw new Error(`${r.status}`)
					const body = await r.json()
					const list = (Array.isArray(body?.plugins) ? body.plugins : []).map(toListing).filter(Boolean)
					if (!list.length) throw new Error('empty')
					cache = {at: Date.now(), list}
					return list
				} catch (e) {
					lastError = e
				}
			}
			if (cache) return cache.list
			throw Object.assign(new Error(`Couldn’t reach the Omarchy plugin registry (${lastError?.message ?? 'no answer'}). Try again in a moment.`), {code: 'BAD_GATEWAY'})
		})().finally(() => (loading = null))
		return loading
	}

	async function installedMap() {
		const out = new Map()
		for (const e of await readdir(DIR, {withFileTypes: true}).catch(() => [])) {
			if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue
			const m = await readFile(join(DIR, e.name, 'manifest.json'), 'utf8').then((text) => JSON.parse(text)).catch(() => null)
			const entry = {dir: join(DIR, e.name), manifest: m && typeof m === 'object' ? m : null}
			if (m?.id) out.set(String(m.id), entry)
			if (!out.has(e.name)) out.set(e.name, entry)
		}
		return out
	}
	const installed = async () => new Set((await installedMap()).keys())

	async function list(input = {}) {
		const all = await load({refresh: input?.refresh === true})
		const mine = await installedMap()
		await updatesReady
		const q = String(input?.q ?? '').trim().toLowerCase().slice(0, 80)
		const category = String(input?.category ?? '')
		const sort = input?.sort === 'new' ? 'new' : 'stars'
		let rows = all.filter((p) => (!category || p.category === category) && (!q || `${p.name} ${p.description} ${p.author} ${p.tags.join(' ')}`.toLowerCase().includes(q)))
		if (input?.installedOnly) rows = rows.filter((p) => mine.has(p.id))
		rows = [...rows].sort((a, b) => (sort === 'new' ? b.addedAt.localeCompare(a.addedAt) : b.stars - a.stars) || a.name.localeCompare(b.name))
		const page = pluginPage(rows, input)
		const categories = [...new Set(all.map((p) => p.category))].sort()
		return {
			total: rows.length,
			categories,
			available: !!(await theme.findCommand('omarchy-plugin-validate')),
			tiny: await inTiny(),
			plugins: page.slice.map((p) => {
				const here = mine.get(p.id)
				const u = updates[p.id] ?? {}
				return {
					...p,
					installed: !!here,
					job: jobs.get(p.id) ?? null,
					...(here ? {installedVersion: String(here.manifest?.version ?? '').slice(0, 30), launchable: launchable(here.manifest), updatedAt: u.updatedAt ?? null, checkedAt: u.checkedAt ?? null, updateError: u.error ?? null} : {}),
				}
			}),
		}
	}

	const git = (args, cwd) => run('git', args, {cwd, env: {...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -oBatchMode=yes'}})

	async function doInstall(p) {
		await mkdir(DIR, {recursive: true})
		if (await theme.findCommand('omarchy-git-url-check')) await theme.runCommand('omarchy-git-url-check', [`${p.repo}.git`])
		const stage = join(DIR, `.add.tmp.${randomBytes(6).toString('hex')}`)
		try {
			await mkdir(stage)
			await git(['init', '-q'], stage)
			await git(['remote', 'add', 'origin', `${p.repo}.git`], stage)
			await git(['fetch', '-q', '--depth', '1', 'origin', 'HEAD'], stage)
			await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'], stage)
			await theme.runCommand('omarchy-plugin-validate', [stage])
			const manifest = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8'))
			if (manifest?.id !== p.id) throw new Error('The plugin’s manifest doesn’t match its listing, so it wasn’t installed.')
			const commit = (await git(['rev-parse', 'HEAD'], stage)).trim()
			const target = join(DIR, p.id)
			if ((await installed()).has(p.id)) throw new Error(`${p.name} is already installed.`)
			await rename(stage, target)
			updates[p.id] = {repo: p.repo, commit, updatedAt: now(), checkedAt: now()}
			await saveUpdates()
		} finally {
			await rm(stage, {recursive: true, force: true})
		}
		await theme.runCommand('omarchy-shell', ['shell', 'rescanPlugins']).catch(() => {})
		let lastError = null
		for (let i = 0; i < 20; i++) {
			try {
				await theme.runCommand('omarchy-plugin-enable', [p.id])
				return
			} catch (e) {
				lastError = e
				await new Promise((r) => setTimeout(r, 250))
			}
		}
		throw new Error(`${p.name} was added but couldn’t be turned on (${lastError?.message}). Turn it on from the Omarchy menu → Plugins.`)
	}

	const job = (id, state, work) => {
		jobs.set(id, {state})
		work.then(
			() => jobs.delete(id),
			(e) => {
				jobs.set(id, {state: 'error', error: e.message})
				setTimeout(() => jobs.get(id)?.state === 'error' && jobs.delete(id), 5 * 60_000).unref?.()
			},
		)
	}

	const inTiny = async () => !!(await tiny?.status())?.running
	const needsFullDesktop = async () => {
		if (await inTiny()) throw Object.assign(new Error('Plugins need the full Omarchy desktop, and this server is running Tiny. Turn Tiny off in Settings first.'), {code: 'PRECONDITION_FAILED'})
	}

	async function install(input) {
		const id = String(input?.id ?? '')
		const p = (await load()).find((x) => x.id === id)
		if (!p) throw Object.assign(new Error('That plugin isn’t in the Omarchy plugin registry'), {code: 'NOT_FOUND'})
		if (!(await theme.findCommand('omarchy-plugin-validate'))) throw Object.assign(new Error('This server’s Omarchy doesn’t have plugins yet. Update Omarchy first.'), {code: 'PRECONDITION_FAILED'})
		await needsFullDesktop()
		if (jobs.get(id) && jobs.get(id).state !== 'error') return true
		if ((await installed()).has(id)) throw Object.assign(new Error(`${p.name} is already installed`), {code: 'CONFLICT'})
		job(id, 'installing', doInstall(p))
		return true
	}

	async function remove(input) {
		const id = String(input?.id ?? '')
		if (!ID.test(id) || id.includes('..')) throw Object.assign(new Error('Unknown plugin'), {code: 'BAD_REQUEST'})
		if (!(await installed()).has(id)) throw Object.assign(new Error('That plugin isn’t installed'), {code: 'NOT_FOUND'})
		job(id, 'removing', theme.runCommand('omarchy-plugin-remove', [id, '--yes']))
		return true
	}

	async function updateOne(p, dir) {
		const at = now()
		const note = (u) => (updates[p.id] = {...updates[p.id], repo: p.repo, checkedAt: at, ...u})
		try {
			await git(['rev-parse', '--git-dir'], dir)
		} catch {
			return note({error: 'Not installed from a repository, so it can’t be updated here.'}), 'skipped'
		}
		if ((await git(['status', '--porcelain'], dir)).trim()) return note({error: 'It has changes of your own, so it was left as it is.'}), 'skipped'
		const old = (await git(['rev-parse', 'HEAD'], dir)).trim()
		await git(['fetch', '-q', '--depth', '1', '--', `${p.repo}.git`, 'HEAD'], dir)
		const next = (await git(['rev-parse', 'FETCH_HEAD'], dir)).trim()
		if (!SHA.test(next)) throw new Error('The plugin’s repository gave no version to update to.')
		if (next === old) return note({error: null, commit: old}), 'current'
		await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', next], dir)
		try {
			await theme.runCommand('omarchy-plugin-validate', [dir])
			const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
			if (manifest?.id !== p.id) throw new Error('The new version’s manifest doesn’t match the plugin')
		} catch (e) {
			await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', old], dir).catch(() => {})
			return note({error: `The newest version didn’t pass Omarchy’s plugin check, so the one you had was kept (${String(e?.message ?? e).slice(0, 200)}).`}), 'rolled-back'
		}
		note({error: null, commit: next, updatedAt: at})
		return 'updated'
	}

	let updating = null
	async function updateAll() {
		updating ??= (async () => {
			await updatesReady
			const listed = new Map((await load({refresh: true})).map((p) => [p.id, p]))
			const results = {}
			for (const [id, here] of await installedMap()) {
				const p = listed.get(id)
				if (!p || results[id] || (jobs.get(id) && jobs.get(id).state !== 'error')) continue
				try {
					results[id] = await updateOne(p, here.dir)
				} catch (e) {
					updates[id] = {...updates[id], checkedAt: now(), error: `Couldn’t check for an update (${String(e?.message ?? e).slice(0, 200)}).`}
					results[id] = 'failed'
				}
			}
			await saveUpdates()
			if (Object.values(results).includes('updated')) await theme.runCommand('omarchy-shell', ['shell', 'reloadPlugins']).catch(() => {})
			return results
		})().finally(() => (updating = null))
		return updating
	}

	async function headCommit(p) {
		const out = await git(['ls-remote', '--', `${p.repo}.git`, 'HEAD'], home)
		const sha = String(out).trim().split(/\s+/)[0]
		if (!SHA.test(sha)) throw new Error(`Couldn’t find the newest version of ${p.name}.`)
		return sha
	}

	async function open(input) {
		const id = String(input?.id ?? '')
		if (!ID.test(id) || id.includes('..')) throw Object.assign(new Error('Unknown plugin'), {code: 'BAD_REQUEST'})
		const here = (await installedMap()).get(id)
		if (!here) throw Object.assign(new Error('That plugin isn’t installed'), {code: 'NOT_FOUND'})
		if (!launchable(here.manifest)) throw Object.assign(new Error(`${here.manifest?.name ?? id} has no window to open; it lives in the Omarchy bar.`), {code: 'BAD_REQUEST'})
		await needsFullDesktop()
		await theme.runCommand('omarchy-shell', ['shell', 'summon', id, '{}'])
		return true
	}

	const valid = (s) => typeof s?.enabled === 'boolean' && [6, 12, 24].includes(s.hours)
	let schedule = {enabled: true, hours: 6}
	let timer
	let closed = false
	function arm(delay) {
		clearTimeout(timer)
		if (closed || !schedule.enabled || updateEveryMs === 0) return
		const interval = updateEveryMs ?? schedule.hours * 60 * 60_000
		timer = setTimeout(() => {
			arm()
			updateAll().catch(() => {})
		}, delay ?? interval)
		timer.unref?.()
	}

	const ready = (async () => {
		if (scheduleFile) {
			const saved = await readJsonState(scheduleFile, {validate: valid, label: 'plugin updates'})
			// Never silently re-enable updates if the saved preference is unreadable.
			if (saved.damaged) schedule.enabled = false
			else if (saved.value) schedule = saved.value
		}
		arm(firstUpdateMs)
	})()

	async function updateSchedule() {
		await ready
		return {...schedule}
	}

	async function setUpdateSchedule(input) {
		await ready
		if (!valid(input)) throw new Error('Choose automatic updates on or off and an interval of 6, 12 or 24 hours.')
		const next = {enabled: input.enabled, hours: input.hours}
		if (scheduleFile) await writeAtomic(scheduleFile, JSON.stringify(next))
		schedule = next
		arm()
		return {...schedule}
	}

	return {
		list,
		install,
		remove,
		open,
		updateAll,
		updateSchedule,
		setUpdateSchedule,
		headCommit,
		refresh: () => load({refresh: true}).then((l) => l.length),
		find: async (id) => (await load()).find((p) => p.id === id) ?? null,
		close: () => {
			closed = true
			clearTimeout(timer)
		},
	}
}
