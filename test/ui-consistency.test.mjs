import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'

const root = new URL('../', import.meta.url)
const read = (p) => readFileSync(new URL(p, root), 'utf8')

function measure(html) {
	const dir = mkdtempSync(join(tmpdir(), 'ui-consistency-'))
	const page = join(dir, 'page.html')
	writeFileSync(page, html)
	const dumped = spawnSync(
		'chromium',
		['--headless', '--disable-gpu', '--no-sandbox', '--allow-file-access-from-files', '--virtual-time-budget=2000', '--dump-dom', pathToFileURL(page).href],
		{encoding: 'utf8', timeout: 20000},
	)
	assert.equal(dumped.status, 0, dumped.stderr || dumped.stdout)
	const match = dumped.stdout.match(/<pre id="metrics">([^<]*)<\/pre>/)
	assert.ok(match, dumped.stdout.slice(0, 400))
	return JSON.parse(match[1].replace(/&quot;/g, '"'))
}

test('form dropdowns keep 17px type in a 54px field, row dropdowns stay row-sized, and captions keep the label style', () => {
	const css = pathToFileURL(new URL('../web/src/styles.css', import.meta.url).pathname).href
	const metrics = measure(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${css}">
<style>
	:root { --ctrl-content: 54px; --ctrl-section: 44px; --card: #1b1d27; --fg: #fff; --fg-2: #ccc; --muted: #999; --line-2: #444; --r-md: 12px; --accent: #6ea8ff; --accent-text: #9ec1ff; }
	body { margin: 0; font-size: 15px; background: #111; color: #fff; }
</style>
</head>
<body>
<label class="mx-field"><span>Sockets</span><select class="field" id="hw"><option>1</option></select></label>
<div class="bk-pick"><label><span>Time</span><select class="field" id="bk"><option>2:00 AM</option></select></label></div>
<div class="field"><label for="kb">Layout</label><select id="kb"><option>US</option></select></div>
<select class="field" id="bare"><option>Host</option></select>
<div class="group"><div class="row static" id="rowbox" style="min-height:56px"><span class="main"><b>Theme</b></span><select class="field" id="row"><option>Tokyo Night</option></select></div></div>
<label class="field" id="cap"><span id="capspan">Password</span><span><input type="password"></span></label>
<select class="hypr-select" id="hypr"><option>Balanced</option></select>
<form class="store-add"><input class="field" id="store" value="https://example.test"></form>
<form class="compose-import"><textarea class="field mono" id="compose">services:</textarea></form>
<label class="mx-field"><span>Keys</span><textarea class="field mono mx-textarea" id="keys">ssh</textarea></label>
<pre id="metrics"></pre>
<script>
const box = (id) => {
	const el = document.getElementById(id)
	const s = getComputedStyle(el)
	const r = el.getBoundingClientRect()
	return {h: Math.round(r.height), fs: s.fontSize, pad: s.paddingTop}
}
const mid = (id, outer) => {
	const r = document.getElementById(id).getBoundingClientRect()
	const o = document.getElementById(outer).getBoundingClientRect()
	return Math.round(r.top + r.height / 2 - (o.top + o.height / 2))
}
const textTop = (id) => {
	const el = document.getElementById(id)
	const s = getComputedStyle(el)
	return {dir: s.flexDirection, display: s.display}
}
const cap = (id) => {
	const s = getComputedStyle(document.getElementById(id))
	return {fs: s.fontSize, fw: s.fontWeight}
}
const rowBox = document.getElementById('rowbox').getBoundingClientRect()
document.getElementById('metrics').textContent = JSON.stringify({hw: box('hw'), bk: box('bk'), kb: box('kb'), bare: box('bare'), row: box('row'), rowH: Math.round(rowBox.height), rowOff: mid('row', 'rowbox'), hwLayout: textTop('hw'), cap: cap('capspan'), second: getComputedStyle(document.querySelector('#cap > span + span')).fontWeight, hypr: box('hypr'), store: box('store'), compose: box('compose'), keys: box('keys')})
</script>
</body>
</html>`)
	for (const key of ['hw', 'bk', 'kb', 'bare']) {
		assert.equal(metrics[key].fs, '17px', `${key} font-size`)
		assert.equal(metrics[key].h, 54, `${key} height`)
	}
	// A select that carries the field class must not take the wrapper's column layout: Chrome lays a
	// select out as a flexbox, and a column pushes its text to the top of the box.
	assert.equal(metrics.hwLayout.dir, 'row', 'select.field flex-direction')
	// A dropdown at the end of a settings row keeps the row's size and sits in its middle.
	assert.equal(metrics.row.h, 36, 'row dropdown height')
	assert.equal(metrics.row.fs, '15px', 'row dropdown font-size')
	assert.ok(metrics.rowH < 60, `a row with a dropdown stays row-sized (${metrics.rowH}px)`)
	assert.ok(Math.abs(metrics.rowOff) <= 1, `row dropdown is centred (${metrics.rowOff}px off)`)
	// A label.field caption keeps the form-label style; the control's own wrapper span does not.
	assert.deepEqual(metrics.cap, {fs: '13px', fw: '600'}, 'label.field caption')
	assert.notEqual(metrics.second, '600', 'the span around the control is not a caption')
	assert.equal(metrics.hypr.h, 44, 'desktop picture dropdown height')
	assert.equal(metrics.store.fs, '17px', 'store link font-size')
	assert.equal(metrics.store.h, 54, 'store link height')
	assert.equal(metrics.compose.fs, '15px', 'compose textarea font-size')
	assert.equal(metrics.keys.fs, '15px', 'machine textarea font-size')
})

test('form dropdowns use the shared field class instead of a bare native select', () => {
	const files = [
		'web/src/theme/ThemePicker.tsx',
		'web/src/screens/Tailscale.tsx',
		'web/src/screens/NetBoot.tsx',
		'web/src/OmarchyBackgrounds.tsx',
		'web/src/ImportDiskImage.tsx',
	]
	for (const file of ['web/src/theme/ThemePicker.tsx', 'web/src/screens/Tailscale.tsx', 'web/src/screens/NetBoot.tsx']) {
		assert.doesNotMatch(read(file), /style=\{\{maxWidth/)
	}
	for (const file of files) {
		const src = read(file)
		const selects = [...src.matchAll(/<select\b[^>]*>/g)].map((m) => m[0])
		assert.ok(selects.length, file)
		for (const tag of selects) {
			assert.match(tag, /className="[^"]*\bfield\b/, `${file}: ${tag}`)
		}
	}
})

test('Options wraps each control in a field, and the group is Location', () => {
	const options = read('web/src/machines/page/OptionsSection.tsx')
	assert.match(options, /<Group title="Location">/)
	assert.doesNotMatch(options, /<Group title="Place">/)
	assert.doesNotMatch(options, /<(input|textarea) className="field"/)
	assert.match(read('web/src/screens/ServerSettings.tsx'), /label="Location and link speed"/)
})

test('user-facing copy uses Containers, joined computers, Every machine, and title-case ports', () => {
	assert.equal(read('web/src/machines/page/features.ts').includes("label: 'Containers'") || read('web/src/machines/page/features.ts').includes("'Containers'"), true)
	assert.doesNotMatch(read('web/src/machines/page/features.ts'), /LXC containers/)
	assert.doesNotMatch(read('web/src/swarm/Swarm.tsx'), /LXC containers|Remove from swarm|Local swarm|in your local swarm/)
	assert.match(read('web/src/swarm/Swarm.tsx'), /Remove this computer/)
	assert.doesNotMatch(read('web/src/screens/ServerSettings.tsx'), /LXC containers/)
	assert.doesNotMatch(read('web/src/fleet/ServerSheet.tsx'), /LXC containers/)
	assert.doesNotMatch(read('web/src/containers/CreateContainerSheet.tsx'), /LXC container/)
	assert.doesNotMatch(read('web/src/proxmox.tsx'), /LXC containers/)
	assert.doesNotMatch(read('web/src/Welcome.tsx'), /your swarm|Local swarm|in your swarm/)
	assert.match(read('web/src/Welcome.tsx'), /joined computers/)
	assert.match(read('web/src/Welcome.tsx'), /Storage and backups are on each machine/)
	assert.doesNotMatch(read('web/src/fleet/looks.tsx'), /your swarm|Local swarm|in your swarm/)
	assert.match(read('web/src/fleet/looks.tsx'), /Its name here and its icon here/)
	assert.doesNotMatch(read('web/src/backups.tsx'), /your swarm|Local swarm/)
	assert.match(read('web/src/screens/More.tsx'), /label="Sign out of this device"/)
	assert.doesNotMatch(read('web/src/fleet/Terminals.tsx'), /For-Each/)
	assert.match(read('web/src/fleet/Terminals.tsx'), /Every machine/)
	// The GPU fallback names VNC, the way the Desktop is drawn, not the Desktop itself.
	assert.match(read('web/src/HyprlandView.tsx'), /Switch to VNC/)
	assert.match(read('web/src/HyprlandView.tsx'), /Use VNC instead/)
	assert.doesNotMatch(read('web/src/HyprlandView.tsx'), /Switch to Desktop|Use Desktop instead|instead of Desktop/)
	assert.match(read('web/src/machines/page/NetworkSection.tsx'), /Server port/)
	assert.match(read('web/src/machines/page/NetworkSection.tsx'), /Inside port/)
	assert.doesNotMatch(read('web/src/machines/page/NetworkSection.tsx'), />server port</)
	// Apps are not machines: they run or stop.
	assert.match(read('web/src/screens/Apps.tsx'), /label: 'Running'/)
	assert.match(read('web/src/screens/Apps.tsx'), /label: 'Stopped'/)
	assert.doesNotMatch(read('web/src/screens/Apps.tsx'), /label: 'Online'|label: 'Offline'/)
	assert.match(read('web/src/machines/page/machineAdmin.ts'), /toast\('Location saved'\)/)
})

test('remaining form controls sit in the shared field wrapper', () => {
	assert.match(read('web/src/machines/panelKit.tsx'), /<div className="field">\{children\}<\/div>/)
	assert.doesNotMatch(read('web/src/machines/HardwarePanel.tsx'), /<(input|select|textarea) className="field/)
	assert.doesNotMatch(read('web/src/machines/CloudInitPanel.tsx'), /<(input|select|textarea) className="field/)
	assert.match(read('web/src/machines/page/OptionsSection.tsx'), /<textarea id=\{`\$\{uid\}options-notes`\}/)
	assert.doesNotMatch(read('web/src/machines/page/OptionsSection.tsx'), /mx-textarea/)
	assert.match(read('web/src/screens/Store.tsx'), /<div className="field">\s*<input/)
	assert.match(read('web/src/screens/Store.tsx'), /<div className="field">\s*<textarea/)
	assert.doesNotMatch(read('web/src/screens/Store.tsx'), /<(input|textarea) className="field/)
	assert.match(read('web/src/machines/page/SnapshotsSection.tsx'), /<div className="field"/)
	assert.doesNotMatch(read('web/src/machines/page/SnapshotsSection.tsx'), /<input className="field"/)
	assert.match(read('web/src/backups.tsx'), /className="bk-custom-add"[\s\S]*<div className="field">/)
	assert.doesNotMatch(read('web/src/backups.tsx'), /<input\s+className="field"/)
	assert.match(read('web/src/machines/MonitorPanel.tsx'), /<div className="field">/)
	assert.doesNotMatch(read('web/src/machines/MonitorPanel.tsx'), /<input className="field mono"/)
	assert.match(read('web/src/AppSheet.tsx'), /<div className="field"/)
	assert.doesNotMatch(read('web/src/AppSheet.tsx'), /className="field mono"/)
	assert.match(read('web/src/screens/Storage.tsx'), /id=\{`\$\{uid\}format-confirm`\}/)
	assert.doesNotMatch(read('web/src/screens/Storage.tsx'), /<input[^>]*className="field"/)
})

test('a label points at its own field when two machine windows are open', () => {
	// Desktop windows keep more than one machine page mounted, so a fixed id would match the first
	// window's field. Each component builds its ids from useId().
	for (const file of ['web/src/machines/page/OptionsSection.tsx', 'web/src/machines/page/NetworkSection.tsx', 'web/src/machines/page/SnapshotsSection.tsx', 'web/src/screens/Storage.tsx']) {
		const src = read(file)
		assert.match(src, /const uid = useId\(\)/, file)
		assert.doesNotMatch(src, /\b(id|htmlFor)="(options|pf|snapshot|format)-/, file)
		const ids = [...src.matchAll(/\bid=\{`\$\{uid\}([a-z-]+)`\}/g)].map((m) => m[1])
		const fors = [...src.matchAll(/\bhtmlFor=\{`\$\{uid\}([a-z-]+)`\}/g)].map((m) => m[1])
		assert.ok(ids.length, file)
		for (const f of fors) assert.ok(ids.includes(f), `${file}: ${f} has a field`)
	}
})
