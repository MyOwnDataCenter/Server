// The installed helper is helper.mjs plus the modules it imports. Copying helper.mjs alone
// leaves firewallReach.mjs behind, and the helper cannot load.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFile, mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = dirname(fileURLToPath(new URL('../helper/helper.mjs', import.meta.url)))
const install = await readFile(new URL('../install.sh', import.meta.url), 'utf8')

test('install.sh copies every helper module beside the installed helper', () => {
	assert.match(install, /sudo install -o root -g root -m 0755 "\$APP\/helper\/helper\.mjs" \/usr\/local\/libexec\/omarchy-server\/helper\.mjs/)
	assert.match(install, /for helper_mod in "\$APP\/helper\/"\*\.mjs; do/)
	assert.match(install, /sudo install -o root -g root -m 0644 "\$helper_mod" "\/usr\/local\/libexec\/omarchy-server\/\$helper_name"/)
})

test('the helper loads only when firewallReach.mjs sits beside it', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'helper-modules-'))
	try {
		await copyFile(join(root, 'helper.mjs'), join(dir, 'helper.mjs'))
		const alone = spawnSync(process.execPath, [join(dir, 'helper.mjs'), 'ping'], {encoding: 'utf8'})
		assert.notEqual(alone.status, 0)
		assert.match(`${alone.stderr}\n${alone.stdout}`, /firewallReach\.mjs/)

		await copyFile(join(root, 'firewallReach.mjs'), join(dir, 'firewallReach.mjs'))
		const paired = spawnSync(process.execPath, [join(dir, 'helper.mjs'), 'ping'], {encoding: 'utf8'})
		assert.equal(paired.status, 2, paired.stderr || paired.stdout)
		assert.match(paired.stderr, /Run this through sudo as the owner of this server/)
		assert.doesNotMatch(`${paired.stderr}\n${paired.stdout}`, /firewallReach\.mjs/)
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
