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

// Each fixture copies the markup the app renders today, so a style change that breaks a real screen
// breaks this test too.
const css = pathToFileURL(new URL('../web/src/styles.css', import.meta.url).pathname).href
const FIXTURES = `
<label class="mx-field" id="hwf"><span id="hwcap">Sockets</span><span class="field" id="hwwrap"><select id="hw"><option>1</option></select></span></label>
<div class="glass group"><div class="row static bk-pick" id="bkrow"><label id="bklabel"><span>Day</span><select class="field" id="bk"><option>Sunday</option></select></label><label><span>Time</span><select class="field"><option>2:00 AM</option></select></label></div></div>
<div class="glass group"><div class="row static bk-pick" style="padding:4px 0 12px"><label id="packlabel"><span>Encrypted pack size</span><select class="field" id="pack"><option>64 MiB (recommended for 30 TB)</option></select></label></div></div>
<div class="field"><label for="kb">Layout</label><select id="kb"><option>US</option></select></div>
<select class="field" id="bare"><option>Host</option></select>
<div class="glass group"><div class="row static" id="rowbox" style="min-height:56px"><span class="row-ico"></span><span class="main"><b>Theme</b></span><select class="field" id="row"><option>Tokyo Night</option></select></div></div>
<div class="field"><label for="aw">Where alerts go</label><select class="field" id="aw"><option>This server</option></select></div>
<div style="width:341px"><div class="glass group"><div class="row static" id="phonerow" style="justify-content:space-between;gap:12px"><span class="main" id="phonemain"><b style="font-weight:550">Use an exit node</b><span>Send this server’s outbound traffic through a peer</span></span><select class="field" id="phonesel"><option>office-desktop-workstation.tail1234.ts.net</option></select></div></div></div>
<div class="omb"><div class="omb-head"><b>Omarchy backgrounds</b><select class="field" id="omb"><option>Catppuccin Latte</option></select></div></div>
<div class="glass group netadd-fields" id="netgroup" style="padding:12px 14px;display:grid;gap:12px"><label class="field" id="cap"><span id="capspan">Password</span><span style="display:flex;gap:8px"><input class="mono" id="netpw" type="password" value="abcdefgh" style="flex:1"><button class="btn small">New</button></span><small class="muted">At least 8 characters.</small></label><label class="field" id="net2"><span>Open for</span><select><option>15 minutes</option></select></label></div>
<select class="hypr-select" id="hypr"><option>Balanced</option></select>
<form class="store-add"><div class="store-add-row"><div class="field"><input id="store" value="https://example.test"></div><button class="btn primary">Add</button></div></form>
<form class="glass card compose-import"><div class="field"><input placeholder="App name"></div><div class="field"><textarea class="mono" id="compose">services:</textarea></div></form>
<label class="mx-field"><span>SSH public keys</span><span class="field"><textarea class="mono" id="keys">ssh-ed25519 AAAA</textarea></span></label>
<div class="mx-panel"><form class="mx-inline" id="monform"><div class="field" id="monwrap"><input class="mono" id="mon"></div><button class="btn small primary">Send</button></form></div>
<div><div class="field" id="imp"><label>Disk image</label><select id="impsel"><option>Choose an uploaded image</option></select></div></div>
`
let measured
function measureFields(href = css) {
	if (href === css && measured) return measured
	const m = measure(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="${href}">
<style>body { margin: 0; font-size: 15px; background: #111; color: #fff; }</style>
</head>
<body>${FIXTURES}
<pre id="metrics"></pre>
<script>
const el = (id) => document.getElementById(id)
const box = (id) => {
	const s = getComputedStyle(el(id))
	const r = el(id).getBoundingClientRect()
	return {h: Math.round(r.height), w: Math.round(r.width), fs: s.fontSize, fw: s.fontWeight, ff: s.fontFamily, mb: s.marginBottom, dir: s.flexDirection}
}
const mid = (id, outer) => {
	const r = el(id).getBoundingClientRect()
	const o = el(outer).getBoundingClientRect()
	return Math.round(r.top + r.height / 2 - (o.top + o.height / 2))
}
const ids = ['hw', 'hwcap', 'hwwrap', 'bk', 'bklabel', 'bkrow', 'pack', 'packlabel', 'kb', 'bare', 'row', 'rowbox', 'omb', 'cap', 'capspan', 'netpw', 'net2', 'hypr', 'store', 'compose', 'keys', 'mon', 'monwrap', 'monform', 'imp', 'impsel', 'phonerow', 'phonemain', 'phonesel', 'aw']
const out = {rowOff: mid('row', 'rowbox'), second: getComputedStyle(document.querySelector('#cap > span + span')).fontWeight}
for (const id of ids) out[id] = box(id)
el('metrics').textContent = JSON.stringify(out)
</script>
</body>
</html>`)
	if (href === css) measured = m
	return m
}
const MONO = /^"?JetBrains Mono/

test('form dropdowns keep 17px type in a 54px field, and fill their column in a backup picker', () => {
	const m = measureFields()
	for (const key of ['hw', 'bk', 'pack', 'kb', 'bare', 'impsel']) {
		assert.equal(m[key].fs, '17px', `${key} font-size`)
		assert.equal(m[key].h, 54, `${key} height`)
	}
	// A select that carries the field class must not take the wrapper's column layout: Chrome lays a
	// select out as a flexbox, and a column pushes its text to the top of the box.
	assert.equal(m.bk.dir, 'row', 'select.field flex-direction')
	// Backups and Unraid pickers sit in a .row, but they are form fields, not a row's trailing dropdown.
	assert.ok(Math.abs(m.bk.w - m.bklabel.w) <= 1, `backup picker fills its column (${m.bk.w} of ${m.bklabel.w})`)
	assert.ok(Math.abs(m.pack.w - m.packlabel.w) <= 1, `pack size picker fills its column (${m.pack.w} of ${m.packlabel.w})`)
	// A select inside a field wrapper takes no wrapper margin of its own.
	assert.equal(m.impsel.mb, '0px', 'import disk image select margin')
	// Alerts, NetBoot and backup settings put a select.field inside a field wrapper: no second margin.
	assert.equal(m.aw.mb, '0px', 'select.field inside a field wrapper')
	assert.equal(m.aw.h, 54, 'select.field inside a field wrapper height')
})

test('a dropdown at the end of a settings row keeps the row its size, in the middle', () => {
	const m = measureFields()
	assert.equal(m.row.h, 36, 'row dropdown height')
	assert.equal(m.row.fs, '15px', 'row dropdown font-size')
	assert.ok(m.rowbox.h < 60, `a row with a dropdown stays row-sized (${m.rowbox.h}px)`)
	assert.ok(Math.abs(m.rowOff) <= 1, `row dropdown is centred (${m.rowOff}px off)`)
	assert.equal(m.omb.h, 36, 'backgrounds dropdown height')
	assert.equal(m.hypr.h, 44, 'desktop picture dropdown height')
})

test('on a phone a row dropdown leaves its label room to read', () => {
	const m = measureFields()
	// Tailscale's exit node row at phone width. A dropdown is as wide as its longest option; it must not
	// squeeze the label to a word.
	assert.ok(m.phonemain.w >= 120, `label column keeps room (${m.phonemain.w}px)`)
	assert.ok(m.phonesel.w <= m.phonerow.w / 2, `dropdown takes at most half the row (${m.phonesel.w} of ${m.phonerow.w}px)`)
	assert.equal(m.phonesel.h, 36, 'row dropdown height')
})

test('captions keep the label style, and only the caption', () => {
	const m = measureFields()
	assert.deepEqual([m.capspan.fs, m.capspan.fw], ['13px', '600'], 'label.field caption')
	assert.notEqual(m.second, '600', 'the span around the control is not a caption')
	assert.deepEqual([m.hwcap.fs, m.hwcap.fw], ['13px', '600'], 'machine form caption')
	assert.notEqual(m.hwwrap.fw, '600', 'the machine form wrapper is not a caption')
	assert.equal(m.hw.fw, '400', 'the control inside a machine form field')
	// The fields in the add-by-password group are spaced by the group's gap, not by wrapper margins too.
	assert.equal(m.cap.mb, '0px', 'add-by-password field margin')
	assert.equal(m.net2.mb, '0px', 'add-by-password field margin')
})

test('wrapped controls keep their size, and code keeps a monospace face', () => {
	const m = measureFields()
	assert.equal(m.store.fs, '17px', 'store link font-size')
	assert.equal(m.store.h, 54, 'store link height')
	// The QEMU monitor box sits in a row with Send; the wrapper must not collapse the input.
	assert.equal(m.mon.h, 54, 'monitor command height')
	assert.equal(m.monwrap.mb, '0px', 'monitor wrapper margin')
	assert.equal(m.monform.h, 54, 'monitor form height')
	for (const key of ['compose', 'keys', 'mon', 'netpw']) assert.match(m[key].ff, MONO, `${key} font-family`)
	assert.equal(m.compose.fs, '13px', 'compose editor font-size')
	assert.equal(m.keys.fs, '13px', 'SSH keys font-size')
	assert.ok(m.compose.h >= 140, `compose editor height (${m.compose.h}px)`)
})

test('form dropdowns use the shared field class instead of a bare native select', () => {
	const files = [
		'web/src/theme/ThemePicker.tsx',
		'web/src/screens/Tailscale.tsx',
		'web/src/screens/NetBoot.tsx',
		'web/src/OmarchyBackgrounds.tsx',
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
	// A select already inside a field wrapper takes its style from the wrapper.
	const importDisk = read('web/src/ImportDiskImage.tsx')
	assert.equal((importDisk.match(/<div className="field">\s*<label[^>]*>[^<]*<\/label>\s*<select\b/g) ?? []).length, 2)
	assert.doesNotMatch(importDisk, /<select\b[^>]*className="field"/)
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
	assert.doesNotMatch(read('web/src/fleet/looks.tsx'), /your swarm|Local swarm|in your swarm/)
	assert.doesNotMatch(read('web/src/backups.tsx'), /your swarm|Local swarm/)
	assert.match(read('web/src/screens/More.tsx'), /label="Sign out of this device"/)
	assert.doesNotMatch(read('web/src/fleet/Terminals.tsx'), /For-Each/)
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
	// A label may hold only phrasing content, so the wrapper inside a machine form label is a span.
	assert.match(read('web/src/machines/panelKit.tsx'), /<span className="field">\{children\}<\/span>/)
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
