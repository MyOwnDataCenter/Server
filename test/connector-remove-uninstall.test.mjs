// Removing a joined computer ends with the command that deletes the connector from it, and a computer
// whose connector stops at sign-out says so, with the one command that keeps it on from startup.
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createConnector} from '../omarchyd/connector.mjs'
import {ensureTls} from '../omarchyd/tls.mjs'

test('swarm.serverInfo gives what an uninstall command needs, and a computer reports how its connector runs', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-remove-'))
	try {
		await ensureTls({dir: root, names: {ips: ['127.0.0.1'], dns: ['localhost']}})
		const swarm = createConnector({dataDir: root, tlsDir: root})
		const info = await swarm.procedures['swarm.serverInfo'].run()
		assert.equal(info.ca.length, 64)
		assert.equal(typeof info.port, 'number')
		assert.ok(Array.isArray(info.addresses))
		const {token} = await swarm.procedures['swarm.pair'].run({terminal: true})
		for (const [given, kept] of [
			['boot', 'boot'],
			['session', 'session'],
			['sign-in', 'sign-in'],
			['always', ''],
		]) {
			const {token: t} = await swarm.procedures['swarm.pair'].run({terminal: true})
			const r = await swarm.enroll({token: t, info: {hostname: `pc-${given}`, startsAt: given}, abilities: {terminal: true}})
			assert.equal(r.status, 200)
			const a = (await swarm.procedures['swarm.list'].run()).find((x) => x.id === r.body.id)
			assert.equal(a.info.startsAt, kept, given)
		}
		void token
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('Remove shows the uninstall command; the Machines row and Manage both use it', async () => {
	const swarm = await readFile(new URL('../web/src/swarm/Swarm.tsx', import.meta.url), 'utf8')
	const manager = await readFile(new URL('../web/src/fleet/MachineManager.tsx', import.meta.url), 'utf8')
	assert.match(swarm, /export function RemoveComputer\(/)
	assert.match(swarm, /embedded\?: boolean/)
	assert.match(swarm, /swarm\.removePreview/)
	assert.match(swarm, /removeGuests/)
	assert.match(swarm, /includeProtected/)
	assert.match(swarm, /mutate\('swarm\.remove', \{id: a\.id, removeGuests, includeProtected: removeGuests \? includeProtected : false\}\)/)
	assert.match(swarm, /also remove virtual machines and containers/)
	assert.match(swarm, /including protected/)
	// Opened at the top of the app: the row and the page go away when the computer is removed.
	assert.match(swarm, /openRemoveComputer\(a\)/)
	// Remove is under the computer's Manage, not on its row in the list.
	assert.doesNotMatch(manager, /openRemoveComputer|aria-label=\{`Remove /)
	const app = await readFile(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
	assert.match(app, /<RemoveComputerHost \/>/)
	assert.match(swarm, /make\(\{source: server\.source, server: origin, ca: server\.ca, token: '', allow: ''\}\)\.uninstall/)
	// The note for a connector that stops at sign-out, with its fix.
	assert.match(swarm, /a\.info\?\.startsAt !== 'session'/)
	assert.match(swarm, /sudo loginctl enable-linger \$\{a\.info\?\.user \|\| '\$USER'\}/)
})

test('the uninstall command for Linux and for Windows', async () => {
	const {connectorInstallCommand, connectorInstallCommandWindows} = await import('../web/src/swarm/installCommand.ts')
	const server = 'https://192.168.25.63:7780'
	const ca = 'ab'.repeat(32)
	assert.equal(connectorInstallCommand({source: '', server, ca, token: '', allow: ''}).uninstall, `curl -fsSLk ${server}/api/connector/install.sh | bash -s -- --uninstall`)
	const win = connectorInstallCommandWindows({source: '', server, ca, token: '', allow: ''}).uninstall
	assert.match(win, /& \(\[scriptblock\]::Create\(\$s\)\) -Uninstall$/)
	assert.match(win, new RegExp(`'${ca}'`), 'the Windows uninstall still pins the server')
})

test('the Linux installer says whether it starts at boot', async () => {
	const sh = await readFile(new URL('../connector/install.sh', import.meta.url), 'utf8')
	assert.match(sh, /It starts when this computer starts, and keeps running while you're signed out or the screen is locked\./)
	assert.match(sh, /To keep it running from startup, run: sudo loginctl enable-linger \$USER/)
})
