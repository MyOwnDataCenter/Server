export function hostnameAddress(name: string, page: {protocol: string; port: string} = location): string {
	return `${page.protocol}//${name}.local${page.port ? `:${page.port}` : ''}`
}
