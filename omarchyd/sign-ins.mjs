
const SIGN_IN_TYPE = new Set(['wayland', 'x11', 'tty'])
const SIGN_IN_STATE = new Set(['active', 'online'])

export function peopleCount(sessions) {
	const list = Array.isArray(sessions) ? sessions : []
	const machineIds = []
	let count = 0
	for (const session of list) {
		if (!session || typeof session !== 'object') continue
		if (session.kind !== 'guest' && session.kind !== 'computer') continue
		count += 1
		const machineId = typeof session.machineId === 'string' ? session.machineId : ''
		if (machineId && !machineIds.includes(machineId)) machineIds.push(machineId)
	}
	return {count, machineIds}
}

function sessionProps(text) {
	const props = {}
	for (const line of String(text).split('\n')) {
		const eq = line.indexOf('=')
		if (eq <= 0) continue
		props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
	}
	return props
}

function signInUser(props) {
	if (props.Class !== 'user') return ''
	if (!SIGN_IN_TYPE.has(props.Type)) return ''
	if (!SIGN_IN_STATE.has(props.State)) return ''
	return props.Name || ''
}

export async function signInsQuery({machines, run} = {}) {
	if (!Array.isArray(machines) || typeof run !== 'function') return []
	const sessions = []
	for (const machine of machines) {
		const machineId = machine && typeof machine.id === 'string' ? machine.id : ''
		if (!machineId) continue
		let listed
		try {
			listed = await run(machine, 'loginctl', ['list-sessions', '--no-legend'])
		} catch {
			continue
		}
		if (listed == null) continue
		for (const line of String(listed).split('\n')) {
			const id = line.trim().split(/\s+/)[0]
			if (!id || !/^[A-Za-z0-9]+$/.test(id)) continue
			let shown
			try {
				shown = await run(machine, 'loginctl', ['show-session', id, '-p', 'Name', '-p', 'Type', '-p', 'Class', '-p', 'State'])
			} catch {
				continue
			}
			if (shown == null) continue
			const user = signInUser(sessionProps(shown))
			if (!user) continue
			sessions.push({machineId, kind: machine.kind, user})
		}
	}
	return sessions
}
