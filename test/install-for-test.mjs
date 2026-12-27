import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const source = await readFile(new URL('../install.sh', import.meta.url), 'utf8')

export function installTextForTest() {
	return source.replaceAll('/usr/bin/node', process.execPath)
}

export async function installScriptForTest(dir) {
	const path = join(dir, 'install.sh')
	await writeFile(path, installTextForTest(), {mode: 0o755})
	return path
}
