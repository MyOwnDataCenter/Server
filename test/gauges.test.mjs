import assert from 'node:assert/strict'
import {test} from 'node:test'

import {gpuGaugeItems, gpuReported, shortGpuName} from '../web/src/gauges.ts'

const gpu = (over = {}) => ({
	id: 'gpu-0',
	index: 0,
	name: 'NVIDIA GeForce RTX 3060',
	used: 40,
	memoryUsed: 2 * 1024 ** 3,
	memoryTotal: 12 * 1024 ** 3,
	temperature: 62,
	...over,
})

test('shortGpuName: drops the vendor prefix people already know', () => {
	assert.equal(shortGpuName('NVIDIA GeForce RTX 3060'), 'RTX 3060')
	assert.equal(shortGpuName('AMD Radeon RX 6800'), 'RX 6800')
	assert.equal(shortGpuName('Intel Arc A770'), 'Arc A770')
})

test('gpuGaugeItems: no cards means no extra rings', () => {
	assert.deepEqual(gpuGaugeItems([]), [])
})

test('gpuGaugeItems: one card is labelled GPU, with its short name', () => {
	assert.deepEqual(gpuGaugeItems([gpu()]), [
		{k: 'GPU', key: 'gpu', icon: 'gpu', p: 40, sub: 'RTX 3060', ready: true},
	])
})

test('gpuGaugeItems: two cards are one average, and the caption is the busier card', () => {
	const items = gpuGaugeItems([
		gpu(),
		gpu({id: 'gpu-1', index: 1, name: 'AMD Radeon RX 6800', used: 12}),
	])
	assert.equal(items.length, 1)
	assert.equal(items[0].k, 'GPU')
	assert.equal(items[0].p, 26)
	assert.equal(items[0].sub, 'RTX 3060')
})

test('gpuGaugeItems: a card with no reading is left out of the average', () => {
	assert.deepEqual(gpuGaugeItems([gpu({used: null})]), [])
	assert.equal(gpuReported([gpu({used: null})]), false)
	assert.equal(gpuGaugeItems([gpu({used: null}), gpu({id: 'gpu-1', used: 10})])[0].p, 10)
	assert.equal(gpuReported([gpu({used: null}), gpu({id: 'gpu-1', used: 10})]), true)
})
