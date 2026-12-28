export const APP_TITLE = 'My Own Data Center'

const SCREEN_NAMES: Record<string, string> = {
	home: 'Home',
	apps: 'Apps',
	files: 'Files',
	machines: 'Machines',
	terminals: 'Orchestrator',
	more: 'System',
	settings: 'Settings',
	store: 'App Store',
	clips: 'Clip book',
	network: 'Network',
}

export function pageTitle(screen: string): string {
	const name = SCREEN_NAMES[screen]
	return name ? `${name} - ${APP_TITLE}` : APP_TITLE
}
