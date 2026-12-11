import {safeSession} from '../safeStorage.ts'

export const SETTINGS_PAGE_STORAGE_KEY = 'omarchy-server:settings-page'
export const APPEARANCE_FOCUS_KEY = 'omarchy-server:appearance-focus'
// Set just before leaving the phone layout so the desktop, once it mounts, shows the shell
// that was just chosen. 'appearance' also reopens Appearance. 'retile' only retile the windows.
export const SHOW_SHELL_KEY = 'omarchy-server:show-shell'

export function settingsPayloadFor(page: string, nonce: number): {page: string; pageNonce: number} {
	return {page, pageNonce: nonce}
}

/** Settings with no page is the list. Appearance is its own window. A named page stays that page. */
export function settingsEntryPage(page?: string): string {
	if (page === 'appearance') return 'personalize'
	if (!page || page === 'main') return 'main'
	return page
}

/** Assistant and Themes keep Settings open. Every other settings page shares the Settings window. */
export function settingsWindowKey(page?: string): string {
	if (page === 'assistant' || page === 'omarchy-themes') return `settings:${page}`
	return 'settings'
}

export function settingsWindowTitle(page?: string): string | undefined {
	if (page === 'assistant') return 'Assistant'
	if (page === 'omarchy-themes') return 'Themes'
	return undefined
}

export function settingsWindowIcon(page?: string): 'assistant' | 'personalize' | undefined {
	if (page === 'assistant') return 'assistant'
	if (page === 'omarchy-themes') return 'personalize'
	return undefined
}

// Settings reads the storage key only as the first state value, so a new key remounts it on that page.
export function settingsRemountKey(payload?: {page?: string; pageNonce?: number} | null): string {
	return `${payload?.page ?? ''}:${payload?.pageNonce ?? ''}`
}

export function rememberSettingsPage(storage: {setItem: (key: string, value: string) => void}, page: string): void {
	storage.setItem(SETTINGS_PAGE_STORAGE_KEY, page)
}

export function rememberAppearanceFocus(storage: {setItem: (key: string, value: string) => void}, tab: string): void {
	storage.setItem(APPEARANCE_FOCUS_KEY, tab)
}

export function takeAppearanceFocus(storage: {getItem: (key: string) => string | null; removeItem: (key: string) => void}): string {
	const value = storage.getItem(APPEARANCE_FOCUS_KEY) ?? ''
	if (value) storage.removeItem(APPEARANCE_FOCUS_KEY)
	return value
}

// Open Settings at a page from anywhere (the first-run setup, say), in either layout.
export const OPEN_SETTINGS = 'omarchy-open-settings'
export function openSettingsPage(page: string): void {
	window.dispatchEvent(new CustomEvent<string>(OPEN_SETTINGS, {detail: page}))
}

// The update notification asks Settings to scroll to Software update and mark Check or Update.
export const SOFTWARE_UPDATE_FOCUS_KEY = 'omarchy-server:software-update-focus'

export function takeSoftwareUpdateFocus(storage: {get: (key: string) => string | null; remove: (key: string) => void}): boolean {
	if (storage.get(SOFTWARE_UPDATE_FOCUS_KEY) !== '1') return false
	storage.remove(SOFTWARE_UPDATE_FOCUS_KEY)
	return true
}

export function openSoftwareUpdate(): void {
	safeSession.set(SOFTWARE_UPDATE_FOCUS_KEY, '1')
	openSettingsPage('main')
}
