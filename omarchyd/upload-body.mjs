
const depths = new WeakMap()
const saved = new WeakMap()

export const UPLOAD_BODY_MS = 12 * 60 * 60 * 1000

export function allowUploadBody(req) {
	const server = req.socket?.server
	if (!server || typeof server.requestTimeout !== 'number') return () => {}
	if (!depths.has(server) && (server.requestTimeout === 0 || server.requestTimeout >= UPLOAD_BODY_MS)) return () => {}
	const n = (depths.get(server) ?? 0) + 1
	depths.set(server, n)
	if (n === 1) {
		saved.set(server, server.requestTimeout)
		server.requestTimeout = UPLOAD_BODY_MS
	}
	let released = false
	const release = () => {
		if (released) return
		released = true
		const left = (depths.get(server) ?? 1) - 1
		if (left > 0) {
			depths.set(server, left)
			return
		}
		depths.delete(server)
		const previous = saved.get(server)
		saved.delete(server)
		if (typeof previous === 'number') server.requestTimeout = previous
	}
	req.on('close', release)
	return release
}
