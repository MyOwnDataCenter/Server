
export const OPEN_TOAST_PLACE = 'omarchy:open-toast-place'
export const OPEN_TRANSFER = 'omarchy:open-transfer'

const DESK: Record<string, string> = {
	home: 'home',
	apps: 'apps',
	files: 'files',
	machines: 'machines',
	more: 'system',
	system: 'system',
	settings: 'settings',
	store: 'store',
	clips: 'clips',
	personalize: 'personalize',
	assistant: 'assistant',
	terminal: 'terminal',
}

export function toastDeskKind(href: string): string | null {
	if (!href.startsWith('#/')) return null
	const id = href.slice(2).split(/[?#]/)[0]
	return DESK[id] ?? null
}

export function openToastPlace(href: string) {
	const job = /^#\/transfer\/([0-9a-f]{16})$/.exec(href)
	if (job) {
		window.dispatchEvent(new CustomEvent(OPEN_TRANSFER, {detail: job[1]}))
		return
	}
	if (!toastDeskKind(href)) return
	if (typeof document !== 'undefined' && document.documentElement.classList.contains('desk-mode')) {
		window.dispatchEvent(new CustomEvent(OPEN_TOAST_PLACE, {detail: href}))
		return
	}
	if (location.hash !== href) location.hash = href
}
