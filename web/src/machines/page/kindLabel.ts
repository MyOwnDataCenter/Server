import type {MachineKind} from './features'

const SERVER_HOST = 'server'

export function machineKindLabel(kind: MachineKind, hostName?: string): string {
	if (kind === 'server') return 'Server'
	if (kind === 'computer') return 'Physical'
	const host = hostName?.trim()
	if (kind === 'container') return host ? `Container on ${host}` : 'Container'
	return host ? `Virtual Machine on ${host}` : 'Virtual Machine'
}

export function vmHostName(hostId: string | undefined, serverName: string | null | undefined, computers: readonly {id: string; name: string}[]): string | undefined {
	const remote = typeof hostId === 'string' && hostId !== '' && hostId !== SERVER_HOST
	if (!remote) {
		const name = serverName?.trim()
		return name || 'This server'
	}
	const found = computers.find((computer) => computer.id === hostId)?.name.trim()
	return found || undefined
}
