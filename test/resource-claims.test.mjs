import assert from 'node:assert/strict'
import {test} from 'node:test'

import {backupClaims, containerCreateClaims, installClaims, moveClaims, resizeClaims, restoreClaims, startClaims, vmCreateClaims} from '../omarchyd/resource/claims.mjs'

const GB = 1024 ** 3
const MB = 1024 ** 2

test('cloud create claims the download, the converted disk, and memory', () => {
	const built = vmCreateClaims({img: {sizeMb: 861}, diskSizeGb: 20, memoryGb: 2, cached: false, kind: 'cloud'})
	assert.deepEqual(built.claims, [
		{resource: 'disk', amount: 861 * MB},
		{resource: 'disk', amount: 20 * GB},
		{resource: 'memory', amount: 2 * GB},
	])
})

test('a cached image is not claimed again', () => {
	const built = vmCreateClaims({img: {sizeMb: 861}, diskSizeGb: 20, memoryGb: 2, cached: true})
	assert.equal(built.claims.some((claim) => claim.amount === 861 * MB), false)
})

test('container create rejects a missing image size', () => {
	assert.equal(containerCreateClaims({diskGiB: 8, imageSize: 0, cached: false}).missing, 'disk')
})

test('move claims the source copy and the destination write', () => {
	const built = moveClaims({guestBytes: 5 * GB, sourceId: 'server', destId: 'dest'})
	assert.equal(built.steps.length, 3)
	assert.equal(built.steps[0].machineId, 'server')
	assert.equal(built.steps[1].machineId, 'dest')
	assert.equal(built.steps[0].claims[0].amount, 5 * GB)
})

test('a running backup claims the live copy and the backup file', () => {
	const built = backupClaims({usedBytes: 3 * GB, running: true})
	assert.equal(built.claims.length, 2)
})

test('resize claims only the added size', () => {
	assert.deepEqual(resizeClaims({currentGb: 20, nextGb: 30}).claims, [{resource: 'disk', amount: 10 * GB}])
})

test('start claims memory', () => {
	assert.deepEqual(startClaims({memoryMb: 2048}).claims, [{resource: 'memory', amount: 2048 * MB}])
})

test('restore claims the host copy and the written disks', () => {
	assert.equal(restoreClaims({backupBytes: GB, hostCopy: true}).claims.length, 2)
})

test('install rejects a missing image size', () => {
	assert.equal(installClaims({imageBytes: 0}).missing, 'disk')
})
