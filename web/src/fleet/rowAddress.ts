// The address shown under a machine's name on the Machines tab.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function rank(ip: string): number {
	const m = IPV4.exec(ip)
	if (!m) return 9
	const [a, b] = [Number(m[1]), Number(m[2])]
	if (a === 127 || (a === 169 && b === 254)) return 9
	if (a === 192 && b === 168) return 0
	if (a === 10) return 1
	if (a === 172 && b >= 16 && b <= 31) return 1
	if (a === 100 && b >= 64 && b <= 127) return 3 // Tailscale
	return 2
}

// The IPv4 address to show: a home-network one first, then others, then Tailscale. Empty if none.
export function pickAddresses(list: readonly unknown[] | null | undefined): string[] {
	const ips = [...new Set((list ?? []).map((x) => String((x && typeof x === 'object' ? (x as {address?: unknown}).address : x) ?? '').trim()))]
	return ips.filter((ip) => rank(ip) < 9).sort((a, b) => rank(a) - rank(b))
}

// One line: the first address, how many more, and whether it's only reachable through this server.
export function addressLine(list: readonly unknown[] | null | undefined, opts: {private?: boolean} = {}): string {
	const ips = pickAddresses(list)
	if (!ips.length) return ''
	const more = ips.length > 1 ? ` +${ips.length - 1}` : ''
	return `${ips[0]}${more}${opts.private ? ' · private' : ''}`
}
