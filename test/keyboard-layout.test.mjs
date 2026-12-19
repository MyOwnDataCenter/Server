// The Desktop's keyboard layout is a Settings choice for the whole server. The owner picks it, the
// server compiles its keymap for the Desktop's virtual keyboard, and a phone keyboard presses its keys.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {after, test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {writeAtomic} from '../omarchyd/atomic.mjs'
import {createHyprland} from '../omarchyd/hyprland.mjs'
import {createKeyboardLayout, parseHowToType, parseLayouts, runXkbcli, splitLayoutId} from '../omarchyd/keyboard-layout.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {ALLOWED} from '../server/app.mjs'
import {evdevOfChar, freshStreamKeyboard, noteStreamKeyboard} from '../web/src/consoleHelpers.ts'

const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})
const tempDir = async (name) => {
	const dir = await mkdtemp(join(os.tmpdir(), name))
	tempDirs.push(dir)
	return dir
}

const hasXkbcli = (() => {
	try {
		execFileSync('xkbcli', ['--version'], {stdio: 'ignore'})
		return true
	} catch {
		return false
	}
})()
const hasPython = (() => {
	try {
		execFileSync('python3', ['--version'], {stdio: 'ignore'})
		return true
	} catch {
		return false
	}
})()

const LIST = `models:
- name: pc105
  vendor: Generic
  description: Generic 105-key PC
layouts:
- layout: 'at'
  variant: ''
  brief: 'de'
  description: German (Austria)
  iso639: ['deu']
- layout: 'de'
  variant: ''
  brief: 'de'
  description: German
  iso639: ['deu']
- layout: 'de'
  variant: 'nodeadkeys'
  brief: 'de'
  description: German (no dead keys)
  iso639: ['deu']
- layout: 'us'
  variant: ''
  brief: 'en'
  description: English (US)
  iso639: ['eng']
- layout: 'us'
  variant: 'altgr-intl'
  brief: 'en'
  description: English (US, alt international)
  iso639: ['eng']
- layout: 'de'
  variant: 'T3'
  brief: 'de'
  description: German (T3)
  iso639: ['deu']
- layout: 'us'
  variant: '-intl'
  brief: 'en'
  description: Not a flag
  iso639: ['eng']
options:
- name: caps:none
  description: Caps Lock is disabled
`

// What `xkbcli how-to-type` prints for a few German characters.
const HOW = {
	z: 'keysym: z (0x007a)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n29       AD06      1        German               1       [ ]\n29       AD06      1        German               1       [ Shift Lock ]\n\n=== Access via Compose sequences ===\n\n#  KEYSYM                         KEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n',
	Z: 'keysym: Z (0x005a)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n29       AD06      1        German               2       [ Shift ]\n29       AD06      1        German               2       [ Lock ]\n\n=== Access via Compose sequences ===\n\n#  KEYSYM                         KEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n',
	'@': 'keysym: at (0x0040)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n24       AD01      1        German               3       [ Mod5 LevelThree ]\n24       AD01      1        German               3       [ Lock Mod5 LevelThree ]\n\n=== Access via Compose sequences ===\n\n#  KEYSYM                         KEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n',
	'^': 'keysym: asciicircum (0x005e)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n\n=== Access via Compose sequences ===\n\n#  KEYSYM                         KEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n01 dead_circumflex                49       TLDE      1        German               1       [ ]\n   space                          65       SPCE      1        German               1       [ ]\n---\n02 dead_circumflex                48       AC11      1        German               3       [ Mod5 LevelThree ]\n   space                          65       SPCE      1        German               1       [ ]\n',
	'~': 'keysym: asciitilde (0x007e)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n\n=== Access via Compose sequences ===\n\n#  KEYSYM                         KEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n',
	'#': 'keysym: numbersign (0x0023)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n51       BKSL      1        Austrian             1       [ ]\n',
}

test('the layouts come from xkbcli, US first, with variants', () => {
	const list = parseLayouts(LIST)
	assert.deepEqual(list, [
		{id: 'us', label: 'English (US)'},
		{id: 'at', label: 'German (Austria)'},
		{id: 'de', label: 'German'},
		{id: 'de(nodeadkeys)', label: 'German (no dead keys)'},
		{id: 'us(altgr-intl)', label: 'English (US, alt international)'},
		{id: 'de(T3)', label: 'German (T3)'},
	])
	assert.deepEqual(parseLayouts(''), [])
})

test('only a plain layout name, or a layout with a variant, is accepted', () => {
	assert.deepEqual(splitLayoutId('de'), {layout: 'de', variant: ''})
	assert.deepEqual(splitLayoutId('de(nodeadkeys)'), {layout: 'de', variant: 'nodeadkeys'})
	assert.deepEqual(splitLayoutId('us(altgr-intl)'), {layout: 'us', variant: 'altgr-intl'})
	assert.deepEqual(splitLayoutId('de(T3)'), {layout: 'de', variant: 'T3'})
	for (const bad of ['', 'de nodeadkeys', '../de', 'de(', 'de;id', '-de', 'us(-intl)', 'de(--help)', null, 7, 'x'.repeat(40)]) assert.equal(splitLayoutId(bad), null, String(bad))
})

test('how-to-type output becomes evdev keys', () => {
	assert.deepEqual(parseHowToType(HOW.z), [21, 0])
	assert.deepEqual(parseHowToType(HOW.Z), [21, 1])
	assert.deepEqual(parseHowToType(HOW['@']), [16, 128])
	assert.deepEqual(parseHowToType(HOW['^']), [41, 0, 57])
	assert.equal(parseHowToType(HOW['~']), null)
	assert.deepEqual(parseHowToType(HOW['#']), [43, 0])
	assert.equal(parseHowToType(''), null)
})

// A stand-in for xkbcli that knows the keys above.
function fakeXkbcli({broken = false} = {}) {
	const calls = []
	const run = async (args) => {
		calls.push(args)
		if (broken) return {ok: false, stdout: ''}
		if (args[0] === 'list') return {ok: true, stdout: LIST}
		const layout = args[args.indexOf('--layout') + 1]
		if (args[0] === 'compile-keymap') return {ok: true, stdout: `xkb_keymap {\n// ${layout}\nindicator "Caps Lock" { whichModState = locked; modifiers = Lock; };\n};\n`}
		const cp = Number.parseInt(args.at(-1).slice(2), 16)
		const text = HOW[String.fromCodePoint(cp)]
		return text ? {ok: true, stdout: text} : {ok: true, stdout: 'keysym: x (0x0)\n\n=== Direct access ===\n\nKEYCODE  KEY NAME  LAYOUT   LAYOUT NAME          LEVEL#  MODIFIERS\n'}
	}
	return {run, calls}
}

test('the choice is saved, compiled for the Desktop, and read back after a restart', async () => {
	const root = await tempDir('keyboard-layout-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const fake = fakeXkbcli()
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fake.run})
	await keyboard.load()
	assert.deepEqual(keyboard.snapshot(), {layout: 'us', inUse: 'us', damaged: false, keys: null})
	assert.equal(keyboard.keymapPath(), null)

	const saved = await keyboard.set('de')
	assert.equal(saved.layout, 'de')
	assert.equal(saved.inUse, 'de')
	assert.deepEqual(saved.keys.z, [21, 0])
	assert.deepEqual(saved.keys['@'], [16, 128])
	assert.deepEqual(saved.keys['^'], [41, 0, 57])
	assert.equal(saved.keys['~'], undefined)
	assert.equal(keyboard.keymapPath(), join(dir, 'keymap.xkb'))
	const keymap = await readFile(keyboard.keymapPath(), 'utf8')
	assert.match(keymap, /^xkb_keymap/)
	assert.match(keymap, /indicator "Caps Lock"/)
	assert.deepEqual(fake.calls.find((a) => a[0] === 'compile-keymap'), ['compile-keymap', '--rules', 'evdev', '--model', 'pc105', '--layout', 'de'])

	const again = createKeyboardLayout({file, dir, xkbcli: async () => ({ok: false, stdout: ''})})
	await again.load()
	assert.equal(again.snapshot().inUse, 'de')
	assert.deepEqual(again.snapshot().keys.z, [21, 0])

	await keyboard.set('de(nodeadkeys)')
	assert.deepEqual(fake.calls.findLast((a) => a[0] === 'compile-keymap').slice(-4), ['--layout', 'de', '--variant', 'nodeadkeys'])

	await keyboard.set('us')
	assert.deepEqual(keyboard.snapshot(), {layout: 'us', inUse: 'us', damaged: false, keys: null})
	assert.equal(keyboard.keymapPath(), null)
	await assert.rejects(stat(join(dir, 'keymap.xkb')), {code: 'ENOENT'})
	assert.equal(JSON.parse(await readFile(file, 'utf8')).layout, 'us')
})

test('a layout that is not installed, or does not compile, is refused and the old one stays', async () => {
	const root = await tempDir('keyboard-layout-refuse-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await keyboard.load()
	await keyboard.set('de')
	await assert.rejects(keyboard.set('xx'), /Choose a keyboard layout/)
	await assert.rejects(keyboard.set('de; reboot'), /Choose a keyboard layout/)
	await assert.rejects(keyboard.set(undefined), /Choose a keyboard layout/)
	assert.equal(keyboard.snapshot().layout, 'de')

	const gone = createKeyboardLayout({file: join(root, 'other.json'), dir: join(root, 'other'), xkbcli: fakeXkbcli({broken: true}).run})
	await gone.load()
	assert.deepEqual(await gone.layouts(), [{id: 'us', label: 'English (US)'}])
	await assert.rejects(gone.set('de'), /Choose a keyboard layout/)
	assert.equal(gone.snapshot().layout, 'us')

	// xkbcli lists it, but it will not compile.
	const noCompile = createKeyboardLayout({
		file: join(root, 'third.json'),
		dir: join(root, 'third'),
		xkbcli: async (args) => (args[0] === 'list' ? {ok: true, stdout: LIST} : {ok: false, stdout: ''}),
	})
	await noCompile.load()
	await assert.rejects(noCompile.set('de'), /could not load that keyboard layout/)
	assert.equal(noCompile.snapshot().layout, 'us')
})

test('a failed layout list is not cached, and a successful one is', async () => {
	const root = await tempDir('keyboard-layout-list-')
	let listResult = {ok: false, stdout: ''}
	const lists = []
	const fake = fakeXkbcli()
	const keyboard = createKeyboardLayout({
		file: join(root, 'keyboard-layout.json'),
		dir: join(root, 'keyboard-layout'),
		xkbcli: async (args) => {
			if (args[0] === 'list') {
				lists.push(args)
				return listResult
			}
			return fake.run(args)
		},
	})
	await keyboard.load()
	assert.deepEqual(await keyboard.layouts(), [{id: 'us', label: 'English (US)'}])
	assert.deepEqual(await keyboard.layouts(), [{id: 'us', label: 'English (US)'}])
	assert.equal(lists.length, 2)
	await assert.rejects(keyboard.set('de'), /Choose a keyboard layout/)
	assert.equal(lists.length, 3)
	listResult = {ok: true, stdout: 'layouts:\n'}
	assert.deepEqual(await keyboard.layouts(), [{id: 'us', label: 'English (US)'}])
	assert.equal(lists.length, 4)
	listResult = {ok: true, stdout: LIST}
	const listed = await keyboard.layouts()
	assert.ok(listed.some((l) => l.id === 'de'))
	await keyboard.layouts()
	assert.equal(lists.length, 5)
	await keyboard.set('de')
	assert.equal(lists.length, 5)
	assert.equal(keyboard.snapshot().inUse, 'de')
})

test('a failed save leaves the keymap, the key table, and the layout record together', async () => {
	const root = await tempDir('keyboard-layout-save-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keymapPath = join(dir, 'keymap.xkb')
	const keysPath = join(dir, 'keys.json')
	let failPath = ''
	const write = async (path, content, opts) => {
		if (failPath && path === failPath) {
			failPath = ''
			throw new Error('disk full')
		}
		return writeAtomic(path, content, opts)
	}
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run, write})
	await keyboard.load()
	await keyboard.set('de')
	const keymap = await readFile(keymapPath)
	const keys = await readFile(keysPath, 'utf8')
	const record = await readFile(file, 'utf8')
	assert.match(record, /"layout":"de"/)
	assert.match(keys, /"layout":"de"/)

	failPath = file
	await assert.rejects(keyboard.set('at'), /disk full/)
	assert.deepEqual(await readFile(keymapPath), keymap)
	assert.equal(await readFile(keysPath, 'utf8'), keys)
	assert.equal(await readFile(file, 'utf8'), record)
	assert.equal(keyboard.snapshot().layout, 'de')
	assert.equal(keyboard.snapshot().inUse, 'de')
	assert.deepEqual(keyboard.snapshot().keys.z, [21, 0])
	assert.equal(keyboard.keymapPath(), keymapPath)
	assert.match(keymap.toString('utf8'), /\/\/ de/)

	failPath = keysPath
	await assert.rejects(keyboard.set('at'), /disk full/)
	assert.deepEqual(await readFile(keymapPath), keymap)
	assert.equal(await readFile(keysPath, 'utf8'), keys)
	assert.equal(keyboard.snapshot().inUse, 'de')

	failPath = file
	await assert.rejects(keyboard.set('us'), /disk full/)
	assert.deepEqual(await readFile(keymapPath), keymap)
	assert.equal(keyboard.snapshot().inUse, 'de')
	assert.equal(keyboard.keymapPath(), keymapPath)

	const again = createKeyboardLayout({file, dir, xkbcli: async () => ({ok: false, stdout: ''})})
	await again.load()
	assert.equal(again.snapshot().inUse, 'de')
	assert.deepEqual(again.snapshot().keys.z, [21, 0])

	const freshFile = join(root, 'fresh.json')
	const freshDir = join(root, 'fresh')
	failPath = freshFile
	const fresh = createKeyboardLayout({file: freshFile, dir: freshDir, xkbcli: fakeXkbcli().run, write})
	await fresh.load()
	await assert.rejects(fresh.set('de'), /disk full/)
	assert.equal(fresh.snapshot().layout, 'us')
	assert.equal(fresh.snapshot().inUse, 'us')
	assert.equal(fresh.keymapPath(), null)
	await assert.rejects(stat(join(freshDir, 'keymap.xkb')), {code: 'ENOENT'})
	await assert.rejects(stat(join(freshDir, 'keys.json')), {code: 'ENOENT'})
	await assert.rejects(stat(freshFile), {code: 'ENOENT'})
})

test('load accepts a keymap and key table only when they are the saved layout', async () => {
	const root = await tempDir('keyboard-layout-match-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keymapPath = join(dir, 'keymap.xkb')
	const keysPath = join(dir, 'keys.json')
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await keyboard.load()
	await keyboard.set('de')
	const keymap = await readFile(keymapPath)
	const keys = await readFile(keysPath, 'utf8')
	await writeFile(join(dir, '.stream-abcdef.xkb'), 'xkb_keymap { leftover };\n')

	await writeFile(keymapPath, 'xkb_keymap { other };\n')
	const wrongKeymap = createKeyboardLayout({file, dir, xkbcli: async () => ({ok: false, stdout: ''})})
	await wrongKeymap.load()
	assert.equal(wrongKeymap.snapshot().layout, 'de')
	assert.equal(wrongKeymap.snapshot().inUse, 'us')
	assert.equal(wrongKeymap.snapshot().keys, null)
	assert.equal(wrongKeymap.keymapPath(), null)
	await assert.rejects(stat(join(dir, '.stream-abcdef.xkb')), {code: 'ENOENT'})

	await writeFile(keymapPath, keymap)
	const parsed = JSON.parse(keys)
	parsed.layout = 'at'
	await writeFile(keysPath, `${JSON.stringify(parsed)}\n`)
	const wrongKeys = createKeyboardLayout({file, dir})
	await wrongKeys.load()
	assert.equal(wrongKeys.snapshot().layout, 'de')
	assert.equal(wrongKeys.snapshot().inUse, 'us')
	assert.equal(wrongKeys.keymapPath(), null)

	await writeFile(keysPath, '{"z":[21,0]}\n')
	const raw = createKeyboardLayout({file, dir})
	await raw.load()
	assert.equal(raw.snapshot().inUse, 'us')
	assert.equal(raw.keymapPath(), null)

	await writeFile(keysPath, keys)
	const restored = createKeyboardLayout({file, dir})
	await restored.load()
	assert.equal(restored.snapshot().inUse, 'de')
	assert.deepEqual(restored.snapshot().keys.z, [21, 0])

	await keyboard.set('us')
	assert.equal(keyboard.keymapPath(), null)
	await writeFile(keymapPath, keymap)
	await writeFile(keysPath, keys)
	const us = createKeyboardLayout({file, dir})
	await us.load()
	assert.deepEqual(us.snapshot(), {layout: 'us', inUse: 'us', damaged: false, keys: null})
	assert.equal(us.keymapPath(), null)
})

test('a leftover stream keymap that cannot be removed does not stop startup', async () => {
	const root = await tempDir('keyboard-layout-sweep-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await keyboard.load()
	await keyboard.set('de')
	await mkdir(join(dir, '.stream-abcdef.xkb'))
	const again = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await again.load()
	assert.equal(again.snapshot().inUse, 'de')
	assert.equal((await stat(join(dir, '.stream-abcdef.xkb'))).isDirectory(), true)
})

test('an open stream keeps the keymap it started with', async () => {
	const root = await tempDir('keyboard-layout-stream-copy-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await keyboard.load()
	await keyboard.set('de')
	const open = await keyboard.streamKeyboard()
	assert.notEqual(open.path, join(dir, 'keymap.xkb'))
	assert.match(await readFile(open.path, 'utf8'), /\/\/ de/)
	assert.deepEqual(open.keys.z, [21, 0])
	await keyboard.set('at')
	assert.match(await readFile(open.path, 'utf8'), /\/\/ de/)
	assert.match(await readFile(join(dir, 'keymap.xkb'), 'utf8'), /\/\/ at/)
	const at = await keyboard.streamKeyboard()
	assert.match(await readFile(at.path, 'utf8'), /\/\/ at/)
	assert.notEqual(at.path, open.path)
	await keyboard.set('us')
	assert.equal(keyboard.keymapPath(), null)
	assert.match(await readFile(open.path, 'utf8'), /\/\/ de/)
	const us = await keyboard.streamKeyboard()
	assert.equal(us.path, null)
	assert.equal(us.keys, null)
	await open.release()
	await at.release()
	await assert.rejects(stat(open.path), {code: 'ENOENT'})
	await assert.rejects(stat(at.path), {code: 'ENOENT'})

	await keyboard.set('de')
	await chmod(join(dir, 'keymap.xkb'), 0)
	const denied = await keyboard.streamKeyboard()
	assert.equal(denied.path, null)
	assert.equal(denied.keys, null)
	assert.deepEqual(await readdir(dir).then((names) => names.filter((name) => name.startsWith('.stream-'))), [])
	await chmod(join(dir, 'keymap.xkb'), 0o600)
})

test('when the saved layout cannot be loaded, the Desktop falls back to US and says so', async () => {
	const root = await tempDir('keyboard-layout-fallback-')
	const file = join(root, 'keyboard-layout.json')
	const dir = join(root, 'keyboard-layout')
	const keyboard = createKeyboardLayout({file, dir, xkbcli: fakeXkbcli().run})
	await keyboard.load()
	await keyboard.set('de')

	await rm(join(dir, 'keymap.xkb'))
	const missing = createKeyboardLayout({file, dir})
	await missing.load()
	assert.equal(missing.snapshot().layout, 'de')
	assert.equal(missing.snapshot().inUse, 'us')
	assert.equal(missing.snapshot().keys, null)
	assert.equal(missing.keymapPath(), null)

	await writeFile(file, '{"layout": "no way"}')
	const damaged = createKeyboardLayout({file, dir})
	await damaged.load()
	assert.deepEqual(damaged.snapshot(), {layout: 'us', inUse: 'us', damaged: true, keys: null})
})

test('a stream keeps the key table from when it connected', () => {
	const fresh = freshStreamKeyboard()
	assert.deepEqual(fresh, {ready: false, keys: null})
	assert.deepEqual(noteStreamKeyboard(fresh, {type: 'keyboard', keys: null}), {ready: true, keys: null})
	const de = noteStreamKeyboard(freshStreamKeyboard(), {type: 'keyboard', keys: {z: [21, 0]}})
	assert.equal(de.ready, true)
	assert.deepEqual(de.keys.z, [21, 0])
	assert.equal(noteStreamKeyboard(de, {type: 'meta', width: 1}), de)
	assert.equal(noteStreamKeyboard(de, null), de)
	const next = noteStreamKeyboard(freshStreamKeyboard(), {type: 'keyboard', keys: {y: [44, 0]}})
	assert.deepEqual(next.keys.y, [44, 0])
	assert.equal(de.keys.z[0], 21)
	assert.equal(noteStreamKeyboard(fresh, {type: 'keyboard', keys: 7}).keys, null)
	assert.equal(noteStreamKeyboard(fresh, {type: 'keyboard', keys: []}).keys, null)
})

test('a phone types the keys of the chosen layout, and US without one', () => {
	const keys = {z: [21, 0], Z: [21, 1], '@': [16, 128], '^': [41, 0, 57]}
	assert.deepEqual(evdevOfChar('z', keys), {code: 21, mods: 0})
	assert.deepEqual(evdevOfChar('Z', keys), {code: 21, mods: 1})
	assert.deepEqual(evdevOfChar('@', keys), {code: 16, mods: 128})
	assert.deepEqual(evdevOfChar('^', keys), {code: 41, mods: 0, then: 57})
	assert.deepEqual(evdevOfChar('\n', keys), {code: 28, mods: 0})
	assert.equal(evdevOfChar('ü', keys), null)
	assert.equal(evdevOfChar('constructor', keys), null)
	assert.deepEqual(evdevOfChar('y'), {code: 21, mods: 0})
	assert.deepEqual(evdevOfChar('@', null), {code: 3, mods: 1})
})

test('the layouts in this machine’s XKB data compile and type German', {skip: !hasXkbcli && 'xkbcli is not installed'}, async () => {
	const root = await tempDir('keyboard-layout-real-')
	const keyboard = createKeyboardLayout({file: join(root, 'keyboard-layout.json'), dir: join(root, 'keyboard-layout'), xkbcli: runXkbcli})
	await keyboard.load()
	const layouts = await keyboard.layouts()
	assert.equal(layouts[0].id, 'us')
	assert.ok(layouts.some((l) => l.id === 'de'))
	const saved = await keyboard.set('de')
	const {keys} = saved
	assert.deepEqual(keys.z, [21, 0])
	assert.deepEqual(keys.y, [44, 0])
	assert.deepEqual(keys['ü'], [26, 0])
	assert.deepEqual(keys['Ö'], [39, 1])
	assert.deepEqual(keys['"'], [3, 1])
	assert.deepEqual(keys['@'], [16, 128])
	assert.deepEqual(keys['|'], [86, 128])
	assert.deepEqual(keys['€'], [18, 128])
	assert.deepEqual(keys['^'], [41, 0, 57])
	assert.deepEqual(keys[' '], [57, 0])
	// The upstream Caps Lock indicator is part of every compiled keymap.
	const keymap = await readFile(keyboard.keymapPath(), 'utf8')
	assert.match(keymap, /indicator\s+\d+\s*=\s*"Caps Lock"\s*;/)
	assert.match(keymap, /indicator\s+"Caps Lock"\s*\{[^}]*modifiers\s*=\s*Lock\s*;/)
	assert.ok(keymap.length < 200 * 1024)
	await assert.rejects(keyboard.set('no-such-layout'), /Choose a keyboard layout/)
})

test('the Python capture reads the keymap file, and falls back to US', {skip: !hasPython && 'python3 is not installed'}, async () => {
	const root = await tempDir('keyboard-layout-py-')
	const file = join(root, 'test.xkb')
	await writeFile(file, 'xkb_keymap { test };')
	const script = fileURLToPath(new URL('../omarchyd/hypr-stream.py', import.meta.url))
	const code = [
		'import importlib.util, os, sys',
		'spec = importlib.util.spec_from_file_location("hs", sys.argv[1])',
		'hs = importlib.util.module_from_spec(spec); spec.loader.exec_module(hs)',
		'os.environ["OMARCHY_SERVER_XKB_KEYMAP"] = sys.argv[2]',
		'assert hs.virtual_keymap() == "xkb_keymap { test };"',
		'os.environ["OMARCHY_SERVER_XKB_KEYMAP"] = sys.argv[2] + ".missing"',
		'assert hs.virtual_keymap() == hs.US_XKB_KEYMAP',
		'open(sys.argv[2], "wb").write(b"\\xff\\xfe")',
		'os.environ["OMARCHY_SERVER_XKB_KEYMAP"] = sys.argv[2]',
		'assert hs.virtual_keymap() == hs.US_XKB_KEYMAP',
		'del os.environ["OMARCHY_SERVER_XKB_KEYMAP"]',
		'assert hs.virtual_keymap() == hs.US_XKB_KEYMAP',
	].join('\n')
	execFileSync('python3', ['-B', '-I', '-c', code, script, file], {stdio: 'pipe'})
})

const hasGcc = (() => {
	try {
		execFileSync('gcc', ['--version'], {stdio: 'ignore'})
		return true
	} catch {
		return false
	}
})()

test('the native capture reads the keymap file, and keeps its US keymap when it cannot', {skip: !hasGcc && 'gcc is not installed'}, async () => {
	const source = await readFile(new URL('../omarchyd/hypr-rail-capture.c', import.meta.url), 'utf8')
	assert.match(source, /const char \*keymap = virtual_keymap\(\);/)
	assert.doesNotMatch(source, /write_all\(kfd, US_XKB_KEYMAP/)
	const fn = source.match(/\/\* The keymap in OMARCHY_SERVER_XKB_KEYMAP[\s\S]*?\nstatic const char \*virtual_keymap\(void\) \{[\s\S]*?\n\}\n/)
	assert.ok(fn, 'expected virtual_keymap in hypr-rail-capture.c')
	const root = await tempDir('keyboard-layout-c-')
	const program = join(root, 'check.c')
	await writeFile(program, `#include <stdbool.h>\n#include <stdio.h>\n#include <stdlib.h>\n#include <string.h>\nstatic const char *US_XKB_KEYMAP = "us";\n${fn[0]}\nint main(void) { puts(virtual_keymap()); return 0; }\n`)
	execFileSync('gcc', ['-Wall', '-Werror', '-o', join(root, 'check'), program], {stdio: 'pipe'})
	const run = (path) => execFileSync(join(root, 'check'), {env: path === null ? {} : {OMARCHY_SERVER_XKB_KEYMAP: path}, stdio: 'pipe'}).toString().trim()
	const keymap = join(root, 'de.xkb')
	await writeFile(keymap, 'xkb_keymap { de };')
	assert.equal(run(keymap), 'xkb_keymap { de };')
	assert.equal(run(join(root, 'missing.xkb')), 'us')
	assert.equal(run(''), 'us')
	assert.equal(run(null), 'us')
	await writeFile(keymap, '')
	assert.equal(run(keymap), 'us')
	await writeFile(keymap, 'x'.repeat(300 * 1024))
	assert.equal(run(keymap), 'us')
})

test('a stream gets the chosen keymap, and nothing the server was started with decides it', async () => {
	const dir = await tempDir('keyboard-layout-stream-')
	await writeFile(join(dir, 'wayland-1'), '')
	await mkdir(join(dir, 'hypr', 'sig123'), {recursive: true})
	await writeFile(join(dir, 'hypr', 'sig123', '.socket.sock'), '')
	const monitors = [{id: 0, name: 'eDP-1', x: 0, y: 0, width: 1920, height: 1200, scale: 1, refreshRate: 60, dpmsStatus: true, activeWorkspace: {id: 1}}]
	const clients = [{address: '0x55a1b2c3d4e0', title: 'Chrome', class: 'chromium', workspace: {id: 1}, at: [10, 10], size: [1200, 800], mapped: true, floating: false, fullscreen: false, pid: 1234}]
	const spawned = []
	const sent = []
	const outside = process.env.OMARCHY_SERVER_XKB_KEYMAP
	process.env.OMARCHY_SERVER_XKB_KEYMAP = '/outside/keymap.xkb'
	try {
		let keymap = null
		const hypr = createHyprland({
			dataDir: join(dir, 'data'),
			runtimeDir: dir,
			vaapiDevice: join(dir, 'wayland-1'),
			keymapFile: () => keymap,
			async exec(cmd, args) {
				if (cmd === 'ffmpeg' || cmd === 'python3') return {ok: true, stdout: 'ok', stderr: ''}
				if (cmd === 'hyprctl' && args[0] === 'monitors') return {ok: true, stdout: JSON.stringify(monitors), stderr: ''}
				if (cmd === 'hyprctl' && args[0] === 'clients') return {ok: true, stdout: JSON.stringify(clients), stderr: ''}
				return {ok: false, stdout: '', stderr: 'unknown'}
			},
			spawnImpl(cmd, args, options) {
				const child = new EventEmitter()
				child.stdin = new PassThrough()
				child.stdout = new PassThrough()
				child.stderr = new PassThrough()
				child.kill = () => {}
				spawned.push({cmd, args, env: options?.env, child})
				return child
			},
		})
		const attach = async () => {
			const ws = new EventEmitter()
			ws.OPEN = 1
			ws.readyState = 1
			ws.bufferedAmount = 0
			ws.send = (data) => {
				if (typeof data === 'string') sent.push(JSON.parse(data))
			}
			ws.close = () => {
				ws.readyState = 3
			}
			await hypr.attachStream(ws, {mode: 'window', address: '0x55a1b2c3d4e0', fps: 60, bitrate: 10000})
			ws.emit('close')
			return spawned.findLast((s) => s.args.includes('--mode')).env
		}
		assert.equal('OMARCHY_SERVER_XKB_KEYMAP' in (await attach()), false)
		assert.deepEqual(sent.findLast((m) => m.type === 'keyboard'), {type: 'keyboard', keys: null})
		let released = 0
		keymap = {path: '/data/keyboard-layout/keymap.xkb', keys: {z: [21, 0]}, release: () => {
			released++
		}}
		assert.equal((await attach()).OMARCHY_SERVER_XKB_KEYMAP, '/data/keyboard-layout/keymap.xkb')
		assert.deepEqual(sent.findLast((m) => m.type === 'keyboard'), {type: 'keyboard', keys: {z: [21, 0]}})
		assert.equal(released, 0, 'the keymap stays while the capture process is still running')
		spawned.findLast((s) => s.args.includes('--mode')).child.emit('exit', null, 'SIGTERM')
		assert.equal(released, 1)
		assert.equal('keyboardLayout' in (await hypr.procedures['hyprland.status'].run()), false)
	} finally {
		if (outside === undefined) delete process.env.OMARCHY_SERVER_XKB_KEYMAP
		else process.env.OMARCHY_SERVER_XKB_KEYMAP = outside
	}
})

test('every account reads the Desktop keyboard layout, and only the owner changes it', async () => {
	assert.equal(ALLOWED['system.keyboardLayout'], 'query')
	assert.equal(ALLOWED['system.keyboardLayouts'], 'query')
	assert.equal(ALLOWED['system.setKeyboardLayout'], 'mutation')
	const root = await tempDir('keyboard-layout-auth-')
	const home = join(root, 'home')
	const data = join(root, 'data')
	await mkdir(join(home, 'Documents'), {recursive: true})
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	const d = await startOmarchyd({port: 0, dataDir: data, home, updaterOptions: {autoCheck: false, installerCheck: true}, keyboardOptions: {xkbcli: fakeXkbcli().run}})
	const call = async (kind, path, input, headers) => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...headers}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		return {status: r.status, body: await r.json()}
	}
	const login = async (userId) => {
		const r = await call('mutation', 'user.loginNative', {userId, password: 'correct horse', client: {id: 't'}})
		assert.equal(r.status, 200)
		return {authorization: `Bearer ${r.body.result.data.accessToken}`}
	}
	try {
		const member = await login('member')
		const owner = await login('owner')
		assert.equal((await call('mutation', 'system.setKeyboardLayout', {layout: 'de'}, member)).status, 403)
		const before = await call('query', 'system.keyboardLayout', undefined, member)
		assert.equal(before.status, 200)
		assert.equal(before.body.result.data.layout, 'us')
		assert.equal((await call('query', 'system.keyboardLayouts', undefined, member)).body.result.data[0].id, 'us')
		assert.equal((await call('mutation', 'system.setKeyboardLayout', {layout: 'nope'}, owner)).status, 400)
		const saved = await call('mutation', 'system.setKeyboardLayout', {layout: 'de'}, owner)
		assert.equal(saved.status, 200)
		assert.equal(saved.body.result.data.inUse, 'de')
		const after = await call('query', 'system.keyboardLayout', undefined, member)
		assert.deepEqual(after.body.result.data.keys.z, [21, 0])
	} finally {
		await d.close()
	}
})

test('Settings has the Desktop keyboard choice, for the owner, in More settings', async () => {
	const settings = await readFile(new URL('../web/src/screens/ServerSettings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /<DesktopKeyboard \/>/)
	const view = await readFile(new URL('../web/src/DesktopKeyboard.tsx', import.meta.url), 'utf8')
	assert.match(view, /isOwner\(user\.data\)/)
	assert.match(view, /system\.setKeyboardLayout/)
	assert.match(view, /refresh: \['system\.keyboardLayout'\]/)
	assert.match(view, /label="Desktop keyboard"/)
	assert.doesNotMatch(view, /[Cc]onsole|VNC/)
	const save = await readFile(new URL('../web/src/screens/formSheet.tsx', import.meta.url), 'utf8')
	assert.match(save, /invalidateQueries\(\{queryKey: \[key\]\}\)/)
	const phone = await readFile(new URL('../web/src/HyprlandView.tsx', import.meta.url), 'utf8')
	assert.match(phone, /streamKeyboardRef\.current = freshStreamKeyboard\(\)/)
	assert.match(phone, /streamKeyboardRef\.current = noteStreamKeyboard\(streamKeyboardRef\.current, msg\)/)
	assert.equal(phone.match(/streamKeyboardRef\.current =/g)?.length, 2)
	assert.match(phone, /evdevOfChar\(ch, table\.keys\)/)
	assert.match(phone, /if \(!table\.ready\) return/)
	assert.doesNotMatch(phone, /useKeyboardLayout|keyboardLayout\.data/)
	assert.match(phone, /IntlBackslash: 86/)
	assert.match(phone, /getModifierState\('AltGraph'\)/)
})
