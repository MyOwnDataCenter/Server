
export type AddModeStatus = {
	open: boolean
	serverId: string
	startedAt?: number
	expiresAt?: number
	max?: number
	joined?: number
	abilities?: Record<string, boolean>
	why?: 'full' | 'expired' | null
	addresses?: {address: string; tailscale?: boolean}[]
	port?: number
}

export type AddClaim = {token: string; ca: string; expiresAt: number; source: string; port: number; abilities: Record<string, boolean>}

export const ADD_DURATIONS = [
	{minutes: 15, label: '15 minutes'},
	{minutes: 60, label: '1 hour'},
	{minutes: 240, label: '4 hours'},
	{minutes: 1440, label: '1 day'},
] as const

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function generateJoinPassword(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
	const out: string[] = []
	const limit = 256 - (256 % LETTERS.length)
	while (out.length < 12) {
		for (const b of random(16)) if (b < limit && out.length < 12) out.push(LETTERS[b % LETTERS.length])
	}
	return `${out.slice(0, 4).join('')}-${out.slice(4, 8).join('')}-${out.slice(8).join('')}`
}

export function addPageUrls(here: string, port: number, addresses: readonly {address: string; tailscale?: boolean}[], connectHost = ''): string[] {
	const fmt = (h: string) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h)
	const hosts = [here, ...addresses.map((a) => a.address)].filter((h) => h && h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== connectHost)
	return [...new Set(hosts)].map((h) => `https://${fmt(h)}:${port}/add`)
}

export const detectOs = (userAgent: string): 'windows' | 'unix' => (/Windows/i.test(userAgent) ? 'windows' : 'unix')

export function claimServer(pageHost: string, port: number): string {
	const host = pageHost.includes(':') && !pageHost.startsWith('[') ? `[${pageHost}]` : pageHost
	return `https://${host}:${port}`
}

export function minutesLeft(expiresAt: number | undefined, now: number): number {
	return expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 60_000)) : 0
}

export const allowList = (abilities: Record<string, boolean> | undefined) =>
	Object.entries(abilities ?? {})
		.filter(([, on]) => on)
		.map(([k]) => k)
		.join(',')
