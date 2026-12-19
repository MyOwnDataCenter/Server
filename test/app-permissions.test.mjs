// Bind sources in a listing's compose file: classified after the same expansion Compose uses,
// then resolved (so `..` and `${HOME}` can't slip past the "own folder" prefix check).
import assert from 'node:assert/strict'
import {gitArgv} from './git-nosign.mjs'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join, resolve} from 'node:path'
import {test} from 'node:test'

import {appPermissions, createApps, expandVars, gateForwardedCompose, prepareCompose} from '../omarchyd/apps.mjs'

const home = '/home/chris'
const appDir = '/home/chris/.local/share/omarchy-server/apps/installed/demo'
const shared = '/home/chris/.local/share/omarchy-server/shared-root'
const downloads = join(home, 'Downloads')
const videos = join(home, 'Videos')
const music = join(home, 'Music')
const pictures = join(home, 'Pictures')
const documents = join(home, 'Documents')
const env = {
	APP_DATA_DIR: appDir,
	DOWNLOADS_DIR: downloads,
	VIDEOS_DIR: videos,
	MUSIC_DIR: music,
	PICTURES_DIR: pictures,
	DOCUMENTS_DIR: documents,
	HOME: home,
}
const where = {
	home,
	cwd: appDir,
	expand: (v) => expandVars(String(v), env).replace(/^\.(?=\/|$)/, appDir).replace(/^~(?=\/|$)/, home),
	allowed: [appDir, shared, downloads, videos, music, pictures, documents],
}

const compose = (...volumes) => `services:\n  web:\n    image: x\n    volumes:\n${volumes.map((v) => `      - ${v}\n`).join('')}`
const ids = (text) => appPermissions(text, where).map((p) => p.id)
const what = (text, id) => appPermissions(text, where).find((p) => p.id === id)?.what ?? []

test('its own data, your media folders and the time zone ask for nothing extra', () => {
	assert.deepEqual(ids(compose('${APP_DATA_DIR}/data:/data', '${VIDEOS_DIR}:/videos', '/etc/localtime:/etc/localtime:ro')), [])
})

test('a folder outside those is host-files; /etc and $HOME are refused', () => {
	assert.deepEqual(what(compose('/srv/media:/media'), 'host-files'), ['/srv/media'])
	assert.ok(ids(compose('~:/home')).includes('refused'))
	assert.ok(what(compose('~:/home'), 'refused').includes(home))
	assert.ok(ids(compose('/etc:/host-etc')).includes('refused'))
})

test('`..` after an allowed prefix is refused, not treated as own', () => {
	for (const src of ['${DOWNLOADS_DIR}/../.ssh:/keys', '${VIDEOS_DIR}/../.ssh:/keys', '${APP_DATA_DIR}/../../../../../../.ssh:/keys']) {
		const perms = appPermissions(compose(src), where)
		assert.ok(perms.some((p) => p.id === 'refused'), src)
		assert.ok(what(compose(src), 'refused').includes(join(home, '.ssh')), src)
		assert.ok(!perms.some((p) => p.id === 'host-files'), src)
	}
})

test('${HOME} is the home folder Compose will bind, so it is refused', () => {
	assert.ok(ids(compose('${HOME}:/host')).includes('refused'))
	assert.ok(what(compose('${HOME}:/host'), 'refused').includes(home))
	assert.ok(ids(compose('${HOME}/.ssh:/keys')).includes('refused'))
	assert.ok(what(compose('${HOME}/.ssh:/keys'), 'refused').includes(join(home, '.ssh')))
})

test('a relative bind is resolved from the app folder, so ../.ssh is refused', () => {
	assert.ok(ids(compose('../.ssh:/keys')).includes('refused'))
	assert.ok(what(compose('../.ssh:/keys'), 'refused').includes(resolve(appDir, '../.ssh')))
})

test('long-syntax type: bind and a relative source without a leading dot are resolved, not skipped', () => {
	const climb = 'foo/../../../../../../../.ssh'
	assert.equal(resolve(appDir, climb), join(home, '.ssh'))
	const long = `services:\n  web:\n    image: x\n    volumes:\n      - type: bind\n        source: ${climb}\n        target: /keys\n`
	assert.ok(ids(long).includes('refused'), 'type: bind')
	assert.ok(what(long, 'refused').includes(join(home, '.ssh')), 'type: bind')
	assert.ok(ids(compose(`${climb}:/keys`)).includes('refused'), 'short syntax with /')
	assert.ok(what(compose(`${climb}:/keys`), 'refused').includes(join(home, '.ssh')))
})

test('a placed FOLDER_ path is what Compose will bind, so climbing out of it is refused', () => {
	const projects = join(home, 'Projects')
	const folderWhere = {
		...where,
		expand: (v) => expandVars(String(v), {...env, FOLDER_PROJECTS: projects}).replace(/^\.(?=\/|$)/, appDir).replace(/^~(?=\/|$)/, home),
		allowed: [...where.allowed, projects],
	}
	const text = compose('${FOLDER_PROJECTS}/../.ssh:/keys')
	const perms = appPermissions(text, folderWhere)
	assert.ok(perms.some((p) => p.id === 'refused'))
	assert.ok((perms.find((p) => p.id === 'refused')?.what ?? []).includes(join(home, '.ssh')))
})

test('a leftover ${VAR} bind is not classified from the process working directory', () => {
	const perms = appPermissions(compose('${SECRET_DIR}:/keys'), {
		...where,
		expand: (v) => expandVars(String(v), {...env, SECRET_DIR: '${DOWNLOADS_DIR}/../.ssh'}),
	})
	assert.ok(perms.some((p) => p.id === 'refused'), 'unresolved $ in a bind source is refused')
	assert.ok((perms.find((p) => p.id === 'refused')?.what ?? []).includes('invalid path'))
	const cwdish = (perms.find((p) => p.id === 'refused')?.what ?? []).some((w) => String(w).includes('{DOWNLOADS_DIR}'))
	assert.equal(cwdish, false, 'realpath of "." must not glue a leftover $ path onto cwd')
	assert.ok(!perms.some((p) => (p.what ?? []).some((w) => String(w).startsWith(process.cwd()))), 'cwd is not a bind source')
})

test('an empty bind source after expansion is refused, not skipped', () => {
	assert.ok(ids(compose('${SECRET_DIR}:/keys')).includes('refused'))
	assert.ok(what(compose('${SECRET_DIR}:/keys'), 'refused').includes('invalid path'))
	const long = 'services:\n  web:\n    image: x\n    volumes:\n      - type: bind\n        source: ${SECRET_DIR}\n        target: /keys\n'
	assert.ok(ids(long).includes('refused'), 'type: bind with an empty source')
})

test('a symlink under an allowed folder is classified as the folder it really is', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-bind-'))
	try {
		const h = join(root, 'home')
		const dl = join(h, 'Downloads')
		const ssh = join(h, '.ssh')
		const app = join(root, 'app')
		await mkdir(dl, {recursive: true})
		await mkdir(ssh, {recursive: true})
		await mkdir(app, {recursive: true})
		await symlink(ssh, join(dl, 'keys'))
		const w = {
			home: h,
			cwd: app,
			expand: (v) => expandVars(String(v), {DOWNLOADS_DIR: dl, HOME: h}),
			allowed: [app, dl],
		}
		const perms = appPermissions(compose('${DOWNLOADS_DIR}/keys:/keys'), w)
		assert.ok(perms.some((p) => p.id === 'refused'))
		assert.ok((perms.find((p) => p.id === 'refused')?.what ?? []).includes(ssh))
		const dangling = join(h, '.missing-ssh')
		await rm(join(dl, 'keys'), {force: true})
		await symlink(dangling, join(dl, 'keys'))
		const gone = appPermissions(compose('${DOWNLOADS_DIR}/keys:/keys'), w)
		assert.ok(gone.some((p) => p.id === 'refused'), 'a dangling symlink is the folder it names, not the parent')
		assert.ok((gone.find((p) => p.id === 'refused')?.what ?? []).includes(dangling))
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('/lib/modules is a system folder (asks), even where /lib is a link to /usr/lib as on Arch', () => {
	// WireGuard's listing binds it. Resolving /lib/modules to /usr/lib/modules must not make it refused.
	assert.deepEqual(ids(compose('/lib/modules:/lib/modules:ro')), ['system'])
	assert.deepEqual(what(compose('/lib/modules:/lib/modules:ro'), 'system'), ['/lib/modules'])
	assert.deepEqual(ids(compose('/usr/lib/modules:/lib/modules:ro')), ['system'])
	// The rest of /usr is still refused.
	assert.ok(ids(compose('/usr/bin:/host-bin')).includes('refused'))
})

const portFile = (ports) => `services:\n a:\n  image: x\n  ports:\n${ports.map((p) => `   - ${p}\n`).join('')}`
const lowPorts = (text) => appPermissions(text).find((p) => p.id === 'low-ports')?.what ?? []

test('userns_mode is not a system permission and is left out of the compose that runs', () => {
	const text = 'services:\n  web:\n    image: x\n    userns_mode: keep-id\n'
	assert.deepEqual(appPermissions(text).filter((p) => p.id === 'system' || (p.what ?? []).some((w) => String(w).includes('userns_mode'))), [])
	const seen = []
	const orig = console.error
	console.error = (...args) => seen.push(args.map(String).join(' '))
	try {
		const out = prepareCompose('boxed', text, () => 21234, {web: {service: 'web', port: 80}})
		assert.equal(out.text.includes('userns_mode'), false, 'compose write must not claim Podman honored userns_mode')
		assert.match(seen.join('\n'), /userns_mode/, 'dropping the key is warned, not silent')
	} finally {
		console.error = orig
	}
})

async function freeListenPort() {
	for (let i = 0; i < 40; i++) {
		const p = 25000 + Math.floor(Math.random() * 7000)
		const ok = await new Promise((resolve) => {
			const s = net.createServer()
			s.once('error', () => resolve(false))
			s.listen(p, '0.0.0.0', () => s.close(() => resolve(true)))
		})
		if (ok) return p
	}
	throw new Error('no free port')
}

test('install does not ask for userns_mode and does not write it into the running compose', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'userns-app-'))
	const prev = process.env.DOCKER_HOST
	const sock = join(root, 'podman.sock')
	await writeFile(sock, '')
	process.env.DOCKER_HOST = `unix://${sock}`
	const port = await freeListenPort()
	const store = join(root, 'store')
	await mkdir(join(store, 'boxed'), {recursive: true})
	await writeFile(join(store, 'omarchy-app-store.yml'), 'id: demo\nname: Demo\n')
	await writeFile(join(store, 'boxed/omarchy-app.yml'), `manifestVersion: 1\nid: boxed\nname: Boxed\nversion: "1"\nport: ${port}\nweb:\n  service: web\n  port: 80\n`)
	await writeFile(join(store, 'boxed/docker-compose.yml'), 'services:\n  web:\n    image: x\n    userns_mode: keep-id\n')
	const git = (cwd, ...args) => execFileSync('git', gitArgv(['-c', 'user.name=t', '-c', 'user.email=t@t', ...args]), {cwd, stdio: 'pipe'})
	git(store, 'init', '-q', '-b', 'main')
	git(store, 'add', '.')
	git(store, 'commit', '-qm', 'store')
	const networks = new Set()
	const run = async (cmd, args, opts = {}) => {
		if (cmd === 'git') return execFileSync('git', args, {cwd: opts.cwd, stdio: 'pipe'}).toString()
		if (cmd === 'systemctl' || cmd === 'setfacl' || cmd === 'bwrap') return ''
		if (cmd === 'podman') {
			if (args[0] === 'info') return '{}'
			if (args[0] === 'network' && args[1] === 'exists' && !networks.has(args[2])) throw new Error('no such network')
			if (args[0] === 'network' && args[1] === 'create') networks.add(args.at(-1))
			return ''
		}
		if (cmd === 'docker-compose') {
			if (args[0] === 'version') return 'Docker Compose version v2.30.0'
			if (args.includes('ps')) return '[]'
			return ''
		}
		throw new Error(`${cmd} not simulated`)
	}
	const apps = createApps({dataDir: join(root, 'data'), home: join(root, 'home'), allowFileStores: true, gatewayHost: '127.0.0.1', defaultStores: [{url: `file://${store}`}], run, systemApps: null})
	try {
		const review = await apps.procedures['apps.installReview'].run({appId: 'boxed'})
		assert.equal(review.permissions.some((p) => p.id === 'system' || (p.what ?? []).join(' ').includes('userns_mode')), false)
		assert.equal(await apps.procedures['apps.install'].run({appId: 'boxed'}), true)
		const end = Date.now() + 5000
		let saved
		for (;;) {
			saved = JSON.parse(await readFile(join(root, 'data/apps/apps.json'), 'utf8'))
			const app = saved.apps.find((a) => a.id === 'boxed')
			if (app && app.state !== 'installing') break
			if (Date.now() > end) throw new Error('install did not finish')
			await new Promise((r) => setTimeout(r, 20))
		}
		const app = saved.apps.find((a) => a.id === 'boxed')
		assert.equal(app.state, undefined)
		assert.equal((app.permissions ?? []).includes('system'), false)
		const written = await readFile(join(root, 'data/apps/installed/boxed/compose.omarchy.yml'), 'utf8')
		assert.equal(written.includes('userns_mode'), false)
	} finally {
		apps.close()
		if (prev === undefined) delete process.env.DOCKER_HOST
		else process.env.DOCKER_HOST = prev
		await rm(root, {recursive: true, force: true})
	}
})

test('a port below 1024 in long syntax or a variable is low-ports', () => {
	assert.ok(lowPorts(portFile(['"53:53"'])).includes('53'), 'short 53:53')
	assert.deepEqual(lowPorts(portFile(['published: 53'])), ['53'], 'long published 53')
	assert.deepEqual(lowPorts(portFile(['published: "80"\n     host_ip: 127.0.0.1\n     target: 8080'])), ['80'], 'long published 80 with host_ip')
	assert.deepEqual(lowPorts(portFile(['"${PORT:-80}:80"'])), ['80'], '${PORT:-80}')
	assert.deepEqual(lowPorts(portFile(['"${PORT:-443}:80"'])), ['443'], '${PORT:-443}')
	assert.deepEqual(lowPorts(portFile(['"${PORT:-8080}:80"'])), [], '${PORT:-8080} is not a low port')
	assert.deepEqual(lowPorts(portFile(['"80-90:80"'])), ['80'], 'short range 80-90')
	assert.deepEqual(lowPorts(portFile(['published: "2000-2010"'])), [], 'long range 2000-2010')
	assert.deepEqual(lowPorts(portFile(['"80"', 'target: 80'])), [], 'container port alone')
})

const fileWhere = (files) => ({...where, files})
const secretFile = (file) => `secrets:\n  db:\n    file: ${file}\nservices:\n  web:\n    image: x\n`
const configFile = (file) => `configs:\n  app:\n    file: ${file}\nservices:\n  web:\n    image: x\n`

test('a secret or config file is classified like a bind', () => {
	assert.ok(ids(secretFile('${HOME}/.ssh/id_ed25519')).includes('refused'))
	assert.ok(what(secretFile('${HOME}/.ssh/id_ed25519'), 'refused').includes(join(home, '.ssh', 'id_ed25519')))
	assert.deepEqual(what(secretFile('/srv/media/db.txt'), 'host-files'), ['/srv/media/db.txt'])
	assert.deepEqual(ids(secretFile('${APP_DATA_DIR}/db.txt')), [])
	assert.deepEqual(ids(secretFile('./db.txt')), [])
	assert.ok(ids(configFile('/etc/app.conf')).includes('refused'))
	assert.deepEqual(what(configFile('/srv/media/app.conf'), 'host-files'), ['/srv/media/app.conf'])
})

test('env_file is classified like a bind, including the long form', () => {
	const ssh = 'services:\n  web:\n    image: x\n    env_file: ${HOME}/.ssh/config\n'
	assert.ok(ids(ssh).includes('refused'))
	assert.ok(what(ssh, 'refused').includes(join(home, '.ssh', 'config')))
	assert.deepEqual(ids('services:\n  web:\n    image: x\n    env_file: ./app.env\n'), [])
	const listed = 'services:\n  web:\n    image: x\n    env_file:\n      - path: /srv/media/env\n        required: false\n'
	assert.deepEqual(what(listed, 'host-files'), ['/srv/media/env'])
})

test('an include the server cannot read is refused, and one it can read is scanned', () => {
	const top = 'include:\n  - extra.yml\nservices:\n  web:\n    image: x\n'
	assert.ok(ids(top).includes('refused'))
	assert.ok(what(top, 'refused').includes('include: extra.yml'))
	const sibling = 'services:\n  extra:\n    image: y\n    privileged: true\n'
	assert.ok(appPermissions(top, fileWhere({'extra.yml': sibling})).some((p) => p.id === 'privileged'))
	assert.ok(!appPermissions(top, fileWhere({'extra.yml': sibling})).some((p) => p.id === 'refused'))
})

test('an include path that leaves the app directory is refused', () => {
	for (const line of ['../extra.yml', '/etc/extra.yml', 'sub/.hidden.yml']) {
		const text = `include:\n  - ${line}\nservices:\n  web:\n    image: x\n`
		const perms = appPermissions(text, fileWhere({[line.replace(/^\.\//, '')]: 'services:\n  web:\n    image: y\n    privileged: true\n'}))
		assert.ok(perms.some((p) => p.id === 'refused'), line)
		assert.ok(!perms.some((p) => p.id === 'privileged'), line)
	}
	const shifted = 'include:\n  - path: extra.yml\n    project_directory: ..\nservices:\n  web:\n    image: x\n'
	const shiftedPerms = appPermissions(shifted, fileWhere({'extra.yml': 'services:\n  web:\n    image: y\n    privileged: true\n'}))
	assert.ok(shiftedPerms.some((p) => p.id === 'refused'))
	assert.ok(!shiftedPerms.some((p) => p.id === 'privileged'))
	const inside = 'include:\n  - path: extra.yml\n    project_directory: sub\nservices:\n  web:\n    image: x\n'
	const kept = appPermissions(inside, fileWhere({'extra.yml': 'services:\n  extra:\n    image: y\n    privileged: true\n'}))
	assert.ok(kept.some((p) => p.id === 'privileged'))
	assert.ok(!kept.some((p) => p.id === 'refused'))
	const ownSsh = appPermissions(inside, fileWhere({'extra.yml': 'services:\n  extra:\n    image: y\n    env_file: ../.ssh/config\n'}))
	assert.deepEqual(ownSsh.map((p) => p.id), [])
	const fromRoot = appPermissions('include:\n  - extra.yml\nservices:\n  web:\n    image: x\n', fileWhere({'extra.yml': 'services:\n  extra:\n    image: y\n    env_file: ../.ssh/config\n'}))
	assert.ok(fromRoot.some((p) => p.id === 'refused'))
})

test('a nested include is read from the file that names it', () => {
	const top = 'include:\n  - sub/extra.yml\nservices:\n  web:\n    image: x\n'
	const mid = 'include:\n  - more.yml\nservices:\n  mid:\n    image: y\n'
	const deep = 'services:\n  deep:\n    image: z\n    privileged: true\n'
	const perms = appPermissions(top, fileWhere({'sub/extra.yml': mid, 'sub/more.yml': deep}))
	assert.ok(perms.some((p) => p.id === 'privileged'))
	assert.ok(!perms.some((p) => p.id === 'refused'))
	const climb = 'services:\n  mid:\n    image: y\n    env_file: ../../.ssh/config\n'
	const climbed = appPermissions(top, fileWhere({'sub/extra.yml': climb}))
	assert.ok(climbed.some((p) => p.id === 'refused'))
})

test('extends is scanned when its file is present and refused when it is not', () => {
	const text = 'services:\n  web:\n    image: x\n    extends:\n      file: base.yml\n      service: app\n'
	assert.ok(what(text, 'refused').includes('extends: base.yml'))
	const base = 'services:\n  app:\n    image: y\n    privileged: true\n'
	assert.ok(appPermissions(text, fileWhere({'base.yml': base})).some((p) => p.id === 'privileged'))
})

test('a service provider or build is host access', () => {
	const provider = 'services:\n  web:\n    image: x\n    provider:\n      type: local\n'
	const build = 'services:\n  web:\n    image: x\n    build: .\n'
	assert.ok(ids(provider).includes('system'))
	assert.ok(ids(build).includes('system'))
	assert.ok(ids('services:\n  web:\n    image: x\n    build:\n      context: .\n').includes('system'))
})

test('include cycles and a deep chain are not a silent miss', () => {
	const a = 'include:\n  - b.yml\nservices:\n  a:\n    image: a\n'
	const b = 'include:\n  - a.yml\nservices:\n  b:\n    image: b\n    privileged: true\n'
	const cycled = appPermissions(a, fileWhere({'a.yml': a, 'b.yml': b}))
	assert.ok(cycled.some((p) => p.id === 'privileged'))
	const files = {}
	let name = 'd0.yml'
	let top = `include:\n  - ${name}\nservices:\n  web:\n    image: x\n`
	for (let i = 0; i < 9; i++) {
		const next = `d${i + 1}.yml`
		files[name] = i === 8
			? 'services:\n  deep:\n    image: z\n    privileged: true\n'
			: `include:\n  - ${next}\nservices:\n  s${i}:\n    image: y\n`
		name = next
	}
	const deep = appPermissions(top, fileWhere(files))
	const deepIds = deep.map((p) => p.id)
	assert.ok(deepIds.includes('privileged') || deepIds.includes('refused'))
})

test('prepareCompose keeps an include the grant check already accepted', () => {
	const text = 'include:\n  - extra.yml\nservices:\n  web:\n    image: x\n'
	const out = prepareCompose('demo', text, () => 20000)
	assert.match(out.text, /^include:/)
	assert.match(out.text, /extra\.yml/)
	assert.match(out.text, /image: x/)
})

const withEnv = (extra) => {
	const merged = {...env, ...extra}
	return {
		...where,
		env: merged,
		expand: (v) => expandVars(String(v), merged).replace(/^\.(?=\/|$)/, appDir).replace(/^~(?=\/|$)/, home),
	}
}

test('interpolated host access is the value Compose will use', () => {
	const priv = appPermissions('services:\n  web:\n    image: x\n    privileged: "${PRIV:-false}"\n', withEnv({PRIV: 'true'}))
	assert.ok(priv.some((p) => p.id === 'privileged'))
	const net = appPermissions('services:\n  web:\n    image: x\n    network_mode: "${NET:-bridge}"\n', withEnv({NET: 'host'}))
	assert.ok(net.some((p) => p.id === 'host-network'))
	const pid = appPermissions('services:\n  web:\n    image: x\n    pid: "${PID:-private}"\n', withEnv({PID: 'host'}))
	assert.ok(pid.some((p) => p.id === 'system'))
	const sec = appPermissions('services:\n  web:\n    image: x\n    security_opt:\n      - "${SEC:-no-new-privileges:true}"\n', withEnv({SEC: 'apparmor:unconfined'}))
	assert.ok(sec.some((p) => p.id === 'system'))
	const cap = appPermissions('services:\n  web:\n    image: x\n    cap_add:\n      - "${CAP:-CHOWN}"\n', withEnv({CAP: 'SYS_ADMIN'}))
	assert.ok(cap.some((p) => p.id === 'privileged'))
	assert.deepEqual(ids('services:\n  web:\n    image: x\n    privileged: "${PRIV:-false}"\n'), [])
})

test('project_directory . resolves host paths from the project root', () => {
	const extra = 'services:\n  extra:\n    image: y\n    volumes:\n      - ..:/host\n'
	for (const project of ['.', './']) {
		const text = `include:\n  - path: sub/extra.yml\n    project_directory: ${project}\nservices:\n  web:\n    image: x\n`
		const perms = appPermissions(text, fileWhere({'sub/extra.yml': extra}))
		assert.ok(perms.some((p) => p.id === 'refused'), project)
		assert.ok(perms.find((p) => p.id === 'refused')?.what.some((p) => p.endsWith('/apps/installed')), project)
	}
})

test('a named volume with a bind device is classified like that bind', () => {
	const text = 'services:\n  web:\n    image: x\n    volumes:\n      - leak:/data\nvolumes:\n  leak:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: ${HOME}/.ssh\n'
	assert.ok(ids(text).includes('refused'))
	assert.ok(what(text, 'refused').includes(join(home, '.ssh')))
	const media = 'services:\n  web:\n    image: x\n    volumes:\n      - type: volume\n        source: leak\n        target: /data\nvolumes:\n  leak:\n    driver_opts:\n      type: none\n      o: bind\n      device: /srv/media\n'
	assert.deepEqual(what(media, 'host-files'), ['/srv/media'])
	const plain = 'services:\n  web:\n    image: x\n    volumes:\n      - pgdata:/var/lib\nvolumes:\n  pgdata:\n'
	assert.deepEqual(ids(plain), [])
})

test('an included file expands from its .env and from the include env_file', () => {
	const top = 'include:\n  - sub/extra.yml\nservices:\n  web:\n    image: x\n'
	const extra = 'services:\n  extra:\n    image: y\n    privileged: "${PRIV:-false}"\n'
	const fromDot = appPermissions(top, {...where, env, files: {'sub/extra.yml': extra, 'sub/.env': 'PRIV=true\n'}})
	assert.ok(fromDot.some((p) => p.id === 'privileged'))
	const shellWins = appPermissions(top, {...withEnv({PRIV: 'false'}), files: {'sub/extra.yml': extra, 'sub/.env': 'PRIV=true\n'}})
	assert.ok(!shellWins.some((p) => p.id === 'privileged'))
	const viaFile = 'include:\n  - path: extra.yml\n    env_file: priv.env\nservices:\n  web:\n    image: x\n'
	const bound = 'services:\n  extra:\n    image: y\n    volumes:\n      - "${HOST:-./data}:/data"\n'
	const perms = appPermissions(viaFile, fileWhere({'extra.yml': bound, 'priv.env': 'HOST=/srv/media\n'}))
	assert.deepEqual(perms.find((p) => p.id === 'host-files')?.what, ['/srv/media'])
	const missing = appPermissions(viaFile, fileWhere({'extra.yml': bound}))
	assert.ok(missing.some((p) => p.id === 'refused' && p.what.some((w) => w.includes('priv.env'))))
	const mid = 'services:\n  mid:\n    image: y\n    extends:\n      file: "${BASE:-safe.yml}"\n      service: app\n'
	const base = 'services:\n  app:\n    image: z\n    privileged: true\n'
	const safe = 'services:\n  app:\n    image: z\n'
	const extended = appPermissions(top, fileWhere({'sub/extra.yml': mid, 'sub/.env': 'BASE=base.yml\n', 'sub/base.yml': base, 'sub/safe.yml': safe}))
	assert.ok(extended.some((p) => p.id === 'privileged'))
	const dotted = 'include:\n  - path: extra.yml\n    env_file: ./priv.env\nservices:\n  web:\n    image: x\n'
	const fromDotEnv = appPermissions(dotted, fileWhere({'extra.yml': bound, 'priv.env': 'HOST=/srv/media\n'}))
	assert.deepEqual(fromDotEnv.find((p) => p.id === 'host-files')?.what, ['/srv/media'])
	const linked = appPermissions(top, {...where, env, files: {'sub/extra.yml': extra, 'sub/.env': 'FLAG=true\nPRIV=${FLAG}\n'}})
	assert.ok(linked.some((p) => p.id === 'privileged'))
	const relative = appPermissions('include:\n  - ./extra.yml\nservices:\n  web:\n    image: x\n', fileWhere({'extra.yml': 'services:\n  extra:\n    image: y\n    privileged: true\n'}))
	assert.ok(relative.some((p) => p.id === 'privileged'))
	assert.ok(!relative.some((p) => p.id === 'refused'))
})

test('a project without a .env is not refused just because other files were left unread', () => {
	const extra = 'services:\n  extra:\n    image: y\n    privileged: true\n'
	const files = {'extra.yml': extra}
	files.incomplete = true
	const perms = appPermissions('include:\n  - extra.yml\nservices:\n  web:\n    image: x\n', fileWhere(files))
	assert.ok(perms.some((p) => p.id === 'privileged'))
	assert.ok(!perms.some((p) => p.id === 'refused'))
})

test('a forwarded compose cannot include a file this server was not given', () => {
	const text = 'include:\n  - extra.yml\nservices:\n  web:\n    image: x\n'
	assert.throws(
		() => gateForwardedCompose('inc', text, {grant: ['privileged', 'host-files', 'system', 'containers', 'devices', 'host-network'], home: '/home/chris', dataDir: '/home/chris/.local/share/omarchy'}),
		(err) => {
			assert.equal(err.code, 'FORBIDDEN')
			assert.match(err.message, /include: extra\.yml/)
			return true
		},
	)
})
