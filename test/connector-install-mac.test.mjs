import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile, access} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'

const SCRIPT = fileURLToPath(new URL('../connector/install.sh', import.meta.url))
const AGENT = fileURLToPath(new URL('../connector/agent.py', import.meta.url))
const skip = process.platform !== 'linux' ? 'needs Linux and bash' : false
const root = await mkdtemp(join(os.tmpdir(), 'connector-mac-'))
after(() => rm(root, {recursive: true, force: true}))

const PEM = `-----BEGIN CERTIFICATE-----\n${Buffer.from('not really a certificate, just bytes').toString('base64')}\n-----END CERTIFICATE-----\n`
const CA = createHash('sha256').update(Buffer.from('not really a certificate, just bytes')).digest('hex')

async function stubs() {
	const bin = join(root, `bin-${Math.random().toString(16).slice(2)}`)
	await mkdir(bin)
	const put = async (name, body) => (await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`), chmod(join(bin, name), 0o755))
	await put('uname', '[ "$1" = -s ] && { echo Darwin; exit; }; [ "$1" = -m ] && { echo arm64; exit; }; exec /usr/bin/uname "$@"')
	await put('id', '[ "$1" = -u ] && { echo 501; exit; }; exec /usr/bin/id "$@"')
	await put('sudo', 'echo "sudo $*" >>"$FAKE_LOG"; exit 1')
	await put('launchctl', 'echo "launchctl $*" >>"$FAKE_LOG"; exit 0')
	await put('curl', `out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
echo "curl $*" >>"$FAKE_LOG"
case "$*" in *ca.crt*) printf '%s' "$FAKE_PEM" >"$out" ;; *agent.py*) cp "$FAKE_AGENT" "$out" ;; *python-build-standalone*) [ -n "$FAKE_PYTHON_TGZ" ] && cp "$FAKE_PYTHON_TGZ" "$out" ;; esac`)
	await put('python3', `if [ "$2" = enroll ]; then echo "enroll $*" >>"$FAKE_LOG"; echo "Chris's MacBook Air"; exit 0; fi
if [ "$2" = mac-screen-check ]; then echo "mac-screen-check" >>"$FAKE_LOG"; exit "\${FAKE_SCREEN:-1}"; fi
exec /usr/bin/python3 "$@"`)
	// macOS's open and pbcopy: never run Linux's own open (openvt) here.
	await put('open', 'echo "open $*" >>"$FAKE_LOG"; exit 0')
	await put('pbcopy', 'cat >"$HOME/clipboard"')
	return bin
}

function install(home, bin, args, {script = SCRIPT, env = {}} = {}) {
	const log = join(home, 'log')
	const r = spawnSync('bash', [script, ...args], {
		env: {HOME: home, PATH: `${bin}:/usr/bin:/bin`, FAKE_LOG: log, FAKE_PEM: PEM, FAKE_AGENT: AGENT, ...env},
		encoding: 'utf8',
		timeout: 30000,
	})
	return {status: r.status, out: `${r.stdout}${r.stderr}`, log}
}

test('on a Mac it installs a LaunchAgent, never asks for sudo, and asks only for terminal, desktop, files and power', {skip}, async () => {
	const home = join(root, 'mac & co')
	await mkdir(home)
	const r = install(home, await stubs(), ['--server', 'https://192.168.1.20:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal,desktop,manage,storage,backup,files'])
	assert.equal(r.status, 0, r.out)
	const log = await readFile(r.log, 'utf8')
	assert.doesNotMatch(log, /^sudo/m)
	assert.match(log, /enroll https:\/\/192\.168\.1\.20:7780 abc123 terminal,desktop,manage,files$/m)
	const plist = await readFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'utf8')
	assert.match(plist, /<string>org\.myowndatacenter\.connector<\/string>/)
	assert.ok(plist.includes(`<string>${home.replace('&', '&amp;')}/.local/share/omarchy-connector/agent.py</string>`), plist)
	assert.match(plist, /<string>\/opt\/homebrew\/bin:/)
	const parsed = spawnSync('python3', ['-c', 'import plistlib,sys,json; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))', join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist')], {encoding: 'utf8'})
	assert.equal(JSON.parse(parsed.stdout).ProgramArguments[1], `${home}/.local/share/omarchy-connector/agent.py`)
	assert.match(plist, /<key>KeepAlive<\/key><true\/>/)
	assert.match(plist, /<key>ProcessType<\/key><string>Standard<\/string>/, 'with Desktop, not throttled as a background job')
	assert.match(log, /launchctl bootstrap gui\/\d+ .*org\.myowndatacenter\.connector\.plist/)
	await access(join(home, '.config/omarchy-connector/server-ca.crt'))
	assert.match(r.out, /Chris's MacBook Air" is now in your server/)
})

test('a server with the wrong certificate is refused on a Mac too', {skip}, async () => {
	const home = join(root, 'mac-wrong')
	await mkdir(home)
	const r = install(home, await stubs(), ['--server', 'https://192.168.1.20:7780', '--ca', 'f'.repeat(64), '--token', 'abc123'])
	assert.equal(r.status, 1)
	assert.match(r.out, /isn't your server/)
	await assert.rejects(access(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist')))
})

test('uninstall on a Mac removes the LaunchAgent and the connector without sudo', {skip}, async () => {
	const home = join(root, 'mac-un')
	await mkdir(join(home, 'Library/LaunchAgents'), {recursive: true})
	await mkdir(join(home, '.local/share/omarchy-connector'), {recursive: true})
	await writeFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'x')
	const r = install(home, await stubs(), ['--uninstall'])
	assert.equal(r.status, 0, r.out)
	const log = await readFile(r.log, 'utf8')
	assert.match(log, /launchctl bootout gui\/\d+\/org\.myowndatacenter\.connector/)
	assert.doesNotMatch(log, /^sudo/m)
	await assert.rejects(access(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist')))
	await assert.rejects(access(join(home, '.local/share/omarchy-connector')))
})

test('on a Mac it skips LibreSSL 2.8 python3 on PATH and uses Homebrew OpenSSL Python for enroll and LaunchAgent', {skip}, async () => {
	const home = join(root, 'mac-libressl')
	const brewPrefix = join(root, 'fake-brew')
	await mkdir(home)
	await mkdir(join(brewPrefix, 'bin'), {recursive: true})
	const bin = await stubs()
	await writeFile(
		join(bin, 'python3'),
		`#!/bin/bash
if [[ "$*" == *"OPENSSL_VERSION"* ]]; then
  exec /usr/bin/python3 -c 'import ssl, sys; ssl.OPENSSL_VERSION = "LibreSSL 2.8.3"; exec(sys.argv[1])' "$2"
fi
echo "wrong-python3 $*" >>"$FAKE_LOG"
exit 1
`,
	)
	await chmod(join(bin, 'python3'), 0o755)
	await writeFile(join(bin, 'brew'), `#!/bin/bash\n[ "$1" = "--prefix" ] && { echo "${brewPrefix}"; exit 0; }\nexit 0\n`)
	await chmod(join(bin, 'brew'), 0o755)
	const brewPy = join(brewPrefix, 'bin', 'python3.14')
	await writeFile(
		brewPy,
		`#!/bin/bash
if [ "$2" = enroll ]; then echo "brew-enroll $*" >>"$FAKE_LOG"; echo "Nate's Mac Studio"; exit 0; fi
exec /usr/bin/python3 "$@"
`,
	)
	await chmod(brewPy, 0o755)

	const r = install(home, bin, ['--server', 'https://100.68.115.94:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal,files'])
	assert.equal(r.status, 0, r.out)
	const log = await readFile(r.log, 'utf8')
	assert.doesNotMatch(log, /wrong-python3/)
	assert.match(log, /brew-enroll .* enroll https:\/\/100\.68\.115\.94:7780 abc123 terminal,files$/m)
	const plist = await readFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'utf8')
	assert.ok(plist.includes(`<string>${brewPy}</string>`), plist)
})

// Apple's own python3 (LibreSSL 2.8) can't check this server's certificate. With nothing better and no
// Homebrew, the installer fetches its own Python into the connector's folder, pinned by SHA-256.
async function appleOnly() {
	const bin = await stubs()
	await writeFile(join(bin, 'python3'), `#!/bin/bash
if [[ "$*" == *"OPENSSL_VERSION"* ]]; then
  exec /usr/bin/python3 -c 'import ssl, sys; ssl.OPENSSL_VERSION = "LibreSSL 2.8.3"; exec(sys.argv[1])' "$2"
fi
echo "apple-python3 $*" >>"$FAKE_LOG"
exit 1
`)
	await chmod(join(bin, 'python3'), 0o755)
	return bin
}
async function fakePython() {
	const dir = join(root, `pbs-${Math.random().toString(16).slice(2)}`)
	await mkdir(join(dir, 'python', 'bin'), {recursive: true})
	await writeFile(join(dir, 'python', 'bin', 'python3'), `#!/bin/bash
if [ "$2" = enroll ]; then echo "bundled-enroll $*" >>"$FAKE_LOG"; echo "Chris's MacBook Pro"; exit 0; fi
exec /usr/bin/python3 "$@"
`)
	await chmod(join(dir, 'python', 'bin', 'python3'), 0o755)
	const tgz = join(dir, 'python.tar.gz')
	assert.equal(spawnSync('tar', ['-czf', tgz, '-C', dir, 'python']).status, 0)
	const sum = createHash('sha256').update(await readFile(tgz)).digest('hex')
	return {tgz, sum}
}
const PINNED_ARM = '608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255'
async function scriptPinning(sum) {
	const text = await readFile(SCRIPT, 'utf8')
	assert.ok(text.includes(`sum=${PINNED_ARM}`))
	const copy = join(root, `install-${Math.random().toString(16).slice(2)}.sh`)
	// This Linux test machine has a real Python in /usr/local, where a Mac's Homebrew one would be.
	assert.ok(text.includes('dirs+=(/opt/homebrew /usr/local)'))
	const noBrew = join(root, 'no-homebrew')
	await writeFile(copy, text.replace(`sum=${PINNED_ARM}`, `sum=${sum}`).replace('dirs+=(/opt/homebrew /usr/local)', `dirs+=(${noBrew})`))
	return copy
}
const ARGS = ['--server', 'https://192.168.25.80:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal,desktop,manage,storage,backup,files']

test('a Mac with only Apple’s python3 and no Homebrew gets its own Python, with no password', {skip}, async () => {
	const home = join(root, 'mac-bundled')
	await mkdir(home)
	const {tgz, sum} = await fakePython()
	const r = install(home, await appleOnly(), ARGS, {script: await scriptPinning(sum), env: {FAKE_PYTHON_TGZ: tgz}})
	assert.equal(r.status, 0, r.out)
	const log = await readFile(r.log, 'utf8')
	const py = `${home}/.local/share/omarchy-connector/python/bin/python3`
	assert.match(log, /curl .*https:\/\/github\.com\/astral-sh\/python-build-standalone\/releases\/download\/20261215\/cpython-3\.12\.16%2B20261215-aarch64-apple-darwin-install_only_stripped\.tar\.gz/)
	assert.match(log, /bundled-enroll .* enroll https:\/\/192\.168\.25\.80:7780 abc123 terminal,desktop,manage,files$/m)
	assert.doesNotMatch(log, /apple-python3 .*enroll/)
	assert.doesNotMatch(log, /^sudo/m)
	const plist = await readFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'utf8')
	assert.ok(plist.includes(`<string>${py}</string>`), plist)
	assert.match(r.out, /Getting Python for the connector/)
	await assert.rejects(access(`${home}/.local/share/omarchy-connector/python.new`))

	// Installing again uses the Python it already has.
	await writeFile(r.log, '')
	const again = install(home, await appleOnly(), ARGS, {script: await scriptPinning(sum), env: {FAKE_PYTHON_TGZ: tgz}})
	assert.equal(again.status, 0, again.out)
	assert.doesNotMatch(await readFile(again.log, 'utf8'), /python-build-standalone/)

	// Uninstalling removes it with the connector.
	assert.equal(install(home, await appleOnly(), ['--uninstall'], {script: await scriptPinning(sum)}).status, 0)
	await assert.rejects(access(py))
})

test('a Python download that doesn’t match its checksum is never used', {skip}, async () => {
	const home = join(root, 'mac-badsum')
	await mkdir(home)
	const {tgz} = await fakePython()
	const r = install(home, await appleOnly(), ARGS, {script: await scriptPinning(PINNED_ARM), env: {FAKE_PYTHON_TGZ: tgz}})
	assert.equal(r.status, 1)
	assert.match(r.out, /didn't match its checksum/)
	assert.match(r.out, /Couldn't get a Python for the connector/)
	await assert.rejects(access(`${home}/.local/share/omarchy-connector/python`))
	await assert.rejects(access(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist')))
	assert.doesNotMatch(await readFile(r.log, 'utf8'), /enroll/)
})

const DESK = ['--server', 'https://192.168.1.20:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal,desktop,files']

test('with Desktop chosen, a Mac gets the steps to allow the connector, and no Screen Sharing password', {skip}, async () => {
	const home = join(root, 'mac-desktop')
	await mkdir(home)
	const bin = await stubs()
	const r = install(home, bin, DESK)
	assert.equal(r.status, 0, r.out)
	await assert.rejects(access(join(home, '.local/share/omarchy-connector/mac-screen-password')), 'nothing for Screen Sharing')
	assert.match(r.out, /One more step for the desktop: allow the connector in two places on this Mac/)
	// The Python macOS will list (this test's python3 stand-in runs the real one).
	const real = spawnSync('/usr/bin/python3', ['-c', 'import os, sys; print(os.path.realpath(sys.executable))'], {encoding: 'utf8'}).stdout.trim()
	const who = real.split('/').pop()
	assert.ok(r.out.includes(`Privacy & Security › Screen Recording: turn on ${who}.`), r.out)
	assert.ok(r.out.includes(`Privacy & Security › Accessibility: turn on ${who}, for the mouse and keyboard.`))
	assert.ok(r.out.includes(`(press ⌘⇧G and paste): ${real}`), 'where to find it')
	assert.match(r.out, /On but the desktop still asks\? Select it, remove it with −, and add it again/)
	assert.match(r.out, /On macOS 15 and later, macOS asks now and then whether to keep allowing it/)
	assert.match(r.out, /Screen Sharing isn’t needed: nothing on this Mac is opened to your network\. Keep it only to reach the lock or login screen remotely/)
	// No private Python could be had here (no download), so it says what a shared one means.
	assert.match(r.out, /couldn't get its own Python, so the desktop uses this Mac's: what you allow for it, every script run with that Python gets too/)
	assert.doesNotMatch(r.out, /VNC|its password|this password/i, 'no Screen Sharing password')
	const log = await readFile(r.log, 'utf8')
	assert.match(log, /^open x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_ScreenCapture$/m, 'System Settings opens at Screen Recording')
	assert.doesNotMatch(log, /Sharing-Settings|mac-screen-check/)
	assert.doesNotMatch(log, /^sudo/m, 'no administrator password')
	assert.ok(log.indexOf('enroll') < log.indexOf('open x-apple'), 'shown after joining')

	// A Mac set up for Screen Sharing by an older connector keeps its password (it still works until
	// the connector's own screen is allowed), and is told it can turn Screen Sharing off.
	const pwFile = join(home, '.local/share/omarchy-connector/mac-screen-password')
	await writeFile(pwFile, 'Ab3dEf7h', {mode: 0o600})
	const again = install(home, bin, DESK)
	assert.equal(again.status, 0, again.out)
	assert.equal(await readFile(pwFile, 'utf8'), 'Ab3dEf7h')
	assert.match(again.out, /Screen Sharing was set up for the desktop before\. Once this works, you can turn it off/)
	assert.doesNotMatch(again.out, /Ab3dEf7h/, 'the old password isn’t shown')

	const gone = install(home, bin, ['--uninstall'])
	assert.equal(gone.status, 0, gone.out)
	await assert.rejects(access(pwFile))
	assert.match(gone.out, /Screen Sharing is still on with the connector's password/)
	assert.match(gone.out, /remove it \(its Python\) from System Settings › Privacy & Security › Screen Recording and Accessibility/)
})

test('without Desktop chosen, a Mac gets no desktop steps', {skip}, async () => {
	const home = join(root, 'mac-no-desktop')
	await mkdir(home)
	const r = install(home, await stubs(), ['--server', 'https://192.168.1.20:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal,files'])
	assert.equal(r.status, 0, r.out)
	await assert.rejects(access(join(home, '.local/share/omarchy-connector/mac-screen-password')))
	assert.doesNotMatch(r.out, /Screen Sharing|Screen Recording|Accessibility|own Python/)
	assert.doesNotMatch(await readFile(r.log, 'utf8'), /mac-screen-check|^open |python-build-standalone/m)
	const plist = await readFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'utf8')
	assert.match(plist, /<key>ProcessType<\/key><string>Background<\/string>/)
})

test('the Mac never tries to install Linux screen sharing for Desktop', {skip}, async () => {
	const home = join(root, 'mac-no-pkgs')
	await mkdir(home)
	const r = install(home, await stubs(), DESK)
	assert.equal(r.status, 0, r.out)
	assert.doesNotMatch(r.out, /x11vnc|wayvnc|sudo needed/)
})

test('with Desktop chosen, a Mac with Homebrew Python still gets the connector its own Python', {skip}, async () => {
	const home = join(root, 'mac-desktop-own')
	await mkdir(home)
	const {tgz, sum} = await fakePython()
	const r = install(home, await stubs(), DESK, {script: await scriptPinning(sum), env: {FAKE_PYTHON_TGZ: tgz}})
	assert.equal(r.status, 0, r.out)
	const py = `${home}/.local/share/omarchy-connector/python/bin/python3`
	const plist = await readFile(join(home, 'Library/LaunchAgents/org.myowndatacenter.connector.plist'), 'utf8')
	assert.ok(plist.includes(`<string>${py}</string>`), 'its own, even though python3 on PATH works')
	assert.match(await readFile(r.log, 'utf8'), /bundled-enroll /)
	assert.doesNotMatch(r.out, /own Python, so the desktop uses/)
	// Without Desktop, the Python already on this Mac is used as before.
	const other = join(root, 'mac-no-desktop-shared')
	await mkdir(other)
	const plain = install(other, await stubs(), ['--server', 'https://192.168.1.20:7780', '--ca', CA, '--token', 'abc123', '--allow', 'terminal'], {script: await scriptPinning(sum), env: {FAKE_PYTHON_TGZ: tgz}})
	assert.equal(plain.status, 0, plain.out)
	assert.doesNotMatch(await readFile(plain.log, 'utf8'), /python-build-standalone/)
})
