export function linkProxy(req, res, up) {
	const stop = () => up.destroyed || up.destroy()
	res.on('close', () => {
		if (!res.writableFinished) stop()
	})
	req.on('aborted', stop)
	up.on('response', (ur) => {
		const broken = () => res.destroyed || res.destroy()
		ur.on('error', broken)
		ur.on('aborted', broken)
		ur.on('close', () => {
			if (!ur.complete) broken()
		})
	})
	up.on('error', () => {
		if (res.headersSent && !res.writableFinished) res.destroy()
	})
}
