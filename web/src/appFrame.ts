
const APP_FRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen; camera; microphone; display-capture'
const APP_FRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-downloads'

export function appFramePolicy(frameUrl: string, pageUrl: string): {sandbox: string; allow: string} {
	const same = frameSameOrigin(frameUrl, pageUrl)
	return {
		sandbox: same ? APP_FRAME_SANDBOX : `${APP_FRAME_SANDBOX} allow-same-origin`,
		allow: APP_FRAME_ALLOW,
	}
}

function frameSameOrigin(frameUrl: string, pageUrl: string): boolean {
	try {
		const page = new URL(pageUrl)
		return new URL(frameUrl, page).origin === page.origin
	} catch {
		return true
	}
}
