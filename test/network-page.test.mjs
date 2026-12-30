import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('the network map uses the shared filter bar and machine status, and opens the machine that was picked', () => {
	const src = read('../web/src/network/NetworkMap.tsx')
	assert.match(src, /<FilterBar/)
	assert.match(src, /from '\.\.\/FilterBar'/)
	assert.doesNotMatch(src, /net-search|net-filter/)
	assert.match(src, /StatusPill/)
	assert.match(src, /guestStatus/)
	assert.match(src, /openFleetMember/)
	assert.match(src, /fleetOpenOf/)
	assert.match(src, /Virtual machine/)
	assert.match(src, /Container/)
	assert.doesNotMatch(src, /LXC container/)
	assert.doesNotMatch(src, /not running/)
	assert.doesNotMatch(src, /picked\.guest\.state/)
})
