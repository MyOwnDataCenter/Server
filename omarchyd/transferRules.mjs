// Shared by the transfer runner and the clip book screen. One copy, so the two cannot drift.

export const TRANSIENT_TRIES = 3
export const TOAST_LIFE_MS = 10_000
// A connector reconnects after a couple of seconds. Keep the transfer going through that, and stop only once the computer has stayed away.
export const LINK_RETRY_MS = 2_000
export const LINK_WAIT_MS = 2 * 60_000
export const FOLDER_TO_COMPUTER = 'A folder can be saved on this server. Another computer can’t take a whole folder yet.'
export const FOLDER_FROM_COMPUTER = 'This server can’t take a whole folder from another computer yet.'
export const MISSING_FILE = /does-not-exist|isn’t in your home|isn't in your home|no such file/i

export function transferProgress(items) {
	const list = Array.isArray(items) ? items : []
	return {
		done: list.filter((item) => item.state === 'done').length,
		total: list.length,
		current: list.find((item) => item.state === 'sending')?.name ?? null,
	}
}

export function isLinkDrop(message) {
	return /went offline|reconnected|offline right now|didn[\u2019']t answer in time/i.test(String(message ?? ''))
}

export function afterFailure(item, reason, error, max = TRANSIENT_TRIES, at = 0) {
	const tries = item.tries + 1
	// Filling the disk again will not make room. Stop on the first try; resume still works later.
	// A full disk, or a file that is gone, changed, or refused, means the computer answered, so that clock ends. A short error does not.
	if (reason === 'space') return {item: {...item, state: 'failed', reason, tries, error, linkSince: null}, pause: true, wait: 0}
	// The socket dropped. The computer is usually back on the next try. Do not spend the short-drop budget, and do not show a failure while the transfer is still going.
	if (reason === 'link') {
		const since = item.linkSince ?? at
		if (at - since < LINK_WAIT_MS) return {item: {...item, state: 'waiting', reason, tries: item.tries, error: null, linkSince: since}, pause: false, wait: LINK_RETRY_MS}
		return {item: {...item, state: 'failed', reason, tries: item.tries, error, linkSince: since}, pause: true, wait: 0}
	}
	// A short error is not proof the computer answered. Keep the outage clock, or a disconnect worded another way starts the two minutes over.
	if (reason === 'transient' && tries < max) return {item: {...item, state: 'waiting', reason, tries, error, linkSince: item.linkSince ?? null}, pause: false, wait: 0}
	if (reason === 'transient') return {item: {...item, state: 'failed', reason, tries, error, linkSince: item.linkSince ?? null}, pause: true, wait: 0}
	return {item: {...item, state: 'failed', reason, tries, error, linkSince: null}, pause: false, wait: 0}
}

// Run one step again when the only problem is a dropped connection. Anything else is thrown as it is.
export async function retryLink(run, {now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), waitMs = LINK_WAIT_MS, retryMs = LINK_RETRY_MS} = {}) {
	const start = now()
	for (;;) {
		try {
			return await run()
		} catch (error) {
			if (!isLinkDrop(error?.message ?? error) || now() - start >= waitMs) throw error
			await sleep(retryMs)
		}
	}
}

export function keepsTrying(item) {
	return item?.state === 'waiting' || item?.state === 'sending' || (item?.state === 'failed' && (item.reason === 'transient' || item.reason === 'space' || item.reason === 'link'))
}

export function resumeIds(items) {
	const list = Array.isArray(items) ? items : []
	return list
		.filter((item) => keepsTrying(item))
		.map((item) => item.clipId || item.source)
		.filter(Boolean)
}

export function canResume(state, items, kind) {
	if (kind === 'backup') return state === 'failed'
	return state === 'paused' && resumeIds(items).length > 0
}

export function jobToast(kind, name) {
	const href = '#/clips'
	if (kind === 'started') return {text: `Sending to ${name}`, level: 'note', untilDismiss: false, href}
	if (kind === 'finished') return {text: `Sent to ${name}`, level: 'note', untilDismiss: false, href}
	return {text: `Something didn’t send to ${name}. It’s in Clip book.`, level: 'problem', untilDismiss: true, href}
}
