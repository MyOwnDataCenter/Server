// The bell opens one sheet for a deleted machine’s leftover backups, with Restore and Delete and no Dismiss.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {ALLOWED, SLOW} from '../server/app.mjs'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('phone and desktop bells open the orphaned backup sheet, with no Dismiss', async () => {
	const app = await read('../web/src/App.tsx')
	const desk = await read('../web/src/desktop/Desktop.tsx')
	const openMember = await read('../web/src/fleet/openMember.ts')
	const sheet = await read('../web/src/fleet/OrphanedBackupSheet.tsx')
	assert.match(openMember, /orphaned-backup:guest:/)
	assert.match(openMember, /orphaned-backup:container:/)
	assert.match(openMember, /’s backups are still here/)
	assert.match(openMember, /export function orphanedBackupNote/)
	assert.match(openMember, /export function openOrphanedBackupNote/)
	assert.match(app, /orphanedBackupNote/)
	assert.match(desk, /orphanedBackupNote/)
	assert.match(app, /openOrphanedBackupNote\(/)
	assert.match(desk, /openOrphanedBackupNote\(/)
	assert.match(app, /’s backups are still here|orphanedBackupText/)
	assert.match(desk, /’s backups are still here|orphanedBackupText/)
	const phoneSheet = app.slice(app.indexOf('function NotificationsSheet'), app.indexOf('function NotificationsSheet') + 2200)
	assert.match(phoneSheet, /orphanedBackupNote/)
	assert.match(phoneSheet, /orphan \? null|dest \|\| orphan \? null|noteHold \? null/)
	assert.match(phoneSheet, /aria-label="Dismiss"/)
	const clock = desk.slice(desk.indexOf('clock-pop'), desk.indexOf('clock-pop') + 2800)
	assert.match(clock, /orphanedBackupNote/)
	assert.match(clock, /orphan \? null|dest \|\| orphan \? null|noteHold \? null/)
	assert.match(clock, /openOrphanedBackupNote/)
	assert.match(sheet, /Restore/)
	assert.match(sheet, /Delete/)
	assert.match(sheet, /machines\.restoreOrphaned/)
	assert.match(sheet, /machines\.deleteOrphaned/)
	assert.match(sheet, /containers\.restoreOrphaned/)
	assert.match(sheet, /containers\.deleteOrphaned/)
	assert.match(sheet, /1 backup/)
	assert.match(sheet, /backups/)
	assert.match(sheet, /Delete these backups\?/)
	assert.match(sheet, /Every backup of \$\{|Every backup of /)
	assert.match(sheet, /will be removed from this server and from external storage/)
})

test('the web allowlist and slow timeouts include the orphaned backup calls', () => {
	assert.equal(ALLOWED['machines.orphanedBackups'], 'query')
	assert.equal(ALLOWED['containers.orphanedBackups'], 'query')
	assert.equal(ALLOWED['machines.restoreOrphaned'], 'mutation')
	assert.equal(ALLOWED['machines.deleteOrphaned'], 'mutation')
	assert.equal(ALLOWED['containers.restoreOrphaned'], 'mutation')
	assert.equal(ALLOWED['containers.deleteOrphaned'], 'mutation')
	assert.equal(SLOW.has('machines.restoreOrphaned'), true)
	assert.equal(SLOW.has('machines.deleteOrphaned'), true)
	assert.equal(SLOW.has('containers.restoreOrphaned'), true)
	assert.equal(SLOW.has('containers.deleteOrphaned'), true)
})

test('the browser slow timeout includes the orphaned backup mutations', async () => {
	const api = await read('../web/src/api.ts')
	const slowRpc = api.match(/const SLOW_RPC = new Set\(\[([\s\S]*?)\]\)/)
	assert.ok(slowRpc, 'SLOW_RPC set')
	assert.match(slowRpc[1], /machines\.restoreOrphaned/)
	assert.match(slowRpc[1], /machines\.deleteOrphaned/)
	assert.match(slowRpc[1], /containers\.restoreOrphaned/)
	assert.match(slowRpc[1], /containers\.deleteOrphaned/)
})
