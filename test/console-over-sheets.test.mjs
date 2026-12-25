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

test('a machine page whose machine is missing says so, instead of an empty sheet with only Back', () => {
	const src = readFileSync(new URL('../web/src/screens/Machines.tsx', import.meta.url), 'utf8')
	assert.doesNotMatch(src, /if \(!(machine|c|host)\) return null/)
	assert.match(src, /if \(!host\) return missing\(swarm\.isSuccess, 'This computer'\)/)
	assert.match(src, /isn’t here anymore\./)
	assert.match(src, /role="status" aria-label="Loading"/)
})
