import assert from 'node:assert/strict'
import {test} from 'node:test'

import {driveRoomNote, placeInput, placeLabel, showDrivePicker} from '../web/src/machines/drives.ts'

const system = {id: 'system', name: 'This server’s drive', kind: 'system', size: 500e9, free: 120e9}
const tank = {id: 'pool:btrfs:tank', name: 'tank', kind: 'btrfs', size: 8e12, free: 3.2e12}

test('the drive picker shows for the owner, on this server, once a pool is there', () => {
	assert.equal(showDrivePicker([system, tank], true, false), true)
	assert.equal(showDrivePicker([system], true, false), false)
	assert.equal(showDrivePicker([system, tank], false, false), false)
	assert.equal(showDrivePicker([system, tank], true, true), false)
	assert.equal(showDrivePicker(undefined, true, false), false)
})

test('each drive reads as its name, kind and free space', () => {
	assert.equal(placeLabel(system), 'This server’s drive · 120 GB free')
	assert.equal(placeLabel(tank), 'tank (pool) · 3.2 TB free')
	assert.equal(placeLabel({...tank, kind: 'zfs', free: null}), 'tank (ZFS pool)')
})

test('a disk that could outgrow its drive gets a note', () => {
	assert.equal(driveRoomNote(system, 100), '')
	assert.match(driveRoomNote(system, 200), /This server’s drive has 120 GB free\. .*can grow to 200 GB/)
	assert.equal(driveRoomNote(undefined, 200), '')
})

test('this server’s drive sends nothing, so the request is what it was before', () => {
	assert.deepEqual(placeInput('system'), {})
	assert.deepEqual(placeInput(''), {})
	assert.deepEqual(placeInput('pool:btrfs:tank'), {placeId: 'pool:btrfs:tank'})
})
