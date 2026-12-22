export function isClamped(el: {scrollHeight: number; clientHeight: number}): boolean {
	return el.scrollHeight > el.clientHeight + 1
}
