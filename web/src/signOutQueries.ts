export function queryClearsOnSignOut(queryKey: readonly unknown[]): boolean {
	return queryKey[0] !== 'bootstrap'
}
