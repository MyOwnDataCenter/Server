// Phone Back (the gesture and the on-screen button) closes a full-screen terminal or console.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'

import {handOffToOverlay, overlayBackUsesHistory, popstateClosesOverlay, pushOverlayHistory} from '../web/src/overlayHistory.ts'

test('a popstate closes this overlay only when the revealed entry is not ours', () => {
	assert.equal(popstateClosesOverlay(null, 'terminal'), true)
	assert.equal(popstateClosesOverlay(undefined, 'terminal'), true)
	assert.equal(popstateClosesOverlay({}, 'terminal'), true)
	assert.equal(popstateClosesOverlay({omarchyOverlay: 'console'}, 'terminal'), true)
	assert.equal(popstateClosesOverlay({omarchyApp: 'files'}, 'terminal'), true)
	assert.equal(popstateClosesOverlay({omarchyOverlay: 'terminal'}, 'terminal'), false)
	assert.equal(popstateClosesOverlay({omarchyOverlay: 'console'}, 'console'), false)
})

test('the on-screen Back calls history.back only while our entry is still on top', () => {
	assert.equal(overlayBackUsesHistory(false, {omarchyOverlay: 'terminal'}, 'terminal'), true)
	assert.equal(overlayBackUsesHistory(false, {omarchyOverlay: 'console'}, 'console'), true)
	assert.equal(overlayBackUsesHistory(true, {omarchyOverlay: 'terminal'}, 'terminal'), false)
	assert.equal(overlayBackUsesHistory(false, null, 'terminal'), false)
	assert.equal(overlayBackUsesHistory(false, {}, 'terminal'), false)
	assert.equal(overlayBackUsesHistory(false, {omarchyOverlay: 'console'}, 'terminal'), false)
})

test('the full-screen terminal and phone console follow that history, and the embedded one does not push', async () => {
	const terminal = await readFile(new URL('../web/src/Terminal.tsx', import.meta.url), 'utf8')
	const consoleSrc = await readFile(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	for (const src of [terminal, consoleSrc]) {
		assert.match(src, /popstateClosesOverlay\(/)
		assert.match(src, /overlayBackUsesHistory\(/)
		assert.match(src, /pushOverlayHistory\(/)
		assert.match(src, /addEventListener\('popstate'/)
		assert.match(src, /history\.back\(\)/)
	}
	assert.match(terminal, /if \(embedded \|\| inline\) return/)
	assert.match(consoleSrc, /if \(embedded\) return/)
	// A desktop window and a row on the Terminals page close directly: neither pushes an entry.
	const gate = terminal.indexOf('if (embedded || inline) return')
	assert.ok(gate > 0)
	assert.doesNotMatch(terminal.slice(0, gate), /history\.pushState/)
	assert.doesNotMatch(terminal.slice(0, gate), /pushOverlayHistory\(/)
	assert.match(terminal.slice(gate), /pushOverlayHistory\(/)
})

test('a machine hand-off replaces the open entry, and a later open pushes', () => {
	const log = []
	const nav = {
		length: 2,
		state: {modcMembers: [{kind: 'server', id: 'this'}]},
		pushState(state) {
			log.push('push')
			nav.state = state
			nav.length += 1
		},
		replaceState(state) {
			log.push('replace')
			nav.state = state
		},
	}
	const prevHistory = globalThis.history
	const prevLocation = globalThis.location
	globalThis.history = nav
	globalThis.location = {href: 'https://server/#/machines'}
	try {
		nav.state = {modcMembers: [{kind: 'server', id: 'this'}]}
		handOffToOverlay()
		assert.equal(log.at(-1), 'replace')
		assert.equal(typeof nav.state.modcOverlayHandoff, 'string')
		log.length = 0
		pushOverlayHistory('terminal')
		assert.deepEqual(log, ['replace'])
		assert.deepEqual(nav.state, {omarchyOverlay: 'terminal'})
		pushOverlayHistory('terminal')
		assert.deepEqual(log, ['replace'])
		nav.state = {modcMembers: [{kind: 'server', id: 'this'}]}
		handOffToOverlay()
		nav.state = null
		pushOverlayHistory('console')
		assert.equal(log.at(-1), 'push')
		assert.deepEqual(nav.state, {omarchyOverlay: 'console'})
	} finally {
		globalThis.history = prevHistory
		globalThis.location = prevLocation
	}
})
