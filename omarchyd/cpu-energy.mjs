
const PACKAGE_PART = /^(?:core|dram|uncore|psys|gpu|ccd|dimm)(?:-?\d+)?$|^(?:ecore|eccd|edram)\d*$/

export function isPackageZone(name) {
	const n = String(name ?? '').trim().toLowerCase()
	if (!/^[a-z][a-z0-9-]{0,31}$/.test(n)) return false
	if (PACKAGE_PART.test(n)) return false
	return /^package(?:-?\d+)?$/.test(n) || /^e?socket\d*$/.test(n) || /^(?:cpu|processor)(?:-?\d+)?$/.test(n)
}

export function sumWatts(values) {
	let sum = 0
	let any = false
	for (const watts of values ?? []) {
		if (typeof watts !== 'number' || !Number.isFinite(watts) || watts < 0 || watts > 1000) continue
		sum += watts
		any = true
	}
	if (!any) return null
	return Math.round(sum * 10) / 10
}

export function packageWatts(prev, next, seconds) {
	if (!Array.isArray(prev) || !Array.isArray(next) || !(seconds > 0)) return null
	const prior = new Map()
	for (const zone of prev) {
		if (zone && isPackageZone(zone.name)) prior.set(zone.name, zone)
	}
	let sum = 0
	let any = false
	for (const zone of next) {
		if (!zone || !isPackageZone(zone.name)) continue
		const was = prior.get(zone.name)
		if (!was) continue
		const energy = zone.energy
		const before = was.energy
		const max = zone.max
		if (!Number.isSafeInteger(energy) || !Number.isSafeInteger(before) || energy < 0 || before < 0) continue
		let delta = energy - before
		if (delta < 0) {
			if (!Number.isSafeInteger(max) || max <= before) continue
			delta = max - before + energy
		}
		if (delta < 0) continue
		const watts = delta / 1e6 / seconds
		if (!Number.isFinite(watts) || watts < 0 || watts > 1000) continue
		sum += watts
		any = true
	}
	if (!any) return null
	return Math.round(sum * 10) / 10
}
