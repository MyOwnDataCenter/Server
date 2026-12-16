// Settings has the person, the product and this server's settings. System shows how this server is doing,
// what to open, and power. Every control that moved still has one home.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const settings = read('../web/src/screens/Settings.tsx')
const more = read('../web/src/screens/More.tsx')
const serverSettings = read('../web/src/screens/ServerSettings.tsx')
const connect = read('../web/src/screens/Connect.tsx')
const server = read('../web/src/fleet/ServerSheet.tsx')

function order(src, labels) {
	let at = 0
	for (const label of labels) {
		const next = src.indexOf(label, at)
		assert.ok(next > at, `${label} follows the previous section`)
		at = next
	}
}

test('Settings groups run You, Appearance, Assistant, Software update, Sign-in, Connection, this server', () => {
	const main = settings.slice(settings.indexOf('<h1 className="title"'), settings.indexOf('NameSheet'))
	order(main, ['title="You"', 'title="Appearance"', 'title="Assistant"', 'title="Software update"', 'title="Sign-in"', 'title="Connection"', '<ServerSettings onSignedOut={onSignedOut} openPage={openPage} />'])
	// Signed-in devices are closed until opened; Sign-in for apps stays in view.
	const signIn = main.slice(main.indexOf('title="Sign-in"'), main.indexOf('title="Connection"'))
	order(signIn, ['label="Sign-in for apps"', '<FoldRow', 'label="Signed-in devices"', '{devicesOpen && (sessions.data ?? []).map', '{devicesOpen && (sessions.data?.length ?? 0) > 1 && <Row icon="signout"'])
	assert.match(settings, /const \[devicesOpen, toggleDevices\] = useFold\('settings-devices'\)/)
	assert.doesNotMatch(main, /<MachineTabOrder/)
	assert.match(main, /\{owner && <ServerSettings /)
	assert.match(main, /label="Name"/)
	assert.match(main, /label="Password"/)
	assert.match(main, /label="Two-factor authentication"/)
	assert.match(main, /label="Restore tutorials"/)
	assert.match(main, /label="Assistant"/)
	assert.match(main, /label="Sign-in for apps"/)
	assert.match(main, /label="Sign out all other devices"/)
	assert.match(main, /label="What’s new"/)
	assert.match(main, /<ReinstallRow/)
	assert.match(main, /label="This connection"/)
	assert.match(main, /label="Trust this server on this device"/)
	assert.match(main, /<SecurityRows \/>/)
	assert.match(settings, /label="Certificate"/)
	assert.match(settings, /label="Always use the secure address"/)
	assert.match(settings, /label="Lock after viewing remotely"/)
	assert.equal(main.includes('label="Storage"'), false)
	assert.equal(main.includes('Pre-release Cloud Connect'), false)
})

test('Settings has this server’s settings; System keeps status, opening things and power', () => {
	const screen = more.slice(more.indexOf('export function More'))
	order(screen, ['<h2>This server</h2>', '<h2>How it’s doing</h2>', 'title="Open"', 'title="This device"', 'title="Power"'])
	for (const moved of ['Place and link', 'PollPaceControl', 'This server’s work', 'MODC Cloud Connect', 'Move from Unraid', 'AlertsOut', 'Factory reset', 'FactoryReset', 'system.enableBootStart']) {
		assert.equal(screen.includes(moved), false, `${moved} moved to Settings`)
	}
	// Set once and rarely changed: More settings, each closed until opened, after this server's work and before factory reset.
	order(serverSettings, ['title="This server’s work"', '<h2>More settings</h2>', 'label="Place and link speed"', '<OptionsSection place={admin.place} linkSpeed={admin.linkSpeed} />', 'label="Checking the computers"', '<PollPaceControl kind="system" />', 'label="Machine tab order"', '<MachineTabOrder />', 'title="Factory reset"'])
	assert.match(serverSettings, /if \(!owner\) return null/)
	assert.match(serverSettings, /label="MODC Cloud Connect"/)
	assert.match(serverSettings, /openPage\('connect'\)/)
	assert.match(serverSettings, /label="Move from Unraid"/)
	assert.match(serverSettings, /openPage\('unraid'\)/)
	// Network boot is in System → Open (owner), and opens its page in Settings.
	assert.doesNotMatch(serverSettings, /netboot|Network boot/)
	const open = screen.slice(screen.indexOf('title="Open"'), screen.indexOf('title="This device"'))
	order(open, ['label="Clip book"', 'label="Orchestrator"', 'label="Network boot"', 'label="Settings"'])
	assert.match(open, /\{owner && <Row icon="network" color="var\(--teal\)" label="Network boot" value=\{netbootSummary\(netboot\.data\)\} onClick=\{\(\) => openSettingsPage\('netboot'\)\} \/>\}/)
	assert.match(screen, /const netboot = useNetboot\(owner\)/)
	assert.doesNotMatch(serverSettings, /openSettingsPage/, 'inside Settings, pages open with Back')
	const work = serverSettings.slice(serverSettings.indexOf('title="This server’s work"'), serverSettings.indexOf('title="Factory reset"'))
	order(work, ['label="Move from Unraid"', '<AlertsOut />', 'Waits for the disk password'])
	assert.match(serverSettings, /function AlertsOut\(\)[\s\S]*if \(!isOwner\(user\.data\)\) return null[\s\S]*icon="bell"[\s\S]*label="Alerts"/)
	assert.match(serverSettings, /Send a warning to ntfy, a webhook, or a plugin/)
	assert.match(serverSettings, /Sending to \{savedHost\}/)
	assert.match(serverSettings, /settings\.data\?\.host/)
	assert.match(serverSettings, /setUrl\(''\)/)
	assert.match(serverSettings, /value=\{url\}/)
	assert.doesNotMatch(serverSettings, /setUrl\([^)]*host/)
	assert.doesNotMatch(serverSettings, /value=\{[^}]*[Hh]ost/)
	assert.doesNotMatch(serverSettings, /placeholder=\{[^}]*[Hh]ost/)
	assert.match(serverSettings, /label="Starts after a restart"/)
	assert.match(serverSettings, /Waits for the disk password after a restart/)
	assert.match(serverSettings, /system\.enableBootStart/)
	assert.match(serverSettings, /<FactoryReset/)
	assert.match(screen, /label="Clip book"/)
	assert.match(screen, /label="Orchestrator"/)
	assert.match(screen, /label="Settings"/)
	assert.match(screen, /label="Open this server"/)
	assert.match(screen, /label="Sign out of this device"/)
	assert.match(screen, /label="Restart server"/)
	assert.match(screen, /label="Shut down server"/)
	assert.match(connect, /label="Pre-release Cloud Connect"/)
	assert.match(connect, /connect\.setPrealpha/)
	assert.match(settings, /page === 'connect'/)
	assert.match(settings, /page === 'unraid'/)
	assert.match(settings, /page === 'storage'/)
	assert.match(server, /<StoragePage target="host" \/>/)
})

test('a fold starts closed and remembers being opened for this tab', () => {
	const fold = read('../web/src/fold.tsx')
	assert.match(fold, /useState\(\(\) => safeSession\.get\(KEY \+ id\) === '1'\)/)
	assert.match(fold, /aria-expanded=\{open\}/)
	assert.match(fold, /\{open && \(\n\t+<div className="fold-body"/)
})
