import assert from 'node:assert/strict'
import {gitArgv} from './git-nosign.mjs'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import YAML from 'yaml'

import {createApps} from '../omarchyd/apps.mjs'
import {convertRuntipiApp, rawBase} from '../omarchyd/runtipi-store.mjs'

const JELLYFIN = {
	config: {name: 'Jellyfin', available: true, port: 8091, id: 'jellyfin', version: '10.10', categories: ['media'], short_desc: 'A media server', author: 'jellyfin.org', website: 'https://jellyfin.org/', form_fields: [], supported_architectures: ['arm64', 'amd64'], created_at: 1691943801422},
	compose: `version: '3.7'
services:
  jellyfin:
    image: lscr.io/linuxserver/jellyfin:10.10
    container_name: jellyfin
    volumes:
      - \${APP_DATA_DIR}/data/config:/config
      - \${ROOT_FOLDER_HOST}/media/data:/media/data
      - \${ROOT_FOLDER_HOST}/media/data/music:/music
    environment:
      - TZ=\${TZ}
      - JELLYFIN_PublishedServerUrl=\${APP_PROTOCOL:-http}://\${APP_DOMAIN}/
    restart: unless-stopped
    ports:
      - \${APP_PORT}:8096
    networks:
      - tipi_main_network
    labels:
      traefik.enable: true
      traefik.http.routers.jellyfin.rule: Host(\`\${APP_DOMAIN}\`)
      runtipi.managed: true
networks:
  tipi_main_network:
    external: true
`,
}
const NOTES = {
	config: {name: 'Notes', available: true, port: 8700, id: 'notes', version: '2', categories: ['development'], short_desc: 'Notes', author: 'x', form_fields: [
		{type: 'random', label: 'DB password', env_variable: 'NOTES_DB_PASSWORD', min: 40, required: true},
		{type: 'password', label: 'Password', env_variable: 'NOTES_PASSWORD', required: true},
		{type: 'text', label: 'Username', env_variable: 'NOTES_USER', required: true},
		{type: 'text', label: 'Theme', env_variable: 'NOTES_THEME', default: 'dark'},
	]},
	compose: `services:
  notes:
    image: example/notes:2
    environment:
      DB: postgres://n:\${NOTES_DB_PASSWORD}@notes-db/n
      USER: \${NOTES_USER}
      PASS: \${NOTES_PASSWORD}
      THEME: \${NOTES_THEME}
      LOG: \${NOTES_LOG:-info}
    x-runtipi:
      is_main: true
      internal_port: 3000
  notes-db:
    image: postgres:16
    container_name: notes-database
    healthcheck:
      test: pg_isready -U $$POSTGRES_USER
`,
}

test('a Runtipi app becomes a listing: its web port, no Traefik or Runtipi network, your folders by what they hold', () => {
	const out = convertRuntipiApp(JELLYFIN.config, JELLYFIN.compose, {iconBase: 'https://raw.githubusercontent.com/runtipi/runtipi-appstore/HEAD', arch: 'amd64'})
	assert.deepEqual(out.listing.web, {service: 'jellyfin', port: 8096})
	assert.equal(out.listing.port, 8091)
	assert.equal(out.listing.category, 'media')
	assert.equal(out.listing.icon, 'https://raw.githubusercontent.com/runtipi/runtipi-appstore/HEAD/apps/jellyfin/metadata/logo.jpg')
	assert.equal(out.listing.unsupported, undefined)
	assert.equal(out.listing.addedAt, '2023-08-13T16:23:21.422Z')
	const c = YAML.parse(out.compose)
	const svc = c.services.jellyfin
	assert.equal(c.networks, undefined)
	assert.equal(svc.labels, undefined)
	assert.equal(svc.ports, undefined, 'the web port is published by this server, behind sign-in')
	assert.equal(svc.container_name, undefined)
	assert.deepEqual(svc.volumes, ['${APP_DATA_DIR}/data/config:/config', '${HOME}/Media/data:/media/data', '${MUSIC_DIR}:/music'])
	assert.ok(svc.environment.includes('JELLYFIN_PublishedServerUrl=http://${APP_DOMAIN}/'))
	assert.equal(out.exports, '')
})

test('Runtipi settings: random ones are this app’s own secrets, one password is its shown password, defaults are kept', () => {
	const out = convertRuntipiApp(NOTES.config, NOTES.compose, {arch: 'amd64'})
	assert.equal(out.listing.unsupported, undefined)
	assert.equal(out.listing.deterministicPassword, true)
	assert.equal(out.listing.defaultUsername, 'admin')
	assert.equal(out.listing.category, 'developer')
	assert.deepEqual(out.listing.web, {service: 'notes', port: 3000})
	assert.match(out.exports, /derive_entropy "app-notes-NOTES_DB_PASSWORD"/)
	assert.match(out.exports, /export NOTES_DB_PASSWORD="\$\{v:0:40\}"/)
	assert.match(out.exports, /export NOTES_PASSWORD="\$APP_PASSWORD"/)
	assert.match(out.exports, /export NOTES_USER=admin/)
	assert.match(out.exports, /export NOTES_THEME='dark'/)
	const c = YAML.parse(out.compose)
	assert.equal(c.services.notes['x-runtipi'], undefined)
	assert.deepEqual(c.services['notes-db'].networks, {default: {aliases: ['notes-database']}})
})

test('a Runtipi app that needs settings or another processor is listed but says why it can’t install', () => {
	const needs = convertRuntipiApp({...NOTES.config, form_fields: [{type: 'email', label: 'Admin email', env_variable: 'ADMIN_EMAIL', required: true}]}, 'services:\n  a:\n    image: x\n    environment:\n      - E=${ADMIN_EMAIL}\n      - F=${SOMETHING_ELSE}\n', {arch: 'amd64'})
	assert.match(needs.listing.unsupported, /Admin email, the SOMETHING_ELSE setting/)
	const arm = convertRuntipiApp({...JELLYFIN.config, supported_architectures: ['arm64']}, JELLYFIN.compose, {arch: 'amd64'})
	assert.match(arm.listing.unsupported, /processor/)
	assert.equal(convertRuntipiApp({...JELLYFIN.config, available: false}, JELLYFIN.compose), null)
	assert.equal(convertRuntipiApp({...JELLYFIN.config, id: '../x'}, JELLYFIN.compose), null)
	assert.equal(rawBase('https://github.com/runtipi/runtipi-appstore'), 'https://raw.githubusercontent.com/runtipi/runtipi-appstore/HEAD')
})

const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'}).toString()

test('adding a Runtipi-style store lists its apps, and a new commit (an app removed) shows after a refresh', async (t) => {
	const root = await realpath(await mkdtemp(join(os.tmpdir(), 'runtipi-store-')))
	t.after(() => rm(root, {recursive: true, force: true}))
	const repo = join(root, 'appstore')
	for (const a of [JELLYFIN, NOTES]) {
		await mkdir(join(repo, 'apps', a.config.id, 'metadata'), {recursive: true})
		await writeFile(join(repo, 'apps', a.config.id, 'config.json'), JSON.stringify(a.config))
		await writeFile(join(repo, 'apps', a.config.id, 'docker-compose.yml'), a.compose)
	}
	await writeFile(join(repo, 'README.md'), 'store\n')
	git(root, 'init', '-q', '-b', 'main', repo)
	git(repo, 'add', '-A')
	git(repo, 'commit', '-qm', 'init')
	const run = async (cmd, args, opts = {}) => (cmd === 'git' ? execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString() : '')
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, defaultStores: [], systemApps: null, run})
	t.after(() => apps.close())

	const url = `file://${repo}`
	await apps.procedures['appStore.addRepository'].run({url})
	const reg = await apps.procedures['appStore.registry'].run()
	const store = reg.find((r) => r.url === url)
	assert.equal(store.meta.name, `Runtipi: ${repo.split('/').slice(-2).join('/')}`)
	assert.deepEqual(store.apps.map((a) => a.id).sort(), ['jellyfin', 'notes'])
	const detail = await apps.procedures['appStore.app'].run({appId: 'notes'})
	assert.equal(detail.deterministicPassword, true)
	assert.equal(detail.unsupported, undefined)

	git(repo, 'rm', '-rq', 'apps/notes')
	git(repo, 'commit', '-qm', 'drop notes')
	await apps.procedures['appStore.refresh'].run()
	const after = (await apps.procedures['appStore.registry'].run()).find((r) => r.url === url)
	assert.deepEqual(after.apps.map((a) => a.id), ['jellyfin'])
	assert.equal(await readFile(join(root, 'appstore', 'README.md'), 'utf8'), 'store\n')
})
