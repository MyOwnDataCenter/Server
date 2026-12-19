// Expected-full disks: the rules the Storage tab uses to show which disks are accepted.
// The server applies the same key and fullness rule in omarchyd/full-disk.mjs.

export type ExpectedFullRow = {atPercent: number; at: number}
export type ExpectedFullMap = {[key: string]: ExpectedFullRow}
export type SwarmDiskLike = {mount: string; total: number; used: number | null | undefined}

export const DISK_ALERT_PERCENT = 90

export function fullDiskKey(machineId: string, mount: string): string {
	if (typeof machineId !== 'string' || typeof mount !== 'string') return ''
	const id = machineId.trim()
	const path = mount.trim()
	return id && path ? `${id}\u0000${path}` : ''
}

export function diskPercent(disk: SwarmDiskLike): number {
	if (typeof disk.total !== 'number' || disk.total <= 0 || typeof disk.used !== 'number' || !Number.isFinite(disk.used)) return 0
	return Math.round((100 * disk.used) / disk.total)
}

export function validAcceptance(row: unknown): row is ExpectedFullRow {
	if (!row || typeof row !== 'object' || Array.isArray(row)) return false
	const {atPercent, at} = row as {atPercent?: unknown; at?: unknown}
	return typeof atPercent === 'number' && Number.isInteger(atPercent) && atPercent >= 0 && atPercent <= 100 && typeof at === 'number' && Number.isFinite(at)
}

export function expectedFull(accepted: ExpectedFullRow | null | undefined, percent: number): boolean {
	if (!validAcceptance(accepted) || !Number.isInteger(percent) || percent < 0 || percent > 100) return false
	return percent <= accepted.atPercent
}

export function acceptedFor(map: ExpectedFullMap | null | undefined, machineId: string, mount: string): ExpectedFullRow | null {
	const key = fullDiskKey(machineId, mount)
	const row = key ? map?.[key] : null
	return validAcceptance(row) ? row : null
}

export type ExpectedFullView = {
	mount: string
	used: number
	total: number
	percent: number
	atPercent: number | null
	accepted: boolean
	alerting: boolean
}

/** Only disks at or over the alert line need a decision; below it the server clears the acceptance. */
export function expectedFullRows(disks: SwarmDiskLike[] | null | undefined, accepted: ExpectedFullMap | null | undefined, machineId: string): ExpectedFullView[] {
	const rows: ExpectedFullView[] = []
	for (const disk of disks ?? []) {
		if (!disk || typeof disk.mount !== 'string' || !disk.mount.trim()) continue
		if (typeof disk.total !== 'number' || disk.total <= 0 || typeof disk.used !== 'number' || !Number.isFinite(disk.used)) continue
		const percent = diskPercent(disk)
		if (percent < DISK_ALERT_PERCENT) continue
		const ack = acceptedFor(accepted, machineId, disk.mount)
		const acceptedNow = ack ? expectedFull(ack, percent) : false
		rows.push({
			mount: disk.mount,
			used: disk.used,
			total: disk.total,
			percent,
			atPercent: ack?.atPercent ?? null,
			accepted: acceptedNow,
			alerting: !acceptedNow,
		})
	}
	return rows
}
