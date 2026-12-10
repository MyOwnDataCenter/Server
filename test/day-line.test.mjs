import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {fleetDayLine, orderDialList, powerLine, swapLine} from '../web/src/fleet/dayLine.ts'
import {readingWhen, sparkIndex} from '../web/src/spark.ts'
import {performanceReading} from '../web/src/home/performance.ts'

const dayLine = readFileSync(new URL('../web/src/fleet/dayLine.ts', import.meta.url), 'utf8')
const performance = readFileSync(new URL('../web/src/home/performance.ts', import.meta.url), 'utf8')

test('a guest processor is not added on top of its host', () => {
	const line = fleetDayLine([
		{id: 'host', name: 'Den', cores: 4, online: true, points: [{t: 5_000, cpu: 50, memPct: 10, diskPct: 10}]},
		{id: 'guest', name: 'Ubuntu', cores: 2, online: true, guest: true, points: [{at: 5_000, cpu: 100, memPct: 100, diskPct: 100}]},
	])
	// 4 cores at 50%. The guest's 2 cores at 100% would make 67 if they were added again.
	assert.deepEqual(line.cpu, [50])
	assert.equal(line.busiest.cpu, 'Den')
})

test('processor, memory, and storage use the fleet ring weights', () => {
	const line = fleetDayLine([
		{id: 'den', name: 'Den', cores: 4, online: true, memTotal: 100, diskTotal: 100, points: [{t: 1, cpu: 80, memPct: 50, diskPct: 25}]},
		{id: 'kitchen', name: 'Kitchen', cores: 12, online: true, memTotal: 10, diskTotal: 10, points: [{at: 1, cpu: 0, memPct: 0, diskPct: 100}]},
	])
	// (4 * 80 + 12 * 0) / 16 = 20. An unweighted average would be 40.
	assert.deepEqual(line.cpu, [20])
	// Memory is 50% of 100 and 0% of 10: 50 / 110.
	assert.deepEqual(line.memory, [45])
	// Storage is 25% of 100 and 100% of 10: 35 / 110.
	assert.deepEqual(line.storage, [32])
	assert.equal(line.busiest.cpu, 'Den')
	assert.equal(line.busiest.memory, 'Den')
	assert.equal(line.busiest.storage, 'Kitchen')
})

test('two machines, memory 10 of 10 and 0 of 10, name the first as busiest', () => {
	const first = {id: 'full', name: 'Den', cores: 4, online: true, points: [{t: 1, cpu: 1, memUsed: 10, memTotal: 10, diskUsed: 1, diskTotal: 10}]}
	const second = {id: 'empty', name: 'Kitchen', cores: 4, online: true, points: [{t: 1, cpu: 1, memUsed: 0, memTotal: 10, diskUsed: 0, diskTotal: 10}]}
	const line = fleetDayLine([first, second])
	assert.equal(line.busiest.memory, first.name)
	assert.deepEqual(line.memory, [50])
	assert.equal(line.busiest.storage, first.name)
})

test('gpu is the average of computers that have one, and a computer without one stays out', () => {
	const line = fleetDayLine([
		{id: 'den', name: 'Den', cores: 4, online: true, points: [{t: 1, cpu: 10, gpuPct: 80}, {t: 3, cpu: 10, gpuPct: 40}]},
		{id: 'kitchen', name: 'Kitchen', cores: 8, online: true, points: [{t: 2, cpu: 10, gpuPct: 20}]},
		{id: 'loft', name: 'Loft', cores: 4, online: true, points: [{t: 1, cpu: 10}]},
		{id: 'guest', name: 'Ubuntu', cores: 2, online: true, guest: true, points: [{t: 1, cpu: 10, gpuPct: 100}]},
	])
	assert.deepEqual(line.gpu, [80, 50, 30])
	assert.deepEqual(line.gpuAt, [1, 2, 3])
	assert.equal(line.busiest.gpu, 'Den')
})

test('an offline machine stays out of the line', () => {
	const line = fleetDayLine([
		{id: 'on', name: 'Den', cores: 4, online: true, points: [{t: 1, cpu: 50, memPct: 10, diskPct: 10}]},
		{id: 'off', name: 'Garage', cores: 32, online: false, points: [{t: 1, cpu: 100, memPct: 100, diskPct: 100}]},
	])
	assert.deepEqual(line.cpu, [50])
	assert.equal(line.busiest.cpu, 'Den')
})

test('a point with gpuPct null does not keep the previous GPU percent, and a machine with no new point still holds', () => {
	const line = fleetDayLine([
		{id: 'den', name: 'Den', cores: 4, online: true, points: [{t: 1, cpu: 10, gpuPct: 80}, {t: 3, cpu: 10, gpuPct: null}]},
		{id: 'kitchen', name: 'Kitchen', cores: 4, online: true, points: [{t: 1, cpu: 10, gpuPct: 20}]},
	])
	assert.deepEqual(line.gpu, [50, 20])
	assert.deepEqual(line.gpuAt, [1, 3])
})

test('a point with power null does not keep the previous watts, and a machine with no new point still holds', () => {
	const line = powerLine([
		{id: 'den', name: 'Den', cores: 4, online: true, kind: 'server', points: [{t: 1, power: 20}, {t: 3, power: null}]},
		{id: 'jules', name: 'Jules', cores: 8, online: true, kind: 'computer', points: [{t: 2, power: 10}]},
	])
	assert.deepEqual(line, [
		{t: 1, watts: 20},
		{t: 2, watts: 30},
		{t: 3, watts: 10},
	])
})

test('power sums package and graphics watts and keeps the last reading', () => {
	const line = powerLine([
		{id: 'den', name: 'Den', cores: 4, online: true, kind: 'server', points: [{t: 1, power: 20}, {t: 3, power: 30}]},
		{id: 'jules', name: 'Jules', cores: 8, online: true, kind: 'computer', points: [{t: 2, power: 10}]},
		{id: 'guest', name: 'Ubuntu', cores: 2, online: true, kind: 'guest', points: [{t: 2, power: 100}]},
	])
	assert.deepEqual(line, [
		{t: 1, watts: 20},
		{t: 2, watts: 30},
		{t: 3, watts: 40},
	])
})

test('a finger on the graph lands on that sample, and the label is that time', () => {
	assert.equal(sparkIndex(0, 3), 0)
	assert.equal(sparkIndex(150, 3), 1)
	assert.equal(sparkIndex(300, 3), 2)
	const now = new Date(2026, 11, 6, 15, 7).getTime()
	assert.equal(readingWhen(now, now), '3:07 PM')
	assert.equal(readingWhen(new Date(2026, 11, 5, 9, 5).getTime(), now), 'Dec 5 9:05 AM')
})

test('swap used 0 returns null and swap above 0 returns that machine', () => {
	assert.equal(swapLine([{name: 'Den', swapUsed: 0, swapTotal: 8}]), null)
	assert.equal(swapLine([
		{name: 'Den', swapUsed: 0, swapTotal: 4},
		{name: 'Kitchen', swapUsed: 0, swapTotal: 8},
	]), null)
	assert.deepEqual(swapLine([
		{name: 'Den', swapUsed: 0, swapTotal: 4},
		{name: 'Kitchen', swapUsed: 2, swapTotal: 8},
	]), {name: 'Kitchen', used: 2})
})

test('orderDialList puts the highest value first, null last, and the earlier name first on a tie', () => {
	const low = {id: 'low', name: 'Low', value: 10}
	const missing = {id: 'none', name: 'None', value: null}
	const high = {id: 'high', name: 'High', value: 40}
	const ordered = orderDialList([low, missing, high])
	assert.deepEqual(ordered.map((row) => row.id), ['high', 'low', 'none'])
	assert.equal(ordered[0], high)
	assert.equal(ordered[1], low)
	assert.equal(ordered[2], missing)
	const ada = {id: 'ada', name: 'Ada', value: 40}
	const zed = {id: 'zed', name: 'Zed', value: 40}
	assert.deepEqual(orderDialList([zed, ada]).map((row) => row.name), ['Ada', 'Zed'])
})

test('the dial opens the list and does not navigate away', () => {
	assert.deepEqual(performanceReading('cpu', 'Den'), {label: 'CPU', caption: 'Den', opens: 'list'})
	assert.deepEqual(performanceReading('memory'), {label: 'Memory', caption: null, opens: 'list'})
	assert.deepEqual(performanceReading('storage', 'Kitchen'), {label: 'Storage', caption: 'Kitchen', opens: 'list'})
	assert.deepEqual(performanceReading('gpu', 'Den'), {label: 'GPU', caption: 'Den', opens: 'list'})
	assert.deepEqual(performanceReading('battery', 'Loft'), {label: 'Battery', caption: 'Loft', opens: 'list'})
	assert.equal(performanceReading('gpu', null, false), null)
	assert.equal(performanceReading('battery', null, false), null)
	assert.equal(performance.includes('navigate'), false)
	assert.equal(performance.includes('location'), false)
	assert.equal(performance.includes('openFleetMember'), false)
	assert.equal(performance.includes('desk.open'), false)
})

test('history is fetched only from system.history and swarm.history', () => {
	const names = [...performance.matchAll(/['"]([^'"]*history[^'"]*)['"]/g)].map((match) => match[1])
	assert.deepEqual([...new Set(names)].sort(), ['swarm.history', 'system.history'])
	assert.match(performance, /query<[^>]+>\('system\.history', \{range: '24h'\}\)/)
	assert.match(performance, /query<[^>]+>\('swarm\.history', \{id, range: '24h'\}\)/)
	assert.equal(/['"][^'"]*history[^'"]*['"]/.test(dayLine), false)
	assert.equal(dayLine.includes('query('), false)
	assert.equal(dayLine.includes('fetch('), false)
})
