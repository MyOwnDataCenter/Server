type Focusable = {closest?: (selector: string) => unknown} | null | undefined

export function desktopIconKeysApply(active: Focusable): boolean {
	if (!active || typeof active.closest !== 'function') return false
	return !!active.closest('.desk-surface')
}

export function desktopIconKeyOpens(key: string): boolean {
	return key === 'Enter' || key === ' '
}

export function iconSelectionClearsOnFocus(target: Focusable): boolean {
	if (!target || typeof target.closest !== 'function') return false
	return !!target.closest('.win') && !target.closest('.desk-surface')
}
