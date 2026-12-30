import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')
const atLeast = (range) => range.match(/>=\s*(\d+)(?:\.(\d+))?/).slice(1).map((n) => Number(n ?? 0))

test('CONTRIBUTING asks for a Node version the tests and the PDF library can run on', async () => {
	const pdf = JSON.parse(await read('node_modules/pdfjs-dist/package.json'))
	const [pdfMajor, pdfMinor] = atLeast(pdf.engines.node)
	const contributing = await read('CONTRIBUTING.md')
	const asked = /You need Node\.js (\d+)\.(\d+) or newer/.exec(contributing)
	assert.ok(asked, 'CONTRIBUTING.md names a Node.js version with a minor number')
	const [major, minor] = asked.slice(1).map(Number)
	assert.ok(major > pdfMajor || (major === pdfMajor && minor >= pdfMinor), `CONTRIBUTING asks for ${major}.${minor}, lower than pdfjs-dist ${pdf.engines.node}`)
	assert.ok(major > 22 || (major === 22 && minor >= 6), 'the version must have --experimental-strip-types')
	assert.ok(major >= 26, `CONTRIBUTING asks for ${major}.${minor}, older than Node 26`)
})

test('CI, the package, and the installer require Node 26', async () => {
	const pkg = JSON.parse(await read('package.json'))
	assert.equal(pkg.engines.node, '>=26')
	const lock = JSON.parse(await read('package-lock.json'))
	assert.equal(lock.packages[''].engines.node, '>=26')
	for (const file of [
		'.github/workflows/test.yml',
		'.github/workflows/connector.yml',
		'.github/workflows/connector-app.yml',
		'.github/workflows/catalog.yml',
	]) {
		const text = await read(file)
		assert.match(text, /node-version:\s*26\b/, `${file} must run Node 26`)
		assert.doesNotMatch(text, /node-version:\s*22\b/, `${file} still runs Node 22`)
	}
	const install = await read('install.sh')
	const check = /node -e '(process\.exit\(Number\(process\.versions\.node\.split\("\."\)\[0\]\) >= 26 \? 0 : 1\))'/.exec(install)
	assert.ok(check, 'install.sh checks the Node version')
	assert.match(install, /die "Node\.js 26 or newer is required\."/)
	const current = spawnSync(process.execPath, ['-e', check[1]], {encoding: 'utf8'})
	assert.equal(current.status, 0, 'this Node must satisfy the installer check')
	const older = spawnSync(process.execPath, ['-e', check[1].replace('process.versions.node', '"25.9.0"')], {encoding: 'utf8'})
	assert.notEqual(older.status, 0, 'Node 25 must fail the installer check')
	const eol = spawnSync(process.execPath, ['-e', check[1].replace('process.versions.node', '"20.19.0"')], {encoding: 'utf8'})
	assert.notEqual(eol.status, 0, 'Node 20 must fail the installer check')
})
