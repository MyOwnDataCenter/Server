import type {InstallReview} from './api'

export type ReviewInstallInput = {
	grant?: string[]
	folders?: {appId: string; id: string; path?: string; inside?: boolean}[]
	folderAccess?: {id: string; sourcePath: string}[]
	oidc?: boolean
	oidcIssuerUrl?: string
	/** The web page's port, when not the app's own. This server only. */
	port?: number
	/** Its name on the home network: ha for ha.local. This server only. */
	name?: string
}

type Placed = Record<string, string | null | undefined>

export const folderKey = (f: {appId: string; id: string}) => `${f.appId}/${f.id}`

// Paths the install review should check. A key left out of placed is still the suggested
// home folder. null is inside the app, so that suggestion is not sent in its place.
export function reviewFolderPaths(
	placed: Placed,
	folders: readonly {appId: string; id: string; suggest?: string | null; initial?: 'home'}[] | undefined,
	home: string | undefined,
) {
	const root = home ?? ''
	const paths: {appId: string; id: string; path: string}[] = []
	for (const folder of folders ?? []) {
		const key = folderKey(folder)
		let raw: string | null | undefined
		if (key in placed) raw = placed[key]
		else if (folder.initial === 'home') raw = folder.suggest ?? (root ? `${root}/` : undefined)
		if (typeof raw !== 'string' || !folderPathOk(raw, root)) continue
		const path = raw.trim().replace(/\/+$/, '')
		if (!path) continue
		paths.push({appId: folder.appId, id: folder.id, path})
	}
	return paths
}

const OUTSIDE_REFUSED = ['/root', '/boot', '/proc', '/run/user', '/var/lib', '/usr', '/bin', '/sbin', '/etc']

// A blank choice means "inside the app". A home path stays strictly inside home.
// A path on another disk is absolute, not hidden, and not a system folder.
export function folderPathOk(path: string | null | undefined, home: string) {
	if (path == null) return true
	const cleanHome = home.replace(/\/+$/, '')
	if (!cleanHome) return false
	const trimmed = path.trim().replace(/\/+$/, '')
	if (!trimmed || trimmed.includes('\0') || trimmed.includes('//')) return false
	if (trimmed.startsWith(`${cleanHome}/`)) {
		const rel = trimmed.slice(cleanHome.length + 1)
		if (!rel) return false
		return rel.split('/').every((part) => part.length > 0 && !part.startsWith('.'))
	}
	if (trimmed === cleanHome || trimmed === '/' || trimmed === '/home') return false
	if (/^\/home\/[^/]+$/.test(trimmed) || (trimmed.startsWith('/home/') && !trimmed.startsWith(`${cleanHome}/`))) return false
	const parts = trimmed.split('/').slice(1)
	if (!parts.length || parts.some((part) => part.length === 0 || part === '.' || part === '..' || part.startsWith('.'))) return false
	if (OUTSIDE_REFUSED.some((prefix) => trimmed === prefix || trimmed.startsWith(`${prefix}/`))) return false
	return true
}

export type FolderPlaceMode = 'inside' | 'home' | 'disk'

// null is inside the app. A path under Home is the home choice. Anything else is another disk.
export function folderPlaceMode(path: string | null | undefined, home: string): FolderPlaceMode {
	if (path == null) return 'inside'
	const cleanHome = home.replace(/\/+$/, '')
	const trimmed = path.trim().replace(/\/+$/, '')
	if (cleanHome && (trimmed === cleanHome || trimmed.startsWith(`${cleanHome}/`))) return 'home'
	return 'disk'
}

const LIBRARY_LABELS: Record<string, string> = {
	DOWNLOADS_DIR: 'Downloads',
	VIDEOS_DIR: 'Videos',
	MUSIC_DIR: 'Music',
	PICTURES_DIR: 'Pictures',
	DOCUMENTS_DIR: 'Documents',
}

// The resolved path of each library folder saved on this app, in a stable order.
export function libraryLines(libraries: Record<string, string> | null | undefined): [string, string][] {
	return Object.entries(LIBRARY_LABELS)
		.filter(([key]) => typeof libraries?.[key] === 'string' && libraries[key].startsWith('/'))
		.map(([key, label]) => [label, libraries![key].replace(/\/+$/, '')])
}

export function folderFieldError(mode: FolderPlaceMode, path: string | null | undefined, home: string) {
	if (mode === 'inside' || folderPathOk(path, home)) return undefined
	if (mode === 'home') return `Pick a folder inside ${home} (not a hidden one).`
	return 'Type a folder that already exists. System folders are not allowed.'
}

export const PATH_READY = 'path exists and is accessible'
export const PATH_NOT_READY = 'path does not exist or is not accessible'

// Under the path box. A folder this user cannot open uses the same line as a missing one.
export function folderAccessNote(ok: boolean | undefined) {
	if (ok === true) return PATH_READY
	if (ok === false) return PATH_NOT_READY
	return undefined
}

// The green "nothing extra" review can install straight from Approve. Anything the person has to
// allow, place, or set up first uses the store's Before you install sheet.
export function installNeedsReview(review: InstallReview | null | undefined) {
	if (!review) return false
	return Boolean(review.permissions?.length || review.setup?.length || review.folders?.length || review.requiredFolders?.length || review.gpuAccess)
}

// What Approve does with an install-review result. A thrown review stays pending: approving
// here would send no grant, and an app that asks for nothing extra would still install.
// A grant is sent only from the Before you install sheet, never from this result.
export type InstallReviewNext =
	| {next: 'approve'}
	| {next: 'ask'; appName: string}
	| {next: 'pending'; message: string}

export function installReviewNext(
	title: string,
	outcome: {ok: true; review: InstallReview | null | undefined} | {ok: false; error: unknown},
): InstallReviewNext {
	if (!outcome.ok) {
		const raw = outcome.error instanceof Error ? outcome.error.message.trim() : ''
		return {next: 'pending', message: raw || 'Couldn’t check what this app needs'}
	}
	if (!installNeedsReview(outcome.review)) return {next: 'approve'}
	const appName = title.replace(/^Install\s+/, '').trim() || 'this app'
	return {next: 'ask', appName}
}

const textOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// Same access when the permission ids, the paths those permissions name, and the typed folder paths match.
// Order does not, so a refetch of the same access stays the same signature.
export function accessSignature(
	permissions: {id: string; what?: readonly string[]}[] | null | undefined,
	folders: Placed | null | undefined,
): string {
	const access = (Array.isArray(permissions) ? permissions : []).map((p) => {
		const named = Array.isArray(p.what) ? p.what.map((item) => String(item)) : []
		named.sort(textOrder)
		return {id: String(p.id), what: named}
	})
	access.sort((a, b) => textOrder(a.id, b.id) || textOrder(JSON.stringify(a.what), JSON.stringify(b.what)))
	const paths = Object.keys(folders ?? {})
		.sort(textOrder)
		.map((key) => {
			const value = folders?.[key]
			return [key, typeof value === 'string' ? value : null] as const
		})
	return JSON.stringify([access, paths])
}

// The signature remembered when the box was checked. A missing one is not consent.
export function accessSignatureMatches(remembered: string | null | undefined, current: string): boolean {
	return remembered != null && remembered === current
}

export function reviewInstallInput(review: InstallReview, allowed: boolean, placed: Placed, enableOidc = false): ReviewInstallInput | null {
	const access = review.permissions ?? []
	if (access.some((p) => p.id === 'refused')) return null
	if ((review.setup?.length ?? 0) > 0) return null
	if (access.length > 0 && !allowed) return null
	const home = review.home ?? ''
	const folders = review.folders ?? []
	if (!folders.every((f) => folderPathOk(placed[folderKey(f)], home) && placed[folderKey(f)] !== '')) return null
	// A folder on another disk has to be here and openable. One under home can be created.
	if (Array.isArray(review.folderChecks)) {
		for (const f of folders) {
			const value = placed[folderKey(f)]
			if (typeof value !== 'string' || folderPlaceMode(value, home) !== 'disk') continue
			const path = value.trim().replace(/\/+$/, '')
			const hit = review.folderChecks.find((c) => c.appId === f.appId && c.id === f.id && c.path === path)
			if (hit?.ok !== true) return null
		}
	}
	const grant = [...new Set(access.map((p) => p.id))]
	const chosen: NonNullable<ReviewInstallInput['folders']> = []
	for (const f of folders) {
		const key = folderKey(f)
		const value = placed[key]
		if (f.initial === 'home' && !(key in placed)) {
			const path = (f.suggest ?? '').trim()
			if (path) chosen.push({appId: f.appId, id: f.id, path})
			continue
		}
		if (value == null) {
			if (f.initial === 'home') chosen.push({appId: f.appId, id: f.id, inside: true})
			continue
		}
		chosen.push({appId: f.appId, id: f.id, path: value.trim()})
	}
	const folderAccess = (review.requiredFolders ?? []).map((f) => ({id: f.id, sourcePath: f.defaultSourcePath}))
	const useOidc = Boolean(enableOidc && review.oidc?.supported)
	const issuerHint = useOidc && !review.oidc?.issuerUrl && typeof location !== 'undefined' ? location.origin : undefined
	return {
		...(folderAccess.length ? {folderAccess} : {}),
		...(grant.length ? {grant} : {}),
		...(chosen.length ? {folders: chosen} : {}),
		...(useOidc ? {oidc: true, ...(issuerHint ? {oidcIssuerUrl: issuerHint} : {})} : {}),
	}
}
