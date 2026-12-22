export type TerminalComputer = {id: string; name: string}
export type TerminalOpenDetail = string | {input: string; agent?: TerminalComputer}

export const OPEN_TERMINAL = 'omarchy:open-terminal'
export const openTerminalWith = (input: string, computer?: TerminalComputer) =>
	window.dispatchEvent(new CustomEvent<TerminalOpenDetail>(OPEN_TERMINAL, {detail: computer ? {input, agent: computer} : input}))

export function terminalRequest(detail: TerminalOpenDetail | undefined): {input?: string; agent?: TerminalComputer} {
	if (typeof detail === 'string') return {input: detail}
	if (detail && typeof detail === 'object') return {input: detail.input, agent: detail.agent}
	return {}
}
