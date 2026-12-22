import {useEffect, useState, type PointerEvent as ReactPointerEvent} from 'react'

import {limitBannerRest, type DesktopLimit} from './consoleHelpers'

function readDismissed(key: string): string {
	try {
		return sessionStorage.getItem(key) || ''
	} catch {
		return ''
	}
}

export function DesktopLimitBanner({machineId, notice, action}: {machineId: string; notice: DesktopLimit | null; action?: {label: string; onClick: () => void} | null}) {
	const storageKey = `omarchy-server:desktop-limit:${machineId}`
	const [dismissed, setDismissed] = useState(() => readDismissed(storageKey))
	useEffect(() => {
		setDismissed(readDismissed(storageKey))
	}, [storageKey])
	const rest = notice ? limitBannerRest(dismissed === notice.id, !!action) : 'none'
	if (!notice || rest === 'none') return null
	const dismiss = () => {
		try {
			sessionStorage.setItem(storageKey, notice.id)
		} catch {
		}
		setDismissed(notice.id)
	}
	const quiet = (e: ReactPointerEvent) => e.preventDefault()
	return (
		<div className="desktop-limit" role="status">
			{rest === 'all' && <p>{notice.text}</p>}
			{action && (
				<button type="button" tabIndex={-1} onPointerDown={quiet} onClick={action.onClick}>
					{action.label}
				</button>
			)}
			{rest === 'all' && (
				<button type="button" tabIndex={-1} onPointerDown={quiet} onClick={dismiss}>
					Dismiss
				</button>
			)}
		</div>
	)
}
