import assert from 'node:assert/strict'
import {execFile, spawnSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, before, test} from 'node:test'
import {promisify} from 'node:util'

import {REPO_RAW, createUpdater} from '../omarchyd/updater.mjs'
import {UPDATE_CHANNELS, channelConfirm, isUpdateChannel} from '../web/src/updateChannel.ts'
import {gitArgv} from './git-nosign.mjs'

const exec = promisify(execFile)
const git = (cwd, ...args) => exec('git', gitArgv(['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]))
const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

let dir
let n = 0
before(async () => (dir = await mkdtemp(join(os.tmpdir(), 'update-channel-'))))
after(() => rm(dir, {recursive: true, force: true}))

async function setup({channel, versions = {main: '1.0.5', prerelease: '1.1.0'}, current = '1.0.5', origin = 'https://github.com/MyOwnDataCenter/server.git', ...opts} = {}) {
	const data = join(dir, `data-${++n}`)
	await mkdir(data)
	const file = join(data, 'update-channel')
	if (channel) await writeFile(file, `${channel}\n`)
	const calls = []
	const run = async (cmd, args) => {
		calls.push([cmd, ...args].join(' '))
		if (args.includes('get-url')) return `${origin}\n`
		if (args.includes('ls-remote')) return versions[args.at(-1).replace('refs/heads/', '')] ? `abc\t${args.at(-1)}\n` : ''
		return ''
	}
	const fetchImpl = async (url) => {
		const [, , , branch, ...path] = new URL(url).pathname.split('/')
		if (!versions[branch]) return new Response('', {status: 404})
		const files = {'package.json': JSON.stringify({version: versions[branch]}), 'helper/helper.mjs': 'new helper'}
		return new Response(files[path.join('/')] ?? '')
	}
	const helperPath = join(data, 'installed-helper')
	await writeFile(helperPath, 'old helper')
	const u = createUpdater({autoCheck: false, appDir: join(data, 'app'), dataDir: data, currentVersion: current, run, fetchImpl, helperPath, installerCheck: true, ...opts})
	return {u, data, file, calls, call: (name, input) => u.procedures[name].run(input)}
}

const STABLE = `curl -fsSL ${REPO_RAW}/main/install.sh | OMARCHY_SERVER_FROM_APP=1 OMARCHY_SERVER_PORT=7780 bash`
const PRE = `curl -fsSL ${REPO_RAW}/prerelease/install.sh | OMARCHY_SERVER_BRANCH=prerelease OMARCHY_SERVER_FROM_APP=1 OMARCHY_SERVER_PORT=7780 bash`

test('the reinstall command keeps the pre-release channel before any update check', async () => {
	for (const installerCheck of [true, false]) {
		const {call} = await setup({channel: 'prerelease', installerCheck})
		assert.equal((await call('system.installerStatus')).command, PRE)
	}
	assert.equal((await (await setup()).call('system.installerStatus')).command, STABLE)
})

test('installer hints keep the pre-release channel too', async () => {
	const {call} = await setup({channel: 'prerelease'})
	assert.ok((await call('system.checkUpdate')).releaseNotes.includes(`curl -fsSL ${REPO_RAW}/prerelease/install.sh | OMARCHY_SERVER_BRANCH=prerelease bash`))

	const data = join(dir, 'failed')
	await mkdir(data)
	await writeFile(join(data, 'update-channel'), 'prerelease\n')
	await writeFile(join(data, 'update.json'), JSON.stringify({running: true, target: '1.1.0'}))
	const u = createUpdater({autoCheck: false, appDir: '/app', dataDir: data, currentVersion: '1.0.5', run: async () => ''})
	assert.match((await u.procedures['system.updateStatus'].run()).error, /prerelease\/install\.sh \| OMARCHY_SERVER_BRANCH=prerelease bash/)
})

test('a source outside GitHub gets the branch in its reinstall command', async () => {
	const origin = 'https://gitlab.com/group/server.git'
	const {call, data} = await setup({channel: 'prerelease', origin})
	assert.equal((await call('system.installerStatus')).command, `OMARCHY_SERVER_REPO='${origin}' OMARCHY_SERVER_BRANCH=prerelease OMARCHY_SERVER_FROM_APP=1 OMARCHY_SERVER_PORT=7780 bash '${join(data, 'app', 'install.sh')}'`)
})

test('choosing a channel saves it and moves update checks and the reinstall command with it', async () => {
	const {u, call, file} = await setup()
	assert.equal(await call('system.getReleaseChannel'), 'stable')
	assert.equal((await call('system.checkUpdate')).available, false)
	assert.equal((await call('system.installerStatus')).command, STABLE)

	assert.equal(await call('system.setReleaseChannel', {channel: 'prerelease'}), true)
	assert.equal(await readFile(file, 'utf8'), 'prerelease\n')
	assert.equal(await call('system.getReleaseChannel'), 'prerelease')
	assert.equal((await call('system.installerStatus')).command, PRE)
	assert.equal((await call('system.checkUpdate')).version, '1.1.0')
	assert.equal(u.updateWaiting(), '1.1.0')

	await call('system.setReleaseChannel', {channel: 'stable'})
	await assert.rejects(readFile(file), {code: 'ENOENT'})
	assert.equal(u.updateWaiting(), null)
	assert.equal((await call('system.installerStatus')).command, STABLE)
	assert.equal((await call('system.checkUpdate')).available, false)
})

test('an update check that was running when the channel changed answers for the new channel', async () => {
	let release
	const gate = new Promise((r) => (release = r))
	const fetchImpl = async (url) => {
		const pre = String(url).includes('/prerelease/')
		if (!pre) await gate
		return new Response(String(url).includes('package.json') ? JSON.stringify({version: pre ? '1.1.0' : '1.0.5'}) : '')
	}
	const {u, call} = await setup({fetchImpl})
	const pending = call('system.checkUpdate')
	await new Promise((r) => setTimeout(r, 30))
	await call('system.setReleaseChannel', {channel: 'prerelease'})
	release()
	assert.equal((await pending).channel, 'prerelease')
	assert.equal(u.updateWaiting(), '1.1.0')
})

test('unknown channels, a missing pre-release branch, and local copies are refused', async () => {
	const {call, file} = await setup({versions: {main: '1.0.5'}})
	await assert.rejects(call('system.setReleaseChannel', {channel: 'beta'}), /stable or the pre-release/)
	await assert.rejects(call('system.setReleaseChannel', {channel: 'prerelease'}), /no pre-release channel/)
	await assert.rejects(readFile(file), {code: 'ENOENT'})

	const other = await setup({origin: 'https://gitlab.com/group/server.git', versions: {main: '1.0.5'}})
	await assert.rejects(other.call('system.setReleaseChannel', {channel: 'prerelease'}), /no pre-release channel/)

	const offline = await setup({fetchImpl: async () => new Response('', {status: 503})})
	await assert.rejects(offline.call('system.setReleaseChannel', {channel: 'prerelease'}), /Couldn’t reach the pre-release channel/)

	const local = await setup({sourceDir: '/src'})
	assert.equal(await local.call('system.getReleaseChannel'), null)
	await assert.rejects(local.call('system.setReleaseChannel', {channel: 'prerelease'}), /local copy/)
})

test('the channel cannot change while an update runs', async () => {
	let release
	const gate = new Promise((r) => (release = r))
	const run = async (cmd, args) => {
		if (args.includes('get-url')) return 'https://github.com/MyOwnDataCenter/server.git\n'
		if (args.includes('fetch')) {
			await gate
			throw new Error('stop')
		}
		return ''
	}
	const {call} = await setup({channel: 'prerelease', run})
	await call('system.update')
	await assert.rejects(call('system.setReleaseChannel', {channel: 'stable'}), /update is running/)
	release()
	for (let i = 0; i < 100 && (await call('system.updateStatus')).running; i++) await new Promise((r) => setTimeout(r, 10))
	assert.equal(await call('system.setReleaseChannel', {channel: 'stable'}), true)
})

const gated = () => {
	let open
	const wait = new Promise((r) => (open = r))
	return {wait, open}
}
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms))

test('an update keeps the branch it checked when the channel file changes underneath', async () => {
	const gate = gated()
	const fetched = []
	let heads = 0
	const run = async (cmd, args) => {
		if (args.includes('get-url')) return 'https://github.com/MyOwnDataCenter/server.git\n'
		if (args.includes('rev-parse') && ++heads === 2) await gate.wait
		if (args.includes('fetch')) {
			fetched.push(args.at(-1))
			throw new Error('stop')
		}
		return ''
	}
	const {call, file} = await setup({channel: 'prerelease', run})
	await call('system.update')
	await rm(file)
	await call('system.getReleaseChannel')
	gate.open()
	for (let i = 0; i < 100 && (await call('system.updateStatus')).running; i++) await pause(5)
	assert.deepEqual(fetched, ['+refs/heads/prerelease:refs/remotes/origin/prerelease'])
})

test('a fetch left over from the old channel does not stand in for the new one', async () => {
	const gate = gated()
	const have = new Set()
	const run = async (cmd, args) => {
		if (args.includes('get-url')) return 'https://gitlab.com/group/server.git\n'
		if (args.includes('ls-remote')) return `abc\t${args.at(-1)}\n`
		if (args.includes('fetch')) {
			const branch = args.at(-1).split('/').at(-1)
			if (branch === 'main') await gate.wait
			have.add(branch)
			return ''
		}
		if (args.includes('show')) {
			const [tree, path] = args.at(-1).split(':')
			const branch = tree.replace('origin/', '')
			if (!have.has(branch)) throw new Error('not fetched')
			return path === 'package.json' ? JSON.stringify({version: branch === 'main' ? '1.0.5' : '1.1.0'}) : ''
		}
		return ''
	}
	const {call} = await setup({run})
	const stale = call('system.checkUpdate')
	await pause()
	await call('system.setReleaseChannel', {channel: 'prerelease'})
	gate.open()
	assert.equal((await stale).version, '1.1.0')
	assert.ok(have.has('prerelease'))
})

test('a local copy ignores a leftover channel file', async () => {
	const src = join(dir, 'src')
	await mkdir(src)
	await writeFile(join(src, 'package.json'), JSON.stringify({version: '1.0.5'}))
	const {call} = await setup({channel: 'prerelease', sourceDir: src})
	const checked = await call('system.checkUpdate')
	assert.equal(checked.channel, 'stable')
	assert.equal(checked.name, 'MODC 1.0.5')
})

test('install.sh follows the saved channel unless a branch is named', {skip: process.platform !== 'linux'}, async () => {
	const script = await read('install.sh')
	const block = script.slice(script.indexOf('# -- modc-channel-start --'), script.indexOf('# -- modc-channel-end --'))
	assert.ok(script.indexOf('follow_channel "$@"') > 0 && script.indexOf('follow_channel "$@"') < script.indexOf('need=()'))
	const origin = join(dir, 'origin')
	await exec('git', ['init', '-q', '-b', 'prerelease', origin])
	await writeFile(join(origin, 'install.sh'), 'echo "handed off $OMARCHY_SERVER_BRANCH $*"; exit 7\n')
	await git(origin, 'add', '.')
	await git(origin, 'commit', '-q', '-m', 'pre')
	const base = join(dir, 'base')
	await mkdir(join(base, 'omarchyd'), {recursive: true})
	const body = `set -euo pipefail
say() { echo "$*"; }
die() { echo "$*" >&2; exit 1; }
${script.match(/^trim_env\(\).*$/m)[0]}
BRANCH="\${OMARCHY_SERVER_BRANCH:-main}"
${block}
follow_channel --zfs
echo "stayed $BRANCH"`
	const go = (env = {}) => spawnSync('bash', ['-c', body], {encoding: 'utf8', env: {...process.env, BASE: base, REPO: `file://${origin}`, OMARCHY_SERVER_BRANCH: '', ...env}})

	assert.equal(go().stdout, 'stayed main\n')
	await writeFile(join(base, 'omarchyd', 'update-channel'), '')
	assert.equal(go().stdout, 'stayed main\n')
	await writeFile(join(base, 'omarchyd', 'update-channel'), 'prerelease\n')
	const handed = go()
	assert.match(handed.stdout, /handed off prerelease --zfs/)
	assert.doesNotMatch(handed.stdout, /stayed/)
	assert.equal(handed.status, 7)
	assert.equal(go({OMARCHY_SERVER_BRANCH: 'main'}).stdout, 'stayed main\n')
	assert.equal(go({REPO: origin}).stdout, 'stayed main\n')
	const missing = go({REPO: `file://${join(dir, 'nowhere')}`})
	assert.equal(missing.status, 1)
	assert.match(missing.stderr, /Couldn't download the pre-release installer/)
})

test('Settings offers the update channel with the other update controls', async () => {
	const group = (await read('web/src/screens/Settings.tsx')).match(/<Group title="Software update">[\s\S]*?<\/Group>/)[0]
	assert.match(group, /<UpdateChannelRow\s+disabled=\{updating\}/)
	const row = await read('web/src/UpdateChannelRow.tsx')
	for (const name of ['system.getReleaseChannel', 'system.setReleaseChannel', 'system.checkUpdate', 'system.installerStatus']) assert.ok(row.includes(name), name)
	assert.deepEqual(UPDATE_CHANNELS.map((c) => c.label), ['Stable', 'Pre-release'])
	assert.ok(isUpdateChannel('prerelease') && !isUpdateChannel('beta') && !isUpdateChannel(null))
	assert.match(channelConfirm('prerelease').body, /Nothing installs/)
	assert.match(channelConfirm('stable').body, /Reinstall/)
})
