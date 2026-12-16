// Phone terminal corrections, one JSON line each, so the keys and the shell's reply can be read
// after the fact. The file stays on this server.
import {appendFile, mkdir, stat, truncate} from 'node:fs/promises'
import {dirname} from 'node:path'

const KINDS = new Set(['keydown', 'keyup', 'beforeinput', 'input', 'composition', 'sent', 'echo'])

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)

export function terminalTraceLines(events) {
	if (!Array.isArray(events)) return []
	const lines = []
	for (const event of events.slice(0, 80)) {
		if (!event || typeof event !== 'object') continue
		lines.push(
			JSON.stringify({
				at: new Date().toISOString(),
				t: num(event.t),
				kind: KINDS.has(event.kind) ? event.kind : 'note',
				key: clip(event.key, 40),
				keyCode: num(event.keyCode),
				inputType: clip(event.inputType, 40),
				data: clip(event.data, 200),
				value: clip(event.value, 200),
				start: num(event.start),
				end: num(event.end),
				range: clip(event.range, 40),
				walked: num(event.walked),
				stopped: event.stopped === true,
				bytes: clip(event.bytes, 400),
				line: clip(event.line, 200),
				cursor: num(event.cursor),
			}),
		)
	}
	return lines
}

export async function appendTerminalTrace(file, events) {
	const lines = terminalTraceLines(events)
	if (!lines.length) return 0
	await mkdir(dirname(file), {recursive: true})
	let size = 0
	try {
		size = (await stat(file)).size
	} catch {
		/* the first note creates the file */
	}
	if (size > 800_000) await truncate(file, 0)
	await appendFile(file, `${lines.join('\n')}\n`, {mode: 0o600})
	return lines.length
}
