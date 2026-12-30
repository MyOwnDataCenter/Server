import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {installTextForTest} from './install-for-test.mjs'

const script = await readFile(new URL('../install.sh', import.meta.url), 'utf8')
const skip = process.platform !== 'linux' ? 'needs Linux and bash' : false

test('install.sh is read in full before it runs', () => {
	const lines = script.trimEnd().split('\n')
	assert.equal(lines.at(-1), 'main "$@"; exit')
	assert.match(script, /^main\(\) \{\n/m)
	assert.match(script, /^if \(: <\/dev\/tty\) 2>\/dev\/null; then exec <\/dev\/tty; else exec <\/dev\/null; fi$/m)
	assert.match(script, /^INSTALLER_REVISION=\d+$/m)
})

test('piped into bash, a package step that reads its input does not skip the rest', {skip}, async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-pipe-'))
	try {
		const bin = join(dir, 'bin')
		const tools = join(dir, 'tools')
		const home = join(dir, 'home')
		await mkdir(bin, {recursive: true})
		await mkdir(tools, {recursive: true})
		await mkdir(home, {recursive: true})
		for (const name of ['sed', 'systemctl', 'uname', 'awk', 'sort', 'wc', 'mkdir', 'cat', 'grep']) {
			await symlink(`/usr/bin/${name}`, join(tools, name))
		}
		await symlink(process.execPath, join(tools, 'node'))
		const stub = async (name, body) => {
			await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`)
			await chmod(join(bin, name), 0o755)
		}
		await stub('pacman', 'case "$1" in -Qi) exit 1;; -Q) echo "samba 1"; exit 0;; esac\ncat >/dev/null\necho "PACMAN $*"')
		await stub('sudo', 'exec "$@"')
		await stub('id', '[ "$1" = -u ] && { echo 1000; exit; }; exec /usr/bin/id "$@"')
		await stub('git', 'echo "GIT $*"; exit 7')
		const out = spawnSync('/usr/bin/bash', [], {
			input: installTextForTest(),
			encoding: 'utf8',
			env: {PATH: `${bin}:${tools}`, HOME: home, USER: 'tester'},
			detached: true,
			timeout: 30_000,
		})
		const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '')
		assert.match(text, /PACMAN -Syu/)
		assert.match(text, /==> Downloading My Own Data Center/)
		assert.match(text, /GIT clone --depth 1 --branch main /)
		assert.doesNotMatch(text, /cannot touch/)
		assert.equal(out.status, 7)
		assert.ok((await stat(join(home, '.local/share/omarchy-server'))).isDirectory())
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('with no terminal, the Omarchy system update isn’t started (it would wait forever to be confirmed)', {skip, timeout: 30_000}, async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-notty-'))
	try {
		const bin = join(dir, 'bin')
		const home = join(dir, 'home')
		await mkdir(bin, {recursive: true})
		await mkdir(home, {recursive: true})
		const stub = async (name, body) => {
			await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`)
			await chmod(join(bin, name), 0o755)
		}
		await stub('pacman', 'case "$1" in -Qi) exit 1;; -Q) echo "samba 1"; exit 0;; esac\necho "PACMAN $*"')
		await stub('sudo', 'exec "$@"')
		await stub('id', '[ "$1" = -u ] && { echo 1000; exit; }; exec /usr/bin/id "$@"')
		await stub('omarchy', 'echo "OMARCHY $*"; sleep 60')
		const out = spawnSync('bash', [], {
			input: installTextForTest(),
			encoding: 'utf8',
			env: {PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, USER: 'tester'},
			detached: true,
			timeout: 20_000,
		})
		const text = (out.stdout + out.stderr).replace(/\x1b\[[0-9;]*m/g, '')
		assert.match(text, /needs a terminal to confirm in\. Run this from a terminal \(ssh -t\)/)
		assert.doesNotMatch(text, /OMARCHY update/)
		assert.notEqual(out.status, 0)
		assert.equal(out.signal, null, 'it stopped by itself, not by the test’s timeout')
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
