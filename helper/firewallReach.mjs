// Who may reach this server, with the undo armed before any rule changes.
// The undo command is fixed text: it never contains the port or the choice.
// Only this server's own rules are touched (the web app, machine forwards, app windows).
// SSH and every other rule stay in the saved files and come back with them.

import {unlink} from 'node:fs/promises'

export const UNDO_DIR = '/var/lib/modc/firewall-undo'
export const UNDO_ARGV = ['--unit=modc-firewall-undo', '--on-active=60s', '--timer-property=AccuracySec=1s', '--collect', '/usr/bin/node', '/usr/local/libexec/omarchy-server/helper.mjs', 'firewall-undo']
const RULE_FILES = ['/etc/ufw/user.rules', '/etc/ufw/user6.rules']
const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fe80::/10', 'fc00::/7']
const WAIT_MS = 60_000

const base = (file) => file.slice(file.lastIndexOf('/') + 1)
const copyPath = (file) => `${UNDO_DIR}/${base(file)}`
const missingPath = (file) => `${UNDO_DIR}/${base(file)}.missing`

async function readOrMissing(fs, file) {
	try {
		return await fs.readFile(file)
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		throw new Error('Couldn’t save the firewall rules, so they were not changed.')
	}
}

async function remove(fs, file) {
	const drop = fs.unlink ?? unlink
	try {
		await drop(file)
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error
	}
}

async function clearSaved(fs) {
	await remove(fs, `${UNDO_DIR}/waiting`)
	for (const file of RULE_FILES) {
		await remove(fs, copyPath(file))
		await remove(fs, missingPath(file))
	}
}

async function readWaiting(fs) {
	try {
		const raw = await fs.readFile(`${UNDO_DIR}/waiting`, 'utf8')
		const parsed = JSON.parse(raw)
		if (!parsed || typeof parsed.until !== 'number') return {until: Infinity}
		return parsed
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		return {until: Infinity}
	}
}

function groups(port) {
	return [
		[String(port), 'tcp', 'MODC'],
		['40000:49999', 'tcp', 'MODC machine forwards'],
		['40000:49999', 'udp', 'MODC machine forwards'],
		['7800:7899', 'tcp', 'MODC app windows'],
	]
}

async function apply(run, mode, port) {
	for (const [ports, proto, comment] of groups(port)) {
		if (mode === 'private') {
			for (const net of PRIVATE_NETS) {
				try {
					await run('ufw', ['allow', 'from', net, 'to', 'any', 'port', ports, 'proto', proto, 'comment', comment])
				} catch (error) {
					if (!net.includes(':')) throw error
				}
			}
			await run('ufw', ['delete', 'allow', `${ports}/${proto}`]).catch((error) => {
				if (!missingRule(error)) throw error
			})
		} else {
			await run('ufw', ['allow', `${ports}/${proto}`, 'comment', comment])
			for (const net of PRIVATE_NETS) {
				await run('ufw', ['delete', 'allow', 'from', net, 'to', 'any', 'port', ports, 'proto', proto]).catch((error) => {
					if (!missingRule(error)) throw error
				})
			}
		}
	}
}

function missingRule(error) {
	return /not found|non-existent|could not delete|no such/i.test(String(error?.message ?? ''))
}

async function stopTimer(run) {
	await run('systemctl', ['stop', 'modc-firewall-undo.timer', 'modc-firewall-undo.service']).catch(() => {})
}

// Copy the two saved files back and reload. A missing rule file is recorded, and a
// halfway failure uses the same copy the timer uses.
async function restore(run, fs) {
	let saved = false
	for (const file of RULE_FILES) {
		try {
			await fs.readFile(missingPath(file))
			await remove(fs, file)
			saved = true
			continue
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error
		}
		try {
			await fs.writeFile(file, await fs.readFile(copyPath(file)))
			saved = true
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error
		}
	}
	if (!saved) return false
	await run('ufw', ['reload'])
	await stopTimer(run)
	await clearSaved(fs)
	return true
}

function checkPort(port) {
	const p = Number(port)
	if (!Number.isInteger(p) || p < 1 || p > 65535 || p === 22 || p === 2021 || p === 5900 || (p >= 7800 && p <= 7899) || (p >= 40000 && p <= 49999)) {
		throw new Error('Bad port')
	}
	return p
}

export async function changeReach({run, fs, mode, port, now = Date.now}) {
	if (mode !== 'private' && mode !== 'public') throw new Error('Choose home network or any address.')
	const p = checkPort(port)
	const pending = await readWaiting(fs)
	if (pending && pending.until > now()) throw new Error('A firewall change is already waiting.')
	if (pending) await undoReach({run, fs}).catch(() => clearSaved(fs))
	await fs.mkdir(UNDO_DIR, {recursive: true, mode: 0o700})
	if (typeof fs.chmod === 'function') await fs.chmod(UNDO_DIR, 0o700).catch(() => {})
	const until = now() + WAIT_MS
	// The stamp is the lock. It is written before the rules are saved, so a second change
	// cannot start, and a crash while the rules are changing still leaves an undo behind.
	try {
		await fs.writeFile(`${UNDO_DIR}/waiting`, `${JSON.stringify({until})}\n`, {flag: 'wx', mode: 0o600})
	} catch (error) {
		if (error?.code === 'EEXIST') throw new Error('A firewall change is already waiting.')
		throw new Error('Couldn’t save the firewall rules, so they were not changed.')
	}
	try {
		for (const file of RULE_FILES) {
			const body = await readOrMissing(fs, file)
			if (body == null) await fs.writeFile(missingPath(file), 'missing\n', {mode: 0o600})
			else await fs.writeFile(copyPath(file), body, {mode: 0o600})
		}
	} catch {
		await clearSaved(fs)
		throw new Error('Couldn’t save the firewall rules, so they were not changed.')
	}
	try {
		await run('systemd-run', UNDO_ARGV)
	} catch {
		await clearSaved(fs)
		throw new Error('Couldn’t arm the undo, so the firewall was not changed.')
	}
	try {
		await apply(run, mode, p)
	} catch {
		await restore(run, fs)
		throw new Error('The firewall change failed and was put back.')
	}
	return `waiting ${until}`
}

export async function keepReach({run, fs, now = Date.now}) {
	const waiting = await readWaiting(fs)
	if (!waiting || waiting.until <= now()) throw new Error('There is no firewall change waiting.')
	await run('systemctl', ['stop', 'modc-firewall-undo.timer', 'modc-firewall-undo.service'])
	await clearSaved(fs)
	return 'ok'
}

export async function undoReach({run, fs}) {
	// Saved copies are enough. The timer runs this with no sudo user and no arguments.
	if (!(await restore(run, fs))) throw new Error('There is nothing waiting to undo.')
	return 'ok'
}

export function modeOf(text, port) {
	let open = false
	let limited = false
	for (const line of String(text ?? '').split('\n')) {
		const parts = line.trim().split(/\s+/)
		if (!parts[0]?.startsWith(`${port}/`)) continue
		if (parts.includes('Anywhere')) open = true
		else if (PRIVATE_NETS.some((net) => parts.includes(net))) limited = true
	}
	if (open) return 'public'
	if (limited) return 'private'
	return 'unknown'
}

export async function reachStatus({run, fs, port, now = Date.now}) {
	const text = await run('ufw', ['status']).catch(() => '')
	const waiting = await readWaiting(fs)
	return {mode: modeOf(text, port), waiting: Boolean(waiting && waiting.until > now()), until: waiting && typeof waiting.until === 'number' && waiting.until < Infinity ? waiting.until : null, available: true}
}
