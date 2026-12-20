import {containerFleetId} from './list'

export const OPEN_FLEET = 'omarchy-open-fleet'

export type FleetOpen = {kind: 'server' | 'computer' | 'guest' | 'container'; id: string; tab?: 'backups'; nonce?: number}

let pending: FleetOpen | null = null
let openNonce = 0

export function openFleetMember(member: FleetOpen) {
	pending = {...member, nonce: member.nonce ?? ++openNonce}
	window.dispatchEvent(new CustomEvent<FleetOpen>(OPEN_FLEET, {detail: pending}))
}

export function takePendingFleet(): FleetOpen | null {
	const member = pending
	pending = null
	return member
}

export function backupDestOfflineNote(id: string): {kind: 'guest' | 'container'; id: string; name?: string} | null {
	if (id.startsWith('backup-dest-offline:guest:')) {
		const guestId = id.slice('backup-dest-offline:guest:'.length)
		return guestId ? {kind: 'guest', id: guestId} : null
	}
	if (id.startsWith('backup-dest-offline:container:')) {
		const rest = id.slice('backup-dest-offline:container:'.length)
		const cut = rest.indexOf(':')
		if (cut < 0) return null
		const hostId = rest.slice(0, cut)
		const name = rest.slice(cut + 1)
		if (!name) return null
		return {kind: 'container', id: containerFleetId({name, hostId}), name}
	}
	return null
}

export function backupDestOfflineText(name: string) {
	return `${name}’s backup destination is offline`
}

export function openBackupDestNote(id: string) {
	const note = backupDestOfflineNote(id)
	if (!note) return false
	openFleetMember({kind: note.kind, id: note.id, tab: 'backups', nonce: ++openNonce})
	return true
}
