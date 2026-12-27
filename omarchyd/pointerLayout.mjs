const DRM_SCRIPT = [
	'echo ---DRM---',
	'for f in /sys/kernel/debug/dri/*/state; do',
	'  [ -r "$f" ] || continue',
	'  echo ---FILE---',
	'  cat "$f"',
	'done',
	'echo ---XRANDR---',
	'auth=$(ps -eo args | sed -n \'s/^\\(Xorg\\|Xwayland\\|.*\\/Xorg\\|.*\\/Xwayland\\) .* -auth \\([^ ]*\\).*/\\2/p\' | head -1)',
	'if [ -n "$auth" ]; then XAUTHORITY="$auth" DISPLAY=:0 xrandr --listmonitors 2>/dev/null || true; fi',
	'echo ---HYPR---',
	'hyprctl monitors -j 2>/dev/null || true',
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
			block = {kind: 'plane', crtc: '', src: null, type: ''}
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
		const type = /^\ttype=(.+)/.exec(line)
		if (type && !block.type) block.type = type[1].trim()
		const src = /^\tsrc-pos=([0-9.]+)x([0-9.]+)\+([0-9.]+)\+([0-9.]+)/.exec(line)
		if (src) block.src = {w: Math.round(Number(src[1])), h: Math.round(Number(src[2])), x: Math.round(Number(src[3])), y: Math.round(Number(src[4]))}
	}
	const byName = new Map()
	for (const connector of connectors) {
		if (!connector.crtc || connector.crtc === '(null)') continue
		const matches = planes.filter((p) => p.crtc === connector.crtc && p.src && p.src.w > 0 && p.src.h > 0)
		const plane = matches.find((p) => /^primary$/i.test(p.type)) ?? matches.find((p) => !p.type) ?? matches[0]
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
		const hit = /^\s*(\d+):\s+\+?\*?(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)/.exec(line)
		if (!hit) continue
		const named = /Virtual-(\d+)/.exec(hit[2])
		const index = named ? Number(named[1]) : Number(hit[1]) + 1
		if (rows.some((row) => row.index === index)) continue
		rows.push({index, w: Number(hit[3]), h: Number(hit[4]), x: Number(hit[5]), y: Number(hit[6])})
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

export function parseHyprPointerSpans(text) {
	const raw = String(text ?? '')
	const mark = raw.lastIndexOf('---HYPR---')
	if (mark < 0) return []
	let rows
	try {
		rows = JSON.parse(raw.slice(mark + '---HYPR---'.length).trim() || '[]')
	} catch {
		return []
	}
	if (!Array.isArray(rows)) return []
	return rows
		.filter((row) => row && row.disabled !== true && Number(row.width) > 0 && Number(row.height) > 0)
		.map((row) => ({name: String(row.name ?? ''), x: Math.round(Number(row.x) || 0), y: Math.round(Number(row.y) || 0), w: Math.round(Number(row.width)), h: Math.round(Number(row.height))}))
		.sort((a, b) => connectorOrder(a.name) - connectorOrder(b.name) || a.name.localeCompare(b.name))
		.map(({x, y, w, h}) => ({x, y, w, h}))
}

export function pointerSpans(text) {
	const drm = parseDrmPointerSpans(text)
	if (placed(drm)) return drm
	const xrandr = parseXrandrPointerSpans(text)
	if (placed(xrandr)) return xrandr
	const hypr = parseHyprPointerSpans(text)
	if (placed(hypr)) return hypr
	if (coincident(drm) && coincident(xrandr) && sameSpans(drm, xrandr)) return xrandr
	if (coincident(hypr) && ((coincident(drm) && sameSpans(hypr, drm)) || (coincident(xrandr) && sameSpans(hypr, xrandr)))) return hypr
	return []
}
