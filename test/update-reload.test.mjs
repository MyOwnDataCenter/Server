import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {updateFinished} from '../web/src/screens/settingsHelpers.ts'

test('updateFinished: only after the update was seen running, then stopped without an error', () => {
	assert.equal(updateFinished(true, {running: false, error: false}), true)
	assert.equal(updateFinished(true, {running: true, error: false}), false)
	assert.equal(updateFinished(true, {running: false, error: 'The update failed'}), false)
	assert.equal(updateFinished(true, undefined), false)
	assert.equal(updateFinished(false, {running: false, error: false}), false)
})

test('Settings reloads the page when the update finishes, as the panel promises', () => {
	const src = readFileSync(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	assert.match(src, /updateFinished\(/)
	assert.match(src, /location\.reload\(\)/)
})
