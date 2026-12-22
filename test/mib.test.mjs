import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {mib} from '../web/src/mib.ts'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('mib keeps a partial gigabyte instead of rounding to a whole GB', () => {
	assert.equal(mib(512), '512 MiB')
	assert.equal(mib(1280), '1.25 GiB')
	assert.equal(mib(1536), '1.5 GiB')
	assert.equal(mib(2560), '2.5 GiB')
})

test('the machine card uses mib rather than a rounded memoryGb', () => {
	const card = read('../web/src/fleet/MachineManager.tsx')
	const guest = card.slice(card.indexOf('function guestMemory'), card.indexOf('function GuestRow'))
	assert.match(guest, /mib\(machine\.memoryMb\)/)
	assert.match(guest, /\$\{machine\.memoryGb\} GB/)
	assert.doesNotMatch(guest, /Math\.max\(1/)
	assert.doesNotMatch(card, /\{m\.memoryGb\} GB/)
	assert.doesNotMatch(read('../web/src/screens/Machines.tsx'), /\{m\.memoryGb\} GB/)
	const unraid = read('../web/src/unraid.tsx')
	assert.match(unraid, /mib\(v\.memoryMb\)/)
	assert.doesNotMatch(unraid, /Math\.round\(v\.memoryMb \/ 1024\)/)
})
