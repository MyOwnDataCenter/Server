
const HOUR_MS = 60 * 60 * 1000

export function requestsInLastHour(events: {appId: string; appName: string; at: number}[], now: number): {count: number; busiest: string | null} {
	const byApp = new Map<string, {name: string; count: number}>()
	let count = 0
	for (const event of events) {
		if (!Number.isFinite(event.at) || now - event.at > HOUR_MS) continue
		count++
		const row = byApp.get(event.appId)
		if (row) {
			row.count++
			row.name = event.appName
		} else byApp.set(event.appId, {name: event.appName, count: 1})
	}
	let busiest: string | null = null
	let most = 0
	for (const row of byApp.values()) {
		if (row.count > most) {
			most = row.count
			busiest = row.name
		}
	}
	return {count, busiest}
}
