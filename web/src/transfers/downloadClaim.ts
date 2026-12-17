// One browser tab saves a ready zip. The tab that asked keeps the claim; a second tab does not start it again.
import {safeLocal, safeSession} from '../safeStorage.ts'

const TAB_KEY = 'modc-download-tab'
const CLIP_PREFIX = 'modc-download-clip:'
const JOB_PREFIX = 'modc-download-job:'

export type DownloadStore = {
	get(key: string): string | null
	set(key: string, value: string): void
	remove(key: string): void
}

let fallbackTab = ''

export function downloadTab(): string {
	const existing = safeSession.get(TAB_KEY)
	if (existing) return existing
	if (!fallbackTab) fallbackTab = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
	safeSession.set(TAB_KEY, fallbackTab)
	return safeSession.get(TAB_KEY) || fallbackTab
}

function clipKey(clipId: string) {
	return CLIP_PREFIX + clipId
}

function jobKey(jobId: string) {
	return JOB_PREFIX + jobId
}

function clipIdOf(job: {items?: readonly {clipId?: string | null}[] | null}) {
	return job.items?.find((item) => item.clipId)?.clipId ?? ''
}

/** Record this tab as the one that asked, before the request leaves. */
export function rememberDownload(clipId: string, tab = downloadTab(), store: DownloadStore = safeLocal) {
	const id = String(clipId || '')
	if (!id) return
	store.set(clipKey(id), tab)
}

/** Tie the server's job to the tab that asked for it. */
export function noteDownloadJob(clipId: string, jobId: string, tab = downloadTab(), store: DownloadStore = safeLocal) {
	const clip = String(clipId || '')
	const job = String(jobId || '')
	if (clip) store.set(clipKey(clip), tab)
	if (job) store.set(jobKey(job), tab)
}

/** True only for the tab that should save this zip. A second tab loses when the claim was stored. */
export function claimReadyDownload(job: {id: string; items?: readonly {clipId?: string | null}[] | null}, tab = downloadTab(), store: DownloadStore = safeLocal) {
	const id = String(job?.id || '')
	if (!id) return false
	const jobOwner = store.get(jobKey(id))
	if (jobOwner) return jobOwner === tab
	const clipId = clipIdOf(job)
	if (clipId) {
		const clipOwner = store.get(clipKey(clipId))
		if (clipOwner) return clipOwner === tab
	}
	store.set(jobKey(id), tab)
	const claimed = store.get(jobKey(id))
	// A browser that cannot store the claim reads nothing back. The tab that asked still saves the zip.
	if (claimed == null) return true
	return claimed === tab
}
