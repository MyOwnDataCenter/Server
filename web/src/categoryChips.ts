export function chipScrollEnds(scrollLeft: number, scrollWidth: number, clientWidth: number) {
	const max = Math.max(0, scrollWidth - clientWidth)
	return {
		back: scrollLeft > 1,
		more: max > 1 && scrollLeft < max - 1,
	}
}

export function chipEdgeFade(clientWidth: number, chips: {left: number; right: number}[]) {
	const slack = 1
	return {
		fadeStart: chips.some((c) => c.left < -slack && c.right > slack),
		fadeEnd: chips.some((c) => c.left < clientWidth - slack && c.right > clientWidth + slack),
	}
}

export function chipScrollTarget(scrollLeft: number, scrollWidth: number, clientWidth: number, direction: -1 | 1) {
	const max = Math.max(0, scrollWidth - clientWidth)
	const step = Math.max(80, clientWidth - 36)
	return Math.min(max, Math.max(0, scrollLeft + direction * step))
}
