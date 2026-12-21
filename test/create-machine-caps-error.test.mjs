import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

test('New machine says why when the host capabilities cannot be loaded', async () => {
	const src = await readFile(new URL('../web/src/CreateMachine.tsx', import.meta.url), 'utf8')
	assert.match(src, /hostArchitecture != null/)
	assert.match(src, /\{caps\.error && \(/)
	assert.match(src, /\(caps\.error as Error\)\.message/)
})
