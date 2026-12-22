export function extraWindowAction(kind: string, alreadyOpen: boolean): 'focus' | 'open' {
	if (kind === 'terminal' && alreadyOpen) return 'focus'
	return 'open'
}

type ShellWindow = {kind: string; payload?: {term?: {id: string} | null; agent?: {id: string} | null}}

export function sameShellWindows<T extends ShellWindow>(wins: readonly T[], term?: {id: string} | null, agent?: {id: string} | null): T[] {
	const agentId = agent?.id ?? ''
	return wins.filter((w) => w.kind === 'terminal' && (w.payload?.term?.id ?? '') === (term?.id ?? '') && (w.payload?.agent?.id ?? '') === agentId)
}
