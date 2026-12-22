import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {HOLIDAY_THEME, holidayActive, inChristmasWindow} from '../web/src/holiday.ts'
import {flakeCount, makeFlake, stepFlake} from '../web/src/snowflakes.ts'
import {SYNCED_PREF_KEYS} from '../web/src/prefsSync.ts'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const day = (y, m, d, h = 12) => new Date(y, m - 1, d, h)

test('the window runs from a week before Christmas to a week after, in local time', () => {
	assert.equal(inChristmasWindow(day(2026, 12, 17, 23)), false)
	assert.equal(inChristmasWindow(day(2026, 12, 18, 0)), true)
	assert.equal(inChristmasWindow(day(2026, 12, 25)), true)
	assert.equal(inChristmasWindow(day(2026, 12, 31, 23)), true)
	assert.equal(inChristmasWindow(day(2027, 1, 1, 23)), true)
	assert.equal(inChristmasWindow(day(2027, 1, 2, 0)), false)
	assert.equal(inChristmasWindow(day(2027, 7, 4)), false)
	assert.equal(inChristmasWindow(day(2027, 11, 30)), false)
})

test('it only shows for accounts that said yes, and only in the window', () => {
	const christmas = day(2026, 12, 21)
	assert.equal(holidayActive({holidayTheme: 'on'}, christmas), true)
	assert.equal(holidayActive({holidayTheme: 'off'}, christmas), false)
	assert.equal(holidayActive({holidayTheme: null}, christmas), false, 'not asked yet is not a yes')
	assert.equal(holidayActive({}, christmas), false)
	assert.equal(holidayActive(null, christmas), false)
	assert.equal(holidayActive({holidayTheme: 'on'}, day(2027, 3, 1)), false)
})

test('the choice is synced per account, and the look is painted over the saved theme', () => {
	assert.ok(SYNCED_PREF_KEYS.includes('holidayTheme'))
	const ui = read('web/src/ui.tsx')
	assert.match(ui, /p\?\.holidayTheme === 'on' \|\| p\?\.holidayTheme === 'off' \? p\.holidayTheme : null/, 'anything else reads as not asked')
	assert.match(ui, /if \(holidayActive\(p\)\) \{\s*root\.dataset\.theme = HOLIDAY_THEME/)
	// The server keeps the account's theme list as it was: christmas isn't a theme you can pick.
	assert.doesNotMatch(read('server/app.mjs').match(/THEME_IDS = [^\n]+/)[0], /christmas/)
})

test('the theme has its own colours, no pictures, and its words read', () => {
	const css = read('web/src/styles.css')
	const block = css.match(/\[data-theme='christmas'\] \{([^}]+)\}/)
	assert.ok(block, `a [data-theme='${HOLIDAY_THEME}'] block`)
	for (const v of ['--bg', '--fg', '--muted', '--card', '--red', '--green', '--yellow']) assert.match(block[1], new RegExp(`${v}:`))
	assert.match(css, /\.holiday-snow \{[^}]*pointer-events: none/)
	assert.doesNotMatch(css + read('web/src/HolidayPrompt.tsx'), /santa/i, 'no Santa')
})

test('snow is gentle: a sensible number of flakes that fall, sway and start again at the top', () => {
	assert.equal(flakeCount(10, 10), 18)
	assert.equal(flakeCount(390, 844), 22)
	assert.equal(flakeCount(3840, 2160), 110)
	let seed = 1
	const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
	const f = makeFlake(400, 800, rand)
	assert.ok(f.r >= 0.8 && f.r <= 3.2)
	assert.ok(f.alpha > 0.3 && f.alpha <= 0.85)
	const next = stepFlake(f, 1, 0, 400, 800, rand)
	assert.ok(next.y > f.y, 'falls')
	assert.ok(Math.abs(next.x - f.x) <= f.drift + 1e-9, 'sways only a little')
	const gone = stepFlake({...f, y: 900}, 0.1, 0, 400, 800, rand)
	assert.ok(gone.y < 0, 'starts again above the top')
	const snow = read('web/src/Snow.tsx')
	assert.match(snow, /prefers-reduced-motion: reduce/, 'no snow for people who ask for less motion')
	assert.match(snow, /visibilitychange|document\.hidden/, 'rests while the page is out of sight')
})

test('the snow is drawn in the background layer, never over words', () => {
	assert.match(read('web/src/ui.tsx'), /className="backdrop"[\s\S]{0,400}\{holiday && <Snow \/>\}/)
	assert.match(read('web/src/desktop/Desktop.tsx'), /desk-wall holiday-wall\"[^>]*>\s*<Snow \/>/)
	assert.doesNotMatch(read('web/src/App.tsx'), /<Snow/)
})

test('everyone is asked once after the update, and can change it in Settings', () => {
	const prompt = read('web/src/HolidayPrompt.tsx')
	assert.match(prompt, /Do you want the holiday special theme\?/)
	assert.match(prompt, /setPrefs\(\{\.\.\.prefs, holidayTheme: choice\}\)/)
	assert.match(prompt, /onClick=\{\(\) => answer\('on'\)\}/)
	assert.match(prompt, /onClick=\{\(\) => answer\('off'\)\}/)
	const app = read('web/src/App.tsx')
	assert.match(app, /<HolidayPrompt ready=\{whatsNewDone\}/, 'after What’s new, not on top of it')
	const settings = read('web/src/screens/Settings.tsx')
	assert.match(settings, /label="Holiday special theme"/)
	assert.match(settings, /holidayTheme: on \? 'on' : 'off'/)
})
