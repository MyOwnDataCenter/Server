import assert from 'node:assert/strict'
import {test} from 'node:test'

import {createFacts} from '../omarchyd/resource/facts.mjs'

function factsWith(readings) {
	return createFacts({
		readLocal: async () => readings.server,
		readJoined: async (id) => readings[id],
		listJoined: async () => Object.keys(readings).filter((id) => id !== 'server'),
	})
}

test('a finished scan marks facts current', async () => {
	const facts = factsWith({
		server: {disk: {capacity: 1000, free: 400}, memory: {capacity: 800, free: 300}},
	})
	await facts.scan('server')
	const row = facts.snapshot().machines.server
	assert.equal(row.state, 'current')
	assert.equal(row.resources.disk.free, 400)
	assert.equal(row.resources.memory.free, 300)
})

test('leave marks facts suspect, and rejoin stays suspect until a rescan', async () => {
	const facts = factsWith({
		abc: {disk: {capacity: 1000, free: 400}, memory: {capacity: 800, free: 300}},
	})
	await facts.scan('abc')
	facts.markLeft('abc')
	assert.equal(facts.snapshot().machines.abc.state, 'suspect')
	facts.markJoined('abc')
	assert.equal(facts.snapshot().machines.abc.state, 'suspect')
	await facts.scan('abc')
	assert.equal(facts.snapshot().machines.abc.state, 'current')
})

test('a failed scan does not mark current', async () => {
	let fail = false
	const facts = createFacts({
		readLocal: async () => {
			if (fail) throw new Error('scan failed')
			return {disk: {capacity: 1000, free: 400}, memory: {capacity: 800, free: 300}}
		},
		readJoined: async () => null,
		listJoined: async () => [],
	})
	await facts.scan('server')
	fail = true
	await facts.scan('server')
	assert.equal(facts.snapshot().machines.server.state, 'suspect')
	assert.equal(facts.snapshot().machines.server.resources.disk.free, 400)
})

test('a missing reading stays missing', async () => {
	const facts = factsWith({
		server: {disk: null, memory: {capacity: 800, free: 300}},
	})
	await facts.scan('server')
	const row = facts.snapshot().machines.server
	assert.equal(row.resources.disk, null)
	assert.equal(row.state, 'current')
})

test('a quota change shows up on the next scan', async () => {
	let free = 400
	const facts = createFacts({
		readLocal: async () => ({disk: {capacity: 1000, free}, memory: {capacity: 800, free: 300}}),
		readJoined: async () => null,
		listJoined: async () => [],
	})
	await facts.scan('server')
	free = 250
	await facts.scan('server')
	assert.equal(facts.snapshot().machines.server.resources.disk.free, 250)
})
