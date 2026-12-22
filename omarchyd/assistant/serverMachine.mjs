
function uptimeWords(seconds) {
	const s = Math.floor(seconds)
	const d = Math.floor(s / 86400)
	const h = Math.floor((s % 86400) / 3600)
	const m = Math.floor((s % 3600) / 60)
	return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}

function clean(value) {
	return typeof value === 'string' ? value.trim() : ''
}

export function serverMachineRow({hostname, device, uptime} = {}) {
	const host = clean(hostname)
	const deviceName = device && typeof device === 'object' ? clean(device.device) : ''
	const name = deviceName || host || 'This server'
	const row = {id: 'server', kind: 'server', name, state: 'running'}
	if (host && host !== name) row.hostname = host
	const seconds = typeof uptime === 'number' ? uptime : Number.NaN
	if (Number.isFinite(seconds) && seconds > 0) row.uptime = Math.round(seconds)
	return row
}

export function serverFactLine(row) {
	const host = row?.hostname ? `, hostname ${row.hostname}` : ''
	const up = typeof row?.uptime === 'number' ? `, up ${uptimeWords(row.uptime)}` : ''
	return `Server: ${row?.name || 'This server'}${host}${up}`
}

export function withThisServer(rows, server) {
	const list = Array.isArray(rows) ? rows : []
	if (list.some((row) => row && (row.id === 'server' || row.kind === 'server'))) return list
	return [server, ...list]
}

export async function thisServerMachine(runProcedure, auth, signal) {
	const grab = async (name) => {
		if (signal?.aborted) {
			const error = new Error('The turn was stopped')
			error.name = 'AbortError'
			throw error
		}
		try {
			return await runProcedure(name, {}, auth, signal)
		} catch (e) {
			if (signal?.aborted || e?.name === 'AbortError') throw e
			return null
		}
	}
	const [hostname, device, uptime] = await Promise.all([grab('system.getHostname'), grab('system.device'), grab('system.uptime')])
	return serverMachineRow({hostname, device, uptime})
}
