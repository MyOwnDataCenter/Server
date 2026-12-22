
const OPEN = 1

export const VIEWER_HIGH_WATER = 2 * 1024 * 1024
export const VIEWER_LOW_WATER = 512 * 1024
export const VIEWER_STALL_MS = 30_000

export function viewerBackpressure(dest, source, onStall, {high = VIEWER_HIGH_WATER, low = VIEWER_LOW_WATER, stallMs = VIEWER_STALL_MS, every = 50, now = Date.now} = {}) {
	let timer = null
	let since = 0
	let lastBuffered = 0
	const stop = () => {
		if (timer) clearInterval(timer)
		timer = null
	}
	const check = () => {
		if (timer || dest.bufferedAmount <= high) return
		try {
			source.pause()
		} catch {
			return
		}
		since = now()
		lastBuffered = dest.bufferedAmount
		timer = setInterval(() => {
			if (dest.readyState !== OPEN) return stop()
			const buffered = dest.bufferedAmount
			if (buffered <= low) {
				stop()
				try {
					source.resume()
				} catch {
				}
				return
			}
			if (buffered < lastBuffered) {
				lastBuffered = buffered
				since = now()
				return
			}
			if (now() - since > stallMs) {
				stop()
				onStall()
			}
		}, every)
		timer.unref?.()
	}
	return {check, stop, get paused() {
		return timer !== null
	}}
}
