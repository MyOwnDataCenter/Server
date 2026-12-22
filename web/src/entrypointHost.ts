
export type EntrypointServer = {host?: string | null; local?: boolean} | null | undefined

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i

export function isLoopbackHost(host: string | null | undefined): boolean {
	return !!host && LOOPBACK.test(host.trim())
}

export function entrypointHost(server: EntrypointServer, pageHost: string = typeof location !== 'undefined' ? location.hostname : ''): string {
	const fromServer = server?.host?.trim() || ''
	const fromPage = pageHost.trim()
	for (const candidate of [fromServer, fromPage]) {
		if (candidate && !isLoopbackHost(candidate)) return candidate
	}
	if (fromServer || fromPage || server?.local) return 'local'
	return fromServer
}
