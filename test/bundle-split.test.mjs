import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const SRC = fileURLToPath(new URL('../web/src/', import.meta.url))

function sources(dir) {
	return readdirSync(dir, {withFileTypes: true}).flatMap((e) => {
		const p = join(dir, e.name)
		if (e.isDirectory()) return sources(p)
		return /\.(ts|tsx)$/.test(e.name) ? [p] : []
	})
}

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
	assert.deepEqual(staticImporters('Desktop'), ['desktop/Personalize.tsx'])
})

test('the Files screen is only loaded lazily; single-file uploads use fileUpload', () => {
	assert.deepEqual(staticImporters('Files'), [])
	assert.match(readFileSync(join(SRC, 'AddFile.tsx'), 'utf8'), /import \{uploadOne\} from '\.\/fileUpload'/)
})

test('Home, Apps, the app sheet and the phone app viewer are loaded when they open', () => {
	const app = readFileSync(join(SRC, 'App.tsx'), 'utf8')
	for (const [name, path] of [['Home', './screens/Home'], ['Apps', './screens/Apps'], ['AppSheet', './AppSheet'], ['AppViewer', './AppViewer']]) {
		assert.ok(app.includes(`const ${name} = lazy(() => import('${path}')`), `App.tsx loads ${name} with lazy()`)
	}
	assert.deepEqual(staticImporters('Home'), [])
	assert.deepEqual(staticImporters('AppViewer'), [])
	assert.deepEqual(staticImporters('Apps'), ['desktop/Desktop.tsx', 'screens/Files.tsx', 'screens/Store.tsx'])
	assert.deepEqual(staticImporters('AppSheet'), ['desktop/Desktop.tsx'])
})
