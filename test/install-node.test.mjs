import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

const skip = process.platform !== 'linux' ? 'needs Linux and bash' : false
const script = await readFile(new URL('../install.sh', import.meta.url), 'utf8')
const start = script.indexOf('need=()')
const end = script.indexOf('mkdir -p "$BASE"', start)
const rawBlock = script.slice(start, end)

const nodeStub = (versionFile) => `#!/bin/bash
ver=$(tr -d '[:space:]' < "${versionFile}")
major=\${ver%%.*}
if [ "$1" = -e ]; then
	if printf '%s\\n' "$2" | grep -q 'process.versions.node'; then
		need=$(printf '%s\\n' "$2" | sed -n 's/.*>= \\([0-9][0-9]*\\).*/\\1/p')
		[ -n "$need" ] || exit 1
		[ "$major" -ge "$need" ] && exit 0
		exit 1
	fi
	exit 0
fi
if [ "$1" = -p ] || [ "$1" = -v ]; then
	echo "$ver"
	exit 0
fi
exit 0
`

async function runNodeStep(installedVersion, extra = {}) {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-node-'))
	try {
		const systemDir = join(dir, 'system')
		await mkdir(systemDir)
		await writeFile(join(dir, 'node-version'), `${installedVersion}\n`)
		await writeFile(join(dir, 'system-node-version'), `${extra.systemVersion ?? installedVersion}\n`)
		await writeFile(join(dir, 'pacman-log'), '')
		if (extra.lts) await writeFile(join(dir, 'lts-pkg'), `${extra.lts}\n`)
		await writeFile(
			join(dir, 'pacman'),
			`#!/bin/bash
printf '%s\\n' "$*" >> "$DIR/pacman-log"
case "$1" in
-Qi) exit 0 ;;
-Qq)
	if [ -f "$DIR/lts-pkg" ]; then cat "$DIR/lts-pkg"; exit 0; fi
	exit 1
	;;
-Q)
	if [ "$2" = nodejs-lts-jod ] || [ "$2" = nodejs-lts-krypton ]; then
		[ -f "$DIR/lts-pkg" ] && grep -qx "$2" "$DIR/lts-pkg" && { printf '%s\\n' "$2 1"; exit 0; }
		exit 1
	fi
	printf '%s\\n' 'samba 1' 'smbclient 1' 'libwbclient 1'
	exit 0
	;;
-R|-Rdd|-Rs)
	if printf '%s\\n' "$*" | grep -Eq 'nodejs-lts-jod|nodejs-lts-krypton'; then
		echo "removing $(cat "$DIR/lts-pkg") breaks dependency 'nodejs' required by npm" >&2
		exit 1
	fi
	exit 0
	;;
-S|-Syu)
	if printf '%s\\n' "$*" | grep -Eq '(^|[[:space:]])nodejs([[:space:]]|$)'; then
		rm -f "$DIR/lts-pkg"
		printf '%s\\n' '26.13.1' > "$DIR/system-node-version"
		if [ "${extra.keepPathNode ? 1 : 0}" != 1 ]; then
			printf '%s\\n' '26.13.1' > "$DIR/node-version"
		fi
	fi
	exit 0
	;;
esac
exit 0
`,
		)
		await writeFile(join(dir, 'node'), nodeStub('$DIR/node-version'))
		await writeFile(join(systemDir, 'node'), nodeStub('$DIR/system-node-version'))
		await writeFile(join(dir, 'sudo'), '#!/bin/bash\nexec "$@"\n')
		await chmod(join(dir, 'pacman'), 0o755)
		await chmod(join(dir, 'node'), 0o755)
		await chmod(join(systemDir, 'node'), 0o755)
		await chmod(join(dir, 'sudo'), 0o755)
		const tools = join(dir, 'tools')
		await mkdir(tools)
		for (const name of ['awk', 'bash', 'cat', 'dirname', 'grep', 'rm', 'sed', 'sort', 'tr', 'wc']) await symlink(`/usr/bin/${name}`, join(tools, name))
		const block = rawBlock.replaceAll('/usr/bin/node', join(systemDir, 'node'))
		const r = spawnSync(
			'bash',
			['-c', `set -eo pipefail\nvm_pkgs=\ndie() { echo "DIE $*"; exit 1; }\nsay() { echo "SAY $*"; }\n${block}\necho NODE_OK`],
			{env: {PATH: `${dir}:${tools}`, DIR: dir}, encoding: 'utf8'},
		)
		const log = await readFile(join(dir, 'pacman-log'), 'utf8')
		const upgrades = log.split('\n').filter((line) => line.startsWith('-S'))
		const version = (await readFile(join(dir, 'node-version'), 'utf8')).trim()
		const lts = await readFile(join(dir, 'lts-pkg'), 'utf8').then((text) => text.trim()).catch(() => '')
		return {status: r.status, stdout: r.stdout, stderr: r.stderr, log, upgrades: upgrades.join('\n'), version, lts}
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

test('an installed Node older than 26 is upgraded instead of stopping the installer', {skip}, async () => {
	const r = await runNodeStep('22.14.0')
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout, /NODE_OK/)
	assert.match(r.upgrades, /nodejs/, 'the installer must upgrade the already-installed nodejs package')
	assert.equal(r.version, '26.13.1')
})

test('Node 26 already on the machine is left alone', {skip}, async () => {
	const r = await runNodeStep('26.13.1')
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout, /NODE_OK/)
	assert.doesNotMatch(r.upgrades, /nodejs/)
	assert.equal(r.version, '26.13.1')
})

test('end-of-life Node 20 is upgraded to 26', {skip}, async () => {
	const r = await runNodeStep('20.19.0')
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.upgrades, /nodejs/)
	assert.equal(r.version, '26.13.1')
})

test('an installed Node LTS package is replaced with Node 26', {skip}, async () => {
	const r = await runNodeStep('22.23.5', {lts: 'nodejs-lts-jod'})
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout, /NODE_OK/)
	assert.equal(r.lts, '')
	assert.equal(r.version, '26.13.1')
})

test('an older version-manager Node yields to the upgraded system Node', {skip}, async () => {
	const r = await runNodeStep('22.14.0', {keepPathNode: true, systemVersion: '22.14.0'})
	assert.equal(r.status, 0, r.stdout + r.stderr)
	assert.match(r.stdout, /NODE_OK/)
})
