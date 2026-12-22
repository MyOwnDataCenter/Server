import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8')

const changed = [
	'../web/src/screens/Files.tsx',
	'../web/src/screens/Settings.tsx',
	'../web/src/beforeInstall.tsx',
	'../web/src/screens/QuickTransfer.tsx',
	'../web/src/clips/ClipBook.tsx',
]

test('http copy buttons call copyText and do not optional-chain writeText', async () => {
	for (const rel of changed) {
		const src = await read(rel)
		const imports = /import\s*\{[^}]*\bcopyText\b[^}]*\}\s*from\s*['"][^'"]*clipboard['"]/.test(src)
		const calls = /\bcopyText\s*\(/.test(src)
		assert.equal(imports || calls, true, `${rel} imports or calls copyText`)
		assert.equal(src.includes('navigator.clipboard?.writeText'), false, rel)
	}
})
