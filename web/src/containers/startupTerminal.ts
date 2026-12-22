
export function showEmbeddedContainerTerminal(c: {status?: string | null; job?: string | null; error?: string | null} = {}): boolean {
	if (String(c.error ?? '').trim()) return false
	if (c.status !== 'running') return false
	return c.job === 'creating' || c.job === 'setting up' || c.job === 'installing connector'
}
