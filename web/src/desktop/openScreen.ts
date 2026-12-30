import type {Machine} from '../api'

const AGENT_SCREEN_ID = /^agent-([0-9a-f]{12})$/

export function agentScreenId(agentId: string): string {
	return `agent-${agentId}`
}

export function agentIdFromScreen(screenId: string): string | null {
	return AGENT_SCREEN_ID.exec(screenId)?.[1] ?? null
}

export function joinedComputerScreen(agentId: string, name: string): Machine {
	return {id: agentScreenId(agentId), name, state: 'running'}
}

export type RemoteTarget = {kind: 'server'} | {kind: 'computer'; id: string; name: string} | {kind: 'guest'; id: string; name: string; monitors?: number}

const GUEST_SCREEN = /^([a-f0-9]{8})(?:\.([2-4]))?$/

export function guestMonitorCount(monitors: number | undefined): number {
	return Number.isInteger(monitors) && (monitors as number) >= 1 && (monitors as number) <= 4 ? (monitors as number) : 1
}

export function guestScreenId(id: string, monitor: number): string {
	return monitor <= 1 ? id : `${id}.${monitor}`
}

export function guestBaseId(screenId: string): string {
	return GUEST_SCREEN.exec(screenId)?.[1] ?? screenId
}

export function guestMonitorOf(screenId: string): number {
	const n = GUEST_SCREEN.exec(screenId)?.[2]
	return n ? Number(n) : 1
}

export function guestScreenTitle(name: string, monitor: number, count: number): string {
	return count > 1 ? `${name} · ${monitor}` : name
}

export function guestConsoleGone(screenId: string, machines: {id: string; monitors?: number}[]): boolean {
	const machine = machines.find((m) => m.id === guestBaseId(screenId))
	if (!machine) return true
	return guestMonitorOf(screenId) > guestMonitorCount(machine.monitors)
}

export function guestConsoleTitle(screenId: string, payloadName: string | undefined, machines: {id: string; name: string; monitors?: number}[]): string {
	if (!screenId || screenId === 'desktop' || agentIdFromScreen(screenId)) return payloadName ? `${payloadName} — Desktop` : 'Desktop'
	const machine = machines.find((m) => m.id === guestBaseId(screenId))
	const monitor = guestMonitorOf(screenId)
	const count = Math.max(guestMonitorCount(machine?.monitors), monitor)
	const name = machine ? guestScreenTitle(machine.name, monitor, count) : payloadName
	return name ? `${name} — Desktop` : 'Desktop'
}

export function guestConsoleItemKey(machineId: string): string {
	if (!machineId || machineId === 'desktop' || agentIdFromScreen(machineId)) return `machine:${machineId}`
	return `machine:${guestBaseId(machineId)}`
}

export function remoteDesktopId(target: RemoteTarget): string {
	if (target.kind === 'server') return 'desktop'
	if (target.kind === 'computer') return agentScreenId(target.id)
	return target.id
}

export type ScreenWindow = {
	openConsole: (machineId: string, name?: string) => void
}

export function openRemoteDesktop(desk: ScreenWindow | null, target: RemoteTarget, onPage?: (screenId: string) => void) {
	if (target.kind === 'guest') {
		const count = guestMonitorCount(target.monitors)
		if (count > 1 && desk) {
			for (let monitor = 1; monitor <= count; monitor++) desk.openConsole(guestScreenId(target.id, monitor), guestScreenTitle(target.name, monitor, count))
			return
		}
	}
	const screenId = remoteDesktopId(target)
	const name = target.kind === 'server' ? undefined : target.name
	if (desk) {
		desk.openConsole(screenId, name)
		return
	}
	onPage?.(screenId)
}

export type TerminalTarget = {kind: 'server'; input?: string} | {kind: 'computer'; id: string; name: string; input?: string} | {kind: 'guest'; id: string; name: string; input?: string}

export type TerminalWindow = {
	openTerminal: (app?: {id: string; name?: string; icon?: string}, input?: string, agent?: {id: string; name: string}) => void
}

export function openMachineTerminal(desk: TerminalWindow | null, target: TerminalTarget, onPage?: (target: TerminalTarget) => void) {
	if (desk) {
		if (target.kind === 'server') desk.openTerminal(undefined, target.input)
		else desk.openTerminal(undefined, target.input, {id: target.id, name: target.name})
		return
	}
	onPage?.(target)
}
