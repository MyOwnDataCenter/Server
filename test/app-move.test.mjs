import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, mkdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createApps} from '../omarchyd/apps.mjs'
import {appMoveId, archiveOwnerMode, composeFacts, envForArchive, outsideBinds, packArchive, packOwnedArchive, relayFile, readChunk, tarReadDenied, unpackArchive, unsafeArchiveMember, writeChunk} from '../omarchyd/appMove.mjs'

const repo = new URL('..', import.meta.url).pathname

test('archive members stay inside the app, its volumes, and the sidecars', () => {
	assert.equal(appMoveId('notes'), 'notes')
	assert.equal(appMoveId('../notes'), null)
	assert.equal(unsafeArchiveMember('notes/hello.txt', 'notes'), false)
	assert.equal(unsafeArchiveMember('volumes/pgdata.tar', 'notes'), false)
	assert.equal(unsafeArchiveMember('record.json', 'notes'), false)
	assert.equal(unsafeArchiveMember('notes/../../etc/passwd', 'notes'), true)
	assert.equal(unsafeArchiveMember('/etc/passwd', 'notes'), true)
	const facts = composeFacts(`
services:
  web:
    volumes:
      - pgdata:/var/lib/postgresql/data
      - /srv/media:/media
      - \${APP_DATA_DIR}/data:/data
      - type: volume
        source: extra
        target: /extra
`)
	assert.deepEqual(facts.named, ['pgdata', 'extra'])
	assert.deepEqual(outsideBinds(facts.binds, '/var/lib/apps/notes'), ['/srv/media'])
	const env = envForArchive('APP_PASSWORD: ${APP_PASSWORD}\nHOME: ${HOME}\n', {APP_PASSWORD: 'secret', HOME: '/home/joseph', APP_DATA_DIR: '/var/lib/apps/notes'}, '/var/lib/apps/notes')
	assert.equal(env.APP_PASSWORD, 'secret')
	assert.equal(env.HOME, undefined)
	assert.equal(env.APP_DATA_DIR, undefined)
})

test('container-owned files are packed again inside podman unshare', async () => {
	const calls = []
	const denied = Object.assign(new Error('tar: secret: Cannot open: Permission denied'), {stderr: 'Permission denied'})
	let stamped = false
	const used = await packOwnedArchive({
		file: '/tmp/notes.tar.gz',
		appDirParent: '/apps',
		appId: 'notes',
		stage: '/stage',
		run: async (cmd, args) => {
			calls.push([cmd, ...args])
			if (!stamped) throw denied
		},
		onDenied: async () => {
			stamped = true
		},
		unshare: async (cmd, args) => {
			calls.push(['unshare', cmd, ...args])
		},
	})
	assert.equal(used, true)
	assert.equal(stamped, true)
	assert.equal(calls[0][0], 'tar')
	assert.equal(calls[1][0], 'unshare')
	assert.equal(calls[1][2], '--numeric-owner')
	assert.equal(tarReadDenied(denied), true)
	assert.equal(tarReadDenied(new Error('disk full')), false)
	const root = await mkdtemp(join(tmpdir(), 'app-move-owners-'))
	try {
		const stage = join(root, 'stage')
		await mkdir(stage)
		await writeFile(join(stage, 'record.json'), JSON.stringify({archiveOwners: 'podman-namespace', name: 'Notes'}))
		const file = join(root, 'notes.tar.gz')
		execFileSync('tar', ['-czf', file, '-C', stage, 'record.json'])
		assert.equal(await archiveOwnerMode(file), 'podman-namespace')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a copy round-trips in pieces and a path outside the app is refused', async () => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-'))
	try {
		const src = join(root, 'src.bin')
		const dest = join(root, 'dest.bin')
		const payload = Buffer.alloc(300_000, 7)
		await writeFile(src, payload)
		await writeFile(dest, Buffer.alloc(0))
		await relayFile({
			size: payload.length,
			read: (offset, length) => readChunk(src, offset, length),
			write: (offset, data) => writeChunk(dest, offset, data),
		})
		assert.deepEqual(await readFile(dest), payload)
		const bad = join(root, 'bad.tar.gz')
		execFileSync('python3', ['-c', 'import io,sys,tarfile\ninfo=tarfile.TarInfo("../secret")\ninfo.size=2\ntar=tarfile.open(sys.argv[1],"w:gz")\ntar.addfile(info, io.BytesIO(b"no"))\ntar.close()', bad])
		await assert.rejects(unpackArchive({file: bad, destParent: join(root, 'out'), appId: 'notes'}), /isn’t safe/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a dropped connection retries the same piece of an app copy', async () => {
	let reads = 0
	const seen = []
	await relayFile({
		size: 10,
		read: async (offset, length) => {
			reads += 1
			seen.push(offset)
			if (reads === 1) throw new Error('The computer went offline')
			return {data: Buffer.alloc(length, 1).toString('base64'), bytes: length}
		},
		write: async () => {},
		sleep: async () => {},
	})
	assert.deepEqual(seen, [0, 0])
})

test('the connector keeps archive members and volume names inside the app', () => {
	const out = execFileSync('python3', ['-c', `
import sys
sys.path.insert(0, sys.argv[1])
import agent
assert agent._unsafe_member("../x", "app")
assert agent._unsafe_member("/etc/passwd", "app")
assert not agent._unsafe_member("app/compose.yml", "app")
assert not agent._unsafe_member("volumes/pgdata.tar", "app")
assert agent._unsafe_member("volumes/../x.tar", "app")
vols = agent._logical_volumes("""
services:
  web:
    volumes:
      - pgdata:/var/lib/postgresql/data
      - /home/x:/x
      - type: volume
        source: extra
        target: /e
""")
assert vols == ["pgdata", "extra"], vols
assert "app-export-abort" in agent.APP_MOVE_ACTIONS
assert "app-runtime" in agent.APP_MOVE_ACTIONS
assert agent.app_runtime_missing(False, False, False, False) == ["podman", "compose"]
assert agent.app_runtime_missing(False, True, True, False) == []
assert agent.app_runtime_missing(False, True, True, True) == ["podman"]
assert agent.app_runtime_missing(True, False, False, False) == ["compose"]
cmd = agent.task_app_runtime_command("pacman")
assert "podman" in cmd and "podman-compose" in cmd and "evil" not in cmd
got = agent.build_named_task("app-runtime", {}, {"packages": "evil", "command": "sudo pacman -S evil"}, pkg="pacman")
assert got["filename"] == "task-app-runtime"
assert b"evil" not in got["body"]
assert b"podman-compose" in got["body"]
sandboxed = agent.setup_exec_argv("/tmp/task-app-runtime", [], no_new_privs=True, systemd_run="/usr/bin/systemd-run")
assert sandboxed[0] == "/usr/bin/systemd-run"
assert "--user" in sandboxed and "--pty" in sandboxed and "--wait" in sandboxed and "--collect" in sandboxed
assert sandboxed[-1] == "/tmp/task-app-runtime"
assert "evil" not in " ".join(sandboxed)
assert b"podman-compose" in got["body"]
plain = agent.setup_exec_argv("/tmp/task-app-runtime", [], no_new_privs=False, systemd_run="/usr/bin/systemd-run")
assert plain == ["/tmp/task-app-runtime"]
assert agent.setup_exec_argv("/tmp/task-app-runtime", [], no_new_privs=True, systemd_run="") == ["/tmp/task-app-runtime"]
wrapped = agent.helper_exec_argv(["sudo", "-n", "/usr/local/libexec/omarchy-connector/helper.py", "lan-macvlan-add", "enp5s0", "mc-nginx"], no_new_privs=True, systemd_run="/usr/bin/systemd-run")
assert wrapped[0] == "/usr/bin/systemd-run"
assert "--pipe" in wrapped and "--pty" not in wrapped
assert "KillMode=process" in wrapped
assert wrapped[wrapped.index("--") + 1:] == ["sudo", "-n", "/usr/local/libexec/omarchy-connector/helper.py", "lan-macvlan-add", "enp5s0", "mc-nginx"]
assert agent.helper_exec_argv(["sudo", "-n", "helper.py", "lan-macvlan-add"], no_new_privs=False, systemd_run="/usr/bin/systemd-run") == ["sudo", "-n", "helper.py", "lan-macvlan-add"]
wrapped = agent.container_exec_argv(["podman", "volume", "ls"], no_new_privs=True, systemd_run="/usr/bin/systemd-run", cwd="/tmp/app", env={"APP_DATA_DIR": "/tmp/app", "APP_DATA_ROOT": "/tmp/app", "EVIL": "no"})
assert wrapped[0] == "/usr/bin/systemd-run"
assert "--user" in wrapped and "--pipe" in wrapped and "--wait" in wrapped and "--collect" in wrapped and "--pty" not in wrapped
assert "Delegate=yes" in wrapped and "KillMode=process" in wrapped
assert "--same-dir" in wrapped and "APP_DATA_DIR=/tmp/app" in wrapped and "APP_DATA_ROOT=/tmp/app" in wrapped
assert not any("EVIL" in part for part in wrapped)
assert wrapped[wrapped.index("--") + 1:] == ["podman", "volume", "ls"]
override = agent.container_exec_argv(["podman", "run"], no_new_privs=True, systemd_run="/usr/bin/systemd-run", env={"CONTAINERS_CONF_OVERRIDE": "/tmp/containers.override.conf", "EVIL": "no"})
assert "CONTAINERS_CONF_OVERRIDE=/tmp/containers.override.conf" in override
assert not any("EVIL" in part for part in override)
broken = agent.container_exec_argv(["podman", "run"], no_new_privs=True, systemd_run="/usr/bin/systemd-run", env={"CONTAINERS_CONF_OVERRIDE": "/tmp/a\\nb"})
assert not any("CONTAINERS_CONF_OVERRIDE" in part for part in broken)
compose_only = agent.containers_override_text("/usr/bin/podman-compose", False)
assert "podman-compose" in compose_only and "label" not in compose_only
assert "label = false" in agent.containers_override_text("", True)
assert agent.containers_override_text("", False) == ""
assert agent.command_error_line(">>>> Executing external compose provider\\nfailed to connect to the docker API at unix:///run/user/1000/podman/podman.sock\\nError: executing /usr/lib/docker/cli-plugins/docker-compose\\n", "", "fallback") == "failed to connect to the docker API at unix:///run/user/1000/podman/podman.sock"
assert agent.published_host_ports("services:\\n  web:\\n    ports:\\n      - 127.0.0.1:18080:80\\n") == [18080]
assert agent.app_page_ports("services:\\n  homeassistant:\\n    network_mode: host\\n", "port: 8123\\n", True) == [8123]
assert agent.app_page_ports("services:\\n  web:\\n    ports:\\n      - \\"127.0.0.1:18080:8123\\"\\n", "port: 8123\\n", False) == [18080]
import os, tempfile, shutil
tunnel_root = tempfile.mkdtemp()
try:
    home = os.path.join(tunnel_root, "home-assistant")
    os.makedirs(home)
    with open(os.path.join(home, "compose.yml"), "w", encoding="utf-8") as fh:
        fh.write("services:\\n  homeassistant:\\n    network_mode: host\\n")
    with open(os.path.join(home, "omarchy-app.yml"), "w", encoding="utf-8") as fh:
        fh.write("port: 8123\\n")
    assert agent.app_tunnel_port("home-assistant", 8123, root=tunnel_root) == 8123
    refused = False
    try:
        agent.app_tunnel_port("home-assistant", 80, root=tunnel_root)
    except RuntimeError as e:
        refused = "no page" in str(e)
    assert refused
    missing = False
    try:
        agent.app_tunnel_port("missing", 8123, root=tunnel_root)
    except RuntimeError as e:
        missing = "isn" in str(e)
    assert missing
finally:
    shutil.rmtree(tunnel_root)
assert agent.container_exec_argv(["podman", "version"], no_new_privs=False, systemd_run="/usr/bin/systemd-run") == ["podman", "version"]
assert agent.container_exec_argv(["podman", "version"], no_new_privs=True, systemd_run="") == ["podman", "version"]
assert agent.container_exec_argv(["git", "status"], no_new_privs=True, systemd_run="/usr/bin/systemd-run") == ["git", "status"]
assert agent.compose_reports_running('[{"State":"running"}]')
assert not agent.compose_reports_running('[{"State":"exited"}]')
assert not agent.compose_reports_running("")
assert agent.compose_reports_running('{"State":"running"}\\n')
assert not agent.compose_reports_running('{"State":"dead"}')
running = '[{"Names":["omarchy-notes-web-1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-notes"}}]'
dead = '[{"Names":["omarchy-notes_web_1"],"State":"exited","Labels":{"io.podman.compose.project":"omarchy-notes"}}]'
other = '[{"Names":["omarchy-other-web-1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-other"}}]'
assert agent.compose_project_running(running, "omarchy-notes")
assert not agent.compose_project_running(dead, "omarchy-notes")
assert not agent.compose_project_running(other, "omarchy-notes")
assert agent.compose_project_running('[{"Name":"omarchy-notes_web_1","State":"running"}]', "omarchy-notes")
longer = '[{"Names":["omarchy-home-assistant-web-1"],"State":"running","Labels":{"com.docker.compose.project":"omarchy-home-assistant"}}]'
assert not agent.compose_project_running(longer, "omarchy-home")
assert agent.compose_project_running(longer, "omarchy-home-assistant")
assert agent.archive_owner_mode('{"archiveOwners":"podman-namespace"}') == "podman-namespace"
assert agent.archive_owner_mode('{"name":"Notes"}') == ""
assert agent.archive_owner_mode("not-json") == ""
pack = agent.namespace_tar_pack("/tmp/a.tgz", "/apps", "notes", "/stage", ["record.json", "volumes"])
assert pack[:6] == ["podman", "unshare", "tar", "--numeric-owner", "-czf", "/tmp/a.tgz"]
assert "--numeric-owner" in agent.namespace_tar_extract("/tmp/a.tgz", "/dest")
assert agent._access_denied(PermissionError("no"))
assert not agent._access_denied(OSError("disk full"))
import os, tempfile
empty = tempfile.mkdtemp()
real_which = agent.shutil.which
agent.shutil.which = lambda name: None
try:
    agent._import_volumes("notes", empty)
finally:
    agent.shutil.which = real_which
    os.rmdir(empty)
print("ok")
`, join(repo, 'connector')], {encoding: 'utf8'})
	assert.equal(out.trim(), 'ok')
})

const compose = `services:
  web:
    image: nginx:alpine
    environment:
      APP_PASSWORD: \${APP_PASSWORD}
      HOME: \${HOME}
    volumes:
      - pgdata:/var/lib/postgresql/data
      - \${APP_DATA_DIR}/data:/data
      - /srv/media:/media
volumes:
  pgdata: {}
`

async function installed(root, {volumeListFails = false, remote = [], hosts = {}, extra = [], runtime = null, serverMissing = [], composeExited = false} = {}) {
	const dataDir = join(root, 'data')
	const home = join(root, 'home')
	const dir = join(dataDir, 'apps', 'installed', 'notes')
	await mkdir(dir, {recursive: true})
	await writeFile(join(dir, 'compose.omarchy.yml'), compose)
	await writeFile(join(dir, 'hello.txt'), 'hello from notes')
	await writeFile(join(dataDir, 'apps', 'apps.json'), JSON.stringify({
		stores: [],
		apps: [
			{id: 'notes', name: 'Notes', version: '1.2.0', icon: 'notes.png', state: 'stopped', permissions: []},
			...extra,
			{id: 'tailscale', name: 'Tailscale', version: '1', state: 'stopped', system: true},
		],
		recent: [],
		defaultsAdded: true,
		storesMoved: true,
		umbrelStoreRemoved: true,
		permissionsVersion: 2,
	}))
	const commands = []
	const blobs = new Map()
	let finished = null
	let failFinish = false
	const remembered = []
	const forgotten = []
	const run = async (cmd, args = []) => {
		commands.push([cmd, ...args])
		if (cmd === 'sh' && serverMissing.includes(args[3])) throw new Error('not found')
		if (cmd === 'podman' && args[0] === 'ps') return '[]'
		if (cmd === 'docker-compose' && args.includes('ps')) return composeExited ? '[{"State":"exited"}]' : '[{"State":"running"}]'
		if (cmd === 'podman' && args[0] === 'volume' && args[1] === 'ls') {
			if (volumeListFails) throw new Error('podman volume ls failed')
			return '[{"Name":"omarchy-notes_pgdata"}]'
		}
		if (cmd === 'podman' && args[0] === 'volume' && args[1] === 'export') {
			await writeFile(args[args.indexOf('-o') + 1], 'volume-bytes')
			return ''
		}
		if (cmd === 'podman' && args[0] === 'unshare' && args[1] === 'rm') {
			await rm(args.at(-1), {recursive: true, force: true})
			return ''
		}
		return ''
	}
	const callAgent = async (_id, name, args = {}) => {
		commands.push(['agent', name])
		if (name === 'app-runtime') return runtime ?? {ok: true, missing: []}
		if (name === 'app-import-begin') {
			const file = `${args.appId}--1700000000000.tar.gz`
			blobs.set(file, Buffer.alloc(0))
			return {file}
		}
		if (name === 'app-import-chunk') {
			const buf = Buffer.from(String(args.data ?? ''), 'base64')
			const cur = blobs.get(args.file) ?? Buffer.alloc(0)
			const next = Buffer.alloc(Math.max(cur.length, args.offset + buf.length))
			cur.copy(next)
			buf.copy(next, args.offset)
			blobs.set(args.file, next)
			return true
		}
		if (name === 'app-import-finish') {
			if (failFinish) throw new Error('disk full')
			finished = blobs.get(args.file)
			return true
		}
		if (name === 'app-export-begin') {
			const file = 'wiki--1700000000000.tar.gz'
			const size = (await stat(join(root, 'remote.tar.gz'))).size
			return {file, size}
		}
		if (name === 'app-export-chunk') return readChunk(join(root, 'remote.tar.gz'), args.offset, args.length)
		return true
	}
	const apps = createApps({
		dataDir,
		home,
		allowFileStores: true,
		gatewayHost: '127.0.0.1',
		defaultStores: [],
		systemApps: null,
		healEveryMs: 24 * 60 * 60 * 1000,
		run,
		callAgent,
		appHost: async (id) => hosts[id] ?? null,
		remoteApps: async () => remote,
		rememberRemoteApp: async (id, app) => remembered.push({id, app}),
		forgetRemoteApp: async (computerId, appId) => forgotten.push({computerId, appId}),
	})
	await apps.ready
	return {apps, commands, remembered, forgotten, setFailFinish: (value) => {failFinish = value}, takeArchive: () => finished}
}

const kitchen = {id: 'abc', name: 'Kitchen', online: true, server: false, container: false}
const hosts = {
	abc: kitchen,
	box: {id: 'box', name: 'Box', online: false, server: false, container: false},
	lxc: {id: 'lxc', name: 'LXC', online: true, server: false, container: true},
	abcd1234: {id: 'agent1', name: 'VM', online: true, server: false, container: false, guestOf: 'abcd1234'},
	agent1: {id: 'agent1', name: 'VM', online: true, server: false, container: false, guestOf: 'abcd1234'},
}

test('a move is refused when it would drop the app, its data, or a computer that is down', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-refuse-'))
	const {apps} = await installed(root, {
		hosts,
		extra: [{id: 'reader', name: 'Reader', version: '1', state: 'stopped', needs: ['notes']}],
	})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const preview = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'})
	assert.equal(preview.live.ok, false)
	assert.equal(preview.offline.ok, false)
	assert.match(preview.offline.warnings.join('\n'), /Reader still need/)
	assert.equal(preview.offline.warnings.some((warning) => warning.includes('/srv/media')), false)
	assert.equal(preview.lent.some((item) => item.path === '/srv/media' && item.copyable === true), true)
	const same = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'server'})
	assert.equal(same.offline.ok, false)
	assert.match((await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'box'})).offline.warnings.join('\n'), /offline/)
	await assert.rejects(apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'lxc'}), /System containers/)
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server'}), /which computer/)
	const system = await apps.procedures['apps.movePreview'].run({appId: 'tailscale', fromHostId: 'server', toHostId: 'abc'})
	assert.equal(system.offline.ok, false)
	assert.match(system.offline.warnings[0], /stays on this server/)
})

test('an old connector is refused before the app stops', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-stale-'))
	const stale = {...hosts, abc: {...kitchen, connectorCurrent: false}, agent1: {...hosts.agent1, connectorCurrent: false}}
	const remote = [{id: 'notes', name: 'Notes', version: '1', icon: '', computerId: 'agent1', state: 'running', remote: true}]
	const {apps, commands} = await installed(root, {hosts: stale, remote})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const preview = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'})
	assert.equal(preview.offline.ok, false)
	assert.match(preview.offline.warnings[0], /Update the connector on Kitchen, then move again/)
	assert.equal(preview.setup?.kind, 'connector')
	assert.equal(preview.setup?.hostId, 'abc')
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'}), /Update the connector on Kitchen/)
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('stop')), false)
	assert.equal(commands.some((args) => args[0] === 'agent'), false)
	const both = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'agent1', toHostId: 'abc'})
	assert.match(both.offline.warnings[0], /Update the connector on VM and Kitchen/)
})

test('a physical computer or a virtual machine missing Podman is asked to install it before the app stops', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-runtime-'))
	const {apps, commands} = await installed(root, {hosts, runtime: {ok: false, missing: ['podman', 'compose', 'evil']}})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const preview = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'})
	assert.equal(preview.offline.ok, false)
	assert.match(preview.offline.warnings[0], /Kitchen needs Podman and Compose before Notes can move there/)
	assert.equal(preview.setup?.kind, 'runtime')
	assert.equal(preview.setup?.hostId, 'abc')
	assert.equal(preview.setup?.command, undefined)
	assert.equal(kitchen.guestOf, undefined)
	assert.deepEqual(preview.setup?.missing, ['podman', 'compose'])
	const guest = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abcd1234'})
	assert.equal(guest.setup?.kind, 'runtime')
	assert.equal(guest.setup?.hostId, 'agent1')
	assert.equal(guest.setup?.command, undefined)
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'}), /needs Podman and Compose/)
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('stop')), false)
})

test('this server offers to install Podman when the chosen computer is missing it', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-server-runtime-'))
	const remote = [{id: 'wiki', name: 'Wiki', version: '3', icon: 'wiki.png', computerId: 'abc', state: 'running', remote: true}]
	const {apps, commands} = await installed(root, {hosts, remote, serverMissing: ['podman', 'docker-compose', 'evil']})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const preview = await apps.procedures['apps.movePreview'].run({appId: 'wiki', fromHostId: 'abc', toHostId: 'server'})
	assert.equal(preview.offline.ok, false)
	assert.match(preview.offline.warnings[0], /This server needs Podman and Compose before Wiki can move there/)
	assert.equal(preview.setup?.kind, 'runtime')
	assert.equal(preview.setup?.hostId, 'server')
	assert.deepEqual(preview.setup?.missing, ['podman', 'compose'])
	assert.equal(preview.setup?.command, undefined)
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'wiki', fromHostId: 'abc', toHostId: 'server'}), /needs Podman and Compose/)
	assert.equal(commands.some((args) => args[0] === 'agent'), false)
})

test('an app moves onto another computer with its folder and its volume', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-go-'))
	const {apps, commands, remembered, takeArchive} = await installed(root, {hosts})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const preview = await apps.procedures['apps.movePreview'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'})
	assert.equal(preview.offline.ok, true)
	assert.match(preview.offline.warnings.join('\n'), /stops while it moves/)
	const result = await apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'}, {auth: {userId: 'owner'}})
	assert.equal(result.jobId, null)
	assert.equal(remembered.length, 1)
	assert.equal(remembered[0].id, 'abc')
	assert.equal(remembered[0].app.id, 'notes')
	const saved = JSON.parse(await readFile(join(root, 'data', 'apps', 'apps.json'), 'utf8'))
	assert.equal(saved.apps.some((app) => app.id === 'notes'), false)
	assert.equal(await readFile(join(root, 'data', 'apps', 'installed', 'notes', 'hello.txt'), 'utf8').catch(() => ''), '')
	const packed = takeArchive()
	assert.ok(packed?.length)
	const listing = join(root, 'listing')
	await mkdir(listing)
	await writeFile(join(root, 'moved.tar.gz'), packed)
	const names = execFileSync('tar', ['-tzf', join(root, 'moved.tar.gz')], {encoding: 'utf8'})
	assert.match(names, /notes\/hello\.txt/)
	assert.match(names, /volumes\/pgdata\.tar/)
	assert.match(names, /env\.json/)
	assert.doesNotMatch(names, /srv\/media/)
	execFileSync('tar', ['-xzf', join(root, 'moved.tar.gz'), '-C', listing])
	const env = JSON.parse(await readFile(join(listing, 'env.json'), 'utf8'))
	assert.ok(env.APP_PASSWORD)
	assert.equal(env.HOME, undefined)
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] === 'app-import-finish'), true)
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('omarchy-notes') && args.includes('down')), true)
})

test('a failed copy starts the app again and leaves it here', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-fail-'))
	const {apps, commands, remembered, setFailFinish} = await installed(root, {hosts})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	setFailFinish(true)
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'}), /disk full/)
	assert.equal(remembered.length, 0)
	assert.equal(await readFile(join(root, 'data', 'apps', 'installed', 'notes', 'hello.txt'), 'utf8'), 'hello from notes')
	const saved = JSON.parse(await readFile(join(root, 'data', 'apps', 'apps.json'), 'utf8'))
	assert.equal(saved.apps.some((app) => app.id === 'notes'), true)
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] === 'app-remove'), true)
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('up') && args.includes('-d')), true)
})

test('a volume that cannot be read stops the move before anything is deleted', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-vol-'))
	const {apps, commands} = await installed(root, {hosts, volumeListFails: true})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'notes', fromHostId: 'server', toHostId: 'abc'}), /volume couldn’t be read/)
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] !== 'app-runtime'), false)
	assert.equal(await readFile(join(root, 'data', 'apps', 'installed', 'notes', 'hello.txt'), 'utf8'), 'hello from notes')
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('up')), true)
})

test('an app on another computer moves onto this server', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-back-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'wiki'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'wiki', 'compose.yml'), 'services:\n  web:\n    image: nginx:alpine\n    ports:\n      - 127.0.0.1:18080:80\n')
	await writeFile(join(stage, 'wiki', 'page.txt'), 'wiki page')
	await writeFile(join(stage, 'volumes', 'pgdata.tar'), 'volume-bytes')
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Wiki', version: '3', icon: 'wiki.png', appDir: '/old/wiki'}))
	await writeFile(join(stage, 'env.json'), JSON.stringify({APP_PASSWORD: 'from-remote'}))
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'wiki', 'record.json', 'env.json', 'volumes'])
	const remote = [{id: 'wiki', name: 'Wiki', version: '3', icon: 'wiki.png', computerId: 'agent1', state: 'running', remote: true}]
	const {apps, commands, forgotten} = await installed(root, {hosts, remote})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	const already = await apps.procedures['apps.movePreview'].run({appId: 'wiki', fromHostId: 'agent1', toHostId: 'abcd1234'})
	assert.equal(already.offline.ok, false)
	await apps.procedures['apps.move'].run({appId: 'wiki', fromHostId: 'agent1', toHostId: 'server'})
	assert.equal(await readFile(join(root, 'data', 'apps', 'installed', 'wiki', 'page.txt'), 'utf8'), 'wiki page')
	assert.equal(await readFile(join(root, 'data', 'apps', 'installed', 'wiki', 'compose.omarchy.yml'), 'utf8').then((text) => text.includes('nginx:alpine')), true)
	const saved = JSON.parse(await readFile(join(root, 'data', 'apps', 'apps.json'), 'utf8'))
	const wiki = saved.apps.find((app) => app.id === 'wiki')
	assert.equal(wiki?.name, 'Wiki')
	assert.equal(wiki?.port, 18080)
	assert.equal(wiki?.internalPort, 18080)
	assert.deepEqual(forgotten, [{computerId: 'agent1', appId: 'wiki'}])
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] === 'app-remove'), true)
	assert.equal(commands.some((args) => args[0] === 'docker-compose' && args.includes('omarchy-wiki') && args.includes('up')), true)
	assert.equal(commands.some((args) => args[0] === 'podman' && args[1] === 'volume' && args[2] === 'import' && args[3] === 'omarchy-wiki_pgdata'), true)
})

test('a host-network app keeps the page named in its listing', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-ha-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'home-assistant'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'home-assistant', 'compose.yml'), 'services:\n  homeassistant:\n    image: home-assistant:stable\n    network_mode: host\n')
	await writeFile(join(stage, 'home-assistant', 'omarchy-app.yml'), 'id: home-assistant\nname: Home Assistant\nport: 8123\nweb:\n  service: homeassistant\n  port: 8123\n')
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Home Assistant'}))
	await writeFile(join(stage, 'env.json'), '{}')
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'home-assistant', 'record.json', 'env.json', 'volumes'])
	const remote = [{id: 'home-assistant', name: 'Home Assistant', version: 'latest', icon: 'ha.png', computerId: 'agent1', state: 'running', remote: true}]
	const {apps} = await installed(root, {hosts, remote})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	await apps.procedures['apps.move'].run({appId: 'home-assistant', fromHostId: 'agent1', toHostId: 'server'})
	const saved = JSON.parse(await readFile(join(root, 'data', 'apps', 'apps.json'), 'utf8'))
	const app = saved.apps.find((row) => row.id === 'home-assistant')
	assert.equal(app?.port, 8123)
	assert.equal(app?.internalPort, undefined)
})

test('a container that exits straight away does not count as a finished move', async (t) => {
	const root = await mkdtemp(join(tmpdir(), 'app-move-died-'))
	const stage = join(root, 'stage')
	await mkdir(join(stage, 'wiki'), {recursive: true})
	await mkdir(join(stage, 'volumes'), {recursive: true})
	await writeFile(join(stage, 'wiki', 'compose.yml'), 'services:\n  web:\n    image: nginx:alpine\n')
	await writeFile(join(stage, 'wiki', 'page.txt'), 'wiki page')
	await writeFile(join(stage, 'record.json'), JSON.stringify({name: 'Wiki', version: '3', icon: 'wiki.png'}))
	await writeFile(join(stage, 'env.json'), '{}')
	execFileSync('tar', ['-czf', join(root, 'remote.tar.gz'), '-C', stage, 'wiki', 'record.json', 'env.json', 'volumes'])
	const remote = [{id: 'wiki', name: 'Wiki', version: '3', icon: 'wiki.png', computerId: 'agent1', state: 'running', remote: true}]
	const {apps, commands, forgotten} = await installed(root, {hosts, remote, composeExited: true})
	t.after(() => apps.close())
	t.after(() => rm(root, {recursive: true, force: true}))
	await assert.rejects(apps.procedures['apps.move'].run({appId: 'wiki', fromHostId: 'agent1', toHostId: 'server'}), /started, then stopped/)
	assert.deepEqual(forgotten, [])
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] === 'app-remove'), false)
	assert.equal(commands.some((args) => args[0] === 'agent' && args[1] === 'app-export-abort'), true)
	const saved = JSON.parse(await readFile(join(root, 'data', 'apps', 'apps.json'), 'utf8'))
	assert.equal(saved.apps.some((app) => app.id === 'wiki'), false)
})
