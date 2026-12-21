import {keepBothParts} from './files.mjs'

const FALLBACK = 'machine'
const PREFIX = 'From '

export function sanitizeMachineName(name) {
	let text = String(name ?? '')
		.replace(/\0/g, '')
		.replace(/[/\\]/g, '_')
		.replace(/^\.+/, '')
		.trim()
	if (!text || text === '.' || text === '..') text = FALLBACK
	const max = 255 - Buffer.byteLength(PREFIX)
	while (Buffer.byteLength(text) > max) text = text.slice(0, -1)
	text = text.replace(/^\.+/, '').trim()
	if (!text || text === '.' || text === '..') return FALLBACK
	return text
}

export function fromMachineFolder(name) {
	return `/Home/Downloads/${PREFIX}${sanitizeMachineName(name)}`
}

export function nextCopyName(name, taken, directory = false) {
	const used = taken instanceof Set ? taken : new Set(taken ?? [])
	const candidate = (n) => {
		if (n < 1) return name
		const {stem, ext} = keepBothParts(name, directory)
		return `${stem} (copy ${n})${ext}`
	}
	for (let n = 0; ; n++) {
		const next = candidate(n)
		if (!used.has(next)) return next
	}
}
