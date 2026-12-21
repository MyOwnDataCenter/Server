import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const more = readFileSync(new URL('../web/src/screens/More.tsx', import.meta.url), 'utf8')

test('System puts up time on This server, and processor, memory, disk, and temperature on How it’s doing', () => {
	const start = more.indexOf('export function More')
	assert.ok(start !== -1)
	const screen = more.slice(start)
	const identity = screen.indexOf('<h2>This server</h2>')
	const doing = screen.indexOf('<h2>How it’s doing</h2>')
	assert.ok(identity > 0 && doing > identity)
	const identityBlock = screen.slice(identity, doing)
	const doingBlock = screen.slice(doing, screen.indexOf('<h2>Place and link</h2>'))

	assert.match(screen, /useUptime\(\)/)
	assert.match(screen, /useCpu\(\)/)
	assert.match(screen, /useMemory\(\)/)
	assert.match(screen, /useDisk\(\)/)
	assert.match(screen, /useTemp\(\)/)
	assert.match(screen, /diskAll\(disk\.data\)/)
	assert.match(identityBlock, /\['Up time', duration\(uptime\.data\)\]/)
	assert.match(doingBlock, /className="facts"/)
	assert.match(doingBlock, /temp\.data\?\.temperature != null/)
	assert.match(doingBlock, /formatTemp\(temp\.data\.temperature, tempUnit\)/)
	assert.match(doingBlock, /Processor \{cpu\.data \? `\$\{Math\.round\(cpu\.data\.totalUsed\)\}%`/)
	assert.match(doingBlock, /Memory \{mem\.data \? `\$\{bytes\(mem\.data\.totalUsed, 1, 1024\)\} of \$\{bytes\(mem\.data\.size, 0, 1024\)\}`/)
	assert.match(doingBlock, /Disk \{space \? `\$\{bytes\(space\.used, 1\)\} of \$\{bytes\(diskTotal, 0\)\}`/)

	const processorAt = doingBlock.indexOf('Processor ')
	const memoryAt = doingBlock.indexOf('Memory ')
	const diskAt = doingBlock.indexOf('Disk ')
	const tempAt = doingBlock.indexOf('formatTemp(temp.data.temperature, tempUnit)')
	assert.ok(processorAt > 0 && memoryAt > processorAt && diskAt > memoryAt && tempAt > diskAt)
})
