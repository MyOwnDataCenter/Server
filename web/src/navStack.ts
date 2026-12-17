// Phone navigation is a stack. Back pops the page that was opened, instead of jumping to a fixed screen.

export type MemberKind = 'server' | 'computer' | 'guest' | 'container'

export type MemberFrame = {kind: MemberKind; id: string}

export type SettingsPage = 'main' | 'appearance' | 'storage' | 'unraid' | 'omarchy-themes' | 'assistant' | 'connect' | 'netboot' | 'proxmox'

const KINDS = new Set<MemberKind>(['server', 'computer', 'guest', 'container'])

export const MEMBER_STACK_KEY = 'modcMembers'

/** The same page already on top stays put. */
export function pushMember(stack: readonly MemberFrame[], frame: MemberFrame): readonly MemberFrame[] {
	const top = stack[stack.length - 1]
	if (top && top.kind === frame.kind && top.id === frame.id) return stack
	return [...stack, frame]
}

/**
 * The pages on screen. An empty stack can still be showing one page, such as this server
 * in the flat list, and that page stays the first frame when a guest opens from it.
 */
export function shownMembers(stack: readonly MemberFrame[], whenEmpty: MemberFrame | null): readonly MemberFrame[] {
	return stack.length > 0 ? stack : whenEmpty ? [whenEmpty] : []
}

/**
 * Open a guest from the page already showing. A push onto an empty stack keeps `shownWhenEmpty`
 * underneath, so Back returns to that same page. Replace still starts a new stack.
 */
export function openShownMember(stack: readonly MemberFrame[], frame: MemberFrame, mode: 'push' | 'replace', shownWhenEmpty: MemberFrame | null): readonly MemberFrame[] {
	const seeded = mode === 'push' && stack.length === 0 && shownWhenEmpty && (frame.kind === 'guest' || frame.kind === 'container') ? [shownWhenEmpty] : stack
	return openMember(seeded, frame, mode)
}

/** A list open starts a new stack. A drill keeps the page it was opened from. */
export function openMember(stack: readonly MemberFrame[], frame: MemberFrame, mode: 'push' | 'replace'): readonly MemberFrame[] {
	if (mode === 'replace') {
		const only = stack.length === 1 && stack[0].kind === frame.kind && stack[0].id === frame.id
		return only ? stack : [frame]
	}
	return pushMember(stack, frame)
}

export function popMember(stack: readonly MemberFrame[]): readonly MemberFrame[] {
	if (stack.length === 0) return stack
	return stack.slice(0, -1)
}

export function memberStackState(stack: readonly MemberFrame[]): Record<string, MemberFrame[]> {
	return {[MEMBER_STACK_KEY]: stack.map((frame) => ({kind: frame.kind, id: frame.id}))}
}

export function memberStackFromHistory(state: unknown): MemberFrame[] | null {
	if (!state || typeof state !== 'object') return null
	const raw = (state as Record<string, unknown>)[MEMBER_STACK_KEY]
	if (!Array.isArray(raw)) return null
	const frames: MemberFrame[] = []
	for (const item of raw) {
		if (!item || typeof item !== 'object') return null
		const kind = (item as {kind?: unknown}).kind
		const id = (item as {id?: unknown}).id
		if (typeof kind !== 'string' || !KINDS.has(kind as MemberKind) || typeof id !== 'string' || !id) return null
		frames.push({kind: kind as MemberKind, id})
	}
	return frames
}

/** The on-screen Back pops history only while this stack is still the current entry. */
export function historyHoldsMemberStack(state: unknown, stack: readonly MemberFrame[]): boolean {
	const found = memberStackFromHistory(state)
	if (!found || found.length !== stack.length) return false
	return found.every((frame, i) => frame.kind === stack[i].kind && frame.id === stack[i].id)
}

export function pushSettings(stack: readonly SettingsPage[], page: SettingsPage): readonly SettingsPage[] {
	if (stack[stack.length - 1] === page) return stack
	return [...stack, page]
}

export function popSettings(stack: readonly SettingsPage[]): readonly SettingsPage[] {
	if (stack.length <= 1) return stack
	return stack.slice(0, -1)
}

/** A nested Settings page pops. The only page leaves Settings for wherever it was opened. */
export function settingsBackAction(stack: readonly SettingsPage[]): 'pop' | 'leave' {
	return stack.length > 1 ? 'pop' : 'leave'
}

export type BackPlace = 'phone' | 'window' | 'flat'

/**
 * Phone keeps Back. The flat list is how you change machines.
 * A window keeps Back only when it returns to another page in that same window.
 */
export function showBackButton(where: BackPlace, returnsInside = false): boolean {
	if (where === 'phone') return true
	if (where === 'flat') return false
	return returnsInside
}

const SETTINGS_PAGES: readonly SettingsPage[] = ['main', 'appearance', 'storage', 'unraid', 'omarchy-themes', 'assistant', 'connect', 'netboot', 'proxmox']

export function settingsPageOf(value: string | null | undefined): SettingsPage | undefined {
	return SETTINGS_PAGES.find((page) => page === value)
}

/**
 * A desktop window opens on the page it was given, and ignores the phone's saved page.
 * The phone opens on the saved page.
 */
export function settingsStackStart(where: 'phone' | 'window', openedAs: string | null | undefined, saved: string | null): readonly SettingsPage[] {
	const page = settingsPageOf(where === 'window' ? openedAs : saved)
	if (!page || page === 'main') return ['main']
	// Assistant and Themes are their own windows. Every other nested page returns to Settings.
	if (where === 'window' && (page === 'assistant' || page === 'omarchy-themes')) return [page]
	return ['main', page]
}
