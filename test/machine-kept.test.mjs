import assert from 'node:assert/strict'
import {readdirSync, readFileSync} from 'node:fs'
import {test} from 'node:test'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

const pageDir = new URL('../web/src/machines/page/', import.meta.url)
const pageSrc = readdirSync(pageDir)
	.filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
	.map((name) => readFileSync(new URL(name, pageDir), 'utf8'))
	.join('\n')

const screens = ['../web/src/screens/Machines.tsx', '../web/src/containers/ContainerDetail.tsx', '../web/src/fleet/ServerSheet.tsx', '../web/src/swarm/Swarm.tsx'].map(read).join('\n')

const kept = `${pageSrc}\n${screens}`

test('the live machine page still has the actions that must stay', () => {
	for (const action of ['Take snapshot', 'Back up now', 'Start at boot', 'Protect from deleting', 'Clone', 'Move to', 'Hibernate', 'Suspend', 'Root password']) {
		assert.ok(pageSrc.includes(action), `missing on the machine page: ${action}`)
	}
	assert.ok(screens.includes('Install connector'), 'missing Install connector on a screen that mounts the machine page')
	assert.ok(kept.includes('Install connector'))
})

test('Desktop is offered for a virtual machine and is not a working container action', () => {
	const vm = read('../web/src/machines/page/VmMachinePage.tsx')
	const page = read('../web/src/machines/page/MachinePage.tsx')
	assert.match(vm, /desktop=\{\{/)
	assert.match(page, /\{desktop && \([\s\S]*?\bDesktop\b/)
	const containers = read('../web/src/containers/ContainerDetail.tsx')
	const pageAt = containers.indexOf('if (page)')
	const pageBlock = containers.slice(pageAt, pageAt + 1800)
	assert.match(pageBlock, /<MachinePage[\s\S]*kind="container"/)
	assert.doesNotMatch(pageBlock, /desktop=\{\{/)
	assert.match(containers, /desktop=\{false\}/)
	assert.match(containers, /onDesktop=\{\(\) => \{\}\}/)
})
