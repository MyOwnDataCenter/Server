// The installer's firewall rules: a new server is reachable from the home network and Tailscale
// only. A server whose rules were open before stays as it is until --private. Stand-in commands
// only: ufw writes down what it was asked and nothing on this computer is touched.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const installPath = fileURLToPath(new URL('../install.sh', import.meta.url))
const skip = process.platform !== 'linux' ? 'needs Linux and bash' : false

const NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fe80::/10', 'fc00::/7']
const RULES = [
	['7780', 'tcp', 'MODC'],
	['40000:49999', 'tcp', 'MODC machine forwards'],
	['40000:49999', 'udp', 'MODC machine forwards'],
	['7800:7899', 'tcp', 'MODC app windows'],
]

async function stub(bin, name, body) {
	const path = join(bin, name)
	await writeFile(path, `#!/bin/bash\n${body}\n`)
	await chmod(path, 0o755)
}

/** Runs the installer with no terminal. `added` is what `ufw show added` answers. */
async function install({args = [], added = '', port, noIpv6 = false} = {}) {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-firewall-'))
	const bin = join(dir, 'bin')
	const home = join(dir, 'home')
	const log = join(dir, 'ufw.log')
	await mkdir(bin, {recursive: true})
	await mkdir(home, {recursive: true})
	await writeFile(log, '')
	await stub(bin, 'pacman', 'case "$1" in -Qi) exit 0;; -Q) printf "%s\\n" "samba 1" "smbclient 1" "libwbclient 1"; exit 0;; esac\nexit 0')
	// sudo runs ufw (the stand-in below) and nothing else.
	await stub(bin, 'sudo', '[ "$1" = ufw ] && exec "$@"\nexit 0')
	// With FAKE_UFW_NO_IPV6 it answers an IPv6 rule as real ufw does when IPV6=no: an error, exit 1.
	await stub(bin, 'ufw', 'if [ "$1 $2" = "show added" ]; then printf "%s" "$FAKE_UFW_ADDED"; exit 0; fi\nif [ -n "$FAKE_UFW_NO_IPV6" ] && [ "$1 $2" = "allow from" ] && [[ "$3" == *:* ]]; then echo "ERROR: IPv6 support not enabled" >&2; exit 1; fi\nprintf "%s\\n" "$*" >>"$FAKE_UFW_LOG"')
	await stub(bin, 'id', '[ "$1" = -u ] && { echo 1000; exit; }; exec /usr/bin/id "$@"')
	await stub(bin, 'uname', '[ "$1" = -m ] && { echo x86_64; exit; }; exec /usr/bin/uname "$@"')
	await stub(bin, 'systemctl', 'exit 0')
	await stub(bin, 'loginctl', '[ "$1" = show-user ] && { echo yes; exit; }; exit 0')
	await stub(bin, 'podman', 'exit 0')
	await stub(bin, 'npm', 'exit 0')
	// This computer's disk is not part of the test.
	await stub(bin, 'findmnt', 'exit 0')
	await stub(bin, 'lsblk', 'exit 0')
	await stub(
		bin,
		'git',
		`if [ "$1" = clone ]; then
  dest="\${!#}"
  mkdir -p "$dest/bin" "$dest/helper" "$dest/omarchyd" "$dest/.git"
  printf '%s\\n' '#!/bin/bash' 'exit 0' > "$dest/bin/modc"
  printf '%s\\n' '#!/bin/bash' 'exit 0' > "$dest/bin/omarchy-server"
  chmod +x "$dest/bin/modc" "$dest/bin/omarchy-server"
  printf '%s\\n' '' > "$dest/helper/helper.mjs"
  printf '%s\\n' '' > "$dest/omarchyd/cli.mjs"
fi
exit 0`,
	)
	// An owner already exists, so the installer never needs a terminal.
	await stub(bin, 'node', 'exit 0')
	const out = spawnSync('setsid', ['-w', 'bash', installPath, ...args], {
		encoding: 'utf8',
		env: {
			PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
			HOME: home,
			USER: 'tester',
			XDG_DATA_HOME: join(home, '.local/share'),
			XDG_CONFIG_HOME: join(home, '.config'),
			OMARCHY_SERVER_SOURCE: '',
			OMARCHY_SERVER_APP_STORE: '',
			OMARCHY_SERVER_REPO: '',
			OMARCHY_SERVER_FROM_APP: '',
			OMARCHY_PATH: '',
			FAKE_UFW_ADDED: added,
			FAKE_UFW_LOG: log,
			FAKE_UFW_NO_IPV6: noIpv6 ? '1' : '',
			...(port ? {OMARCHY_SERVER_PORT: port} : {}),
		},
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: 30_000,
	})
	const text = `${out.stdout ?? ''}${out.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '')
	const calls = (await readFile(log, 'utf8')).split('\n').filter(Boolean)
	await rm(dir, {recursive: true, force: true})
	return {out, text, calls}
}

const scoped = (net, [ports, proto, comment]) => `allow from ${net} to any port ${ports} proto ${proto} comment ${comment}`
const open = ([ports, proto, comment]) => `allow ${ports}/${proto} comment ${comment}`
const OPEN_BEFORE = "Added user rules (see 'ufw status' for running firewall):\nufw allow 7780/tcp comment 'MODC'\nufw allow 40000:49999/tcp comment 'MODC machine forwards'\n"

test('a new server: every rule is limited to the home network and Tailscale', {skip}, async () => {
	const {out, text, calls} = await install()
	assert.equal(out.status, 0, text)
	for (const rule of RULES) {
		for (const net of NETS) assert.ok(calls.includes(scoped(net, rule)), `${net} ${rule.join(' ')}\n${calls.join('\n')}`)
		assert.ok(!calls.includes(open(rule)), `${rule[0]}/${rule[1]} is not opened to every address`)
	}
	assert.equal(calls.filter((c) => c.startsWith('allow ')).length, RULES.length * NETS.length)
	assert.match(text, /Only your home network and Tailscale can reach this server/)
	assert.match(text, /--public/)
})

test('a firewall with IPv6 turned off: the install finishes with the IPv4 rules', {skip}, async () => {
	const {out, text, calls} = await install({noIpv6: true})
	assert.equal(out.status, 0, text)
	for (const rule of RULES) {
		for (const net of NETS.filter((n) => !n.includes(':'))) assert.ok(calls.includes(scoped(net, rule)), `${net} ${rule.join(' ')}\n${calls.join('\n')}`)
		assert.ok(!calls.includes(open(rule)), `${rule[0]}/${rule[1]} is not opened to every address`)
	}
	assert.doesNotMatch(text, /IPv6 support not enabled/)
	assert.match(text, /Only your home network and Tailscale can reach this server/)
})

test('a new server on another port: the rules use that port', {skip}, async () => {
	const {out, text, calls} = await install({port: '7791'})
	assert.equal(out.status, 0, text)
	assert.ok(calls.includes('allow from 192.168.0.0/16 to any port 7791 proto tcp comment MODC'), calls.join('\n'))
	assert.ok(!calls.some((c) => c.includes(' 7780')), 'nothing is opened on the default port')
})

test('a server whose rules were open before: an update leaves them open and says how to close them', {skip}, async () => {
	const {out, text, calls} = await install({added: OPEN_BEFORE})
	assert.equal(out.status, 0, text)
	for (const rule of RULES) assert.ok(calls.includes(open(rule)), calls.join('\n'))
	assert.ok(!calls.some((c) => c.startsWith('allow from ')), 'no limited rules are added beside the open ones')
	assert.ok(!calls.some((c) => c.startsWith('delete ')), 'nothing is closed without being asked')
	assert.match(text, /as before/)
	assert.match(text, /--private/)
})

test('an open rule on another port does not count as this server being open', {skip}, async () => {
	const {out, text, calls} = await install({added: "ufw allow 77801/tcp\nufw allow 17780/tcp\nufw allow 22/tcp\n"})
	assert.equal(out.status, 0, text)
	assert.ok(calls.includes(scoped('10.0.0.0/8', RULES[0])), calls.join('\n'))
	assert.ok(!calls.includes(open(RULES[0])))
})

test('--private on a server that was open: the limited rules go in first, then the open ones are closed', {skip}, async () => {
	const {out, text, calls} = await install({args: ['--private'], added: OPEN_BEFORE})
	assert.equal(out.status, 0, text)
	for (const rule of RULES) {
		const closed = calls.indexOf(`delete allow ${rule[0]}/${rule[1]}`)
		assert.ok(closed >= 0, `${rule[0]}/${rule[1]} is closed\n${calls.join('\n')}`)
		for (const net of NETS) {
			const at = calls.indexOf(scoped(net, rule))
			assert.ok(at >= 0 && at < closed, `${net} is let in before ${rule[0]}/${rule[1]} is closed`)
		}
	}
})

test('--public: the rules are open to any address, and the limited ones are removed', {skip}, async () => {
	const {out, text, calls} = await install({args: ['--public']})
	assert.equal(out.status, 0, text)
	for (const rule of RULES) {
		assert.ok(calls.includes(open(rule)), calls.join('\n'))
		for (const net of NETS) assert.ok(calls.includes(`delete allow from ${net} to any port ${rule[0]} proto ${rule[1]}`), `${net} ${rule[0]}`)
	}
	assert.ok(!calls.some((c) => c.startsWith('allow from ')))
	assert.doesNotMatch(text, /Only your home network/)
})

test('the help lists --private and --public', {skip}, async () => {
	const r = spawnSync('bash', [installPath, '--help'], {encoding: 'utf8'})
	assert.equal(r.status, 0)
	assert.match(r.stdout, /--private/)
	assert.match(r.stdout, /--public/)
})
