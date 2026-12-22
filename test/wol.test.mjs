import assert from 'node:assert/strict'
import {test} from 'node:test'

import {fanoutWake} from '../omarchyd/wol.mjs'

test('wake is sent from this server and every other computer that is on', async () => {
	const calls = []
	const out = await fanoutWake({
		macs: ['aa:bb:cc:dd:ee:01'],
		selfId: 'asleep',
		onlineIds: ['asleep', 'quito', 'old'],
		sendLocal: async (macs) => calls.push(['local', macs]),
		sendRemote: async (id, macs) => {
			calls.push([id, macs])
			if (id === 'old') throw new Error('Unknown action')
		},
	})
	assert.equal(out.sent, true)
	assert.equal(out.from, 2)
	assert.deepEqual(calls.map((c) => c[0]).sort(), ['local', 'old', 'quito'])
	assert.ok(calls.every((c) => c[1][0] === 'aa:bb:cc:dd:ee:01'))
	assert.equal(calls.some((c) => c[0] === 'asleep'), false)
})

test('wake fails when nobody could send', async () => {
	await assert.rejects(
		() => fanoutWake({macs: ['aa:bb:cc:dd:ee:01'], selfId: 'asleep', onlineIds: [], sendLocal: async () => { throw new Error('down') }, sendRemote: async () => {}}),
		/wake packet/,
	)
	await assert.rejects(() => fanoutWake({macs: [], selfId: 'asleep', onlineIds: ['quito'], sendLocal: async () => {}, sendRemote: async () => {}}), /remembered/)
})
