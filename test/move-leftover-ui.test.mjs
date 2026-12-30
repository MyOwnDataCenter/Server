import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {ALLOWED} from '../server/app.mjs'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('phone and desktop bells open the leftover cleanup sheet, with no Dismiss', async () => {
	const app = await read('../web/src/App.tsx')
	const desk = await read('../web/src/desktop/Desktop.tsx')
	const openMember = await read('../web/src/fleet/openMember.ts')
	const sheet = await read('../web/src/fleet/MoveLeftoverSheet.tsx')
	assert.match(openMember, /move-leftover:guest:/)
	assert.match(openMember, /’s source files could not be removed/)
	assert.match(openMember, /export function moveLeftoverNote/)
	assert.match(openMember, /export function openMoveLeftoverNote/)
	assert.match(app, /moveLeftoverNote/)
	assert.match(desk, /moveLeftoverNote/)
	assert.match(app, /openMoveLeftoverNote\(/)
	assert.match(desk, /openMoveLeftoverNote\(/)
	assert.match(app, /’s source files could not be removed|moveLeftoverText/)
	assert.match(desk, /’s source files could not be removed|moveLeftoverText/)
	const phoneSheet = app.slice(app.indexOf('function NotificationsSheet'), app.indexOf('function NotificationsSheet') + 2800)
	assert.match(phoneSheet, /moveLeftoverNote/)
	assert.match(phoneSheet, /leftover \? null|dest \|\| orphan \|\| hash \|\| leftover \? null|noteHold \? null/)
	assert.match(phoneSheet, /aria-label="Dismiss"/)
	const clock = desk.slice(desk.indexOf('clock-pop'), desk.indexOf('clock-pop') + 3600)
	assert.match(clock, /moveLeftoverNote/)
	assert.match(clock, /leftover \? null|dest \|\| orphan \|\| hash \|\| leftover \? null|noteHold \? null/)
	assert.match(clock, /openMoveLeftoverNote/)
	assert.match(sheet, /Cleanup/)
	assert.match(sheet, /machines\.cleanupMoveLeftover/)
	assert.match(sheet, /machines\.moveLeftovers/)
})

test('the web allowlist includes the leftover cleanup calls', () => {
	assert.equal(ALLOWED['machines.moveLeftovers'], 'query')
	assert.equal(ALLOWED['machines.cleanupMoveLeftover'], 'mutation')
})
