
const NON_LINUX_ID = new Set(['windows', 'darwin', 'macos', 'mac'])
const NON_LINUX_WORD = /\b(?:windows|darwin|macos|mac)\b/i

function text(value) {
	return typeof value === 'string' ? value.trim() : ''
}

function osValues(agent) {
	const info = agent?.info && typeof agent.info === 'object' ? agent.info : {}
	return [agent?.os, agent?.osId, info.os, info.osId].map(text).filter(Boolean)
}

function markedNonLinux(agent) {
	return osValues(agent).some((value) => NON_LINUX_ID.has(value.toLowerCase()) || NON_LINUX_WORD.test(value))
}

export function linuxDestination(agent) {
	if (markedNonLinux(agent)) return false
	return true
}

export function joinedLinuxDestination(agent) {
	if (!agent || agent.guestOf || agent.containerOf) return false
	if (agent.online !== true) return false
	return linuxDestination(agent)
}

export function isServerDest(dest) {
	return !dest || dest === 'server' || dest === 'system'
}

export function sameBackupSpot(a, b) {
	const left = text(a) || 'server'
	const right = text(b) || 'server'
	if (left === right) return true
	return isServerDest(left) && isServerDest(right)
}

export function destinationOffline(dest, agent) {
	if (isServerDest(dest)) return false
	return !joinedLinuxDestination(agent)
}

function countOf(value) {
	const n = Number(value)
	if (!Number.isFinite(n) || n < 0) return 0
	return Math.floor(n)
}

function idOf(value) {
	const id = text(value)
	return id || null
}

export function normalizePlace(input, hostId) {
	const host = text(hostId) || 'server'
	const src = input && typeof input === 'object' ? input : {}
	return {
		customize: src.customize === true,
		dest: idOf(src.dest) || host,
		previous: idOf(src.previous),
		previousCount: countOf(src.previousCount),
	}
}

export function currentDest(place, hostId) {
	const host = text(hostId) || 'server'
	if (!place || place.customize !== true) return host
	return idOf(place.dest) || host
}

function rowKey(row) {
	if (row == null) return ''
	if (typeof row === 'string' || typeof row === 'number') return String(row)
	return text(row.id) || text(row.file)
}

export function listedBackups(rows, destRows) {
	const present = new Set((Array.isArray(destRows) ? destRows : []).map(rowKey).filter(Boolean))
	return (Array.isArray(rows) ? rows : []).filter((row) => present.has(rowKey(row)))
}

export function previousNotice({previousRows, previousOnline, previousCount} = {}) {
	const online = previousOnline === true
	const count = online ? (Array.isArray(previousRows) ? previousRows.length : 0) : countOf(previousCount)
	return {
		count,
		offline: !online,
		text: `${count} previous backups not moved`,
	}
}

export function refuseDestChange(runningTransfers) {
	const running = Array.isArray(runningTransfers) ? runningTransfers.length : Number(runningTransfers)
	if (running > 0) throw new Error('A backup transfer is still running')
}

export function refuseRestore({hostGone, destOffline} = {}) {
	if (hostGone) throw new Error('The host is gone')
	if (destOffline) throw new Error('The destination is off or not responding')
}
