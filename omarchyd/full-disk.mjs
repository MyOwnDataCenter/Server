// A disk the owner has said is meant to be full: an archive, a finished library, a drive that
// is only read from. Its full-disk alert stays quiet, and comes back if the disk gets fuller
// than it was when the owner said so, so a disk that keeps growing is still reported.
//
// The map rules only, so they can be tested without touching a file. full-disks.mjs keeps it.

/** A disk alert starts here. It is critical from DISK_ALERT_CRITICAL_PERCENT. */
export const DISK_ALERT_PERCENT = 90
export const DISK_ALERT_CRITICAL_PERCENT = 95

function cleanText(value, limit = 200) {
	if (typeof value !== 'string') return ''
	const trimmed = value.trim()
	if (!trimmed || trimmed.length > limit) return ''
	return trimmed
}

function cleanPercent(value) {
	if (typeof value !== 'number' || !Number.isInteger(value)) return null
	if (value < 0 || value > 100) return null
	return value
}

/** The key one machine's mount is remembered under. Empty when either part cannot be used. */
export function fullDiskKey(machineId, mount) {
	const id = cleanText(machineId)
	const path = cleanText(mount, 4096)
	if (!id || !path) return ''
	return `${id}\u0000${path}`
}

/** Whole percent from a live disk reading, or null when the reading cannot be used. */
export function diskReadingPercent(disk) {
	if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return null
	const {total, used} = disk
	if (typeof total !== 'number' || !(total > 0) || typeof used !== 'number' || !Number.isFinite(used)) return null
	return cleanPercent(Math.round((100 * used) / total))
}

/** True when the owner already accepted this disk at this fullness or fuller. */
export function expectedFull(acknowledged, percent) {
	const accepted = cleanPercent(acknowledged?.atPercent)
	const now = cleanPercent(percent)
	if (accepted == null || now == null) return false
	return now <= accepted
}

/**
 * Next map of accepted disks, keyed by fullDiskKey. `percent` is how full the disk was when the
 * owner accepted it; null clears that disk. `at` is passed in so the caller owns the clock.
 */
export function saveFullDisk(current, {machineId, mount, percent, at = 0} = {}) {
	const next = {}
	if (current && typeof current === 'object' && !Array.isArray(current)) {
		for (const [key, row] of Object.entries(current)) {
			if (!row || typeof row !== 'object' || Array.isArray(row)) continue
			if (!cleanText(key, 4096)) continue
			const accepted = cleanPercent(row.atPercent)
			if (accepted == null) continue
			next[key] = {atPercent: accepted, at: Number.isFinite(row.at) ? row.at : 0}
		}
	}
	const key = fullDiskKey(machineId, mount)
	if (!key) return Object.keys(next).length ? next : null
	if (percent === null) delete next[key]
	else {
		const accepted = cleanPercent(percent)
		if (accepted != null) next[key] = {atPercent: accepted, at: Number.isFinite(at) ? at : 0}
	}
	return Object.keys(next).length ? next : null
}

/**
 * Drop accepted disks whose stored `at` is still the one the caller observed.
 * A row saved after that read has a newer `at` and stays. Keys the caller did not name stay.
 * A mount the latest sample did not show is not named, so an empty sample cannot clear it.
 */
export function dropUnchanged(current, observed) {
	const seen = observed && typeof observed === 'object' && !Array.isArray(observed) ? observed : {}
	const next = {}
	if (current && typeof current === 'object' && !Array.isArray(current)) {
		for (const [key, row] of Object.entries(current)) {
			if (!row || typeof row !== 'object' || Array.isArray(row)) continue
			if (!cleanText(key, 4096)) continue
			const accepted = cleanPercent(row.atPercent)
			if (accepted == null) continue
			const at = Number.isFinite(row.at) ? row.at : 0
			if (Object.prototype.hasOwnProperty.call(seen, key) && seen[key] === at) continue
			next[key] = {atPercent: accepted, at}
		}
	}
	return Object.keys(next).length ? next : null
}
