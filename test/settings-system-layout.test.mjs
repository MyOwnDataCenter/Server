// Settings is the person and the product. System is this server. Every control that moved still has one home.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const settings = read('../web/src/screens/Settings.tsx')
const more = read('../web/src/screens/More.tsx')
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

test('Settings groups run You, Appearance, Assistant, Sign-in, Connection, Software update', () => {
	const main = settings.slice(settings.indexOf('<h1 className="title"'), settings.indexOf('NameSheet'))
	order(main, ['title="You"', 'title="Appearance"', 'title="Assistant"', 'title="Sign-in"', 'title="Connection"', '<MachineTabOrder />', 'title="Software update"'])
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
	assert.equal(main.includes('Move from Unraid'), false)
	assert.equal(main.includes('MODC Cloud Connect'), false)
	assert.equal(main.includes('PollPaceControl'), false)
	assert.equal(main.includes('Pre-release Cloud Connect'), false)
	assert.equal(main.includes('Starts after a restart'), false)
	assert.equal(main.includes('Waits for the disk password'), false)
	assert.equal(settings.includes('label="Alerts"'), false)
	assert.equal(settings.includes('AlertsOut'), false)
})

test('System keeps the server controls Settings gave up, and Storage stays on the machine', () => {
	const screen = more.slice(more.indexOf('export function More'))
	order(screen, ['<h2>This server</h2>', '<h2>How it’s doing</h2>', '<h2>Place and link</h2>', '<PollPaceControl kind="system" />', 'title="This server’s work"', 'title="Open"', 'title="This device"', 'title="Power"', 'title="Factory reset"'])
	assert.match(screen, /label="MODC Cloud Connect"/)
	assert.match(screen, /openSettingsPage\('connect'\)/)
	assert.match(screen, /label="Move from Unraid"/)
	assert.match(screen, /openSettingsPage\('unraid'\)/)
	const work = screen.slice(screen.indexOf('title="This server’s work"'), screen.indexOf('title="Open"'))
	order(work, ['label="Move from Unraid"', '<AlertsOut />', 'Waits for the disk password'])
	assert.match(screen, /function AlertsOut\(\)[\s\S]*if \(!isOwner\(user\.data\)\) return null[\s\S]*icon="bell"[\s\S]*label="Alerts"/)
	assert.match(screen, /Send a warning to ntfy, a webhook, or a plugin/)
	assert.equal(settings.includes('label="Alerts"'), false)
	assert.match(screen, /label="Starts after a restart"/)
	assert.match(screen, /Waits for the disk password after a restart/)
	assert.match(screen, /system\.enableBootStart/)
	assert.match(screen, /label="Clip book"/)
	assert.match(screen, /label="Orchestrator"/)
	assert.match(screen, /label="Settings"/)
	assert.match(screen, /label="Open this server"/)
	assert.match(screen, /label="Sign out of this device"/)
	assert.match(screen, /label="Restart server"/)
	assert.match(screen, /label="Shut down server"/)
	assert.match(screen, /<FactoryReset/)
	assert.match(screen, /\{owner && \(/)
	assert.match(connect, /label="Pre-release Cloud Connect"/)
	assert.match(connect, /connect\.setPrealpha/)
	assert.match(settings, /page === 'connect'/)
	assert.match(settings, /page === 'unraid'/)
	assert.match(settings, /page === 'storage'/)
	assert.match(server, /<StoragePage target="host" \/>/)
})
