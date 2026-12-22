import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {gitArgv} from './git-nosign.mjs'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApps, imageName, withoutDuplicates} from '../omarchyd/apps.mjs'

const store = (url, apps) => ({url, meta: {id: url, name: url}, apps})
const ids = (stores) => stores.map((s) => s.apps.map((a) => a.id))

test('an image is named without its registry, tag or digest', () => {
	assert.equal(imageName('lscr.io/linuxserver/jellyfin:10.10@sha256:abc123'), 'linuxserver/jellyfin')
	assert.equal(imageName('docker.io/library/redis:7'), 'redis')
	assert.equal(imageName('localhost:5000/me/app:1'), 'me/app')
	assert.equal(imageName('${IMAGE}'), '')
})

test('the same app in two stores shows once: by id, by name, or by its image when the names agree', () => {
	const first = store('a', [
		{id: 'jellyfin', name: 'Jellyfin', image: 'jellyfin/jellyfin'},
		{id: 'actual', name: 'Actual', image: 'actualbudget/actual-server'},
		{id: 'mosquitto', name: 'Mosquitto', image: 'eclipse-mosquitto'},
		{id: 'metabase', name: 'Metabase', image: 'metabase/metabase'},
		{id: 'brave', name: 'Brave', image: 'me/brave'},
		{id: 'brave-secure', name: 'Brave', image: 'me/brave'},
	])
	const second = store('b', [
		{id: 'jellyfin', name: 'Jellyfin Media', image: 'linuxserver/jellyfin'},
		{id: 'jelly', name: 'Jellyfin', image: 'linuxserver/jellyfin'},
		{id: 'actual-budget', name: 'Actual Budget', image: 'actualbudget/actual-server'},
		{id: 'eclipse-mosquitto', name: 'Eclipse Mosquitto', image: 'cedalo/management-center'},
		{id: 'crowdsec', name: 'CrowdSec', image: 'metabase/metabase'},
		{id: 'gitea', name: 'Gitea', image: 'gitea/gitea'},
		{id: 'nginx-site', name: 'My Site', image: 'nginx'},
		{id: 'other-site', name: 'Other Site', image: 'nginx'},
	])
	assert.deepEqual(ids(withoutDuplicates([first, second])), [
		['jellyfin', 'actual', 'mosquitto', 'metabase', 'brave', 'brave-secure'],
		['crowdsec', 'gitea', 'nginx-site', 'other-site'],
	])
})

test('the copy you installed is the one that shows, even from the second store', () => {
	const first = store('a', [{id: 'uptime-kuma', name: 'Uptime Kuma', image: 'louislam/uptime-kuma'}])
	const second = store('b', [{id: 'uptimekuma', name: 'Uptime Kuma', image: 'louislam/uptime-kuma'}])
	assert.deepEqual(ids(withoutDuplicates([first, second], [{id: 'uptimekuma', store: 'b'}])), [[], ['uptimekuma']])
})

test('importing a Compose file of an app the App Store already has points to that one instead', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'compose-dup-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const repo = join(root, 'store')
	await mkdir(join(repo, 'uptime-kuma'), {recursive: true})
	await writeFile(join(repo, 'omarchy-app-store.yml'), 'id: demo\nname: Demo Store\n')
	await writeFile(join(repo, 'uptime-kuma', 'omarchy-app.yml'), 'manifestVersion: 1\nid: uptime-kuma\nname: Uptime Kuma\nport: 33001\nweb:\n  service: web\n  port: 3001\n')
	await writeFile(join(repo, 'uptime-kuma', 'docker-compose.yml'), 'services:\n  web:\n    image: louislam/uptime-kuma:2\n')
	const git = (...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd: repo, stdio: 'pipe'})
	git('init', '-q', '-b', 'main')
	git('add', '-A')
	git('commit', '-qm', 'init')
	const run = async (cmd, args, opts = {}) => (cmd === 'git' ? execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString() : '')
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, defaultStores: [{url: `file://${repo}`}], systemApps: null, run})
	t.after(() => apps.close())
	const owner = {auth: {userId: 'owner'}}
	await assert.rejects(
		apps.procedures['apps.importCompose'].run({name: 'Uptime Kuma 2', compose: 'services:\n  web:\n    image: louislam/uptime-kuma:2\n    ports: ["3001:3001"]\n'}, owner),
		/Uptime Kuma is already in the App Store \(Demo Store\)\. Install it from there/,
	)
	const ok = await apps.procedures['apps.importCompose'].run({name: 'Homelable', compose: 'services:\n  web:\n    image: ghcr.io/pouzor/homelable-frontend:latest\n    ports: ["3000:80"]\n'}, owner)
	assert.equal(ok.appId, 'homelable')
	await apps.procedures['apps.importCompose'].run({name: 'Homelable', compose: 'services:\n  web:\n    image: ghcr.io/pouzor/homelable-frontend:3\n    ports: ["3000:80"]\n'}, owner)
	const reg = await apps.procedures['appStore.registry'].run()
	assert.equal(reg.flatMap((st) => st.apps).filter((a) => a.id === 'homelable').length, 1)
})
