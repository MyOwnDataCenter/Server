export function pasteInto(value: string, start: number, end: number, text: string): string {
	const len = value.length
	const bound = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(len, n)) : len)
	const from = Math.min(bound(start), bound(end))
	const to = Math.max(bound(start), bound(end))
	return value.slice(0, from) + text + value.slice(to)
}

export function terminalPasteDecision(clipboardText: string | null): {prevent: boolean; text: string} {
	if (clipboardText == null || clipboardText === '') return {prevent: true, text: ''}
	return {prevent: true, text: clipboardText}
}

export type SessionClip = {text: string} | null

export type ClipTarget = 'local' | 'modc'

export function terminalClipTarget(e: {key: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean}): ClipTarget | null {
	if (e.altKey) return null
	const k = e.key.toLowerCase()
	if (k !== 'c' && k !== 'v') return null
	if (e.metaKey && e.shiftKey) return null
	if (e.ctrlKey && e.shiftKey) return 'modc'
	if (!e.ctrlKey && !e.metaKey) return null
	return 'local'
}

export function terminalLocalCopyUsesBrowser(e: {metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean}): boolean {
	return !!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
}

export function terminalPasteText(browserText: string | null, session: SessionClip, source: ClipTarget = 'local'): string {
	if (source === 'modc') return session?.text ?? ''
	return browserText ?? ''
}

function bytesToBase64(bytes: Uint8Array): string {
	let bin = ''
	for (const b of bytes) bin += String.fromCharCode(b)
	return btoa(bin)
}

function base64ToText(payload: string): string {
	const clean = payload.replace(/\s/g, '')
	if (clean === '') return ''
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new Error('bad base64')
	const bin = atob(clean)
	const bytes = new Uint8Array(bin.length)
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
	return new TextDecoder().decode(bytes)
}

export function osc52Action(data: string): {type: 'set'; text: string} | {type: 'query'} | null {
	const semi = data.indexOf(';')
	if (semi <= 0) return null
	const targets = data.slice(0, semi)
	if (!/^[cps01234567]+$/.test(targets)) return null
	const payload = data.slice(semi + 1)
	if (payload === '?') return {type: 'query'}
	try {
		return {type: 'set', text: base64ToText(payload)}
	} catch {
		return null
	}
}

export function osc52Reply(text: string): string {
	return `\x1b]52;c;${bytesToBase64(new TextEncoder().encode(text))}\x07`
}

const REPLY = [
	/^\x1b\[\??[\d;]*c$/,
	/^\x1b\[>[\d;]*c$/,
	/^\x1b\[\d+;\d+R$/,
	/^\x1b\[\d*n$/,
	/^\x1b\[\?[\d;]*\$y$/,
	/^\x1bP[!>]\|[^\x1b]*\x1b\\$/,
	/^\x1b\](?:4;\d+|1[0-2]);rgb:[0-9a-fA-F/]+(?:\x07|\x1b\\)$/,
]
const ANY_REPLY = new RegExp(`(?:${REPLY.map((r) => r.source.replace(/^\^|\$$/g, '')).join('|')})`, 'g')
export function isTerminalReply(data: string): boolean {
	if (!data || data[0] !== '\x1b') return false
	if (REPLY.some((r) => r.test(data))) return true
	return data.replace(ANY_REPLY, '') === ''
}

export type BufferRow = {text: string; wrapped: boolean}
export function selectableLines(rows: BufferRow[], row = rows.length - 1): {lines: string[]; at: number} {
	const lines: string[] = []
	let at = 0
	rows.forEach((r, i) => {
		if (r.wrapped && lines.length) lines[lines.length - 1] += r.text
		else lines.push(r.text)
		if (i === row) at = lines.length - 1
	})
	while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop()
	return {lines: lines.map((l) => l.replace(/\s+$/, '')), at: Math.min(at, Math.max(0, lines.length - 1))}
}
