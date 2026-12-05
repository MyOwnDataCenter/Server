import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

// The phone layout never shows the desktop shell or the Files screen, so the first download should
// not carry them. Vite keeps a module in the main bundle if any module there imports it statically,
// even when App.tsx loads it lazily, so these tests look for such imports.
const SRC = fileURLToPath(new URL('../web/src/', import.meta.url))

function sources(dir) {
	return readdirSync(dir, {withFileTypes: true}).flatMap((e) => {
		const p = join(dir, e.name)
		if (e.isDirectory()) return sources(p)
		return /\.(ts|tsx)$/.test(e.name) ? [p] : []
	})
}

// Static imports only: `import ... from 'x'`, not `import type`, not `import('x')`.
function staticImporters(target) {
	const pattern = new RegExp(`^import (?!type )[^'"]*?from ['"][./]+(?:[\\w-]+/)*${target}['"]`, 'm')
	return sources(SRC)
		.filter((p) => pattern.test(readFileSync(p, 'utf8')))
		.map((p) => relative(SRC, p))
		.sort()
}

test('the desktop shell is loaded lazily, and screens reach its window API through desktop/context', () => {
	const app = readFileSync(join(SRC, 'App.tsx'), 'utf8')
	assert.ok(/const Desktop = lazy\(\(\) => import\('\.\/desktop\/Desktop'\)/.test(app), 'App.tsx loads Desktop with lazy()')
	// Settings → Appearance (Personalize) is itself a lazy screen, so it may use the desktop's item list.
	assert.deepEqual(staticImporters('Desktop'), ['desktop/Personalize.tsx'])
})

test('the Files screen is only loaded lazily; single-file uploads use fileUpload', () => {
	assert.deepEqual(staticImporters('Files'), [])
	assert.match(readFileSync(join(SRC, 'AddFile.tsx'), 'utf8'), /import \{uploadOne\} from '\.\/fileUpload'/)
})
