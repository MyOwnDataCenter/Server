import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createHelper} from '../helper/helper.mjs'

const user = {name: 'chris', uid: 1000, gid: 1000, home: '/home/chris'}

test('the root helper allows instance backups on this account’s Incus project', async () => {
	const calls = []
	const helper = createHelper({
		user,
		run: async (cmd, args) => {
			calls.push([cmd, args])
			return ''
		},
		fs: {access: async () => {}},
	})
	assert.equal(await helper.handle('incus-allow-backups'), 'ok')
	assert.deepEqual(calls, [
		['incus', ['project', 'set', 'user-1000', 'restricted.backups=allow']],
		['incus', ['project', 'set', 'user-1000', 'restricted.snapshots=allow']],
		['incus', ['project', 'set', 'user-1000', 'restricted.devices.proxy=allow']],
	])
})

test('machines-add-lxc allows instance backups on this account’s project', async () => {
	const script = await readFile(new URL('../bin/machines-add-lxc', import.meta.url), 'utf8')
	const block = script.slice(script.indexOf('step "Allowing container backups"'), script.indexOf('if command -v ufw'))
	assert.ok(block.includes('restricted.backups=allow'), 'backups block')
	const t = await mkdtemp(join(os.tmpdir(), 'modc-lxc-backups-'))
	try {
		await writeFile(join(t, 'sudo'), '#!/bin/bash\nexec "$@"\n')
		await writeFile(join(t, 'timeout'), '#!/bin/bash\nshift\nexec "$@"\n')
		await writeFile(join(t, 'incus'), '#!/bin/bash\nprintf \'%s\\n\' "$*" >> "$MODC_INCUS_LOG"\n')
		await chmod(join(t, 'sudo'), 0o755)
		await chmod(join(t, 'timeout'), 0o755)
		await chmod(join(t, 'incus'), 0o755)
		const head = `set -euo pipefail\nUSER_NAME=chris\nok() { echo "OK $*"; }\nstep() { echo "STEP $*"; }\nfail() { echo "FAIL $*" >&2; exit 1; }\n`
		await writeFile(join(t, 'run.sh'), head + block + 'echo REACHED_END\n')
		const log = join(t, 'incus.log')
		const r = spawnSync('bash', [join(t, 'run.sh')], {encoding: 'utf8', env: {...process.env, PATH: `${t}:${process.env.PATH}`, MODC_INCUS_LOG: log}})
		assert.equal(r.status, 0, r.stderr)
		assert.match(r.stdout, /REACHED_END/)
		const incus = await readFile(log, 'utf8')
		assert.match(incus, new RegExp(`project set user-${process.getuid()} restricted\\.backups=allow`))
		assert.match(incus, new RegExp(`project set user-${process.getuid()} restricted\\.snapshots=allow`))
		assert.match(incus, new RegExp(`project set user-${process.getuid()} restricted\\.devices\\.proxy=allow`))
	} finally {
		await rm(t, {recursive: true, force: true})
	}
})
