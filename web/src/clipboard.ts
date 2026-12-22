export async function copyText(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text)
			return true
		}
	} catch {
	}
	return copyBySelecting(text)
}

export function copyBySelecting(text: string): boolean {
	const host = (document.activeElement?.closest('[role="dialog"]') as HTMLElement | null) ?? document.body
	const ta = document.createElement('textarea')
	ta.value = text
	ta.setAttribute('readonly', '')
	ta.setAttribute('aria-hidden', 'true')
	Object.assign(ta.style, {position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none'})
	const before = document.activeElement as HTMLElement | null
	host.appendChild(ta)
	try {
		ta.focus({preventScroll: true})
		ta.select()
		ta.setSelectionRange(0, text.length)
		return document.execCommand('copy')
	} catch {
		return false
	} finally {
		ta.remove()
		before?.focus?.({preventScroll: true})
	}
}
