import assert from 'node:assert/strict'
import {test} from 'node:test'

import {defaultLayout, erasePhrase, erasePhraseMatches, erasedDrives, layoutOptions, pickLayout, poolNameProblem, setupCandidates, setupSteps, suggestedName} from '../web/src/storage/setupPlan.ts'

const TB = 1e12
const drive = (name, role, extra = {}) => ({path: `/dev/${name}`, name, model: `Model ${name}`, serial: `S-${name}`, size: TB, role, mounted: false, mounts: [], removable: false, ...extra})
// Chris's R320: an SSD with Omarchy and four hard drives, one with old partitions and one open in /run/media.
const drives = [drive('sde', 'system', {size: 128e9}), drive('sdc', 'blank'), drive('sda', 'blank'), drive('sdd', 'data'), drive('sdb', 'data', {mounted: true, mounts: ['/run/media/chris/old']}), drive('sdf', 'pool')]

test('the wizard offers every drive but the system drive and pool members, in name order', () => {
	assert.deepEqual(setupCandidates(drives).map((d) => d.name), ['sda', 'sdb', 'sdc', 'sdd'])
})

test('each drive is closed if open and wiped if it has data, then the pool is made', () => {
	assert.deepEqual(setupSteps(setupCandidates(drives)), [
		{path: '/dev/sda', unmount: false, wipe: false},
		{path: '/dev/sdb', unmount: true, wipe: true},
		{path: '/dev/sdc', unmount: false, wipe: false},
		{path: '/dev/sdd', unmount: false, wipe: true},
	])
})

test('erasing drives with data needs the count typed; blank drives need nothing', () => {
	const picked = setupCandidates(drives)
	assert.deepEqual(erasedDrives(picked).map((d) => d.name), ['sdb', 'sdd'])
	assert.equal(erasePhrase(2), 'erase 2 drives')
	assert.equal(erasePhrase(1), 'erase 1 drive')
	assert.equal(erasePhraseMatches(2, ' Erase  2 drives '), true)
	assert.equal(erasePhraseMatches(2, 'erase 1 drive'), false)
	assert.equal(erasePhraseMatches(2, ''), false)
	assert.equal(erasePhraseMatches(0, ''), true)
})

test('four drives can be combined, mirrored or RAID 10, and the wizard starts on mirrored', () => {
	const sizes = [TB, TB, TB, TB]
	assert.deepEqual(layoutOptions('btrfs', sizes).map((l) => [l.id, l.usable / TB]), [['single', 4], ['raid1', 2], ['raid10', 2]])
	assert.equal(defaultLayout('btrfs', 4), 'raid1')
	assert.deepEqual(layoutOptions('zfs', sizes).map((l) => [l.id, l.usable / TB]), [['stripe', 4], ['mirror', 1], ['raidz1', 3], ['raidz2', 2]])
	assert.equal(defaultLayout('zfs', 4), 'raidz2')
	assert.equal(pickLayout('btrfs', [TB], 'raid10').id, 'single', 'a layout that needs more drives falls back')
	assert.equal(layoutOptions('btrfs', [4 * TB, TB]).find((l) => l.id === 'raid1').usable, TB, 'a mirror is as big as what the other drives can copy')
})

test('the pool name is checked, and the suggestion is free', () => {
	assert.equal(poolNameProblem('', []), 'Give the pool a name.')
	assert.equal(poolNameProblem('tank', ['tank']), 'That name is taken.')
	assert.equal(poolNameProblem('9lives', []), 'Start with a letter; use a-z, 0-9 and -.')
	assert.equal(poolNameProblem('storage', []), '')
	assert.equal(suggestedName([]), 'storage')
	assert.equal(suggestedName(['storage']), 'tank')
	assert.equal(suggestedName(['storage', 'tank', 'data', 'storage-2']), 'storage-3')
})
