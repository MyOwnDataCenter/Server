// Where an App Store install can go.
// The main store asks. A store opened from a machine is already aimed at that machine.
// This server can take an install. Another machine can take one only while its connector is online.
// A virtual machine’s connector has to be online and the machine has to be running.
// Machines that cannot take an install are left out of the list.

export type InstallKind = 'server' | 'computer' | 'guest'
export type InstallAbility = 'ready' | 'offline' | 'refused' | 'needs-connector'

export type GuestStart = 'start' | 'resume'

export type InstallTarget = {
	id: string
	kind: InstallKind
	name: string
	ability: InstallAbility
	/** Empty when the install can proceed. */
	reason: string
	/** Set when a virtual machine has to be started before it can take the install. */
	start?: GuestStart
}

export const SERVER_INSTALL_ID = 'server'

/** Id to send, or null when that machine can no longer take the install. Never substitute this server. */
export function confirmInstallTarget(chosen: {id: string; ability: InstallAbility} | null): string | null {
	if (!chosen || chosen.ability !== 'ready') return null
	return chosen.id
}

export type ComputerInstallInput = {
	id: string
	name: string
	online: boolean
}

export type GuestInstallInput = {
	id: string
	name: string
	state: string
	connector: boolean
}

const byName = (a: {name: string}, b: {name: string}) => a.name.localeCompare(b.name)

export function computerInstallInput(row: {id: string; name: string; online: boolean}): ComputerInstallInput {
	return {id: row.id, name: row.name, online: row.online}
}

export function guestInstallInput(row: {id: string; name: string; state: string; connector?: boolean}): GuestInstallInput {
	return {id: row.id, name: row.name, state: row.state, connector: !!row.connector}
}

function readyComputer(row: ComputerInstallInput): InstallTarget {
	return {id: row.id, kind: 'computer', name: row.name, ability: 'ready', reason: ''}
}

function readyGuest(row: GuestInstallInput): InstallTarget {
	return {id: row.id, kind: 'guest', name: row.name, ability: 'ready', reason: ''}
}

/** Ready install destinations only. Offline connectors and VMs without an online connector are omitted. */
export function installTargets(input: {serverName: string; computers: readonly ComputerInstallInput[]; guests: readonly GuestInstallInput[]}): InstallTarget[] {
	const server: InstallTarget = {id: SERVER_INSTALL_ID, kind: 'server', name: input.serverName || 'This server', ability: 'ready', reason: ''}
	// Offline connectors never appear — installs need a live connector.
	const computers = input.computers.filter((row) => row.online).sort(byName).map(readyComputer)
	// A guest needs its own connector online and the VM running; a host alone is not enough.
	const guests = input.guests.filter((row) => row.connector && row.state === 'running').sort(byName).map(readyGuest)
	return [server, ...computers, ...guests]
}

function guestPickerTarget(row: GuestInstallInput): InstallTarget {
	if (row.connector && row.state === 'running') return readyGuest(row)
	if (row.state === 'running') {
		return {id: row.id, kind: 'guest', name: row.name, ability: 'needs-connector', reason: `Install the connector on ${row.name} before apps can be installed there.`}
	}
	if (row.state === 'stopped') return {id: row.id, kind: 'guest', name: row.name, ability: 'offline', reason: 'Offline', start: 'start'}
	if (row.state === 'hibernated') return {id: row.id, kind: 'guest', name: row.name, ability: 'offline', reason: 'Hibernated', start: 'start'}
	if (row.state === 'error') return {id: row.id, kind: 'guest', name: row.name, ability: 'offline', reason: 'Error', start: 'start'}
	if (row.state === 'suspended' || row.state === 'frozen') return {id: row.id, kind: 'guest', name: row.name, ability: 'offline', reason: 'Paused', start: 'resume'}
	const word = row.state === 'starting' ? 'Starting' : row.state === 'stopping' ? 'Stopping' : row.state === 'restarting' ? 'Restarting' : row.state === 'installing' ? 'Installing' : row.state === 'downloading' ? 'Downloading' : row.state ? row.state.charAt(0).toUpperCase() + row.state.slice(1) : 'Offline'
	return {id: row.id, kind: 'guest', name: row.name, ability: 'offline', reason: word}
}

/** Ready machines, plus virtual machines that still need to be started. Offline computers stay out. */
export function pickerInstallTargets(input: {serverName: string; computers: readonly ComputerInstallInput[]; guests: readonly GuestInstallInput[]}): InstallTarget[] {
	const ready = installTargets(input).filter((target) => target.kind !== 'guest')
	const guests = input.guests.map(guestPickerTarget).sort(byName)
	return [...ready, ...guests]
}

export type InstallTargetFilter = 'all' | 'physical' | 'virtual'

/** How many listed machines can take an install right now. A stopped guest does not count. */
export function readyInstallCount(targets: readonly {ability: InstallAbility}[]): number {
	return targets.reduce((count, target) => count + (target.ability === 'ready' ? 1 : 0), 0)
}

/** The store asks only when it was not opened from a machine and more than one machine can take the install. */
export function installAsksForMachine(bound: boolean, readyCount: number): boolean {
	return !bound && readyCount > 1
}

/** Keep the list open when more than one machine can take it, or the chosen one no longer can. A bound store does not ask. */
export function showInstallPicker(bound: boolean, asks: boolean, chosenReady: boolean, hasChoice: boolean): boolean {
	if (bound) return false
	if (asks) return true
	return hasChoice && !chosenReady
}

/** A guest that was started stays selected only while it is still the choice. Becoming ready never replaces a later choice. */
export function keepStartedChoice(startingId: string | null, chosenId: string | null, ready: boolean): {startingId: string | null; chosenId: string | null} {
	if (!startingId) return {startingId, chosenId}
	if (chosenId !== startingId) return {startingId: null, chosenId}
	if (ready) return {startingId: null, chosenId}
	return {startingId, chosenId}
}

/** Name search plus All, Physical, or Virtual. Physical is this server and computers. A blank search matches every name. */
export function filterInstallTargets(targets: readonly InstallTarget[], query: string, slot: InstallTargetFilter): InstallTarget[] {
	const needle = query.trim().toLowerCase()
	return targets.filter((target) => {
		if (slot === 'physical' && target.kind === 'guest') return false
		if (slot === 'virtual' && target.kind !== 'guest') return false
		return needle === '' || target.name.toLowerCase().includes(needle)
	})
}

export function installKindLabel(kind: InstallKind): string {
	if (kind === 'server') return 'This server'
	if (kind === 'computer') return 'Computer'
	return 'Virtual machine'
}

/** A count is shown only when the same app is installed on more than one machine. */
export function machineCountLabel(count: number): string | null {
	return count > 1 ? String(count) : null
}

export function installsOf(appId: string, places: readonly {appIds: readonly string[]}[]): number {
	return places.reduce((n, place) => n + (place.appIds.includes(appId) ? 1 : 0), 0)
}
