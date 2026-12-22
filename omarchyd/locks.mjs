export function createKeyedLock() {
	const queues = new Map()
	return function runLocked(key, fn) {
		const prev = queues.get(key) ?? Promise.resolve()
		const next = prev.then(() => fn())
		const settled = next.catch(() => {})
		queues.set(key, settled)
		settled.then(() => {
			if (queues.get(key) === settled) queues.delete(key)
		})
		return next
	}
}
