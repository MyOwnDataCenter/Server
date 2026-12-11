import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {keepPageAtTop} from '../web/src/machines/page/openScroll.ts'
import {
	historyHoldsMemberStack,
	memberStackFromHistory,
	memberStackState,
	openMember,
	popMember,
	popSettings,
	pushMember,
	pushSettings,
	settingsBackAction,
} from '../web/src/navStack.ts'

test('opening a machine pushes a drill and a list open starts clean', () => {
	const server = {kind: 'server', id: 'server'}
	const guest = {kind: 'guest', id: 'vm-1'}
	const pushed = pushMember([server], guest)
	assert.deepEqual(pushed, [server, guest])
	assert.equal(pushMember(pushed, guest), pushed)
	assert.deepEqual(popMember(pushed), [server])
	assert.deepEqual(popMember([]), [])
	assert.deepEqual(openMember([server], guest, 'replace'), [guest])
	const kept = [guest]
	assert.equal(openMember(kept, guest, 'replace'), kept)
	assert.deepEqual(openMember([], guest, 'push'), [guest])
})

test('history restores the stack that was pushed, and ignores a broken entry', () => {
	const stack = [{kind: 'server', id: 'server'}, {kind: 'container', id: 'web'}]
	const state = memberStackState(stack)
	assert.equal(historyHoldsMemberStack(state, stack), true)
	assert.deepEqual(memberStackFromHistory(state), stack)
	assert.equal(memberStackFromHistory(null), null)
	assert.equal(memberStackFromHistory({modcMembers: [{kind: 'nope', id: 'x'}]}), null)
	assert.equal(historyHoldsMemberStack({modcMembers: []}, stack), false)
	assert.equal(historyHoldsMemberStack(state, [stack[0]]), false)
})

test('settings back pops a nested page and leaves when that page was opened directly', () => {
	const nested = pushSettings(pushSettings(['main'], 'appearance'), 'omarchy-themes')
	assert.deepEqual(nested, ['main', 'appearance', 'omarchy-themes'])
	assert.equal(settingsBackAction(nested), 'pop')
	assert.deepEqual(popSettings(nested), ['main', 'appearance'])
	const main = ['main']
	assert.equal(pushSettings(main, 'main'), main)
	const direct = ['connect']
	assert.equal(settingsBackAction(direct), 'leave')
	assert.equal(popSettings(direct), direct)
	const settings = readFileSync(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /onBack=\{backPage\}/)
	assert.doesNotMatch(settings, /onBack=\{\(\) => openPage\('main'\)\}/)
	assert.doesNotMatch(settings, /onClick=\{\(\) => openPage\('appearance'\)\}/)
	assert.doesNotMatch(settings, /onClick=\{\(\) => openPage\('main'\)\}/)
	const machines = readFileSync(new URL('../web/src/screens/Machines.tsx', import.meta.url), 'utf8')
	const flat = machines.slice(machines.indexOf('{flat ? ('), machines.indexOf('/* end flat pages */'))
	assert.match(flat, /onBack=\{leaveMember\}/)
	assert.match(machines, /memberStackFromHistory\(history\.state\)/)
	assert.doesNotMatch(flat, /openMember\('server'/)
	assert.doesNotMatch(flat, /openMember\('computer'/)
})

test('a machine page resets scroll when it opens and keeps it when the tab changes', () => {
	const port = {scrollTop: 240}
	keepPageAtTop(true, port)
	assert.equal(port.scrollTop, 0)
	port.scrollTop = 80
	keepPageAtTop(false, port)
	assert.equal(port.scrollTop, 80)
	keepPageAtTop(true, null)
})
