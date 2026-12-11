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
	settingsStackStart,
	showBackButton,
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
	assert.match(settings, /onBack=\{nestedBack\}/)
	assert.doesNotMatch(settings, /onBack=\{\(\) => openPage\('main'\)\}/)
	assert.doesNotMatch(settings, /onClick=\{\(\) => openPage\('appearance'\)\}/)
	assert.doesNotMatch(settings, /onClick=\{\(\) => openPage\('main'\)\}/)
	const machines = readFileSync(new URL('../web/src/screens/Machines.tsx', import.meta.url), 'utf8')
	const flat = machines.slice(machines.indexOf('{flat ? ('), machines.indexOf('/* end flat pages */'))
	assert.match(flat, /headerBack=\{false\}/)
	const computer = flat.slice(flat.indexOf('<ComputerMachinePage'), flat.indexOf('</DesktopShell>'))
	const vm = flat.slice(flat.indexOf('<VmMachinePage'), flat.indexOf('</DesktopShell>', flat.indexOf('<VmMachinePage')))
	assert.doesNotMatch(computer, /onBack=/)
	assert.doesNotMatch(vm, /onBack=/)
	assert.match(machines, /desk \? \[\] : \(memberStackFromHistory\(history\.state\) \?\? \[\]\)/)
	const leaveAt = machines.indexOf('const leaveMember')
	const dropAt = machines.indexOf('const dropMember')
	const leave = machines.slice(leaveAt, dropAt)
	const drop = machines.slice(dropAt, machines.indexOf('useEffect(() => {', dropAt))
	assert.match(leave, /history\.back\(\)/)
	assert.doesNotMatch(drop, /history\.replaceState/)
	assert.doesNotMatch(drop, /history\.back\(\)/)
	assert.match(machines, /if \(!desk && stackRef\.current\.length > 0\) \{\n\t\t\tdropMember\(\)\n\t\t\thandOffToOverlay\(\)/)
	assert.match(machines, /const closing = stackRef\.current\.length > 0\n\t\tif \(closing\) dropMember\(\)\n\t\tif \(!desk && closing && onTerminal\) handOffToOverlay\(\)/)
	assert.match(machines, /onDeleted=\{leaveMember\}/)
	const app = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
	assert.match(app, /if \(detail\?\.replaceHistory\) history\.replaceState\(null, '', '#\/store'\)/)
	assert.doesNotMatch(flat, /openMember\('server'/)
	assert.doesNotMatch(flat, /openMember\('computer'/)
})

test('a desktop settings window opens on its own page and leaves the phone saved page alone', () => {
	assert.deepEqual(settingsStackStart('window', 'assistant', 'connect'), ['assistant'])
	assert.deepEqual(settingsStackStart('window', 'omarchy-themes', 'assistant'), ['omarchy-themes'])
	assert.deepEqual(settingsStackStart('window', undefined, 'assistant'), ['main'])
	assert.deepEqual(settingsStackStart('phone', undefined, 'assistant'), ['main', 'assistant'])
	assert.deepEqual(settingsStackStart('phone', 'assistant', 'main'), ['main'])
})

test('desktop windows and the flat list hide Back unless it returns inside the window', () => {
	assert.equal(showBackButton('phone'), true)
	assert.equal(showBackButton('phone', false), true)
	assert.equal(showBackButton('flat'), false)
	assert.equal(showBackButton('flat', true), false)
	assert.equal(showBackButton('window'), false)
	assert.equal(showBackButton('window', true), true)
	const page = readFileSync(new URL('../web/src/machines/page/MachinePage.tsx', import.meta.url), 'utf8')
	assert.match(page, /showBackButton\(inWindow \? 'window' : 'phone'\)/)
	const window = readFileSync(new URL('../web/src/screens/MachineWindow.tsx', import.meta.url), 'utf8')
	assert.match(window, /headerBack=\{false\}/)
	const guest = window.slice(window.indexOf("{kind === 'guest'"), window.indexOf("{kind === 'container'"))
	const server = window.slice(window.indexOf("{kind === 'server'"), window.indexOf('</DesktopShell>'))
	assert.doesNotMatch(guest, /onBack=/)
	assert.doesNotMatch(server, /onBack=/)
	const settings = readFileSync(new URL('../web/src/screens/Settings.tsx', import.meta.url), 'utf8')
	assert.match(settings, /showBackButton\(inWindow \? 'window' : 'phone', settingsBackAction\(stack\) === 'pop'\)/)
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
