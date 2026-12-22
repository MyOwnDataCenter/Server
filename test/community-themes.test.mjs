import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {createRequire} from 'node:module'

import {createOmarchyTheme, themeDisplayName} from '../omarchyd/omarchy-theme.mjs'

const require = createRequire(import.meta.url)
const COMMUNITY = require('../omarchyd/community-themes.json')
const EXTRA = require('../omarchyd/omarchy-extra-themes.json')
const root = await mkdtemp(join(tmpdir(), 'modc-community-themes-'))
after(() => rm(root, {recursive: true, force: true}))

test('every listing names a checked commit, an author and a licence, and none clashes', () => {
	const slugs = new Set()
	const extra = new Set(EXTRA.themes.map((t) => t.slug))
	assert.ok(COMMUNITY.themes.length >= 1)
	for (const t of COMMUNITY.themes) {
		assert.match(t.slug, /^[a-z0-9][a-z0-9-]{0,60}$/, t.slug)
		assert.ok(!slugs.has(t.slug) && !extra.has(t.slug), `${t.slug} is listed once, and isn’t also in the Omarchy manual’s list`)
		slugs.add(t.slug)
		assert.match(t.url, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/, t.url)
		assert.match(t.tag, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/)
		assert.match(t.commit, /^[0-9a-f]{40}$/, 'the full commit that was checked')
		assert.ok(t.name && t.author && t.license && t.about, t.slug)
		assert.match(t.added, /^\d{4}-\d{2}-\d{2}$/)
		assert.ok(['dark', 'light'].includes(t.mode))
		for (const c of [t.colors.background, t.colors.foreground, t.colors.accent, ...t.colors.dots]) assert.match(c, /^#[0-9a-f]{6}$/)
		assert.equal(themeDisplayName(t.slug), t.name)
	}
	const lee = COMMUNITY.themes.find((t) => t.slug === 'cyan-sanctuary')
	assert.deepEqual([lee.author, lee.tag, lee.commit], ['Lee Shand', 'v1.0.0', '11d7c6787e135cb4b902156e6f3b52b2fb1c2c3e'])
})

test('the send-it-in link opens the theme form, and the rules are written down', async () => {
	assert.equal(COMMUNITY.submit, 'https://github.com/MyOwnDataCenter/server/issues/new?template=theme.yml')
	const form = await readFile(new URL('../.github/ISSUE_TEMPLATE/theme.yml', import.meta.url), 'utf8')
	for (const id of ['name', 'author', 'repo', 'tag', 'license', 'pictures']) assert.match(form, new RegExp(`id: ${id}\\n`))
	assert.match(form, /It runs nothing/)
	const rules = await readFile(new URL('../docs/themes.md', import.meta.url), 'utf8')
	assert.match(rules, /commit it pointed to when it was checked/)
})

async function fakeOmarchy(name) {
	const home = join(root, `home-${name}`)
	const omarchy = join(root, `omarchy-${name}`)
	await mkdir(join(omarchy, 'themes/nord'), {recursive: true})
	await writeFile(join(omarchy, 'themes/nord/colors.toml'), 'background = "#2e3440"\n')
	await mkdir(join(omarchy, 'bin'), {recursive: true})
	for (const b of ['omarchy-theme-set', 'omarchy-theme-install', 'git']) await writeFile(join(omarchy, 'bin', b), '#!/bin/sh\n', {mode: 0o755})
	const state = join(home, '.local/state/omarchy/current')
	await mkdir(state, {recursive: true})
	await writeFile(join(state, 'theme.name'), 'nord\n')
	return {home, omarchy}
}

const cloner = (ran, {commit, extra} = {}) =>
	async (cmd, args) => {
		const name = cmd.split('/').pop()
		ran.push([name, ...args])
		if (name !== 'git') return
		const dest = args[args.length - 1]
		await mkdir(join(dest, '.git'), {recursive: true})
		await mkdir(join(dest, 'backgrounds'), {recursive: true})
		await writeFile(join(dest, '.git/HEAD'), `${commit}\n`)
		await writeFile(join(dest, 'colors.toml'), 'background = "#0B1216"\naccent = "#65E5E2"\n')
		await writeFile(join(dest, 'backgrounds/1-sanctuary.png'), 'png')
		if (extra) await extra(dest)
	}

const settle = async (t, slug) => {
	for (let i = 0; i < 100; i++) {
		const all = await t.themes()
		const c = all.community.find((x) => x.slug === slug)
		if (!c?.job || c.job.state === 'error') return c?.job ?? null
		await new Promise((r) => setTimeout(r, 10))
	}
	throw new Error('still installing')
}

test('getting a community theme downloads its checked tag, keeps no git folder, and switches to it', async () => {
	const {home, omarchy} = await fakeOmarchy('ok')
	const ran = []
	const lee = COMMUNITY.themes.find((t) => t.slug === 'cyan-sanctuary')
	const t = createOmarchyTheme({home, env: {OMARCHY_PATH: omarchy, PATH: '/usr/bin'}, systemShare: null, systemBin: [], run: cloner(ran, {commit: lee.commit})})
	let list = await t.themes()
	const card = list.community.find((x) => x.slug === 'cyan-sanctuary')
	assert.deepEqual([card.name, card.author, card.license], ['Cyan Sanctuary', 'Lee Shand', 'MIT'])
	assert.equal(card.preview, `https://raw.githubusercontent.com/shaggyrs6-netizen/omarchy-cyan-sanctuary-theme/${lee.commit}/preview.png`, 'the picture from the checked commit')
	assert.equal(list.submit, COMMUNITY.submit)

	await t.installTheme('cyan-sanctuary')
	assert.equal(await settle(t, 'cyan-sanctuary'), null)
	const dir = join(home, '.config/omarchy/themes/cyan-sanctuary')
	assert.ok(existsSync(join(dir, 'colors.toml')))
	assert.ok(!existsSync(join(dir, '.git')), 'no git folder kept')
	const clone = ran.find((r) => r[0] === 'git')
	assert.deepEqual(clone.slice(-4, -1), ['--branch', 'v1.0.0', 'https://github.com/shaggyrs6-netizen/omarchy-cyan-sanctuary-theme.git'])
	assert.ok(clone.includes('--depth') && clone.includes('v1.0.0') && clone.includes('https://github.com/shaggyrs6-netizen/omarchy-cyan-sanctuary-theme.git'))
	assert.deepEqual(ran[ran.length - 1], ['omarchy-theme-set', 'cyan-sanctuary'])
	list = await t.themes()
	assert.ok(!list.community.some((x) => x.slug === 'cyan-sanctuary'), 'installed themes leave the community list')
	assert.ok(list.installed.some((x) => x.slug === 'cyan-sanctuary' && x.user && x.name === 'Cyan Sanctuary'))
	await assert.rejects(t.installTheme('../../etc'), /isn’t in the Omarchy theme list/)
})

test('a moved tag, a link or an oversized file is refused, and nothing is left behind', async () => {
	for (const [name, opts, why] of [
		['moved', {commit: 'f'.repeat(40)}, /changed since it was checked/],
		['link', {commit: COMMUNITY.themes[0].commit, extra: (d) => symlink('/etc/passwd', join(d, 'colors-link.toml'))}, /has a link in it/],
	]) {
		const {home, omarchy} = await fakeOmarchy(name)
		const ran = []
		const t = createOmarchyTheme({home, env: {OMARCHY_PATH: omarchy, PATH: '/usr/bin'}, systemShare: null, systemBin: [], run: cloner(ran, opts)})
		await t.installTheme('cyan-sanctuary')
		const job = await settle(t, 'cyan-sanctuary')
		assert.equal(job?.state, 'error', name)
		assert.match(job.error, why)
		const left = await readdir(join(home, '.config/omarchy/themes')).catch(() => [])
		assert.deepEqual(left, [], `${name}: no theme folder or half download kept`)
		assert.ok(!ran.some((r) => r[0] === 'omarchy-theme-set'), `${name}: the desktop isn’t switched`)
	}
})

test('without git on the server, it says so', async () => {
	const {home, omarchy} = await fakeOmarchy('nogit')
	await rm(join(omarchy, 'bin', 'git'))
	const t = createOmarchyTheme({home, env: {OMARCHY_PATH: omarchy, PATH: '/usr/bin'}, systemShare: null, systemBin: [], run: async () => {}})
	await t.installTheme('cyan-sanctuary')
	const job = await settle(t, 'cyan-sanctuary')
	assert.match(job.error, /Git isn’t installed/)
})
