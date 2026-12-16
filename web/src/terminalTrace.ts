// A phone spelling correction is hard to see from the shell alone. This records the keys, the
// bytes that were sent, and the text the shell drew back, so the two can be compared.

export type TerminalTraceNote = {
	kind: 'keydown' | 'keyup' | 'beforeinput' | 'input' | 'composition' | 'sent' | 'echo'
	t?: number
	key?: string
	keyCode?: number
	inputType?: string
	data?: string | null
	value?: string
	start?: number
	end?: number
	range?: string
	walked?: number
	stopped?: boolean
	bytes?: string
	line?: string
	cursor?: number
}

export function showTerminalBytes(data: string): string {
	let out = ''
	for (let i = 0; i < data.length; i++) {
		const c = data[i]
		if (c === '\x1b') {
			const csi = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(data.slice(i))
			if (csi) {
				const cmd = csi[2]
				out += cmd === 'D' ? '<left>' : cmd === 'C' ? '<right>' : cmd === 'K' ? '<erase>' : `<csi ${csi[1]}${cmd}>`
				i += csi[0].length - 1
				continue
			}
			if (data[i + 1] === 'O' && 'ABCD'.includes(data[i + 2] ?? '')) {
				out += data[i + 2] === 'D' ? '<left>' : '<ss3>'
				i += 2
				continue
			}
			out += '<esc>'
			continue
		}
		if (c === '\x7f') {
			out += '<del>'
			continue
		}
		if (c === '\b') {
			out += '<bs>'
			continue
		}
		if (c === '\r') {
			out += '<cr>'
			continue
		}
		if (c === '\n') {
			out += '<lf>'
			continue
		}
		const code = c.charCodeAt(0)
		if (code < 32) {
			out += `<${code.toString(16)}>`
			continue
		}
		out += c
	}
	return out
}

// What a terminal shows for bytes the shell sent back. Backspace (`\b`) only moves the cursor.
// A left arrow does the same. A character replaces the cell under the cursor.
export function readTerminalEcho(state: {line: string; cursor: number}, data: string): {line: string; cursor: number} {
	let line = state.line
	let cursor = state.cursor
	for (let i = 0; i < data.length; i++) {
		const c = data[i]
		if (c === '\x1b') {
			const csi = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(data.slice(i))
			if (csi) {
				const n = Math.max(1, Number(csi[1].split(';')[0]) || 1)
				const cmd = csi[2]
				if (cmd === 'D') cursor = Math.max(0, cursor - n)
				else if (cmd === 'C') cursor = Math.min(line.length, cursor + n)
				else if (cmd === 'K') line = line.slice(0, cursor)
				else if (cmd === 'G') cursor = Math.max(0, Math.min(line.length, n - 1))
				i += csi[0].length - 1
				continue
			}
			if (data[i + 1] === 'O' && 'ABCD'.includes(data[i + 2] ?? '')) {
				if (data[i + 2] === 'D') cursor = Math.max(0, cursor - 1)
				else if (data[i + 2] === 'C') cursor = Math.min(line.length, cursor + 1)
				i += 2
			}
			continue
		}
		if (c === '\b') {
			cursor = Math.max(0, cursor - 1)
			continue
		}
		if (c === '\r') {
			cursor = 0
			continue
		}
		if (c === '\n' || c === '\x7f' || c.charCodeAt(0) < 32) continue
		line = line.slice(0, cursor) + c + line.slice(cursor + 1)
		cursor += 1
	}
	return {line, cursor}
}

function postTerminalTrace(events: TerminalTraceNote[]) {
	if (typeof fetch !== 'function') return
	fetch('/api/terminal/trace', {
		method: 'POST',
		credentials: 'same-origin',
		headers: {'content-type': 'application/json', 'x-omarchy-server': '1'},
		body: JSON.stringify({events}),
		keepalive: true,
	}).catch(() => {})
}

// Groups a short stretch of phone typing and posts it. Echo is kept only just after a key,
// so a quiet shell does not fill the log.
export function createTerminalTracer(post: (events: TerminalTraceNote[]) => void = postTerminalTrace) {
	const notes: TerminalTraceNote[] = []
	let timer: ReturnType<typeof setTimeout> | null = null
	let echo = {line: '', cursor: 0}
	let armedUntil = 0
	const arm = () => {
		armedUntil = Date.now() + 1500
	}
	const flush = () => {
		if (timer != null) clearTimeout(timer)
		timer = null
		if (!notes.length) return
		const events = notes.splice(0, notes.length)
		try {
			post(events)
		} catch {
			/* a failed log must not stop typing */
		}
	}
	const push = (note: TerminalTraceNote) => {
		notes.push({t: Date.now(), ...note})
		if (notes.length >= 30) flush()
		else if (timer == null) timer = setTimeout(flush, 250)
	}
	return {
		note(note: TerminalTraceNote) {
			arm()
			push(note)
		},
		hot() {
			return Date.now() <= armedUntil
		},
		sent(data: string) {
			arm()
			push({kind: 'sent', bytes: showTerminalBytes(data)})
		},
		echo(data: string) {
			if (Date.now() > armedUntil || !data) return
			const chunk = data.length > 4000 ? data.slice(0, 4000) : data
			echo = readTerminalEcho(echo, chunk)
			push({kind: 'echo', bytes: showTerminalBytes(chunk.slice(0, 500)), line: echo.line.slice(-180), cursor: echo.cursor})
		},
		flush,
		stop() {
			flush()
		},
	}
}
