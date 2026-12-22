import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {appOmarchyBackground, appOmarchyColors, cleanOmarchyApp, omarchySyncOf, withAppOmarchyTheme, withOmarchySync} from '../web/src/omarchyAppTheme.ts'
import {SYNCED_PREF_KEYS} from '../web/src/prefsSync.ts'

const desktop = {background: '#1a1b26', foreground: '#c0caf5'}
const gruvbox = {background: '#282828', foreground: '#ebdbb2'}
const groups = [
	{theme: 'tokyo-night', items: [{id: '1111111111111111'}]},
	{theme: 'gruvbox', items: [{id: '2222222222222222'}, {id: '3333333333333333'}]},
]

test('in step with the desktop by default: its theme, colours and background', () => {
	const p = {}
	assert.equal(omarchySyncOf(p), 'desktop')
	assert.equal(appOmarchyColors(p, desktop, {slug: 'gruvbox', colors: gruvbox}), desktop)
	assert.equal(appOmarchyBackground(p, groups), null)
	assert.equal(appOmarchyColors({omarchyTheme: 'gruvbox'}, desktop, {slug: 'gruvbox', colors: gruvbox}), desktop)
	assert.equal(appOmarchyBackground({omarchyTheme: 'gruvbox'}, groups), null)
})

test('standalone: the app keeps its own theme, whatever the desktop has on', () => {
	const p = {omarchySync: 'standalone', omarchyTheme: 'gruvbox'}
	assert.equal(appOmarchyColors(p, desktop, {slug: 'gruvbox', colors: gruvbox}), gruvbox)
	assert.equal(appOmarchyColors(p, desktop, {slug: 'nord', colors: gruvbox}), desktop)
	assert.equal(appOmarchyColors(p, desktop, null), desktop)
	assert.equal(appOmarchyBackground(p, groups), '2222222222222222')
	assert.equal(appOmarchyBackground({...p, omarchyBackground: '3333333333333333'}, groups), '3333333333333333')
	assert.equal(appOmarchyBackground({...p, omarchyTheme: 'nord'}, groups), null)
})

test('switching: standalone starts from the desktop theme; back in step follows the desktop again', () => {
	const start = {theme: 'omarchy', omarchySync: null, omarchyTheme: null, omarchyBackground: null}
	const alone = withOmarchySync(start, 'standalone', 'tokyo-night')
	assert.deepEqual([alone.omarchySync, alone.omarchyTheme], ['standalone', 'tokyo-night'])
	assert.equal(withOmarchySync({...start, omarchyTheme: 'gruvbox'}, 'standalone', 'tokyo-night').omarchyTheme, 'gruvbox')
	const picked = withAppOmarchyTheme({...alone, theme: 'mocha', solidColor: '#112233', omarchyBackground: '1111111111111111'}, 'gruvbox')
	assert.deepEqual([picked.omarchyTheme, picked.theme, picked.pictureTheme, picked.solidColor, picked.omarchyBackground], ['gruvbox', 'omarchy', 'omarchy', null, null])
	const back = withOmarchySync({...picked, omarchyBackground: '2222222222222222'}, 'desktop', 'tokyo-night')
	assert.deepEqual([back.omarchySync, back.omarchyBackground], [null, null])
})

test('only known values are kept, and both are saved per account', () => {
	assert.deepEqual(cleanOmarchyApp({omarchySync: 'standalone', omarchyTheme: 'catppuccin-latte'}), {omarchySync: 'standalone', omarchyTheme: 'catppuccin-latte'})
	assert.deepEqual(cleanOmarchyApp({omarchySync: 'yes', omarchyTheme: '../x'}), {omarchySync: null, omarchyTheme: null})
	assert.deepEqual(cleanOmarchyApp(null), {omarchySync: null, omarchyTheme: null})
	assert.ok(SYNCED_PREF_KEYS.includes('omarchySync') && SYNCED_PREF_KEYS.includes('omarchyTheme'))
})

test('the switch is in Appearance and on the Themes page; standalone never switches the desktop', async () => {
	const src = (f) => readFile(new URL(`../web/src/${f}`, import.meta.url), 'utf8')
	const themes = await src('OmarchyThemes.tsx')
	assert.match(themes, /'Sync with desktop'/)
	assert.match(themes, /'Standalone'/)
	const pick = themes.slice(themes.indexOf('if (standalone) {'), themes.indexOf("const call = themeAction({kind: 'server'"))
	assert.match(pick, /standalone\.onPick\(t\.slug\)/)
	assert.match(pick, /return\n/)
	assert.match(await src('desktop/Personalize.tsx'), /<OmarchySyncSwitch/)
	assert.match(await src('screens/Settings.tsx'), /<OmarchySyncSwitch/)
})
