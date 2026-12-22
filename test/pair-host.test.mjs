import assert from 'node:assert/strict'
import {test} from 'node:test'

import {defaultPairHost} from '../web/src/swarm/pairHost.ts'

const addresses = [
	{address: '192.168.25.80', tailscale: false},
	{address: '100.101.102.103', tailscale: true},
]

test('the install command uses an address a computer can join through', () => {
	assert.equal(defaultPairHost('mini.myowndatacenter.com', addresses), '192.168.25.80')
	assert.equal(defaultPairHost('192.168.25.80', addresses), '192.168.25.80')
	assert.equal(defaultPairHost('100.101.102.103', addresses), '100.101.102.103')
	assert.equal(defaultPairHost('nobilis.local', addresses), 'nobilis.local')
	assert.equal(defaultPairHost('localhost', addresses), '192.168.25.80')
	assert.equal(defaultPairHost('nobilis.tail1234.ts.net', addresses), '100.101.102.103')
	assert.equal(defaultPairHost('mini.myowndatacenter.com', []), 'mini.myowndatacenter.com')
})
