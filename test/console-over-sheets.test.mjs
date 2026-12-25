import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

// A remote desktop or terminal opened from a machine's page on a phone must cover the page's sheet. Under it,
// the sheet's frosted glass blurs the whole desktop (seen with a joined computer's desktop).
const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
const zOf = (selector) => {
	const at = css.indexOf(`\n${selector} {`)
	assert.ok(at >= 0, `${selector} rule`)
	const body = css.slice(at, css.indexOf('}', at))
	return Number(/z-index:\s*(\d+)/.exec(body)?.[1])
}

test('the remote desktop and terminal sit above sheets and their scrim', () => {
	const consoleZ = zOf('.console')
	assert.ok(consoleZ > zOf('.sheet'), `console ${consoleZ} above sheet ${zOf('.sheet')}`)
	assert.ok(consoleZ > zOf('.scrim'), 'and above the scrim')
	assert.ok(consoleZ < zOf('.toast'), 'toasts still show over it')
})

test('a confirm raised from a full-screen terminal (Start a new session?, Close tab?) shows above it', () => {
	assert.ok(zOf('.scrim.top') > zOf('.console') && zOf('.sheet.top') > zOf('.scrim.top'))
	const ui = readFileSync(new URL('../web/src/ui.tsx', import.meta.url), 'utf8')
	assert.match(ui, /<Sheet open=\{!!pending\} onClose=\{\(\) => finish\(false\)\} label=\{pending\?\.title \?\? 'Confirm'\} top>/)
})

test('a machine page whose machine is missing says so, instead of an empty sheet with only Back', () => {
	const src = readFileSync(new URL('../web/src/screens/Machines.tsx', import.meta.url), 'utf8')
	assert.doesNotMatch(src, /if \(!(machine|c|host)\) return null/)
	assert.match(src, /if \(!host\) return missing\(!swarm\.isPending \|\| swarm\.isError, 'This computer'\)/)
	// A container list that never loads (containers unavailable) still ends the spinner.
	assert.match(src, /containerStatus\.data\?\.available === false, 'This container'/)
	assert.match(src, /isn’t here anymore\./)
	assert.match(src, /role="status" aria-label="Loading"/)
})
