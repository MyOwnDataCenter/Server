// ws before 8.23.0 queues an unbounded auto-pong reply (CVE-2026-140009).
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

test('the lockfile resolves ws to 8.23.0 or newer', () => {
	const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
	const version = lock.packages?.['node_modules/ws']?.version ?? ''
	const [major, minor, patch] = version.split('.').map(Number)
	assert.equal(Number.isInteger(major) && Number.isInteger(minor) && Number.isInteger(patch), true, version)
	const ok = major > 8 || (major === 8 && (minor > 23 || (minor === 23 && patch >= 0)))
	assert.equal(ok, true, version)
})
