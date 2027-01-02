import assert from 'node:assert/strict'
import {test} from 'node:test'

import {newer, unseen} from '../web/src/changelog.ts'

test('What’s new after 1.0.5 shows the 1.1.0 notes', () => {
	assert.equal(newer('1.1.0', '1.0.5'), true)
	assert.deepEqual(unseen('1.1.0', '1.0.5').map((r) => r.version), ['1.1.0'])
})

test('What’s new after 1.0.4 shows the 1.0.5 notes', () => {
	assert.equal(newer('1.0.5', '1.0.4'), true)
	assert.deepEqual(unseen('1.0.5', '1.0.4').map((r) => r.version), ['1.0.5'])
})

test('What’s new after 1.0.3 shows the 1.0.4 notes', () => {
	assert.equal(newer('1.0.4', '1.0.3'), true)
	assert.deepEqual(unseen('1.0.4', '1.0.3').map((r) => r.version), ['1.0.4'])
})

test('What’s new after 1.0.2 shows the 1.0.3 notes', () => {
	assert.equal(newer('1.0.3', '1.0.2'), true)
	assert.deepEqual(unseen('1.0.3', '1.0.2').map((r) => r.version), ['1.0.3'])
})

test('What’s new after 1.0.1 shows the 1.0.2 notes', () => {
	assert.equal(newer('1.0.2', '1.0.1'), true)
	assert.deepEqual(unseen('1.0.2', '1.0.1').map((r) => r.version), ['1.0.2'])
})

test('What’s new after 1.0.0 shows the 1.0.1 notes', () => {
	assert.equal(newer('1.0.1', '1.0.0'), true)
	assert.deepEqual(unseen('1.0.1', '1.0.0').map((r) => r.version), ['1.0.1'])
})

test('What’s new after RC4 shows the 1.0.0 notes', () => {
	assert.equal(newer('1.0.0', '1.0.0-RC4'), true)
	assert.deepEqual(unseen('1.0.0', '1.0.0-RC4').map((r) => r.version), ['1.0.0'])
})

test('What’s new after RC3 shows the RC4 notes', () => {
	assert.equal(newer('1.0.0-RC4', '1.0.0-RC3'), true)
	assert.deepEqual(unseen('1.0.0-RC4', '1.0.0-RC3').map((r) => r.version), ['1.0.0-RC4'])
})

test('What’s new after RC2 shows the RC3 notes', () => {
	assert.equal(newer('1.0.0-RC3', '1.0.0-RC2'), true)
	assert.deepEqual(unseen('1.0.0-RC3', '1.0.0-RC2').map((r) => r.version), ['1.0.0-RC3'])
})

test('a release candidate is newer than the one before it, and the release is newer than its candidates', () => {
	assert.equal(newer('1.0.0-RC2', '1.0.0-RC1'), true)
	assert.equal(newer('1.0.0-RC10', '1.0.0-RC9'), true)
	assert.equal(newer('1.0.0-RC4', '1.0.0-RC3'), true)
	assert.equal(newer('1.0.0', '1.0.0-RC4'), true)
	assert.equal(newer('1.0.0-RC4', '1.0.0'), false)
	assert.equal(newer('1.0.0-RC1', '0.9.178'), true)
})
