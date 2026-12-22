export function consoleShouldTakeFocus(opts: {
	firstConnect: boolean
	activeElement: Node | null
	windowEl: {contains: (node: Node) => boolean} | null
}): boolean {
	if (opts.firstConnect) return true
	if (!opts.windowEl || !opts.activeElement) return false
	return opts.windowEl.contains(opts.activeElement)
}

export function consoleFocusesHardwareKeyboard(opts: {
	embedded: boolean
	pointerType: string
	hardwarePointer: boolean
	keyboardOpen: boolean
}): boolean {
	if (opts.keyboardOpen && opts.pointerType !== 'mouse') return false
	if (opts.pointerType === 'mouse' || opts.pointerType === 'pen') return opts.embedded || opts.hardwarePointer
	return opts.hardwarePointer
}
