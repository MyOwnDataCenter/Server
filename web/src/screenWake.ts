// A sleeping tab that wakes is the signal to reconnect a screen that is down.
export const SCREEN_RETRY_MS = 2000

export function screenShouldRetry({visible, connected, connecting, hold}: {visible: boolean; connected: boolean; connecting: boolean; hold: boolean}): boolean {
	return visible && !connected && !connecting && !hold
}

// Wake reconnects a down screen, and also a screen React still thinks is up after the socket died.
export function screenWakeDue({visible, connected, connecting, hold, socketDown = false}: {visible: boolean; connected: boolean; connecting: boolean; hold: boolean; socketDown?: boolean}): boolean {
	if (!visible || hold || connecting) return false
	if (!connected) return true
	return socketDown
}

// A refused desktop start stays on Try again. An unreachable check keeps trying.
export function screenIntervalRetry({visible, connected, connecting, hold, refused = false}: {visible: boolean; connected: boolean; connecting: boolean; hold: boolean; refused?: boolean}): boolean {
	return screenShouldRetry({visible, connected, connecting, hold}) && !refused
}

export function screenSocketDown(socket?: {readyState?: number} | null): boolean {
	const state = socket?.readyState
	return state !== 0 && state !== 1
}

export function bindScreenWake({onWake, doc = document, win = window}: {onWake: () => void; doc?: Document; win?: Window}): () => void {
	let pending = false
	const fire = () => {
		if (pending) return
		pending = true
		onWake()
		queueMicrotask(() => {
			pending = false
		})
	}
	const onVisible = () => {
		if (doc.visibilityState === 'visible') fire()
	}
	const onShow = (event: PageTransitionEvent) => {
		if (event.persisted) fire()
	}
	doc.addEventListener('visibilitychange', onVisible)
	win.addEventListener('pageshow', onShow)
	return () => {
		doc.removeEventListener('visibilitychange', onVisible)
		win.removeEventListener('pageshow', onShow)
	}
}
