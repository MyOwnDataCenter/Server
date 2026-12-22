
export function startGate() {
	let opened = false
	let release
	let fail
	const ready = new Promise((resolve, reject) => {
		release = (value) => {
			if (opened) return
			opened = true
			resolve(value)
		}
		fail = (error) => {
			if (opened) return
			opened = true
			reject(error)
		}
	})
	ready.catch(() => {})
	return {ready, release, fail}
}

export function handOff(ctx, task, ready) {
	if (!ctx?.req) return task
	task.catch((error) => {
		console.error('[omarchyd] guest move', error instanceof Error ? error.message : error)
	})
	return ready
}
