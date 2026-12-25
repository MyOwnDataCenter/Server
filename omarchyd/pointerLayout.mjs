const DRM_SCRIPT = [
	'echo ---DRM---',
	'for f in /sys/kernel/debug/dri/*/state; do',
	'  [ -r "$f" ] || continue',
	'  echo ---FILE---',
	'  cat "$f"',
	'done',
	'echo ---XRANDR---',
	'auth=$(ps -eo args | sed -n \'s/.*-auth \\([^ ]*\\).*/\\1/p\' | head -1)',
	'if [ -n "$auth" ]; then XAUTHORITY="$auth" DISPLAY=:0 xrandr --listmonitors 2>/dev/null || true; fi',
].join('\n')

export function pointerLayoutCommand() {
	return {path: '/bin/sh', args: ['-c', DRM_SCRIPT]}
}

function connectorOrder(name) {
	const n = /Virtual-(\d+)/.exec(name)
	return n ? Number(n[1]) : 1000
}

export function parseDrmPointerSpans(text) {
	const planes = []
	const connectors = []
	let block = null
	for (const line of String(text ?? '').split('\n')) {
		if (/^plane\[\d+\]:/.test(line)) {
			block = {kind: 'plane', crtc: '', src: null}
			planes.push(block)
			continue
		}
		const conn = /^connector\[\d+\]:\s*(\S+)/.exec(line)
		if (conn) {
			block = {kind: 'connector', name: conn[1], crtc: ''}
			connectors.push(block)
			continue
		}
		if (!block) continue
		const crtc = /^\tcrtc=(.+)/.exec(line)
		if (crtc && !block.crtc) block.crtc = crtc[1].trim()
		if (block.kind !== 'plane') continue
		const src = /^\tsrc-pos=([0-9.]+)x([0-9.]+)\+([0-9.]+)\+([0-9.]+)/.exec(line)
		if (src) block.src = {w: Math.round(Number(src[1])), h: Math.round(Number(src[2])), x: Math.round(Number(src[3])), y: Math.round(Number(src[4]))}
	}
	const byName = new Map()
	for (const connector of connectors) {
		if (!connector.crtc || connector.crtc === '(null)') continue
		const plane = planes.find((p) => p.crtc === connector.crtc && p.src && p.src.w > 0 && p.src.h > 0)
		if (!plane) continue
		byName.set(connector.name, {name: connector.name, x: plane.src.x, y: plane.src.y, w: plane.src.w, h: plane.src.h})
	}
	return [...byName.values()]
		.sort((a, b) => connectorOrder(a.name) - connectorOrder(b.name) || a.name.localeCompare(b.name))
		.map(({x, y, w, h}) => ({x, y, w, h}))
}

export function parseXrandrPointerSpans(text) {
	const rows = []
	for (const line of String(text ?? '').split('\n')) {
		const hit = /Virtual-(\d+)\s+(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)/.exec(line)
		if (!hit) continue
		const index = Number(hit[1])
		if (rows.some((row) => row.index === index)) continue
		rows.push({index, w: Number(hit[2]), h: Number(hit[3]), x: Number(hit[4]), y: Number(hit[5])})
	}
	rows.sort((a, b) => a.index - b.index)
	return rows.map(({x, y, w, h}) => ({x, y, w, h}))
}

function placed(spans) {
	if (!Array.isArray(spans) || spans.length < 2) return false
	const first = spans[0]
	return spans.some((span) => span.x !== first.x || span.y !== first.y)
}

function coincident(spans) {
	if (!Array.isArray(spans) || spans.length < 2) return false
	const first = spans[0]
	if (!first || first.w < 1 || first.h < 1) return false
	return spans.every((span) => span && span.x === first.x && span.y === first.y && span.w === first.w && span.h === first.h)
}

function sameSpans(left, right) {
	if (left.length !== right.length) return false
	return left.every((span, index) => {
		const other = right[index]
		return other && span.x === other.x && span.y === other.y && span.w === other.w && span.h === other.h
	})
}

export function pointerSpans(text) {
	const drm = parseDrmPointerSpans(text)
	if (placed(drm)) return drm
	const xrandr = parseXrandrPointerSpans(text)
	if (placed(xrandr)) return xrandr
	if (coincident(drm) && coincident(xrandr) && sameSpans(drm, xrandr)) return xrandr
	return []
}
