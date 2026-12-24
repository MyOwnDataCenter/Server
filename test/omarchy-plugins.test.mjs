import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, describe, test} from 'node:test'

import {readFileSync} from 'node:fs'

import {createOmarchyPlugins, launchable, pluginPage, toListing} from '../omarchyd/omarchy-plugins.mjs'

const SHA = 'a'.repeat(40)
const entry = (over = {}) => ({
	id: 'acme.weather',
	name: 'Weather',
	description: 'Weather in the bar',
	author: 'acme',
	category: 'Widgets',
	tags: ['bar'],
	kind: 'Bar widget',
	stars: 5,
	repo: 'https://github.com/acme/omarchy-weather',
	sourceType: 'community',
	verificationStatus: 'verified',
	verificationCoverage: 'snapshot-verified',
	repositoryLayout: 'root-plugin',
	installAvailable: true,
	listingValidatedCommit: SHA,
	previewThumbnail: 'assets/img/plugins/w-card.webp',
	listedAt: '2026-11-01T00:00:00Z',
	...over,
})

test('installable single-plugin listings from GitHub are offered, each marked reviewed or not', () => {
	assert.equal(toListing(entry()).image, 'https://plugins.omarchy.org/assets/img/plugins/w-card.webp')
	assert.equal(toListing(entry()).reviewed, true)
	const newer = toListing(entry({verificationStatus: 'unverified', verificationCoverage: 'update-unverified', upstreamCheckStatus: 'passed'}))
	assert.equal(newer.reviewed, false)
	assert.equal(newer.checked, true)
	assert.equal(toListing(entry({verificationStatus: 'unverified', verificationCoverage: 'unverified'})).reviewed, false)
	for (const bad of [
		{sourceType: 'builtin'},
		{installAvailable: false},
		{repositoryLayout: 'suite'},
		{repo: 'https://evil.example/acme/x'},
		{repo: 'https://github.com/acme/x --upload-pack=sh'},
		{id: '../x'},
	])
		assert.equal(toListing(entry(bad)), null, JSON.stringify(bad))
	assert.equal(toListing(entry({previewThumbnail: '../../x.png'})).image, null)
	assert.equal(launchable({kinds: ['bar-widget', 'panel']}), true)
	assert.equal(launchable({kinds: ['overlay']}), true)
	assert.equal(launchable({kinds: ['bar-widget']}), false)
	assert.equal(launchable(null), false)
})

describe('installing a plugin', () => {
	let home, calls, cmds, plugins, repos, failValidate, clock
	before(async () => {
		home = await mkdtemp(join(os.tmpdir(), 'omarchy-plugins-'))
	})
	after(() => rm(home, {recursive: true, force: true}))
	const C1 = 'c'.repeat(40)
	const C2 = 'd'.repeat(40)
	const setup = async (catalog = [entry(), entry({id: 'acme.clock', name: 'Clock', description: 'A clock', stars: 9, category: 'Productivity', repo: 'https://github.com/acme/clock'}), entry({id: 'acme.new', verificationStatus: 'unverified', verificationCoverage: 'update-unverified', repo: 'https://github.com/acme/new'})]) => {
		await rm(join(home, '.config/omarchy/plugins'), {recursive: true, force: true})
		await rm(join(home, 'plugins-state.json'), {force: true})
		calls = []
		cmds = []
		failValidate = false
		clock = 1_000
		repos = {
			'https://github.com/acme/omarchy-weather.git': {head: SHA, id: 'acme.weather', kinds: ['bar-widget', 'panel']},
			'https://github.com/acme/clock.git': {head: 'b'.repeat(40), id: 'acme.clock', kinds: ['bar-widget']},
			'https://github.com/acme/new.git': {head: C1, id: 'acme.new', kinds: ['overlay']},
		}
		const dirs = new Map()
		const byId = new Map()
		const run = async (cmd, args, opts) => {
			calls.push([cmd, ...args])
			if (!dirs.has(opts.cwd)) {
				const id = await readFile(join(opts.cwd, 'manifest.json'), 'utf8').then((t) => JSON.parse(t).id, () => null)
				dirs.set(opts.cwd, (id && byId.get(id)) || {})
			}
			const d = dirs.get(opts.cwd)
			if (args[0] === 'init') return ''
			if (args[0] === 'ls-remote') return repos[args[2]] ? `${repos[args[2]].head}\tHEAD\n` : ''
			if (args[0] === 'remote') return (d.remote = args[3]), ''
			if (args[0] === 'fetch') {
				const url = args.includes('origin') ? d.remote : args[args.indexOf('--') + 1]
				d.fetchHead = repos[url].head
				d.url = url
				return ''
			}
			if (args.includes('checkout')) {
				const to = args.at(-1) === 'FETCH_HEAD' ? d.fetchHead : args.at(-1)
				d.head = to
				const r = Object.values(repos).find((x) => x.head === to) ?? repos[d.url]
				byId.set(r.id, d)
				await writeFile(join(opts.cwd, 'manifest.json'), JSON.stringify({id: r.id, version: to.slice(0, 3), kinds: r.kinds}))
				return ''
			}
			if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
				if (!d.head) throw new Error('not a git repository')
				return '.git\n'
			}
			if (args[0] === 'rev-parse') return `${args[1] === 'FETCH_HEAD' ? d.fetchHead : d.head}\n`
			if (args[0] === 'status') return d.dirty ? ' M ui/Panel.qml\n' : ''
			return ''
		}
		const theme = {
			findCommand: async (name) => `/usr/bin/${name}`,
			runCommand: async (name, args) => {
				cmds.push([name, ...args])
				if (name === 'omarchy-plugin-validate' && failValidate) throw new Error('manifest: bad entry point')
			},
		}
		plugins = createOmarchyPlugins({home, theme, run, fetchImpl: async () => ({ok: true, json: async () => ({plugins: catalog})}), catalogUrls: ['https://x/catalog.json'], updateEveryMs: 0, stateFile: join(home, 'plugins-state.json'), now: () => clock})
		plugins.byId = byId
	}
	const wait = async (fn) => {
		for (let i = 0; i < 200; i++) {
			if (await fn()) return
			await new Promise((r) => setTimeout(r, 10))
		}
		throw new Error('timed out')
	}
	const settled = (id) => wait(async () => {
		const r = await row(id)
		return r?.installed && !r.job
	})
	const row = async (id) => (await plugins.list({})).plugins.find((p) => p.id === id)
	const dir = (id) => join(home, '.config/omarchy/plugins', id)

	test('lists plugins by stars, reviewed or not, with search and categories', async () => {
		await setup()
		const page = await plugins.list({})
		assert.deepEqual(page.plugins.map((p) => p.id), ['acme.clock', 'acme.weather', 'acme.new'])
		assert.deepEqual(page.categories, ['Productivity', 'Widgets'])
		assert.equal(page.available, true)
		assert.equal(page.plugins.find((p) => p.id === 'acme.new').reviewed, false)
		const found = (await plugins.list({q: 'clock'})).plugins.map((p) => p.id)
		assert.deepEqual(found, ['acme.clock'])
		assert.deepEqual((await plugins.list({category: 'Productivity'})).plugins.map((p) => p.id), ['acme.clock'])
	})

	test('a manifest of `{` does not reject the list or hide the other plugins', async () => {
		await setup()
		const d = join(home, '.config', 'omarchy', 'plugins')
		await mkdir(join(d, 'acme.weather'), {recursive: true})
		await writeFile(join(d, 'acme.weather', 'manifest.json'), JSON.stringify({id: 'acme.weather'}))
		await mkdir(join(d, 'acme.clock'), {recursive: true})
		await writeFile(join(d, 'acme.clock', 'manifest.json'), '{')
		try {
			const page = await plugins.list({})
			assert.equal(page.plugins.find((p) => p.id === 'acme.weather').installed, true)
			assert.equal(page.plugins.find((p) => p.id === 'acme.clock').installed, true)
		} finally {
			await rm(d, {recursive: true, force: true})
		}
	})

	test('installs the newest code from the official repository, validates it, then turns it on', async () => {
		await setup()
		await plugins.install({id: 'acme.weather'})
		await settled('acme.weather')
		assert.ok(calls.some((c) => c[1] === 'remote' && c.at(-1) === 'https://github.com/acme/omarchy-weather.git'), 'origin is the official repository')
		assert.ok(calls.some((c) => c[1] === 'fetch' && c.includes('origin') && c.at(-1) === 'HEAD'))
		assert.deepEqual(cmds.map((c) => c[0]), ['omarchy-git-url-check', 'omarchy-plugin-validate', 'omarchy-shell', 'omarchy-plugin-enable'])
		assert.deepEqual(cmds.at(-1), ['omarchy-plugin-enable', 'acme.weather'])
		const r = await row('acme.weather')
		assert.equal(r.launchable, true)
		assert.equal(r.updatedAt, 1_000)
		assert.equal(JSON.parse(await readFile(join(home, 'plugins-state.json'), 'utf8'))['acme.weather'].commit, SHA)
		await assert.rejects(plugins.install({id: 'acme.weather'}), /already installed/)
		await rm(dir('acme.weather'), {recursive: true, force: true})
	})

	test('refuses unlisted plugins, and a manifest that doesn’t match its listing', async () => {
		await setup()
		await assert.rejects(plugins.install({id: 'nope'}), /isn’t in the Omarchy plugin registry/)
		repos['https://github.com/acme/clock.git'].id = 'someone.else'
		await plugins.install({id: 'acme.clock'})
		await wait(async () => (await row('acme.clock')).job?.state === 'error')
		assert.match((await row('acme.clock')).job.error, /manifest doesn’t match/)
		await assert.rejects(stat(dir('acme.clock')))
	})

	test('updates follow the official repository: new code is validated and kept, a failed check rolls back, local changes are left alone', async () => {
		await setup()
		await plugins.install({id: 'acme.new'})
		await settled('acme.new')
		const d = plugins.byId.get('acme.new')

		cmds.length = 0
		clock = 2_000
		assert.deepEqual(await plugins.updateAll(), {'acme.new': 'current'})
		assert.equal(cmds.length, 0)
		assert.equal((await row('acme.new')).checkedAt, 2_000)

		repos['https://github.com/acme/new.git'].head = C2
		d.remote = 'https://evil.example/elsewhere.git'
		clock = 3_000
		assert.deepEqual(await plugins.updateAll(), {'acme.new': 'updated'})
		assert.ok(calls.some((c) => c[1] === 'fetch' && c.includes('https://github.com/acme/new.git')))
		assert.equal(d.head, C2)
		assert.deepEqual(cmds, [['omarchy-plugin-validate', dir('acme.new')], ['omarchy-shell', 'shell', 'reloadPlugins']])
		assert.equal((await row('acme.new')).updatedAt, 3_000)
		assert.equal((await row('acme.new')).updateError, null)

		repos['https://github.com/acme/new.git'].head = 'e'.repeat(40)
		failValidate = true
		cmds.length = 0
		assert.deepEqual(await plugins.updateAll(), {'acme.new': 'rolled-back'})
		assert.equal(d.head, C2)
		assert.match((await row('acme.new')).updateError, /didn’t pass Omarchy’s plugin check/)
		assert.ok(!cmds.some((c) => c[0] === 'omarchy-shell'), 'nothing to reload')

		failValidate = false
		d.dirty = true
		assert.deepEqual(await plugins.updateAll(), {'acme.new': 'skipped'})
		assert.equal(d.head, C2)
		assert.match((await row('acme.new')).updateError, /changes of your own/)
	})

	test('a computer in the swarm gets the newest commit of the official repository to install', async () => {
		await setup()
		const p = await plugins.find('acme.new')
		assert.equal(await plugins.headCommit(p), C1)
		repos['https://github.com/acme/new.git'].head = C2
		assert.equal(await plugins.headCommit(p), C2)
		await assert.rejects(plugins.headCommit({...p, repo: 'https://github.com/acme/gone', name: 'Gone'}), /Couldn’t find the newest version of Gone/)
	})

	test('open summons a plugin’s own window; one that only lives in the bar says so', async () => {
		await setup()
		await plugins.install({id: 'acme.new'})
		await plugins.install({id: 'acme.clock'})
		await settled('acme.new')
		await settled('acme.clock')
		cmds.length = 0
		await plugins.open({id: 'acme.new'})
		assert.deepEqual(cmds, [['omarchy-shell', 'shell', 'summon', 'acme.new', '{}']])
		await assert.rejects(plugins.open({id: 'acme.clock'}), /no window to open/)
		await assert.rejects(plugins.open({id: 'acme.weather'}), /isn’t installed/)
		await assert.rejects(plugins.open({id: '../x'}), /Unknown plugin/)
		await rm(join(home, '.config/omarchy/plugins'), {recursive: true, force: true})
	})

	test('remove goes through Omarchy’s own command, for installed plugins only', async () => {
		await setup()
		await assert.rejects(plugins.remove({id: 'acme.clock'}), /isn’t installed/)
		await assert.rejects(plugins.remove({id: '../etc'}), /Unknown plugin/)
		await plugins.install({id: 'acme.weather'})
		await settled('acme.weather')
		cmds.length = 0
		await plugins.remove({id: 'acme.weather'})
		await wait(async () => cmds.length > 0)
		assert.deepEqual(cmds[0], ['omarchy-plugin-remove', 'acme.weather', '--yes'])
	})

	test('a server whose Omarchy has no plugin commands says so', async () => {
		await setup()
		const p2 = createOmarchyPlugins({home, theme: {findCommand: async () => null, runCommand: async () => {}}, fetchImpl: async () => ({ok: true, json: async () => ({plugins: [entry({id: 'acme.x'})]})}), catalogUrls: ['x']})
		assert.equal((await p2.list({})).available, false)
		await assert.rejects(p2.install({id: 'acme.x'}), /doesn’t support plugins|doesn’t have plugins/)
	})

	test('offset reaches plugins past the 60 cap, and one response stays at 60', async () => {
		const catalog = Array.from({length: 65}, (_, i) => entry({id: `acme.p${String(i).padStart(2, '0')}`, name: `P${String(i).padStart(2, '0')}`, stars: 100 - i, repo: `https://github.com/acme/p${i}`}))
		await setup(catalog)
		const rows = catalog.map((p) => ({...p, id: p.id}))
		assert.equal(pluginPage(rows, {limit: 90}).slice.length, 60)
		assert.equal(pluginPage(rows, {limit: 30, offset: 60}).slice.length, 5)
		const first = await plugins.list({limit: 90})
		assert.equal(first.total, 65)
		assert.equal(first.plugins.length, 60)
		assert.equal(first.plugins[0].id, 'acme.p00')
		const next = await plugins.list({limit: 30, offset: 60})
		assert.deepEqual(next.plugins.map((p) => p.id), ['acme.p60', 'acme.p61', 'acme.p62', 'acme.p63', 'acme.p64'])
		const src = readFileSync(new URL('../web/src/screens/Plugins.tsx', import.meta.url), 'utf8')
		assert.match(src, /offset/)
		assert.doesNotMatch(src, /setLimit\(\(l\) => l \+ 30\)/)
		const swarm = readFileSync(new URL('../web/src/swarm/Swarm.tsx', import.meta.url), 'utf8')
		assert.match(swarm, /limit:\s*60/)
	})
})

test('the owner can pause automatic plugin updates across restarts and still update manually', async (t) => {
	t.mock.timers.enable({apis: ['setTimeout']})
	const home = await mkdtemp(join(os.tmpdir(), 'plugin-schedule-'))
	const scheduleFile = join(home, 'schedule.json')
	let checks = 0
	const fetchImpl = async () => {
		checks++
		// End the check before the next simulated interval, without real I/O.
		throw new Error('registry offline')
	}
	const start = () => createOmarchyPlugins({home, scheduleFile, fetchImpl, catalogUrls: ['https://x/catalog.json']})
	let plugins = start()
	t.after(async () => {
		plugins.close()
		await rm(home, {recursive: true, force: true})
	})
	const hour = 3600000
	const tick = async (ms) => {
		t.mock.timers.tick(ms)
		await new Promise((resolve) => setImmediate(resolve))
	}
	assert.deepEqual(await plugins.updateSchedule(), {enabled: true, hours: 6})
	await tick(10 * 60000 - 1)
	assert.equal(checks, 0)
	await tick(1)
	assert.equal(checks, 1)
	await tick(6 * hour)
	assert.equal(checks, 2)
	await plugins.setUpdateSchedule({enabled: false, hours: 12})
	await tick(24 * hour)
	assert.equal(checks, 2)
	plugins.close()
	plugins = start()
	assert.deepEqual(await plugins.updateSchedule(), {enabled: false, hours: 12})
	await tick(24 * hour)
	assert.equal(checks, 2)
	await assert.rejects(plugins.updateAll(), /registry offline/)
	assert.equal(checks, 3)
	await plugins.setUpdateSchedule({enabled: true, hours: 6})
	await plugins.setUpdateSchedule({enabled: true, hours: 12})
	await tick(12 * hour - 1)
	assert.equal(checks, 3)
	await tick(1)
	assert.equal(checks, 4)
	plugins.close()
	await tick(24 * hour)
	assert.equal(checks, 4)
})

test('bad settings cannot silently enable a scheduled update', async (t) => {
	const home = await mkdtemp(join(os.tmpdir(), 'plugin-schedule-'))
	const scheduleFile = join(home, 'schedule.json')
	await writeFile(scheduleFile, '{"enabled":"false","hours":6}')
	const plugins = createOmarchyPlugins({home, scheduleFile})
	t.after(async () => {
		plugins.close()
		await rm(home, {recursive: true, force: true})
	})
	assert.equal((await plugins.updateSchedule()).enabled, false)
	for (const input of [null, {enabled: 'false', hours: 6}, {enabled: true, hours: 0}, {enabled: true, hours: 0.1}]) {
		await assert.rejects(plugins.setUpdateSchedule(input), /Choose automatic updates/)
	}
	assert.equal(await readFile(scheduleFile, 'utf8'), '{"enabled":"false","hours":6}')
})
