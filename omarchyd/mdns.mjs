// Names on the home network for installed apps: "ha.local" for Home Assistant. This server announces
// each name over mDNS (Bonjour) with Avahi, pointing at this server's address, so phones and laptops on
// the same network can type ha.local:8123 instead of an IP. One `avahi-publish -a -R` per name: the name
// is gone as soon as that process ends (the app is removed, renamed or moved away).
import {execFile, spawn as nodeSpawn} from 'node:child_process'
import {existsSync} from 'node:fs'
import {delimiter, join} from 'node:path'

// One DNS label: what goes before ".local".
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
// Apps whose id is long or not what people call them.
const SHORT = {'home-assistant': 'ha', homeassistant: 'ha'}
const KEPT = new Set(['localhost', 'local', 'wpad', 'gateway', 'router'])

/** "HA.local", " ha " and "ha.local." all mean "ha". */
export function cleanName(raw) {
	return String(raw ?? '')
		.trim()
		.toLowerCase()
		.replace(/\.$/, '')
		.replace(/\.local$/, '')
}

/** Why a name can't be used, or "". */
export function nameProblem(name, {serverName = ''} = {}) {
	if (!name) return 'Type a name, or clear it to skip.'
	if (name.length > 63) return 'Use 63 letters or fewer.'
	if (!LABEL.test(name)) return 'Use letters, numbers and dashes (not at the start or end), like ha or my-cloud.'
	if (KEPT.has(name)) return `${name}.local is kept for the network itself.`
	if (serverName && name === cleanName(serverName)) return `${name}.local is this server’s own name.`
	return ''
}

/** A name to offer for an app: ha for Home Assistant, otherwise its id made into one label. */
export function suggestName(appId) {
	const id = String(appId ?? '').toLowerCase()
	if (SHORT[id]) return SHORT[id]
	const slug = id
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
		.slice(0, 63)
		.replace(/-$/, '')
	return LABEL.test(slug) && !KEPT.has(slug) ? slug : ''
}

function onPath(cmd) {
	for (const dir of String(process.env.PATH ?? '').split(delimiter)) if (dir && existsSync(join(dir, cmd))) return true
	return false
}

const AVAHI_SOCKET = '/run/avahi-daemon/socket'

export function createNamePublisher({ip = () => '', spawn = nodeSpawn, run = execFile, hasCommand = onPath, daemonUp = () => existsSync(AVAHI_SOCKET), retryMs = 5_000, maxRetryMs = 60_000, checkMs = 60_000} = {}) {
	// key (app id) -> {name, child, state: starting|on|taken|waiting, tries, timer, address}
	const entries = new Map()
	let closed = false
	let address = ''

	function available() {
		if (!hasCommand('avahi-publish')) return {ok: false, why: 'Names need Avahi on this server. Install it (on Omarchy: omarchy pkg add avahi), then turn it on: sudo systemctl enable --now avahi-daemon'}
		if (!daemonUp()) return {ok: false, why: 'Avahi isn’t running on this server. Turn it on: sudo systemctl enable --now avahi-daemon'}
		if (!ip()) return {ok: false, why: 'This server has no home-network address to give the name.'}
		return {ok: true, why: ''}
	}

	function stop(entry) {
		clearTimeout(entry.timer)
		entry.timer = null
		const child = entry.child
		entry.child = null
		if (child && child.exitCode === null) child.kill('SIGTERM')
	}

	function start(key) {
		const entry = entries.get(key)
		if (!entry || closed) return
		stop(entry)
		const where = ip()
		if (!where || !available().ok) {
			entry.state = 'waiting'
			entry.timer = setTimeout(() => start(key), maxRetryMs)
			entry.timer.unref?.()
			return
		}
		entry.address = where
		entry.state = 'starting'
		let child
		try {
			// -R: no reverse (address-to-name) record, which this server's own name already has.
			child = spawn('avahi-publish', ['-a', '-R', `${entry.name}.local`, where], {stdio: ['ignore', 'pipe', 'pipe']})
		} catch {
			entry.state = 'waiting'
			entry.timer = setTimeout(() => start(key), maxRetryMs)
			entry.timer.unref?.()
			return
		}
		entry.child = child
		let said = ''
		const hear = (chunk) => {
			said = (said + String(chunk)).slice(-2000)
			if (/established/i.test(said) && entry.child === child) {
				entry.state = 'on'
				entry.tries = 0
			}
			// Another device on the network already answers to this name.
			if (/collision|conflict/i.test(said) && entry.child === child) {
				entry.state = 'taken'
				stop(entry)
			}
		}
		child.stdout?.on('data', hear)
		child.stderr?.on('data', hear)
		child.on('error', () => {})
		child.on('exit', () => {
			if (entry.child !== child || closed || entries.get(key) !== entry) return
			entry.child = null
			if (entry.state === 'taken') return
			// Avahi restarted, or the network went away: try again, more slowly each time.
			entry.state = 'waiting'
			entry.tries = (entry.tries ?? 0) + 1
			entry.timer = setTimeout(() => start(key), Math.min(maxRetryMs, retryMs * 2 ** Math.min(entry.tries - 1, 6)))
			entry.timer.unref?.()
		})
	}

	// This server's address changed (a new DHCP lease, Wi-Fi to cable): announce every name at the new one.
	const watch = setInterval(() => {
		const now = ip()
		if (now === address) return
		address = now
		for (const key of entries.keys()) start(key)
	}, checkMs)
	watch.unref?.()

	return {
		available,
		/** Make the announced names exactly these (key -> name). */
		sync(wanted) {
			if (closed) return
			address = ip()
			for (const [key, entry] of entries) {
				if (wanted.get(key) === entry.name) continue
				stop(entry)
				entries.delete(key)
			}
			for (const [key, name] of wanted) {
				if (!name || entries.has(key)) continue
				entries.set(key, {name, child: null, state: 'starting', tries: 0, timer: null, address: ''})
				start(key)
			}
		},
		/** starting, on (announced), taken (another device has it), waiting (Avahi or the network isn't ready), off. */
		state: (key) => entries.get(key)?.state ?? 'off',
		/** The address another device already answers to this name with, or "". */
		lookup(name, {timeout = 3_000} = {}) {
			if (!hasCommand('avahi-resolve-host-name') || !daemonUp()) return Promise.resolve('')
			return new Promise((resolve) => {
				run('avahi-resolve-host-name', ['-4', `${name}.local`], {timeout}, (error, stdout) => {
					if (error) return resolve('')
					const m = String(stdout).trim().split(/\s+/)
					resolve(m.length >= 2 && m[0].toLowerCase() === `${name}.local` ? m[1] : '')
				})
			})
		},
		ownAddress: () => ip(),
		close() {
			closed = true
			clearInterval(watch)
			for (const entry of entries.values()) stop(entry)
			entries.clear()
		},
	}
}

/** A publisher that announces nothing: tests, and servers where names are off. */
export function noNamePublisher(why = 'Names aren’t available on this server.') {
	return {available: () => ({ok: false, why}), sync() {}, state: () => 'off', lookup: async () => '', ownAddress: () => '', close() {}}
}
