import {bytes} from '../formatBytes.ts'

// A place a machine's disk can go, from machines.diskPlaces: this server's drive or a mounted pool.
export type DiskPlace = {id: string; name: string; kind: 'system' | 'btrfs' | 'zfs'; size: number | null; free: number | null}

export const SYSTEM_PLACE = 'system'

const freeText = (p: DiskPlace) => (p.free == null ? '' : `${bytes(p.free).replace(/\.0 (?=[A-Z])/, ' ')} free`)

export function placeLabel(p: DiskPlace): string {
	const kind = p.kind === 'system' ? '' : p.kind === 'zfs' ? ' (ZFS pool)' : ' (pool)'
	const free = freeText(p)
	return `${p.name}${kind}${free ? ` · ${free}` : ''}`
}

// Picking a drive is for the owner, on this server, once there's more than one to pick from.
export function showDrivePicker(places: DiskPlace[] | undefined, owner: boolean, remote: boolean): boolean {
	return owner && !remote && (places?.length ?? 0) > 1
}

// A disk that could outgrow its drive. The file only takes what's written, so this is a note, not a stop.
export function driveRoomNote(place: DiskPlace | undefined, sizeGb: number): string {
	if (!place || place.free == null || !Number.isFinite(sizeGb)) return ''
	if (place.free >= sizeGb * 1024 ** 3) return ''
	return `${place.name} has ${freeText(place)}. The disk only takes what’s written, but it can grow to ${sizeGb} GB.`
}

// The drive to send: nothing for this server's drive, so older servers see the same request as before.
export function placeInput(placeId: string): {placeId?: string} {
	return placeId && placeId !== SYSTEM_PLACE ? {placeId} : {}
}
