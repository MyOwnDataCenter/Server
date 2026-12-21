export type ServerAddress = {address: string; tailscale: boolean}

const IP = /^(\d{1,3}\.){3}\d{1,3}$|^\[?[0-9a-f:]+\]?$/i

export function defaultPairHost(here: string, addresses: ServerAddress[]): string {
	const home = addresses.find((a) => !a.tailscale)?.address
	const tailnet = addresses.find((a) => a.tailscale)?.address
	const local = here === 'localhost' || here === '127.0.0.1' || here === '::1' || here === '[::1]'
	if (local) return home ?? tailnet ?? here
	if (addresses.some((a) => a.address === here) || IP.test(here) || here.endsWith('.local')) return here
	if (here.endsWith('.ts.net')) return tailnet ?? here
	return home ?? tailnet ?? here
}
