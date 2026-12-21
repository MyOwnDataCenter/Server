export function overviewEnterOpensApp(key: string, showApps: boolean, count: number, composing = false): boolean {
	return key === 'Enter' && showApps && count > 0 && !composing
}
