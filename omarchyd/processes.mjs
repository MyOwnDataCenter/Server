// What's using a computer's memory and processor, grouped by program, and closing one. Read from
// /proc twice, half a second apart, so CPU is what each program uses now (not since it started).
// Only programs that run as this user can be closed. My Own Data Center itself and the desktop
// session (closing it signs you out) can't be. connector/agent.py does the same on a joined computer.
import {readFile, readdir, stat} from 'node:fs/promises'
import os from 'node:os'
import {basename} from 'node:path'

const HZ = 100 // USER_HZ: clock ticks per second in /proc/<pid>/stat on Linux
const PAGE = 4096
// Closing these ends the session: everything else, and the desktop with it.
const SESSION = new Set(['systemd', '(sd-pam)', 'sd-pam', 'dbus-daemon', 'dbus-broker', 'dbus-broker-launch', 'Hyprland', 'hyprland', 'sway', 'gnome-shell', 'kwin_wayland', 'plasmashell', 'Xorg', 'uwsm', 'login', 'sshd', 'tmux: server'])
const MODC = /omarchyd|omarchy-server|server\/cli\.mjs|myowndatacenter|omarchy-connector|connector\/agent\.py|\/agent\.py\b/i

function parseStat(text) {
	const close = text.lastIndexOf(')')
	if (close < 0) return null
	const comm = text.slice(text.indexOf('(') + 1, close)
	const f = text.slice(close + 2).split(' ')
	// f[0] is field 3 (state).
	return {comm, ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), rss: Number(f[21]) * PAGE}
}

async function users() {
	const map = new Map()
	const text = await readFile('/etc/passwd', 'utf8').catch(() => '')
	for (const line of text.split('\n')) {
		const [name, , uid] = line.split(':')
		if (name && uid) map.set(Number(uid), name)
	}
	return map
}

async function snapshot(procDir) {
	const out = new Map()
	const ids = (await readdir(procDir).catch(() => [])).filter((d) => /^\d+$/.test(d))
	await Promise.all(
		ids.map(async (id) => {
			const [st, raw, cmd] = await Promise.all([stat(`${procDir}/${id}`).catch(() => null), readFile(`${procDir}/${id}/stat`, 'utf8').catch(() => ''), readFile(`${procDir}/${id}/cmdline`).catch(() => null)])
			const s = raw ? parseStat(raw) : null
			if (!st || !s) return
			const args = cmd ? cmd.toString('utf8').split('\0').filter(Boolean) : []
			// Kernel threads have no command line and no memory of their own.
			if (!args.length) return
			out.set(Number(id), {pid: Number(id), uid: st.uid, ...s, args})
		}),
	)
	return out
}

function nameOf(p) {
	// Chrome and others rewrite their command line into one string with spaces: the program is before the first one.
	const first = basename((p.args[0] ?? '').split(' ')[0])
	return first || p.comm
}

/** This process and the ones that started it: never closed from here. */
function ownLine(list, self) {
	const line = new Set([self])
	let pid = self
	for (let i = 0; i < 64; i++) {
		const p = list.get(pid)
		if (!p || p.ppid <= 1 || line.has(p.ppid)) break
		line.add(p.ppid)
		pid = p.ppid
	}
	return line
}

/** Why this process can't be closed from here, or "". */
export function keepReason(p, {uid, line, userName}) {
	if (p.pid === 1) return 'The system'
	if (p.uid !== uid) return `Runs as ${userName(p.uid)}`
	if (line.has(p.pid) || MODC.test(p.args.join(' '))) return 'My Own Data Center'
	if (SESSION.has(p.comm) || SESSION.has(nameOf(p))) return 'Your sign-in session'
	return ''
}

export async function readProcesses({procDir = '/proc', sampleMs = 500, uid = process.getuid?.() ?? 0, self = process.pid, limit = 40} = {}) {
	const first = await snapshot(procDir)
	await new Promise((r) => setTimeout(r, sampleMs))
	const now = await snapshot(procDir)
	const names = await users()
	const userName = (id) => names.get(id) ?? String(id)
	const line = ownLine(now, self)
	const cores = os.cpus().length || 1
	const groups = new Map()
	for (const p of now.values()) {
		const before = first.get(p.pid)
		const ticks = before && before.ticks <= p.ticks ? p.ticks - before.ticks : 0
		const keep = keepReason(p, {uid, line, userName})
		const name = keep === 'My Own Data Center' ? 'My Own Data Center' : nameOf(p)
		const key = `${p.uid}\0${keep === 'My Own Data Center' ? keep : ''}\0${name}`
		const g = groups.get(key) ?? {id: key.replace(/\0/g, ':'), name, user: userName(p.uid), mine: p.uid === uid, keep: '', count: 0, mem: 0, cpu: 0, pids: []}
		g.count++
		g.mem += p.rss
		g.cpu += (100 * ticks) / HZ / (sampleMs / 1000) / cores
		g.pids.push(p.pid)
		// One process the group can't close keeps the whole group.
		if (keep && !g.keep) g.keep = keep
		groups.set(key, g)
	}
	const list = [...groups.values()].map((g) => ({...g, cpu: Math.round(g.cpu * 10) / 10}))
	list.sort((a, b) => b.mem - a.mem)
	return {groups: list.slice(0, limit), more: Math.max(0, list.length - limit), memTotal: os.totalmem(), cores, at: Date.now()}
}

/**
 * Close a program: every process of the group, by the pids it was shown with. Each pid is checked
 * again now (still there, still this program, still closable), so a pid reused since is left alone.
 * force sends SIGKILL instead of SIGTERM.
 */
export async function endProcesses({name, pids, force = false}, {procDir = '/proc', uid = process.getuid?.() ?? 0, self = process.pid, kill = process.kill.bind(process)} = {}) {
	const want = [...new Set((Array.isArray(pids) ? pids : []).map(Number).filter((n) => Number.isInteger(n) && n > 1))].slice(0, 500)
	if (!want.length || typeof name !== 'string' || !name) throw new Error('Nothing to close')
	const now = await snapshot(procDir)
	const names = await users()
	const line = ownLine(now, self)
	let ended = 0
	let refused = ''
	for (const pid of want) {
		const p = now.get(pid)
		if (!p || nameOf(p) !== name) continue
		const keep = keepReason(p, {uid, line, userName: (id) => names.get(id) ?? String(id)})
		if (keep) {
			refused = keep
			continue
		}
		try {
			kill(pid, force ? 'SIGKILL' : 'SIGTERM')
			ended++
		} catch {}
	}
	if (!ended && refused) throw new Error(`${name} can’t be closed from here: ${refused.toLowerCase()}.`)
	return {ended}
}
