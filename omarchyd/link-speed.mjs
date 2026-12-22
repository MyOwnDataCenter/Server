
function positiveInt(value) {
	if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null
	return value
}

function cleanId(id) {
	if (typeof id !== 'string') return ''
	const trimmed = id.trim()
	if (!trimmed || trimmed.length > 200) return ''
	return trimmed
}

export function saveLinkSpeed(current, {machineId, megabits} = {}) {
	const next = {}
	if (current && typeof current === 'object' && !Array.isArray(current)) {
		for (const [id, speed] of Object.entries(current)) {
			const keptId = cleanId(id)
			const kept = positiveInt(speed)
			if (keptId && kept != null) next[keptId] = kept
		}
	}
	const id = cleanId(machineId)
	if (!id) return Object.keys(next).length ? next : null
	if (megabits === null) delete next[id]
	else {
		const speed = positiveInt(megabits)
		if (speed != null) next[id] = speed
	}
	return Object.keys(next).length ? next : null
}
