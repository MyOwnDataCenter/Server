// Push to network on a virtual machine's Options, and network boot in Settings (both layouts render
// the same Settings, so the desktop's Settings window has it too).
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {imageNameFor} from '../web/src/screens/netbootName.ts'

const read = (path) => readFileSync(new URL(`../web/src/${path}`, import.meta.url), 'utf8')
const NAME = /^[\p{L}\p{N} ._'()+&-]{1,40}$/u // omarchyd/netboot-images.mjs

test('an image is named after its machine, in what image names allow, and never one already taken', () => {
	assert.equal(imageNameFor('Lab desktop', []), 'Lab desktop')
	assert.equal(imageNameFor('win11/dev #2', []), 'win11 dev 2')
	assert.equal(imageNameFor('🖥️', []), 'Machine')
	assert.equal(imageNameFor('Lab desktop', ['lab DESKTOP']), 'Lab desktop 2')
	assert.equal(imageNameFor('Lab desktop', ['Lab desktop', 'Lab desktop 2']), 'Lab desktop 3')
	const long = 'A'.repeat(60)
	assert.equal(imageNameFor(long, []).length, 40)
	const taken = imageNameFor(long, ['A'.repeat(40)])
	assert.ok(taken.length <= 40 && taken.endsWith(' 2'))
	for (const n of ['Lab desktop', 'win11/dev #2', '🖥️', long, taken, 'Ünïcödé — VM']) assert.match(imageNameFor(n, []), NAME)
})

test('a virtual machine’s Options has Push to network, between Copies and Delete', () => {
	const vm = read('machines/page/VmMachinePage.tsx')
	assert.match(vm, /network=\{<PushToNetwork machine=\{\{id: d\.id, name: d\.name, state: d\.state, hostId\}\} \/>\}/)
	assert.match(vm, /<VmOptions\s+d=\{d\}\s+hostId=\{m\.hostId\}/)
	const options = read('machines/page/OptionsSection.tsx')
	const copies = options.indexOf('<Group title="Copies">')
	const network = options.indexOf('{network}')
	const del = options.indexOf('<Group title="Delete">')
	assert.ok(copies > 0 && copies < network && network < del)
})

test('Push to network publishes this machine, or a new version of its image, and opens the network boot settings', () => {
	const push = read('machines/page/PushToNetwork.tsx')
	assert.match(push, /if \(!owner \|\| !here\) return null/, 'owner only, machines on this server only')
	assert.match(push, /const here = !machine\.hostId \|\| machine\.hostId === 'server'/)
	assert.match(push, /mutate<NetbootImages>\('netboot\.publish', input\)/)
	assert.match(push, /act\.mutate\(mine \? \{machineId: machine\.id, imageId: mine\.id\} : \{machineId: machine\.id, name\}\)/)
	assert.match(push, /images\.find\(\(i\) => i\.machineId === machine\.id\)/)
	assert.match(push, /if \(!ok\) return/, 'asks first: a running machine shuts down while its disk is copied')
	assert.match(push, /shuts down while its disk is copied, then starts again/)
	assert.match(push, /openSettingsPage\('netboot'\)/)
	assert.match(push, /disabled=\{jobRunning \|\| act\.isPending/, 'one image at a time, as the server allows')
})

test('the network boot page opens in Settings from anywhere (System → Open, a machine, the popup), on the desktop too', () => {
	const settings = read('screens/Settings.tsx')
	assert.match(settings, /if \(page === 'netboot' && owner\) return <NetBootPage onBack=\{nestedBack\} \/>/)
	// The desktop's Settings window opens straight to a named page; network boot is one.
	const nav = read('navStack.ts')
	assert.match(nav, /const SETTINGS_PAGES[^\n]*'netboot'/)
	assert.match(read('desktop/Desktop.tsx'), /window\.addEventListener\(OPEN_SETTINGS, onOpen\)/)
	assert.match(read('screens/More.tsx'), /openSettingsPage\('netboot'\)/)
})
