
const HOUR_MS = 60 * 60 * 1000

const events = []

function dropOld(now) {
	const oldest = now - HOUR_MS
	let keep = 0
	for (let i = 0; i < events.length; i++) {
		if (events[i].at >= oldest) events[keep++] = events[i]
	}
	events.length = keep
}

export function noteAppRequest(event, now = Date.now()) {
	const appId = event?.appId
	const appName = event?.appName
	const at = event?.at
	if (typeof appId !== 'string' || !appId || typeof appName !== 'string' || !appName || !Number.isFinite(at)) return
	dropOld(now)
	if (now - at > HOUR_MS) return
	events.push({appId, appName, at})
}

export function appRequestEvents(now = Date.now()) {
	dropOld(now)
	return events.map((event) => ({appId: event.appId, appName: event.appName, at: event.at}))
}
