const used: object[] = []

export function markClipTarget(me: object): void {
	const at = used.indexOf(me)
	if (at >= 0) used.splice(at, 1)
	used.push(me)
}

export function unmarkClipTarget(me: object): void {
	const at = used.indexOf(me)
	if (at >= 0) used.splice(at, 1)
}

export function isClipTarget(me: object): boolean {
	return used.at(-1) === me
}
