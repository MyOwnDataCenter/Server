import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {ALLOWED} from '../server/app.mjs'
import {DISK_ALERT_PERCENT, acceptedFor, diskPercent, expectedFull, expectedFullRows, fullDiskKey} from '../web/src/swarm/expectedFull.ts'

test('expected-full rows show alerting disks and track the accepted fullness', () => {
	const disks = [
		{mount: '/', total: 1000, used: 920},
		{mount: '/mnt/archive', total: 1000, used: 990},
		{mount: '/mnt/other', total: 1000, used: 500},
		{mount: '/mnt/broken', total: 0, used: 0},
	]
	const accepted = {[fullDiskKey('m1', '/mnt/archive')]: {atPercent: 99, at: 1}}
	const rows = expectedFullRows(disks, accepted, 'm1')
	assert.deepEqual(
		rows.map((row) => [row.mount, row.percent, row.atPercent, row.accepted, row.alerting]),
		[
			['/', 92, null, false, true],
			['/mnt/archive', 99, 99, true, false],
		],
	)
	const fuller = expectedFullRows([{mount: '/mnt/archive', total: 1000, used: 1000}], accepted, 'm1')
	assert.deepEqual([fuller[0].accepted, fuller[0].alerting, fuller[0].atPercent], [false, true, 99])
	assert.equal(expectedFullRows([{mount: '/mnt/archive', total: 1000, used: 990}], accepted, 'm2')[0].accepted, false)
	assert.equal(expectedFull(accepted[fullDiskKey('m1', '/mnt/archive')], 99), true)
	assert.equal(expectedFull({atPercent: 140, at: 1}, 99), false)
	assert.equal(acceptedFor(accepted, 'm1', '/mnt/archive')?.atPercent, 99)
	assert.equal(diskPercent({mount: '/', total: 0, used: 10}), 0)
	assert.equal(DISK_ALERT_PERCENT, 90)
})

test('the owner accepts a full disk from watch metrics without the Storage ability, and the proxy allows both RPCs', () => {
	const page = readFileSync(new URL('../web/src/swarm/Swarm.tsx', import.meta.url), 'utf8')
	const storage = page.slice(page.indexOf("\tid: 'storage'"), page.indexOf("\tid: 'vms'"))
	assert.match(storage, /owner && a\.online && <ExpectedFullDisks machineId=\{a\.id\} disks=\{m\?\.disks\} \/>/)
	const controlAt = storage.indexOf('ExpectedFullDisks')
	const gateAt = storage.indexOf("may(a, 'storage')")
	assert.ok(controlAt !== -1 && gateAt > controlAt, 'the control is not behind the Storage ability')
	const managed = storage.slice(gateAt)
	assert.match(managed, /<ExtraDisks disks=\{m\?\.disks\} \/>/)
	assert.match(managed, /<StoragePage target=\{\{agentId: a\.id, name: a\.name\}\} \/>/)
	assert.equal(managed.includes('ExpectedFullDisks'), false, 'accepting a disk does not open storage management')
	assert.match(managed, /storageRowSub\(a\.allowed\.storage, a\.on\.storage\)/)
	const component = readFileSync(new URL('../web/src/swarm/ExpectedFullDisks.tsx', import.meta.url), 'utf8')
	assert.match(component, /swarm\.expectedFullDisks/)
	assert.match(component, /swarm\.setExpectedFullDisk/)
	assert.match(component, /Meant to be full/)
	assert.match(component, /Accept \$\{row\.percent\}%/)
	assert.match(component, /Clear/)
	assert.match(component, /qc\.invalidateQueries\(\{queryKey: \['swarm\.alerts'\]\}\)/)
	assert.equal(ALLOWED['swarm.expectedFullDisks'], 'query')
	assert.equal(ALLOWED['swarm.setExpectedFullDisk'], 'mutation')
})
