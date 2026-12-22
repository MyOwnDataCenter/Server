import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

test('Stop the move reports an error from unraid.cancel', async () => {
	const src = await readFile(new URL('../web/src/unraid.tsx', import.meta.url), 'utf8')
	const at = src.indexOf("mutate('unraid.cancel')")
	assert.ok(at > 0)
	const around = src.slice(at - 120, at + 200)
	assert.match(around, /try \{/)
	assert.match(around, /catch \(e\) \{\s*toast\(\(e as Error\)\.message, true\)/)
	assert.doesNotMatch(src, /mutate\('unraid\.cancel'\)\.then\(/)
})
