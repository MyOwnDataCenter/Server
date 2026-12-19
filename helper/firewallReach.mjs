// Who may reach this server, with the undo armed before any rule changes.
// The undo command is fixed text: it never contains the port or the choice.
// Only this server's own rules are touched (the web app, machine forwards, app windows).
// SSH and every other rule stay in the saved files and come back with them.

import {unlink} from 'node:fs/promises'

export const UNDO_DIR = '/var/lib/modc/firewall-undo'
export const UNDO_ARGV = ['--unit=modc-firewall-undo', '--on-active=60s', '--timer-property=AccuracySec=1s', '--collect', '/usr/bin/node', '/usr/local/libexec/omarchy-server/helper.mjs', 'firewall-undo', 'due']
const RULE_FILES = ['/etc/ufw/user.rules', '/etc/ufw/user6.rules']
const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fe80::/10', 'fc00::/7']
const WAITING_PATH = `${UNDO_DIR}/waiting`
const APPLYING_PATH = `${UNDO_DIR}/applying`
const WAIT_MS = 60_000
const POLL_MS = 50

const base = (file) => file.slice(file.lastIndexOf('/') + 1)
const copyPath = (file) => `${UNDO_DIR}/${base(file)}`
const missingPath = (file) => `${UNDO_DIR}/${base(file)}.missing`

function defaultPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error?.code === 'EPERM'
	}
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
	// Saved rule copies go first, and the stamp last: a crash halfway leaves the stamp,
	// so a retry still knows to restore or clear the remaining copies.
	for (const file of RULE_FILES) {
		await remove(fs, copyPath(file))
		await remove(fs, missingPath(file))
	}
	await remove(fs, WAITING_PATH)
}

async function readWaiting(fs) {
	let raw
	try {
		raw = await fs.readFile(WAITING_PATH, 'utf8')
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		return {damaged: true}
	}
	try {
		const parsed = JSON.parse(raw)
		if (!parsed || typeof parsed.until !== 'number' || !Number.isFinite(parsed.until) || parsed.until <= 0) return {damaged: true}
		return {until: parsed.until}
	} catch {
		return {damaged: true}
	}
}

// The applying lock records the helper PID while it changes rules. A dead PID means
// the helper crashed, so the lock is stale and the next run can recover from the saved copies.
async function readApplying(fs, isAlive = defaultPidAlive) {
	let raw
	try {
		raw = await fs.readFile(APPLYING_PATH, 'utf8')
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		return null
	}
	try {
		const parsed = JSON.parse(raw)
		return Number.isInteger(parsed?.pid) && parsed.pid > 0 && isAlive(parsed.pid) ? parsed : null
	} catch {
		return null
	}
}

async function acquireApplying(fs, {isAlive, now, pid}) {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await fs.writeFile(APPLYING_PATH, `${JSON.stringify({pid, started: now()})}\n`, {flag: 'wx', mode: 0o600})
			return
		} catch (error) {
			if (error?.code !== 'EEXIST') throw new Error('Couldn’t start the firewall change.')
			if (await readApplying(fs, isAlive)) throw new Error('A firewall change is already waiting.')
			await remove(fs, APPLYING_PATH)
		}
	}
	throw new Error('A firewall change is already waiting.')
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

async function stopTimer(run, {strict = false} = {}) {
	const stopped = run('systemctl', ['stop', 'modc-firewall-undo.timer', 'modc-firewall-undo.service'])
	if (strict) await stopped
	else await stopped.catch(() => {})
}

// Copy the two saved files back and reload. A missing rule file is recorded, and a
// halfway failure uses the same copy the timer uses.
async function restore(run, fs, {fromTimer = false} = {}) {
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
	// The timer runs inside modc-firewall-undo.service; stopping both units here would
	// kill this process before clearSaved. The fired timer has done its job.
	if (!fromTimer) await stopTimer(run)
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

// A previous change is either still waiting, or it expired and must be put back before
// a new one starts. A failed restore keeps its copies and stamp so a later run can retry.
async function settlePending({run, fs, now, isAlive}) {
	if (await readApplying(fs, isAlive)) throw new Error('A firewall change is already waiting.')
	const pending = await readWaiting(fs)
	if (!pending) {
		try {
			await restore(run, fs)
		} catch {
			throw new Error('The previous firewall change could not be put back. Its saved rules were kept.')
		}
		return
	}
	if (!pending.damaged && pending.until > now()) throw new Error('A firewall change is already waiting.')
	try {
		const restored = await restore(run, fs)
		if (!restored) await remove(fs, WAITING_PATH)
	} catch {
		throw new Error('The previous firewall change could not be put back. Its saved rules were kept.')
	}
}

export async function changeReach({run, fs, mode, port, now = Date.now, isAlive = defaultPidAlive, pid = process.pid}) {
	if (mode !== 'private' && mode !== 'public') throw new Error('Choose home network or any address.')
	const p = checkPort(port)
	await fs.mkdir(UNDO_DIR, {recursive: true, mode: 0o700})
	if (typeof fs.chmod === 'function') await fs.chmod(UNDO_DIR, 0o700).catch(() => {})
	await settlePending({run, fs, now, isAlive})
	await acquireApplying(fs, {isAlive, now, pid})
	try {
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
		let until = now() + WAIT_MS
		// The stamp is the lock. It is written before the timer is armed, so a crash while
		// the rules are changing still leaves an undo behind.
		try {
			await fs.writeFile(WAITING_PATH, `${JSON.stringify({until})}\n`, {flag: 'wx', mode: 0o600})
		} catch (error) {
			await clearSaved(fs)
			if (error?.code === 'EEXIST') throw new Error('A firewall change is already waiting.')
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
			let putBack = false
			let failure = null
			try {
				putBack = await restore(run, fs)
			} catch (error) {
				failure = error
			}
			if (putBack) throw new Error('The firewall change failed and was put back.')
			if (!failure) await clearSaved(fs)
			throw new Error('The firewall change failed, and the saved rules could not be put back. The saved copy was kept.')
		}
		// The 60 s countdown starts when the change is complete, not when it began applying.
		const extended = now() + WAIT_MS
		try {
			await fs.writeFile(WAITING_PATH, `${JSON.stringify({until: extended})}\n`, {mode: 0o600})
			until = extended
		} catch {
			/* keep the original deadline; the armed timer still puts the rules back */
		}
		return `waiting ${until}`
	} finally {
		await remove(fs, APPLYING_PATH).catch(() => {})
	}
}

export async function keepReach({run, fs, now = Date.now, isAlive = defaultPidAlive}) {
	if (await readApplying(fs, isAlive)) throw new Error('A firewall change is still being applied.')
	const waiting = await readWaiting(fs)
	if (!waiting || waiting.damaged || waiting.until <= now()) throw new Error('There is no firewall change waiting.')
	await stopTimer(run, {strict: true})
	await clearSaved(fs)
	return 'ok'
}

export async function undoReach({run, fs, now = Date.now, due = false, sleep = defaultSleep, isAlive = defaultPidAlive}) {
	if (due) {
		// The timer fires on its original schedule, even if applying took longer and pushed
		// the deadline out. Wait for the applying helper, then wait until the real deadline.
		for (;;) {
			if (await readApplying(fs, isAlive)) {
				await sleep(POLL_MS)
				continue
			}
			const waiting = await readWaiting(fs)
			if (!waiting) return 'ok'
			if (waiting.damaged) break
			if (now() < waiting.until) {
				const ms = Math.min(Math.max(1, waiting.until - now()), 1000)
				await sleep(ms)
				continue
			}
			break
		}
	} else if (await readApplying(fs, isAlive)) {
		throw new Error('A firewall change is still being applied.')
	}
	const restored = await restore(run, fs, {fromTimer: due})
	if (!restored) {
		const waiting = await readWaiting(fs)
		if (waiting?.damaged) await remove(fs, WAITING_PATH)
		if (due) return 'ok'
		throw new Error('There is nothing waiting to undo.')
	}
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
	const active = Boolean(waiting && (waiting.damaged || waiting.until > now()))
	return {mode: modeOf(text, port), waiting: active, until: waiting && !waiting.damaged ? waiting.until : null, available: true}
}
