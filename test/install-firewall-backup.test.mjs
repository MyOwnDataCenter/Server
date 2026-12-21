import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const script = await readFile(fileURLToPath(new URL('../install.sh', import.meta.url)), 'utf8')

function extract(name) {
	const m = script.match(new RegExp(`${name}\\(\\) \\{[\\s\\S]*?\\n\\}`, 'm'))
	assert.ok(m, `install.sh must define ${name}()`)
	return m[0]
}

function runBash(body) {
	return new Promise((resolve) => {
		execFile('bash', ['-c', body], {timeout: 15_000}, (error, stdout, stderr) => {
			resolve({code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr)})
		})
	})
}

test('a reinstall writes a new firewall backup and leaves the earlier one unchanged', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'fw-backup-'))
	const rules = join(root, 'ufw')
	const backups = join(root, 'backups')
	await mkdir(rules)
	await writeFile(join(rules, 'user.rules'), 'before-v4\n')
	await writeFile(join(rules, 'user6.rules'), 'before-v6\n')
	await chmod(join(rules, 'user.rules'), 0o644)
	const body = `
set -euo pipefail
${extract('backup_firewall_rules')}
export OMARCHY_FIREWALL_ROOT=${JSON.stringify(rules)}
export OMARCHY_FIREWALL_BACKUP_DIR=${JSON.stringify(backups)}
backup_firewall_rules 20261207T160000Z
`
	try {
		const first = await runBash(body)
		assert.equal(first.code, 0, first.stderr)
		const firstDir = first.stdout.trim()
		assert.equal(await readFile(join(firstDir, 'user.rules'), 'utf8'), 'before-v4\n')
		assert.equal(await readFile(join(firstDir, 'user6.rules'), 'utf8'), 'before-v6\n')
		await writeFile(join(rules, 'user.rules'), 'after-v4\n')
		const second = await runBash(body)
		assert.equal(second.code, 0, second.stderr)
		const secondDir = second.stdout.trim()
		assert.notEqual(secondDir, firstDir)
		assert.equal(await readFile(join(firstDir, 'user.rules'), 'utf8'), 'before-v4\n')
		assert.equal(await readFile(join(secondDir, 'user.rules'), 'utf8'), 'after-v4\n')
		assert.match(script, /Installing again leaves it there and writes a new one/)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('an install with no stored rules still records that fact', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'fw-backup-empty-'))
	const body = `
set -euo pipefail
${extract('backup_firewall_rules')}
export OMARCHY_FIREWALL_ROOT=${JSON.stringify(join(root, 'missing'))}
export OMARCHY_FIREWALL_BACKUP_DIR=${JSON.stringify(join(root, 'backups'))}
backup_firewall_rules 20261207T160000Z
`
	try {
		const run = await runBash(body)
		assert.equal(run.code, 0, run.stderr)
		assert.equal(await readFile(join(run.stdout.trim(), 'none'), 'utf8'), 'No user rules were stored yet.\n')
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})
