export function wallpaperBlocked(failedUrl: string | null, failedSession: boolean, url: string | null, session: boolean): boolean {
	return !!url && failedUrl === url && failedSession === session
}
