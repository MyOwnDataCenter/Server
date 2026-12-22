export type TerminalClose = {state: 'closed' | 'lost' | 'error'; message: string}
export type TerminalLiveState = 'connecting' | 'connected' | TerminalClose['state']

export function terminalCloseOutcome({opened, shellEnded, onComputer, reason, code}: {opened: boolean; shellEnded: boolean; onComputer: boolean; reason?: string; code?: number}): TerminalClose {
	if (shellEnded) return {state: 'closed', message: 'The shell has ended.'}
	const why = String(reason ?? '').trim()
	if (why && (!opened || code === 1011)) return {state: 'error', message: why}
	if (!opened) return {state: 'error', message: 'Couldn’t open the terminal. Check that it is running, then try again.'}
	return {state: 'lost', message: onComputer ? 'Your shell is still running on that computer. Reconnect to pick up where you left off.' : 'Your shell is still running on the server. Reconnect to pick up where you left off.'}
}

export function sessionEndedActions(canCloseTab: boolean): {kind: 'new' | 'close'; label: string}[] {
	const actions: {kind: 'new' | 'close'; label: string}[] = [{kind: 'new', label: 'New session'}]
	if (canCloseTab) actions.push({kind: 'close', label: 'Close tab'})
	return actions
}

export function tabStripWheel(deltaX: number, deltaY: number) {
	if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return 0
	return Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY
}

export function terminalStatusLabel(state: TerminalLiveState, {attempt = 0}: {attempt?: number} = {}): string {
	if (state === 'connecting') return attempt > 0 ? 'Reconnecting…' : 'Connecting…'
	if (state === 'connected') return 'Connected'
	if (state === 'closed') return 'Session ended'
	if (state === 'lost') return 'Disconnected'
	return 'Failed'
}
