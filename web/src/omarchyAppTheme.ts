
export type OmarchySync = 'desktop' | 'standalone'
export const OMARCHY_SLUG = /^[a-z0-9_][a-z0-9._+-]{0,80}$/

type Colors = Record<string, unknown> | null | undefined
type Group = {theme: string; items: {id: string}[]}
export type OmarchyAppPrefs = {omarchySync?: 'standalone' | null; omarchyTheme?: string | null; omarchyBackground?: string | null}

export const omarchySyncOf = (p: OmarchyAppPrefs | null | undefined): OmarchySync => (p?.omarchySync === 'standalone' ? 'standalone' : 'desktop')

export function cleanOmarchyApp(p: {omarchySync?: unknown; omarchyTheme?: unknown} | null | undefined): {omarchySync: 'standalone' | null; omarchyTheme: string | null} {
	return {
		omarchySync: p?.omarchySync === 'standalone' ? 'standalone' : null,
		omarchyTheme: typeof p?.omarchyTheme === 'string' && OMARCHY_SLUG.test(p.omarchyTheme) ? p.omarchyTheme : null,
	}
}

export function appOmarchyColors<C extends Colors>(p: OmarchyAppPrefs, desktop: C, own: {slug: string; colors: C} | null | undefined): C {
	if (omarchySyncOf(p) !== 'standalone' || !p.omarchyTheme) return desktop
	return own?.slug === p.omarchyTheme && own.colors ? own.colors : desktop
}

export function appOmarchyBackground(p: OmarchyAppPrefs, groups: readonly Group[] | null | undefined): string | null {
	if (p.omarchyBackground) return p.omarchyBackground
	if (omarchySyncOf(p) !== 'standalone' || !p.omarchyTheme) return null
	return groups?.find((g) => g.theme === p.omarchyTheme)?.items[0]?.id ?? null
}

export function withOmarchySync<P extends OmarchyAppPrefs>(p: P, sync: OmarchySync, desktopSlug: string | null | undefined): P {
	if (sync === 'standalone') return {...p, omarchySync: 'standalone', omarchyTheme: p.omarchyTheme ?? desktopSlug ?? null}
	return {...p, omarchySync: null, omarchyBackground: null}
}

export function withAppOmarchyTheme<P extends OmarchyAppPrefs & {theme?: string; pictureTheme?: string; solidColor?: string | null}>(p: P, slug: string): P {
	return {...p, omarchySync: 'standalone', omarchyTheme: slug, omarchyBackground: null, theme: 'omarchy', pictureTheme: 'omarchy', solidColor: null}
}
