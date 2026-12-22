export function plural(n: number, word: string, many = `${word}s`): string {
	return `${n.toLocaleString()} ${n === 1 ? word : many}`
}

export function agoText(seconds: number): string {
	const s = Math.max(0, seconds)
	if (s < 90) return 'just now'
	if (s < 3600) return `${Math.floor(s / 60)} min ago`
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`
	return `${plural(Math.floor(s / 86400), 'day')} ago`
}

export function poweredOnText(hours: number): string {
	return hours < 24 ? plural(Math.round(hours), 'hour') : plural(Math.round(hours / 24), 'day')
}
