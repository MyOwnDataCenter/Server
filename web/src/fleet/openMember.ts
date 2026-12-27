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

export const OPEN_ORPHANED_BACKUP = 'omarchy-open-orphaned-backup'

export type OrphanedBackupOpen = {kind: 'guest' | 'container'; id: string}

let pendingOrphan: OrphanedBackupOpen | null = null

export function orphanedBackupNote(id: string): OrphanedBackupOpen | null {
	if (id.startsWith('orphaned-backup:guest:')) {
		const guestId = id.slice('orphaned-backup:guest:'.length)
		return guestId ? {kind: 'guest', id: guestId} : null
	}
	if (id.startsWith('orphaned-backup:container:')) {
		const name = id.slice('orphaned-backup:container:'.length)
		return name ? {kind: 'container', id: name} : null
	}
	return null
}

export function orphanedBackupText(name: string) {
	return `${name}’s backups are still here`
}

export function openOrphanedBackupNote(id: string) {
	const note = orphanedBackupNote(id)
	if (!note) return false
	pendingOrphan = note
	window.dispatchEvent(new CustomEvent<OrphanedBackupOpen>(OPEN_ORPHANED_BACKUP, {detail: note}))
	return true
}

export function takePendingOrphanedBackup(): OrphanedBackupOpen | null {
	const note = pendingOrphan
	pendingOrphan = null
	return note
}

export const OPEN_HASH_MISMATCH = 'omarchy-open-hash-mismatch'

export type HashMismatchOpen = {kind: 'guest' | 'container'; id: string; host?: string}

let pendingHash: HashMismatchOpen | null = null

function hashNoteTarget(rest: string): {id: string; host?: string} | null {
	const joined = /^([0-9a-f]{12}):(.+)$/.exec(rest)
	if (joined) return {host: joined[1], id: joined[2]}
	return rest ? {id: rest} : null
}

export function hashMismatchNote(id: string): HashMismatchOpen | null {
	if (id.startsWith('backup-hash:guest:')) {
		const target = hashNoteTarget(id.slice('backup-hash:guest:'.length))
		return target ? {kind: 'guest', ...target} : null
	}
	if (id.startsWith('backup-hash:container:')) {
		const target = hashNoteTarget(id.slice('backup-hash:container:'.length))
		return target ? {kind: 'container', ...target} : null
	}
	return null
}

export function hashMismatchText() {
	return 'This backup does not match its hash'
}

export function openHashMismatchNote(id: string) {
	const note = hashMismatchNote(id)
	if (!note) return false
	pendingHash = note
	window.dispatchEvent(new CustomEvent<HashMismatchOpen>(OPEN_HASH_MISMATCH, {detail: note}))
	return true
}

export function takePendingHashMismatch(): HashMismatchOpen | null {
	const note = pendingHash
	pendingHash = null
	return note
}

export const OPEN_MOVE_LEFTOVER = 'omarchy-open-move-leftover'

export type MoveLeftoverOpen = {id: string}

let pendingLeftover: MoveLeftoverOpen | null = null

export function moveLeftoverNote(id: string): MoveLeftoverOpen | null {
	if (id.startsWith('move-leftover:guest:')) {
		const guestId = id.slice('move-leftover:guest:'.length)
		return guestId ? {id: guestId} : null
	}
	return null
}

export function moveLeftoverText(name: string) {
	return `${name}’s source files could not be removed`
}

export function openMoveLeftoverNote(id: string) {
	const note = moveLeftoverNote(id)
	if (!note) return false
	pendingLeftover = note
	window.dispatchEvent(new CustomEvent<MoveLeftoverOpen>(OPEN_MOVE_LEFTOVER, {detail: note}))
	return true
}

export function takePendingMoveLeftover(): MoveLeftoverOpen | null {
	const note = pendingLeftover
	pendingLeftover = null
	return note
}
