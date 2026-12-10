// The Desktop's virtual keyboard can use the host's layout instead of US.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {evdevOfChar, keysymOfChar} from '../web/src/consoleHelpers.ts'

test('German phone typing presses the German keys', () => {
	assert.deepEqual(evdevOfChar('z', 'de'), {code: 21, mods: 0})
	assert.deepEqual(evdevOfChar('y', 'de'), {code: 44, mods: 0})
	assert.deepEqual(evdevOfChar('ü', 'de'), {code: 26, mods: 0})
	assert.deepEqual(evdevOfChar('Ö', 'de'), {code: 39, mods: 1})
	assert.deepEqual(evdevOfChar('"', 'de'), {code: 3, mods: 1})
	assert.deepEqual(evdevOfChar('@', 'de'), {code: 16, mods: 128})
	assert.deepEqual(evdevOfChar('|', 'de'), {code: 86, mods: 128})
	assert.deepEqual(evdevOfChar('^', 'de'), {code: 41, mods: 0, then: 57})
	assert.deepEqual(evdevOfChar('\n', 'de'), {code: 28, mods: 0})
})

test('US stays the default', () => {
	assert.deepEqual(evdevOfChar('y'), {code: 21, mods: 0})
	assert.deepEqual(evdevOfChar('@', 'us'), {code: 3, mods: 1})
	assert.equal(evdevOfChar('ü'), null)
})

test('the euro sign uses the keysym that keymaps name', () => {
	assert.equal(keysymOfChar('€'), 0x20ac)
})

const hasPython = (() => {
	try {
		execFileSync('python3', ['--version'], {stdio: 'ignore'})
		return true
	} catch {
		return false
	}
})()

test('the Python capture reads the keymap file, and falls back to US', {skip: !hasPython}, () => {
	const dir = mkdtempSync(join(tmpdir(), 'keymap-'))
	try {
		const file = join(dir, 'test.xkb')
		writeFileSync(file, 'xkb_keymap { test };')
		const script = fileURLToPath(new URL('../omarchyd/hypr-stream.py', import.meta.url))
		const code = [
			'import importlib.util, os, sys',
			'spec = importlib.util.spec_from_file_location("hs", sys.argv[1])',
			'hs = importlib.util.module_from_spec(spec); spec.loader.exec_module(hs)',
			'os.environ["OMARCHY_SERVER_XKB_KEYMAP"] = sys.argv[2]',
			'assert hs.virtual_keymap() == "xkb_keymap { test };"',
			'os.environ["OMARCHY_SERVER_XKB_KEYMAP"] = sys.argv[2] + ".missing"',
			'assert hs.virtual_keymap() == hs.US_XKB_KEYMAP',
			'del os.environ["OMARCHY_SERVER_XKB_KEYMAP"]',
			'assert hs.virtual_keymap() == hs.US_XKB_KEYMAP',
		].join('\n')
		execFileSync('python3', ['-B', '-c', code, script, file], {stdio: 'pipe'})
	} finally {
		rmSync(dir, {recursive: true, force: true})
	}
})
