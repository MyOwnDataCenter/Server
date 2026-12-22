
export type ThemeCall = {path: string; input: Record<string, string>}

export function themeAction(target: {kind: 'server'; slug: string} | {kind: 'computer'; id: string; theme: string} | {kind: 'guest'; name: string}): ThemeCall | {error: string} {
	if (target.kind === 'guest') return {error: `Install the connector on ${target.name} before its theme can be changed, and only when that operating system supports themes.`}
	if (target.kind === 'server') return {path: 'omarchy.setTheme', input: {slug: target.slug}}
	return {path: 'swarm.action', input: {id: target.id, name: 'theme-set', theme: target.theme}}
}
