import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createHelper, dispatchMain, greetdSignInConfig} from '../helper/helper.mjs'
import {lockOmarchyDesktop} from '../omarchyd/desktop-lock.mjs'
import {createWifi, parseNmcliNetworks} from '../omarchyd/wifi.mjs'

const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}
const CONF = '/etc/greetd/config.toml'
const ONCE = '/run/modc-sign-in/greetd.toml'
const DROPIN = '/run/systemd/system/greetd.service.d/zz-modc-sign-in.conf'
const greetd = '[terminal]\nvt = 1\n\n[general]\nservice = "omarchy-login"\n\n[default_session]\ncommand = "/usr/share/omarchy/default/splash/greeter chris"\nuser = "greeter"\n'

function greetdMachine({sddmToo = false, starts = true} = {}) {
	const files = new Map([[CONF, greetd], ['/usr/share/omarchy/default/splash/login-session', ''], ['/run/greetd.run', '']])
	if (sddmToo) files.set('/usr/lib/systemd/system/sddm.service', '')
	const log = []
	let signedIn = false
	let atRestart = null
	const fs = {
		readFile: async (p) => {
			if (!files.has(p)) throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
			return files.get(p)
		},
		writeFile: async (p, t) => void files.set(p, t),
		mkdir: async () => {},
	}
	const run = async (cmd, args) => {
		log.push([cmd, ...args].join(' '))
		if (cmd === 'rm') for (const f of args.slice(1)) files.delete(f)
		if (cmd === 'loginctl') return args[0] === 'list-sessions' ? (signedIn ? '1 1000 chris seat0\n' : '') : 'Name=chris\nType=wayland\nState=active\nClass=user\n'
		if (cmd === 'systemctl' && args[0] === 'is-active') return args[1] === 'greetd.service' ? 'active\n' : 'inactive\n'
		if (cmd === 'systemctl' && args[0] === 'restart') {
			atRestart = {unit: args[1], once: files.get(ONCE), dropin: files.get(DROPIN), ran: files.has('/run/greetd.run')}
			if (!starts) throw new Error('greetd failed')
			signedIn = true
		}
		return ''
	}
	return {h: createHelper({user, fs, run}), files, log, at: () => atRestart}
}

test('greetd: signs in once from /run, and the real settings are never touched', async () => {
	const m = greetdMachine({sddmToo: true})
	assert.equal(await m.h.handle('desktop-sign-in'), 'signed-in')
	assert.equal(m.at().unit, 'greetd.service', 'an SDDM left installed is not started')
	assert.match(m.at().once, /\[initial_session\]\ncommand = "\/usr\/share\/omarchy\/default\/splash\/login-session"\nuser = "chris"/)
	assert.match(m.at().dropin, /ExecStart=\nExecStart=\/usr\/bin\/greetd --config \/run\/modc-sign-in\/greetd\.toml/)
	assert.equal(m.at().ran, false, 'greetd only signs in by itself without this file')
	assert.equal(m.files.get(CONF), greetd)
	assert.ok(!m.files.has(ONCE) && !m.files.has(DROPIN))
	assert.equal(m.log.at(-1), 'systemctl daemon-reload')
})

test('greetd: a failed start still removes the one-time sign-in', async () => {
	const m = greetdMachine({starts: false})
	await assert.rejects(m.h.handle('desktop-sign-in'))
	assert.ok(!m.files.has(ONCE) && !m.files.has(DROPIN))
	assert.equal(m.files.get(CONF), greetd)
})

test('greetd: a sign-in already in the settings is replaced, not doubled', () => {
	const text = greetdSignInConfig(`${greetd}\n[initial_session]\ncommand = "x"\nuser = "someone"\n`, 'chris')
	assert.equal(text.match(/\[initial_session\]/g).length, 1)
	assert.doesNotMatch(text, /someone/)
	assert.match(text, /service = "omarchy-login"/)
})

test('nmcli: names with colons, one row per name, open and hidden networks', () => {
	const nets = parseNmcliNetworks('*:60:WPA2:Home\n :90:WPA2:Home\n :70::Cafe\\: free\n :50:WPA3:back\\\\slash\n :40:WPA2:\n')
	assert.deepEqual(nets, [
		{ssid: 'Home', signal: 60, authenticated: true, active: true},
		{ssid: 'Cafe: free', signal: 70, authenticated: false, active: false},
		{ssid: 'back\\slash', signal: 50, authenticated: true, active: false},
	])
})

function wifiOn(nm, helper = async () => 'ok') {
	const calls = []
	const sh = async (cmd, args) => {
		calls.push([cmd, ...args].join(' '))
		if (cmd === 'nmcli') return args.includes('RUNNING') ? {ok: nm, out: nm ? 'running\n' : '', err: ''} : {ok: nm, out: '*:80:WPA2:Home\n', err: ''}
		if (args[0] === 'station' && args[2] === 'show') return {ok: true, out: '  Connected network     Old Home  \n', err: ''}
		return {ok: true, out: '', err: ''}
	}
	const asked = []
	return {calls, asked, wifi: createWifi({sh, iface: async () => 'wlan0', helper: async (...a) => (asked.push(a), helper(...a))})}
}

test('Wi-Fi: NetworkManager when it runs, iwd when it doesn’t', async () => {
	const nm = wifiOn(true)
	assert.deepEqual(await nm.wifi.connected(), {status: 'connected', ssid: 'Home'})
	assert.equal(await nm.wifi.connect({ssid: 'Home', password: 'secret pass'}), true)
	await nm.wifi.disconnect()
	assert.deepEqual(nm.asked, [['wifi-connect', ['wlan0', 'Home'], 'secret pass'], ['wifi-disconnect', ['wlan0'], undefined]])
	assert.ok(!nm.calls.some((c) => c.startsWith('iwctl')))
	const iwd = wifiOn(false)
	assert.deepEqual(await iwd.wifi.connected(), {status: 'connected', ssid: 'Old Home'})
	await iwd.wifi.connect({ssid: 'Home', password: 'pw'})
	assert.ok(iwd.calls.includes('iwctl --passphrase pw station wlan0 connect Home'))
	assert.equal(iwd.asked.length, 0)
})

test('Wi-Fi: an older helper says to run the installer', async () => {
	const w = wifiOn(true, async () => {
		throw new Error('Unknown action: wifi-connect')
	})
	await assert.rejects(w.wifi.connect({ssid: 'Home'}), /Run the installer again/)
})

test('Wi-Fi helper: bad names never reach nmcli, and errors never repeat the password', async () => {
	const ran = []
	const h = createHelper({user, fs: {}, run: async (cmd, args) => {
		ran.push([cmd, ...args])
		throw new Error(`Command failed: nmcli ${args.join(' ')}`)
	}})
	await assert.rejects(h.handle('wifi-connect', ['--help', 'Home'], 'x'), /No such Wi-Fi card/)
	await assert.rejects(h.handle('wifi-connect', ['wlan0', 'a\nb'], 'x'), /Pick a network/)
	assert.equal(ran.length, 0)
	await assert.rejects(h.handle('wifi-connect', ['wlan0', 'Home'], 'hunter22'), (e) => !e.message.includes('hunter22'))
})

async function lockIn({tiny = false, answer = 'ok\n', ok = true, commands = ['omarchy-system', 'omarchy-shell'], desktop = true} = {}) {
	const runtime = await mkdtemp(join(os.tmpdir(), 'modc-lock-'))
	try {
		if (desktop) {
			await writeFile(join(runtime, 'wayland-1'), '')
			await mkdir(join(runtime, 'hypr', 'sig1'), {recursive: true})
		}
		if (tiny) await writeFile(join(runtime, 'omarchy-tiny'), '')
		const calls = []
		const sh = async (cmd, args, _t, env) => {
			calls.push({line: [cmd, ...args].join(' '), env})
			if (cmd === '/o/omarchy-shell') return {ok, out: answer, err: ''}
			if (cmd === '/o/omarchy-system') return {ok, out: '', err: 'no'}
			if (args[0] === 'list-sessions') return {ok: true, out: '2 1000 chris seat0\n', err: ''}
			if (args[0] === 'show-session') return {ok: true, out: 'wayland\n', err: ''}
			return {ok: true, out: '', err: ''}
		}
		const result = await lockOmarchyDesktop({sh, runtime, user: 'chris', env: {PATH: '/usr/bin'}, log: () => {}, findCommand: async (n) => (commands.includes(n) ? `/o/${n}` : null)})
		return {result, calls, lines: calls.map((c) => c.line)}
	} finally {
		await rm(runtime, {recursive: true, force: true})
	}
}

test('lock: Tiny signs out, and a failure is reported instead of passing as locked', async () => {
	const r = await lockIn({tiny: true})
	assert.equal(r.result, 'signed-out')
	assert.deepEqual(r.lines, ['/o/omarchy-system logout'])
	assert.equal(r.calls[0].env.HYPRLAND_INSTANCE_SIGNATURE, 'sig1')
	assert.equal(r.calls[0].env.WAYLAND_DISPLAY, 'wayland-1')
	await assert.rejects(lockIn({tiny: true, ok: false}), /couldn’t sign out/)
})

test('lock: Omarchy’s shell locks; if it says it failed, hyprlock is tried', async () => {
	assert.deepEqual((await lockIn()).lines, ['/o/omarchy-shell lock lock'])
	const failed = await lockIn({answer: 'failed\n'})
	assert.match(failed.lines[1], /^systemd-run .*hyprlock$/)
})

test('lock: older Omarchy still goes through loginctl, and no desktop is no error', async () => {
	const old = await lockIn({commands: []})
	assert.equal(old.lines.at(-1), 'loginctl lock-session 2')
	assert.equal(old.result, 'asked')
})

test('the helper reads the Wi-Fi password from its input', async () => {
	const ran = []
	const fs = {readFile: async () => 'chris:x:1000:1000::/home/chris:/bin/bash\n'}
	await dispatchMain('wifi-connect', ['wlan0', 'Home'], {env: {SUDO_USER: 'chris', SUDO_UID: '1000', SUDO_GID: '1000'}, fs, stdin: 'pw12345678', run: async (c, a) => (ran.push([c, ...a]), '')})
	assert.deepEqual(ran[0], ['nmcli', '-w', '30', 'device', 'wifi', 'connect', 'Home', 'password', 'pw12345678', 'ifname', 'wlan0'])
})
