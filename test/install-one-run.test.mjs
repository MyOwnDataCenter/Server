import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

const skip = process.platform !== 'linux' ? 'needs Linux and bash' : false
const script = await readFile(new URL('../install.sh', import.meta.url), 'utf8')
const block = script.slice(script.indexOf('# -- modc-update-start --'), script.indexOf('# -- modc-update-end --'))

// The update functions alone, with stand-ins for omarchy, pacman, uname, pgrep and omarchy-system.
async function run(body, {updateFails = 0, kernelOwned = true, rebootRequired = false, hyprlandDeleted = false} = {}) {
	const dir = await mkdtemp(join(os.tmpdir(), 'install-one-run-'))
	try {
		const bin = join(dir, 'bin')
		const modules = join(dir, 'modules', '6.99.1-arch1-1')
		const state = join(dir, 'state')
		await mkdir(bin)
		await mkdir(modules, {recursive: true})
		await mkdir(state)
		await writeFile(join(modules, 'modules.builtin'), '')
		if (rebootRequired) await writeFile(join(state, 'reboot-required'), '')
		await writeFile(join(dir, 'fails'), String(updateFails))
		const stub = (name, text) => writeFile(join(bin, name), `#!/bin/bash\n${text}\n`).then(() => chmod(join(bin, name), 0o755))
		await stub('omarchy', `printf 'omarchy %s unattended=%s\\n' "$*" "\${OMARCHY_UPDATE_UNATTENDED:-}" >> "${dir}/log"
n=$(cat "${dir}/fails"); if [ "$n" -gt 0 ]; then echo $((n - 1)) > "${dir}/fails"; exit 1; fi; exit 0`)
		await stub('pacman', `[ "$1" = -Qo ] && ${kernelOwned ? 'exit 0' : 'exit 1'}; exit 0`)
		await stub('uname', `echo 6.99.1-arch1-1`)
		await stub('pgrep', hyprlandDeleted ? 'echo 4242' : 'exit 1')
		await stub('readlink', `[ "$1" = /proc/4242/exe ] && { echo '/usr/bin/Hyprland (deleted)'; exit 0; }; exec /usr/bin/readlink "$@"`)
		await stub('omarchy-system', `printf 'omarchy-system %s\\n' "$*" >> "${dir}/log"`)
		const src = `set -euo pipefail\nsay() { printf '==> %s\\n' "$*"; }\n${block}\n${body}\n`
		const r = spawnSync('bash', ['-c', src], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {...process.env, PATH: `${bin}:${process.env.PATH}`, MODC_KERNEL_MODULES_PATH: join(dir, 'modules'), MODC_OMARCHY_STATE: state},
		})
		const log = await readFile(join(dir, 'log'), 'utf8').catch(() => '')
		return {status: r.status, out: r.stdout + r.stderr, log}
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
}

test('the update runs once, with Omarchy’s restart question held back', {skip}, async () => {
	const r = await run('omarchy_update; echo "updated=$UPDATED"')
	assert.equal(r.status, 0, r.out)
	assert.equal(r.log, 'omarchy update unattended=1\n')
	assert.match(r.out, /updated=1/)
})

test('an update that stops held back runs again so it can ask, with a word about the restart', {skip}, async () => {
	const r = await run('omarchy_update', {updateFails: 1})
	assert.equal(r.status, 0, r.out)
	assert.equal(r.log, 'omarchy update unattended=1\nomarchy update unattended=\n')
	assert.match(r.out, /If it offers to restart, choose No/)
})

test('an update that fails both ways is still a failure', {skip}, async () => {
	const r = await run('omarchy_update || echo failed', {updateFails: 2})
	assert.match(r.out, /failed/)
	assert.equal(r.log.split('\n').filter(Boolean).length, 2)
})

test('a restart is needed for a new kernel, when Omarchy says so, or for a new Hyprland', {skip}, async () => {
	assert.match((await run('restart_needed || echo none')).out, /none/)
	assert.match((await run('restart_needed', {kernelOwned: false})).out, /a new kernel/)
	assert.match((await run('restart_needed', {rebootRequired: true})).out, /the system update/)
	assert.match((await run('restart_needed', {hyprlandDeleted: true})).out, /a new Hyprland/)
})

test('the restart is offered at the end, only after an update, and never taken without a yes', {skip}, async () => {
	const none = await run('offer_restart', {kernelOwned: false})
	assert.equal(none.status, 0)
	assert.doesNotMatch(none.out, /Restart/, 'no update this run: nothing to say')

	const after = await run('omarchy_update; offer_restart', {kernelOwned: false})
	assert.equal(after.status, 0, after.out)
	assert.match(after.out, /Restart this computer to finish the update \(a new kernel\)\. My Own Data Center starts by itself afterwards/)
	assert.doesNotMatch(after.log, /omarchy-system/, 'no terminal to answer: no restart')

	const quiet = await run('omarchy_update; offer_restart')
	assert.doesNotMatch(quiet.out, /Restart this computer/, 'an update that needs no restart says nothing')
})
