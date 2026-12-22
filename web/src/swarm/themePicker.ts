export type ThemePickerState = {themes: readonly string[]; theme: string; disabled: boolean}

export function sameThemePicker(a: ThemePickerState, b: ThemePickerState): boolean {
	return a.disabled === b.disabled && a.theme === b.theme && sameStringList(a.themes, b.themes)
}

export function matchThemeName(themes: readonly string[], theme: string): string {
	const needle = theme.toLowerCase().replace(/\s+/g, '-')
	return themes.find((t) => t.toLowerCase().replace(/\s+/g, '-') === needle) ?? theme
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((x, i) => x === b[i])
}
