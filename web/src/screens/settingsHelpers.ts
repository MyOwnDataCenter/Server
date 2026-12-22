export const PASSWORD_SHEET_SUBTITLE = 'Used to sign in'

export const MIN_PASSWORD_LENGTH = 8

export function updateStartFailure(e: unknown): string | null {
	const err = e as {message?: unknown; status?: unknown; code?: unknown} | null
	if (!err || typeof err.status !== 'number' || err.status <= 0) return null
	if (err.code === 'UNREACHABLE' || err.code === 'TIMEOUT') return null
	return typeof err.message === 'string' && err.message ? err.message : 'The update did not start'
}

export function browserName(ua: string): string {
	if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge'
	if (/OPR\/|OPiOS\/|Opera/.test(ua)) return 'Opera'
	if (/Firefox\/|FxiOS\//.test(ua)) return 'Firefox'
	if (/Chrome\/|CriOS\//.test(ua)) return 'Chrome'
	if (/Safari\//.test(ua)) return 'Safari'
	return 'Browser'
}

export function updateFinished(sawRunning: boolean, status: {running: boolean; error: boolean | string} | undefined): boolean {
	return sawRunning && !!status && !status.running && !status.error
}
