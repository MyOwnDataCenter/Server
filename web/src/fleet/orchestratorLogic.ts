
export type OrchKind = 'server' | 'computer' | 'guest' | 'container'
export type OrchTab = 'terminals' | 'connector' | 'os' | 'backup' | 'snapshot' | 'move' | 'joined'

export const ORCHESTRATOR_TABS: readonly {id: OrchTab; label: string}[] = [
	{id: 'terminals', label: 'Terminals'},
	{id: 'connector', label: 'Connector updates'},
	{id: 'os', label: 'OS updates'},
	{id: 'backup', label: 'Backup'},
	{id: 'snapshot', label: 'Snapshot'},
	{id: 'move', label: 'Move to'},
	{id: 'joined', label: 'Joined computers'},
]

export type OrchFacts = {
	kind: OrchKind
	serverShell?: boolean
	terminal?: boolean
	hasConnector?: boolean
	canInstallConnector?: boolean
	osUpdate?: boolean
	canBackup?: boolean
	canSnapshot?: boolean
	canMove?: boolean
}

export function onOrchestratorTab(tab: OrchTab, facts: OrchFacts): boolean {
	if (tab === 'terminals') {
		if (facts.kind === 'server') return !!facts.serverShell
		return !!facts.terminal
	}
	if (tab === 'connector') return facts.kind !== 'server' && (!!facts.hasConnector || !!facts.canInstallConnector)
	if (tab === 'os') return !!facts.osUpdate
	if (tab === 'backup') return !!facts.canBackup
	if (tab === 'snapshot') return !!facts.canSnapshot
	if (tab === 'joined') return facts.kind === 'computer'
	return !!facts.canMove
}

export function orderJoinedComputers<T extends {online: boolean; lastSeen?: number | null}>(rows: readonly T[]): T[] {
	return [...rows].sort((a, b) => {
		if (a.online !== b.online) return a.online ? 1 : -1
		return (a.lastSeen ?? 0) - (b.lastSeen ?? 0)
	})
}

export function holdRemovedJoinedRows<T extends {id: string; online: boolean; lastSeen?: number | null}>(
	live: readonly T[],
	previous: readonly T[],
	keep: (id: string) => boolean,
): T[] {
	const have = new Set(live.map((row) => row.id))
	const held = previous.filter((row) => !have.has(row.id) && keep(row.id))
	return orderJoinedComputers([...live, ...held])
}
