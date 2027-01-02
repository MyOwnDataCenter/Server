const GB = 1024 ** 3
const MB = 1024 ** 2

function disk(amount) {
	return {resource: 'disk', amount: Math.max(0, Math.ceil(Number(amount) || 0))}
}

function memory(amount) {
	return {resource: 'memory', amount: Math.max(0, Math.ceil(Number(amount) || 0))}
}

export function vmCreateClaims({img, diskSizeGb, memoryGb, cached = false, kind = 'cloud'}) {
	const claims = []
	if (img && !cached) claims.push(disk((Number(img.sizeMb) || 0) * MB))
	if (img && !cached && !(Number(img.sizeMb) > 0)) return {missing: 'disk'}
	claims.push(disk((Number(diskSizeGb) || 0) * GB))
	claims.push(memory((Number(memoryGb) || 0) * GB))
	return {claims, kind}
}

export function containerCreateClaims({diskGiB, imageSize, cached = false}) {
	if (!cached && !(Number(imageSize) > 0)) return {missing: 'disk'}
	const claims = [disk((Number(diskGiB) || 0) * GB)]
	if (!cached) claims.unshift(disk(imageSize))
	return {claims}
}

export function moveClaims({guestBytes, sourceId = 'server', destId = 'server'}) {
	const size = Number(guestBytes) || 0
	if (!(size > 0)) return {missing: 'disk'}
	return {
		steps: [
			{operation: 'guest.move.copy', machineId: sourceId, claims: [disk(size)], releases: []},
			{operation: 'guest.move.write', machineId: destId, claims: [disk(size)], releases: []},
			{operation: 'guest.move.clear', machineId: sourceId, claims: [], releases: [disk(size)]},
		],
	}
}

export function backupClaims({usedBytes, running}) {
	const used = Number(usedBytes) || 0
	if (!(used > 0)) return {missing: 'disk'}
	const claims = [disk(used)]
	if (running) claims.unshift(disk(used))
	return {claims}
}

export function restoreClaims({backupBytes, hostCopy}) {
	const size = Number(backupBytes) || 0
	if (!(size > 0)) return {missing: 'disk'}
	const claims = [disk(size)]
	if (hostCopy) claims.unshift(disk(size))
	return {claims}
}

export function resizeClaims({currentGb, nextGb}) {
	const add = (Number(nextGb) - Number(currentGb)) * GB
	if (!(add > 0)) return {claims: []}
	return {claims: [disk(add)]}
}

export function startClaims({memoryMb}) {
	return {claims: [memory((Number(memoryMb) || 0) * MB)]}
}

export function installClaims({imageBytes}) {
	if (!(Number(imageBytes) > 0)) return {missing: 'disk'}
	return {claims: [disk(imageBytes)]}
}

export function scratchWorkDir(place) {
	if (place?.kind === 'server' && typeof place.path === 'string' && place.path.startsWith('/')) return place.path
	return null
}

function scratchReady(scratch, destPool) {
	return scratch && scratch.kind && scratch.kind !== 'none' && (!scratch.pool || !destPool || scratch.pool !== destPool)
}

export function createWorkClaims({img, diskSizeGb, memoryGb, cached = false, kind = 'cloud', scratch = {kind: 'none'}, destPool = '', machineId = 'server', needed = false}) {
	const built = vmCreateClaims({img, diskSizeGb, memoryGb, cached, kind})
	if (built.missing) return built
	if (!needed || !scratchReady(scratch, destPool)) {
		return {steps: [{operation: 'vm.create', machineId, claims: built.claims, releases: []}]}
	}
	const downloadAmount = Math.ceil((Number(img?.sizeMb) || 0) * MB)
	const downloadIndex = built.claims.findIndex((claim) => claim.resource === 'disk' && claim.amount === downloadAmount)
	const download = downloadIndex >= 0 ? [built.claims[downloadIndex]] : []
	const kept = kind === 'cloud' ? built.claims.filter((_, index) => index !== downloadIndex) : built.claims
	const imageBytes = download.length ? download[0].amount : Math.ceil((Number(img?.sizeMb) || 0) * MB)
	const scratchBytes = kind === 'cloud' ? imageBytes + (Number(diskSizeGb) || 0) * GB : imageBytes
	return {
		steps: [
			{operation: 'scratch.write', machineId: 'scratch', claims: [disk(scratchBytes)], releases: []},
			{operation: 'vm.create', machineId, claims: kept, releases: []},
			{operation: 'scratch.clear', machineId: 'scratch', claims: [], releases: [disk(scratchBytes)]},
		],
	}
}

export function moveWorkClaims({guestBytes, sourceId = 'server', destId = 'server', scratch = {kind: 'none'}, sourcePool = '', needed = false, copies = 1}) {
	const built = moveClaims({guestBytes, sourceId, destId})
	if (built.missing) return built
	if (!needed || !scratchReady(scratch, sourcePool)) return built
	const size = Number(guestBytes) || 0
	const hold = size * Math.max(1, Math.ceil(Number(copies) || 1))
	return {
		steps: [
			{operation: 'scratch.write', machineId: 'scratch', claims: [disk(hold)], releases: []},
			{operation: 'guest.move.write', machineId: destId, claims: [disk(size)], releases: []},
			{operation: 'guest.move.clear', machineId: sourceId, claims: [], releases: [disk(size)]},
			{operation: 'scratch.clear', machineId: 'scratch', claims: [], releases: [disk(hold)]},
		],
	}
}

export function likeKindClaims({guestBytes, firstBytes, secondBytes, scratchBytes, firstHost = 'server', secondHost = 'server', scratch = true, pools = {}, free = {}}) {
	const size = Number(guestBytes) || 0
	const first = Number(firstBytes) > 0 ? Number(firstBytes) : size
	const second = Number(secondBytes) > 0 ? Number(secondBytes) : size
	const hold = Number(scratchBytes) > 0 ? Number(scratchBytes) : size
	if (!(size > 0)) return {missing: 'disk'}
	if (scratch && pools.scratch && pools[firstHost] && pools.scratch === pools[firstHost]) {
		return {refused: true, reason: 'Scratch is on the same pool as the machine being cleared.'}
	}
	const bothFit = firstHost === secondHost
		? (Number(free[firstHost]) || 0) >= first + second
		: (Number(free[firstHost]) || 0) >= second && (Number(free[secondHost]) || 0) >= first
	if (!scratch || bothFit) {
		if (!bothFit) {
			return {refused: true, reason: 'Both machines need the working space when no scratch place is chosen.'}
		}
		return {
			steps: [
				{operation: 'guest.move.copy', machineId: firstHost, claims: [disk(firstHost === secondHost ? first : second)], releases: []},
				{operation: 'guest.move.write', machineId: secondHost, claims: [disk(firstHost === secondHost ? second : first)], releases: []},
			],
		}
	}
	return {
		steps: [
			{operation: 'scratch.write', machineId: 'scratch', claims: [disk(hold)], releases: []},
			{operation: 'guest.clear', machineId: firstHost, claims: [], releases: [disk(size)]},
			{operation: 'guest.move', machineId: firstHost, claims: [disk(size)], releases: []},
			{operation: 'guest.clear', machineId: secondHost, claims: [], releases: [disk(size)]},
			{operation: 'scratch.restore', machineId: secondHost, claims: [disk(size)], releases: []},
			{operation: 'scratch.clear', machineId: 'scratch', claims: [], releases: [disk(hold)]},
		],
	}
}
