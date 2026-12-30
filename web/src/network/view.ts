// Pure helpers for the network map: shape `network.map` into columns, filter and search them.

import {containerFleetId} from '../fleet/list.ts'
import {reachLabel} from '../fleet/machineManagerLogic.ts'
import type {FleetOpen} from '../fleet/openMember.ts'

export type GuestKind = 'vm' | 'container' | 'app'
export type MapPort = {port: number; protocol: 'tcp' | 'udp'}
export type MapGuest = {
	kind: GuestKind
	id: string
	name: string
	host: string
	state: string
	ownAddress: boolean
	lanName?: string
	expose?: '' | 'local' | 'open'
	ports: MapPort[]
	connector: {id: string; online: boolean} | null
	addresses: string[]
}
export type MapComputer = {id: string; name: string; hostname: string; os: string; osId: string; addresses: string[]; online: boolean}
export type NetworkMap = {
	asOf: number
	gateway: {address: string; iface: string} | null
	server: {id: 'server'; name: string; addresses: string[]}
	computers: MapComputer[]
	guests: MapGuest[]
}
export type Shown = Record<GuestKind | 'computers', boolean>
export type Column = {id: string; name: string; server: boolean; online: boolean; detail: string; addresses: string[]; guests: MapGuest[]}
export type Selected = {kind: 'server' | 'computer' | GuestKind | 'router'; id: string} | null

export const ALL_SHOWN: Shown = {computers: true, vm: true, container: true, app: true}

export const KIND_WORD: Record<GuestKind, string> = {vm: 'Virtual machine', container: 'Container', app: 'App'}

export function guestLine(g: MapGuest): string {
	const name = g.lanName || ''
	const where = g.ownAddress ? 'own address' : g.addresses[0] || ''
	return [KIND_WORD[g.kind], name || where].filter(Boolean).join(' · ')
}

const APP_BUSY = /^(installing|starting|stopping|restarting|uninstalling|updating)$/i

export function guestStatus(g: MapGuest): {kind: 'running' | 'stopped' | 'busy' | 'error'; label: string} {
	if (g.kind === 'app') {
		if (APP_BUSY.test(g.state)) return {kind: 'busy', label: g.state.charAt(0).toUpperCase() + g.state.slice(1).toLowerCase()}
		if (/^stopped$/i.test(g.state)) return {kind: 'stopped', label: 'Stopped'}
		if (!g.state || /^unknown$/i.test(g.state)) return {kind: 'error', label: 'Unknown'}
		return {kind: 'running', label: 'Running'}
	}
	const state = /^paused$/i.test(g.state) ? 'frozen' : g.state
	return reachLabel(g.kind === 'container' ? 'container' : 'guest', /^running$/i.test(state), state)
}

export function computerStatus(online: boolean): {kind: 'running' | 'stopped'; label: string} {
	return online ? {kind: 'running', label: 'Online'} : {kind: 'stopped', label: 'Offline'}
}

export function guestSelId(g: MapGuest): string {
	if (g.kind === 'vm') return g.id
	return containerFleetId({name: g.id, hostId: g.host})
}

function guestOf(map: NetworkMap, sel: Selected) {
	if (!sel || sel.kind === 'server' || sel.kind === 'computer' || sel.kind === 'router') return null
	return map.guests.find((x) => x.kind === sel.kind && guestSelId(x) === sel.id) ?? null
}

export function fleetOpenOf(map: NetworkMap | undefined, sel: Selected): FleetOpen | null {
	if (!map || !sel) return null
	if (sel.kind === 'server') return {kind: 'server', id: 'server'}
	if (sel.kind === 'computer') return map.computers.some((c) => c.id === sel.id) ? {kind: 'computer', id: sel.id} : null
	if (sel.kind === 'vm' || sel.kind === 'container') {
		const g = guestOf(map, sel)
		if (!g) return null
		if (g.kind === 'vm') return {kind: 'guest', id: g.id}
		return {kind: 'container', id: guestSelId(g)}
	}
	return null
}

function matches(text: string, words: string[]) {
	const hay = text.toLowerCase()
	return words.every((w) => hay.includes(w))
}

// One column per computer: this server first, then joined computers (online first). Each column keeps the
// guests that pass the filters; a search also keeps a computer whose own name or address matches.
export function columnsOf(map: NetworkMap | undefined, shown: Shown, search = ''): Column[] {
	if (!map) return []
	const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
	const guestText = (g: MapGuest) => [g.name, g.lanName, KIND_WORD[g.kind], ...g.addresses, ...g.ports.map((p) => String(p.port))].join(' ')
	const base: Column[] = [
		{id: 'server', name: map.server.name, server: true, online: true, detail: 'This server · MODC', addresses: map.server.addresses, guests: []},
		...(shown.computers ? map.computers.map((c) => ({id: c.id, name: c.name, server: false, online: c.online, detail: [c.os || 'Joined computer', c.online ? '' : 'Offline'].filter(Boolean).join(' · '), addresses: c.addresses, guests: []})) : []),
	]
	const out: Column[] = []
	for (const col of base) {
		const guests = map.guests.filter((g) => g.host === col.id && shown[g.kind] && (!words.length || matches(guestText(g), words)))
		const selfHit = !words.length || matches([col.name, col.detail, ...col.addresses].join(' '), words)
		if (col.server || selfHit || guests.length) out.push({...col, guests})
	}
	return out
}

export function counts(map: NetworkMap | undefined) {
	const g = map?.guests ?? []
	return {
		computers: (map?.computers.length ?? 0) + (map ? 1 : 0),
		vm: g.filter((x) => x.kind === 'vm').length,
		container: g.filter((x) => x.kind === 'container').length,
		app: g.filter((x) => x.kind === 'app').length,
	}
}

export function findSelected(map: NetworkMap | undefined, sel: Selected) {
	if (!map || !sel) return null
	if (sel.kind === 'router') return map.gateway ? {kind: 'router' as const, router: map.gateway} : null
	if (sel.kind === 'server') return {kind: 'server' as const, server: map.server, guests: map.guests.filter((g) => g.host === 'server')}
	if (sel.kind === 'computer') {
		const c = map.computers.find((x) => x.id === sel.id)
		return c ? {kind: 'computer' as const, computer: c, guests: map.guests.filter((g) => g.host === c.id)} : null
	}
	const g = guestOf(map, sel)
	if (!g) return null
	const host = g.host === 'server' ? map.server.name : (map.computers.find((c) => c.id === g.host)?.name ?? '')
	return {kind: 'guest' as const, guest: g, hostName: host}
}

export function portText(ports: MapPort[]): string {
	return ports.map((p) => (p.protocol === 'udp' ? `${p.port}/udp` : String(p.port))).join(', ')
}
