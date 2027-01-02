import assert from 'node:assert/strict'
import {test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'

const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}

test('NAS scratch mount keeps the password out of the mount command', async () => {
	const calls = []
	const files = new Map()
	const helper = createHelper({
		user,
		run: async (cmd, args) => {
			calls.push([cmd, ...args])
			return ''
		},
		fs: {
			mkdir: async () => {},
			chown: async () => {},
			writeFile: async (path, text) => void files.set(path, String(text)),
			unlink: async (path) => void files.delete(path),
			lstat: async () => null,
		},
	})
	const result = await helper.handle('scratch-nas-mount', ['nas.local', 'scratch', 'work', '/data/scratch-nas', '/data', 'owner'], 'scratch-secret\n')
	assert.equal(result, 'ok')
	assert.equal(calls.some((call) => call[0] === 'mount' && call.includes('//nas.local/scratch')), true)
	assert.equal(calls.flat().join(' ').includes('scratch-secret'), false)
	assert.equal([...files.values()].some((text) => text.includes('scratch-secret')), false)
})
