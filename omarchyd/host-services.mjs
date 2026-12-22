import {execFile} from 'node:child_process'

const UNIT = /^[A-Za-z0-9@._:-]{1,128}$/
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const sh = (cmd, args, timeout = 15_000) =>
	new Promise((resolve) => {
		execFile(cmd, args, {timeout}, (err, out, errOut) => resolve({ok: !err, out: String(out ?? ''), err: String(errOut ?? err?.message ?? '')}))
	})

export function parseSystemdUnits(stdout, scope) {
	const out = []
	for (const raw of String(stdout || '').split('\n')) {
		const line = raw.trim()
		if (!line) continue
		const match = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line)
		if (!match || !UNIT.test(match[1])) continue
		out.push({name: match[1], scope, load: match[2], active: match[3], sub: match[4], description: (match[5] ?? '').trim().slice(0, 200)})
	}
	return out
}

export function parseContainers(stdout, engine) {
	const text = String(stdout || '').trim()
	if (!text) return []
	let rows = []
	if (text.startsWith('[')) {
		try {
			const parsed = JSON.parse(text)
			if (Array.isArray(parsed)) rows = parsed
		} catch {
			rows = []
		}
	} else {
		for (const line of text.split('\n')) {
			const trimmed = line.trim()
			if (!trimmed) continue
			try {
				const obj = JSON.parse(trimmed)
				if (obj && typeof obj === 'object') rows.push(obj)
			} catch {
			}
		}
	}
	const out = []
	for (const row of rows.slice(0, 100)) {
		if (!row || typeof row !== 'object') continue
		const names = row.Names
		const cname = (Array.isArray(names) ? String(names[0] ?? '') : String(names || row.Name || '')).replace(/^\//, '')
		const cid = String(row.Id || row.ID || '').slice(0, 16)
		if (!cname && !cid) continue
		out.push({
			id: cid,
			name: (cname || cid).slice(0, 160),
			image: String(row.Image || '').slice(0, 160),
			state: String(row.State || '').toLowerCase().slice(0, 32),
			status: String(row.Status || '').slice(0, 120),
			engine,
		})
	}
	return out
}

async function containerEngine() {
	for (const name of ['podman', 'docker']) {
		const r = await sh(name, ['--version'], 4_000)
		if (r.ok) return name
	}
	return ''
}

export async function listHostServices() {
	let systemd = []
	let systemFailed = []
	const user = await sh('systemctl', ['--user', 'list-units', '--type=service', '--all', '--no-pager', '--no-legend', '--plain'])
	if (user.ok || user.out) systemd = parseSystemdUnits(user.out, 'user').slice(0, 200)
	const failed = await sh('systemctl', ['--system', 'list-units', '--type=service', '--state=failed', '--no-pager', '--no-legend', '--plain'])
	if (failed.ok || failed.out) systemFailed = parseSystemdUnits(failed.out, 'system').slice(0, 50)
	const engine = await containerEngine()
	let containers = []
	if (engine) {
		const listed = await sh(engine, ['ps', '-a', '--format', 'json'])
		if (listed.ok) containers = parseContainers(listed.out, engine)
	}
	return {systemd, systemFailed, containers, engine}
}

export async function hostServiceLogs(input) {
	const kind = String(input?.kind ?? '')
	const name = String(input?.name ?? '')
	const lines = Math.max(10, Math.min(1000, Number(input?.lines) || 200))
	if (kind === 'user' || kind === 'system') {
		if (!UNIT.test(name)) throw new Error('Invalid service name')
		const args = kind === 'user' ? ['--user', '-u', name, '-n', String(lines), '--no-pager', '-o', 'short-iso'] : ['-u', name, '-n', String(lines), '--no-pager', '-o', 'short-iso']
		const r = await sh('journalctl', args)
		const text = r.out || r.err || 'No log lines.'
		return {logs: text.slice(-200_000)}
	}
	if (kind === 'container') {
		if (!CONTAINER.test(name)) throw new Error('Invalid container name')
		const engine = await containerEngine()
		if (!engine) throw new Error('No container runtime (podman or docker) is installed')
		const r = await sh(engine, ['logs', '--tail', String(lines), name])
		const text = (r.out || '') + (r.err || '') || 'No log lines.'
		return {logs: text.slice(-200_000)}
	}
	throw new Error('Unknown service kind')
}

export async function controlHostService(input) {
	const kind = String(input?.kind ?? '')
	const name = String(input?.name ?? '')
	const action = String(input?.action ?? '')
	if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Choose start, stop or restart')
	if (kind === 'user') {
		if (!UNIT.test(name)) throw new Error('Invalid service name')
		const r = await sh('systemctl', ['--user', action, name])
		if (!r.ok) throw new Error(r.err.trim() || `Couldn’t ${action} ${name}`)
		return true
	}
	if (kind === 'container') {
		if (!CONTAINER.test(name)) throw new Error('Invalid container name')
		const engine = await containerEngine()
		if (!engine) throw new Error('No container runtime (podman or docker) is installed')
		const r = await sh(engine, [action, name])
		if (!r.ok) throw new Error(r.err.trim() || `Couldn’t ${action} ${name}`)
		return true
	}
	throw new Error('System services are read-only')
}
