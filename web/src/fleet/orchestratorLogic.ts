// Which machines belong on each Orchestrator tab. The screen renders this. It does not decide it.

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
	/** This signed-in user can open a shell on this server. */
	serverShell?: boolean
	/** A computer or virtual machine whose connector granted a terminal, or a container that can open one. */
	terminal?: boolean
	hasConnector?: boolean
	/** A Linux guest or container that can take a connector and does not have one. */
	canInstallConnector?: boolean
	/** The connector offers an operating-system update. */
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

/** Last seen oldest to newest. Online computers sit at the bottom. */
export function orderJoinedComputers<T extends {online: boolean; lastSeen?: number | null}>(rows: readonly T[]): T[] {
	return [...rows].sort((a, b) => {
		if (a.online !== b.online) return a.online ? 1 : -1
		return (a.lastSeen ?? 0) - (b.lastSeen ?? 0)
	})
}

/** Keep a joined computer after Remove so the uninstall command and For-Each complete stay on the row. */
export function holdRemovedJoinedRows<T extends {id: string; online: boolean; lastSeen?: number | null}>(
	live: readonly T[],
	previous: readonly T[],
	keep: (id: string) => boolean,
): T[] {
	const have = new Set(live.map((row) => row.id))
	const held = previous.filter((row) => !have.has(row.id) && keep(row.id))
	return orderJoinedComputers([...live, ...held])
}
