// "Network boot requested" pops up for a new ask from a computer that isn't on the list.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {newAsks} from '../web/src/screens/netbootAsks.ts'

const T = 1_800_000_000_000
const base = {on: true, who: 'chosen', baseline: new Map(), dismissed: new Map()}

test('only new asks from computers that weren’t answered pop up', () => {
	const seen = [
		{mac: 'aa:aa:aa:aa:aa:01', arch: 'uefi', at: T},
		{mac: 'aa:aa:aa:aa:aa:02', arch: 'other', at: T},
	]
	assert.deepEqual(newAsks({...base, seen}).map((x) => x.mac), ['aa:aa:aa:aa:aa:01'], 'a computer it can’t start isn’t offered')
	assert.deepEqual(newAsks({...base, on: false, seen}), [], 'network boot off')
	assert.deepEqual(newAsks({...base, who: 'everyone', seen}), [], 'every computer is answered already')
	// Asks from before the page looked don't pop up; the same computer asking again does.
	const baseline = new Map([['aa:aa:aa:aa:aa:01', T]])
	assert.deepEqual(newAsks({...base, baseline, seen}), [])
	assert.deepEqual(newAsks({...base, baseline, seen: [{...seen[0], at: T + 5000}]}).length, 1)
	// Not now: quiet for that ask and its retries; asking again a minute or more later pops up again.
	const dismissed = new Map([['aa:aa:aa:aa:aa:01', T]])
	assert.deepEqual(newAsks({...base, dismissed, seen: [{...seen[0], at: T + 30_000}]}), [])
	assert.equal(newAsks({...base, dismissed, seen: [{...seen[0], at: T + 61_000}]}).length, 1)
})

test('the popup is on every owner screen, phone and desktop, and Allow adds the computer', () => {
	const app = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
	assert.match(app, /<InstallerPrompt ready=\{whatsNewDone\} \/>\n\t+<NetbootRequests \/>/)
	const pop = readFileSync(new URL('../web/src/screens/NetbootRequests.tsx', import.meta.url), 'utf8')
	assert.match(pop, /title="Network boot requested"/)
	assert.match(pop, /if \(!owner \|\| !ask\) return null/)
	assert.match(pop, /enabled: owner/)
	assert.match(pop, /mutate<NetbootStatus>\('netboot\.setMachine', input\)/)
	assert.match(pop, /queryKey: \['netboot\.status'\]/, 'shares the Network boot page’s status')
	assert.match(pop, /openSettingsPage\('netboot'\)/)
})
