import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {access, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat} from 'node:fs/promises'
import {basename, extname, join} from 'node:path'
import {createRequire} from 'node:module'

const require = createRequire(import.meta.url)
const EXTRA = require('./omarchy-extra-themes.json')
const COMMUNITY = require('./community-themes.json')

const TYPES = {'.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'}
const idOf = (path) => createHash('sha256').update(path).digest('hex').slice(0, 16)
const SLUG = /^[a-z0-9_][a-z0-9._+-]{0,80}$/

export const themeLabel = (name) => String(name).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
const extraName = new Map([...EXTRA.themes, ...COMMUNITY.themes].map((t) => [t.slug, t.name]))
const COMMIT = /^[0-9a-f]{40}$/
const TAG = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/
const GITHUB_REPO = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/
const THEME_FILE_MAX = 30 * 1024 * 1024
const THEME_TOTAL_MAX = 150 * 1024 * 1024
export const themeDisplayName = (slug) => extraName.get(slug) ?? themeLabel(slug)

export function parseThemeColors(text) {
	const out = {}
	const pick = (key, section) => {
		const scope = section ? (new RegExp(`\\[${section.replace('.', '\\.')}\\]([\\s\\S]*?)(?:\\n\\[|$)`).exec(text)?.[1] ?? '') : text
		const m = new RegExp(`^\\s*${key}\\s*=\\s*["']?(?:#|0[xX])?([0-9a-fA-F]{6})["']?`, 'm').exec(scope)
		return m ? `#${m[1].toLowerCase()}` : null
	}
	out.background = pick('background', 'colors.primary') ?? pick('background') ?? pick('color0')
	out.foreground = pick('foreground', 'colors.primary') ?? pick('foreground') ?? pick('color7')
	out.accent = pick('accent') ?? pick('blue', 'colors.normal') ?? pick('blue') ?? pick('color4')
	const tone = (name, n) => pick(name, 'colors.normal') ?? pick(name) ?? pick(`color${n}`)
	out.dots = [tone('blue', 4), tone('green', 2), tone('yellow', 3), tone('red', 1)].filter(Boolean)
	const palette = {red: tone('red', 1), green: tone('green', 2), yellow: tone('yellow', 3), blue: tone('blue', 4), magenta: tone('magenta', 5), cyan: tone('cyan', 6), black: tone('black', 0), brightBlack: pick('black', 'colors.bright') ?? pick('color8')}
	if (Object.values(palette).some(Boolean)) out.palette = Object.fromEntries(Object.entries(palette).filter(([, v]) => v))
	return out
}

const exists = (p) => access(p).then(() => true, () => false)

export function createOmarchyTheme({home, run = null, env = process.env, systemShare = '/usr/share/omarchy', systemBin = ['/usr/local/bin', '/usr/bin']}) {
	const config = join(home, '.config', 'omarchy')
	const omarchyPath = env.OMARCHY_PATH || null
	const STATE = [join(home, '.local', 'state', 'omarchy', 'current'), join(config, 'current')]
	const BUILTIN = [...new Set([omarchyPath && join(omarchyPath, 'themes'), systemShare && join(systemShare, 'themes'), join(home, '.local', 'share', 'omarchy', 'themes')].filter(Boolean))]
	const USER_THEMES = join(config, 'themes')
	const BIN = [...new Set([omarchyPath && join(omarchyPath, 'bin'), systemShare && join(systemShare, 'bin'), join(home, '.local', 'share', 'omarchy', 'bin'), join(home, '.local', 'bin'), ...systemBin].filter(Boolean))]
	let index = new Map()
	const jobs = new Map()

	const stateFile = async (name) => {
		for (const dir of STATE) if (await exists(join(dir, name))) return join(dir, name)
		return null
	}
	async function currentName() {
		const f = await stateFile('theme.name')
		const named = f ? (await readFile(f, 'utf8').catch(() => '')).trim() : ''
		if (named) return named
		const t = await stateFile('theme')
		const real = t ? await realpath(t).catch(() => null) : null
		return real ? basename(real) : null
	}
	const images = async (dir) =>
		(await readdir(dir, {withFileTypes: true}).catch(() => []))
			.filter((e) => (e.isFile() || e.isSymbolicLink()) && TYPES[extname(e.name).toLowerCase()])
			.map((e) => join(dir, e.name))
			.sort()

	async function themeDirs() {
		const out = new Map()
		for (const root of [...BUILTIN, USER_THEMES]) {
			for (const e of await readdir(root, {withFileTypes: true}).catch(() => [])) {
				if (!(e.isDirectory() || e.isSymbolicLink()) || !SLUG.test(e.name)) continue
				out.set(e.name, {dir: join(root, e.name), user: root === USER_THEMES})
			}
		}
		return out
	}

	async function list() {
		const themes = new Map()
		const add = async (name, dir) => {
			for (const file of await images(dir)) {
				const real = await realpath(file).catch(() => null)
				if (!real) continue
				const t = themes.get(name) ?? themes.set(name, new Map()).get(name)
				t.set(real, file)
			}
		}
		for (const [slug, {dir}] of await themeDirs()) await add(slug, join(dir, 'backgrounds'))
		for (const e of await readdir(join(config, 'backgrounds'), {withFileTypes: true}).catch(() => [])) {
			if (e.isDirectory()) await add(e.name, join(config, 'backgrounds', e.name))
		}
		const current = await currentName()
		const currentTheme = await stateFile('theme')
		if (current && currentTheme) await add(current, join(currentTheme, 'backgrounds'))
		const bgFile = await stateFile('background')
		const currentBg = bgFile ? await realpath(bgFile).catch(() => null) : null
		const next = new Map()
		const groups = [...themes]
			.sort(([a], [b]) => (a === current ? -1 : b === current ? 1 : a.localeCompare(b)))
			.map(([name, files]) => {
				const seen = new Set()
				const items = []
				for (const real of files.keys()) {
					const id = idOf(real)
					next.set(id, real)
					const label = basename(real).replace(/\.[^.]+$/, '')
					if (seen.has(label)) continue
					seen.add(label)
					items.push({id, name: label})
				}
				return {theme: name, label: themeLabel(name), items}
			})
		if (currentBg && TYPES[extname(currentBg).toLowerCase()]) next.set(idOf(currentBg), currentBg)
		index = next
		return {theme: current, label: current ? themeLabel(current) : null, current: currentBg ? idOf(currentBg) : null, colors: await colors(), groups}
	}

	async function colorsIn(dir) {
		for (const f of ['colors.toml', 'alacritty.toml']) {
			const text = await readFile(join(dir, f), 'utf8').catch(() => null)
			if (text) return parseThemeColors(text)
		}
		return null
	}
	async function colors() {
		const dir = await stateFile('theme')
		return dir ? colorsIn(dir) : null
	}

	async function themes() {
		const dirs = await themeDirs()
		const current = await currentName()
		const installed = []
		for (const [slug, {dir, user}] of [...dirs].sort(([a], [b]) => a.localeCompare(b))) {
			const preview = (await exists(join(dir, 'preview.png'))) || (await images(join(dir, 'backgrounds'))).length > 0
			installed.push({slug, name: themeDisplayName(slug), user, current: slug === current, colors: await colorsIn(dir), preview, ...(jobs.has(slug) ? {job: jobs.get(slug)} : {})})
		}
		const more = EXTRA.themes
			.filter((t) => !dirs.has(t.slug))
			.map((t) => ({slug: t.slug, name: t.name, url: t.url, preview: previewUrl(t.url), ...(jobs.has(t.slug) ? {job: jobs.get(t.slug)} : {})}))
		const community = COMMUNITY.themes
			.filter((t) => !dirs.has(t.slug))
			.map((t) => ({
				slug: t.slug,
				name: t.name,
				url: t.url,
				author: t.author,
				license: t.license,
				about: t.about,
				colors: t.colors ?? null,
				preview: previewUrl(t.url, t.commit),
				...(jobs.has(t.slug) ? {job: jobs.get(t.slug)} : {}),
			}))
		return {available: !!(await bin('omarchy-theme-set')), current, installed, more, community, submit: COMMUNITY.submit, source: EXTRA.source}
	}
	const previewUrl = (url, commit = 'HEAD') => {
		const m = GITHUB_REPO.exec(url)
		return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${commit}/preview.png` : null
	}

	async function bin(name) {
		for (const dir of BIN) if (await exists(join(dir, name))) return join(dir, name)
		return null
	}
	async function omarchy(name, args) {
		const cmd = await bin(name)
		if (!cmd) throw Object.assign(new Error('Omarchy’s theme commands weren’t found on this server.'), {code: 'NOT_OMARCHY'})
		const PATH = [...BIN, ...(env.PATH ?? '').split(':')].filter(Boolean).join(':')
		if (run) return run(cmd, args, {PATH})
		const exec = (c, a, extraEnv = {}) =>
			new Promise((resolve, reject) => {
				const p = spawn(c, a, {env: {...env, HOME: home, PATH, ...extraEnv}, stdio: ['ignore', 'ignore', 'pipe']})
				let err = ''
				p.stderr.on('data', (d) => (err += d).length > 4000 && (err = err.slice(-4000)))
				p.on('error', reject)
				p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `${name} failed`))))
			})
		const viaSystemd = await bin('systemd-run')
		if (viaSystemd) {
			try {
				return await exec(viaSystemd, ['--user', '--wait', '--collect', '--quiet', '--pipe', `--setenv=PATH=${PATH}`, ...(omarchyPath ? [`--setenv=OMARCHY_PATH=${omarchyPath}`] : []), cmd, ...args])
			} catch (e) {
				if (!/Failed to (connect|start)/i.test(e.message)) throw e
			}
		}
		return exec(cmd, args)
	}
	let queue = Promise.resolve()
	const inTurn = (cmd, args) => {
		const p = queue.then(() => omarchy(cmd, args))
		queue = p.catch(() => {})
		return p
	}
	const job = (slug, state, work) => {
		jobs.set(slug, {state})
		work.then(
			() => jobs.delete(slug),
			(e) => {
				jobs.set(slug, {state: 'error', error: e.message})
				setTimeout(() => jobs.get(slug)?.state === 'error' && jobs.delete(slug), 5 * 60_000).unref()
			},
		)
	}

	async function setTheme(slug) {
		if (!SLUG.test(String(slug)) || !(await themeDirs()).has(slug)) throw Object.assign(new Error('That theme isn’t installed'), {code: 'NOT_FOUND'})
		if (jobs.get(slug)?.state === 'switching') return true
		job(slug, 'switching', inTurn('omarchy-theme-set', [slug]))
		return true
	}
	async function backgrounds(input = {}) {
		const all = await list()
		const theme = String(input?.theme ?? '').trim()
		if (!theme || !SLUG.test(theme)) return all
		return {...all, groups: all.groups.filter((g) => g.theme === theme)}
	}
	async function setBackground(id, theme) {
		const hex = String(id ?? '')
		if (!/^[0-9a-f]{16}$/.test(hex)) throw Object.assign(new Error('That background isn’t here'), {code: 'NOT_FOUND'})
		if (!index.has(hex)) await list()
		const path = index.get(hex)
		if (!path) throw Object.assign(new Error('That background isn’t here'), {code: 'NOT_FOUND'})
		const slug = String(theme ?? '').trim()
		if (slug && slug !== (await currentName())) await setTheme(slug)
		const key = `bg:${hex}`
		if (jobs.get(key)?.state === 'switching') return true
		const work = inTurn('omarchy-theme-bg-set', [path])
		job(key, 'switching', work)
		await work
		return true
	}
	async function installCommunity(t) {
		if (!SLUG.test(t.slug) || !GITHUB_REPO.test(t.url) || !TAG.test(t.tag) || !COMMIT.test(t.commit)) throw Object.assign(new Error('That community theme’s entry is incomplete'), {code: 'PRECONDITION_FAILED'})
		const target = join(USER_THEMES, t.slug)
		if (await exists(target)) throw Object.assign(new Error(`${t.name} is already on this server`), {code: 'CONFLICT'})
		const git = await bin('git')
		if (!git) throw Object.assign(new Error('Git isn’t installed on this server, so community themes can’t be downloaded.'), {code: 'PRECONDITION_FAILED'})
		await mkdir(USER_THEMES, {recursive: true})
		const temp = join(USER_THEMES, `.${t.slug}.getting-${process.pid}-${Date.now()}`)
		try {
			await inTurn('git', ['-c', 'advice.detachedHead=false', 'clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', '--branch', t.tag, `${t.url.replace(/\/$/, '')}.git`, temp])
			const head = (await readFile(join(temp, '.git', 'HEAD'), 'utf8').catch(() => '')).trim()
			if (head !== t.commit) throw Object.assign(new Error(`${t.name} changed since it was checked, so it wasn’t installed. Its ${t.tag} is no longer the version that was looked at.`), {code: 'PRECONDITION_FAILED'})
			await rm(join(temp, '.git'), {recursive: true, force: true})
			let total = 0
			const walk = async (dir) => {
				for (const e of await readdir(dir, {withFileTypes: true})) {
					const p = join(dir, e.name)
					const s = await lstat(p)
					if (s.isSymbolicLink()) throw Object.assign(new Error(`${t.name} has a link in it (${e.name}), so it wasn’t installed.`), {code: 'PRECONDITION_FAILED'})
					if (s.isDirectory()) await walk(p)
					else if (s.isFile()) {
						total += s.size
						if (s.size > THEME_FILE_MAX || total > THEME_TOTAL_MAX) throw Object.assign(new Error(`${t.name} is bigger than a theme should be, so it wasn’t installed.`), {code: 'PRECONDITION_FAILED'})
					}
				}
			}
			await walk(temp)
			await rename(temp, target)
		} catch (e) {
			await rm(temp, {recursive: true, force: true}).catch(() => {})
			throw e
		}
		await inTurn('omarchy-theme-set', [t.slug])
	}

	async function installTheme(slug) {
		const mine = COMMUNITY.themes.find((x) => x.slug === slug)
		if (mine) {
			if (jobs.has(slug) && jobs.get(slug).state !== 'error') return true
			job(slug, 'installing', installCommunity(mine))
			return true
		}
		const t = EXTRA.themes.find((x) => x.slug === slug)
		if (!t) throw Object.assign(new Error('That theme isn’t in the Omarchy theme list'), {code: 'NOT_FOUND'})
		if (jobs.has(slug) && jobs.get(slug).state !== 'error') return true
		job(slug, 'installing', inTurn('omarchy-theme-install', [t.url]))
		return true
	}
	async function removeTheme(slug) {
		const d = (await themeDirs()).get(String(slug))
		if (!d?.user) throw Object.assign(new Error('Only themes you added can be removed'), {code: 'PRECONDITION_FAILED'})
		if ((await currentName()) === slug) throw Object.assign(new Error('Switch to another theme before removing this one'), {code: 'PRECONDITION_FAILED'})
		await inTurn('omarchy-theme-remove', [slug])
		jobs.delete(slug)
		return true
	}

	async function serve(id, res) {
		let path = null
		if (id === 'current') {
			const f = await stateFile('background')
			path = f ? await realpath(f).catch(() => null) : null
		} else if (/^[0-9a-f]{16}$/.test(id)) {
			if (!index.has(id)) await list()
			path = index.get(id) ?? null
		}
		return sendImage(path, res, id === 'current' ? 'no-cache' : 'public, max-age=86400')
	}
	async function servePreview(slug, res) {
		const d = SLUG.test(String(slug)) ? (await themeDirs()).get(slug) : null
		let path = null
		if (d) path = (await exists(join(d.dir, 'preview.png'))) ? join(d.dir, 'preview.png') : ((await images(join(d.dir, 'backgrounds')))[0] ?? null)
		return sendImage(path && (await realpath(path).catch(() => null)), res, 'public, max-age=3600')
	}
	async function sendImage(path, res, cache) {
		const type = path && TYPES[extname(path).toLowerCase()]
		if (!type || !(await stat(path).then((s) => s.isFile(), () => false))) {
			res.writeHead(404)
			return res.end()
		}
		const data = await readFile(path)
		res.writeHead(200, {'content-type': type, 'content-length': data.length, 'cache-control': cache})
		res.end(data)
	}

	return {list, backgrounds, serve, servePreview, colors, themes, setTheme, setBackground, installTheme, removeTheme, findCommand: bin, runCommand: omarchy, currentBackground: async () => {
		const f = await stateFile('background')
		return f ? realpath(f).catch(() => null) : null
	}}
}
