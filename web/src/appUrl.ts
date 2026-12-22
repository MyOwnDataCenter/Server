export type UrlApp = {port?: number | null; viewPort?: number | null; internalPort?: number | null; path?: string | null; requiresHttps?: boolean; remote?: boolean}

export function appUrl(app: UrlApp, host: string, pageIsHttps = typeof location !== 'undefined' && location.protocol === 'https:') {
	if (app.remote) {
		if (!app.viewPort) return null
		const remoteSecure = !!app.requiresHttps || pageIsHttps
		return new URL(app.path ?? '', `${remoteSecure ? 'https:' : 'http:'}//${host}:${app.viewPort}`).href
	}
	if (!app.port) return null
	const secure = !!app.requiresHttps || pageIsHttps
	const ownPortOnly = !app.internalPort && !!app.viewPort
	const port = secure && ownPortOnly ? app.viewPort : app.port
	const base = new URL(`${secure ? 'https:' : 'http:'}//${host}:${port}`)
	return new URL(sameOriginPath(app.path, base), base).href
}

function sameOriginPath(raw: string | null | undefined, base: URL) {
	if (typeof raw !== 'string' || raw === '') return ''
	let url: URL
	try {
		url = new URL(raw, base)
	} catch {
		return ''
	}
	if (url.origin !== base.origin) return ''
	const path = `${url.pathname}${url.search}${url.hash}`
	if (!path.startsWith('/') || path.startsWith('//')) return ''
	try {
		if (new URL(path, base).origin !== base.origin) return ''
	} catch {
		return ''
	}
	return path
}
