// This server's own posture readings: restart needed, failed services and listening ports.
import assert from 'node:assert/strict'
import {test} from 'node:test'

import {createPosture, failedUnits, listeningPorts} from '../omarchyd/posture.mjs'

const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
const row = (local, state = '0A') => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n`
const HEAD6 = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'

test('listening ports: every address, one address, and nothing that listens on this machine alone', () => {
	const tcp = HEAD + row('00000000:1E64') + row('0100007F:07E5') + row('3644A8C0:0016') + row('00000000:01BB', '01') + row('00000000:1E64')
	const tcp6 = HEAD6 + row('00000000000000000000000000000000:1E64') + row('00000000000000000000000001000000:0277') + row('0000000000000000FFFF00000100007F:1F90') + row('000080FE00000000FF005450B6AD1DFE:0050')
	assert.deepEqual(listeningPorts(tcp, tcp6), [
		{port: 22, proto: 'tcp', addr: 'lan'},
		{port: 80, proto: 'tcp6', addr: 'lan'},
		{port: 7780, proto: 'tcp', addr: '0.0.0.0'},
		{port: 7780, proto: 'tcp6', addr: '::'},
	])
})

test('listening ports: damaged or missing files give an empty list, and the list stops at 50', () => {
	assert.deepEqual(listeningPorts('', ''), [])
	assert.deepEqual(listeningPorts(undefined, null), [])
	assert.deepEqual(listeningPorts(HEAD + 'rubbish\n' + row('nocolon') + row('00000000:ZZZZ') + row('00000000:0000') + row('00000000:FFFFF'), ''), [])
	const many = HEAD + Array.from({length: 80}, (_, i) => row(`00000000:${(1000 + i).toString(16).toUpperCase().padStart(4, '0')}`)).join('')
	assert.equal(listeningPorts(many, '').length, 50)
})

test('failed services are counted from systemctl’s list, and odd lines are ignored', () => {
	assert.equal(failedUnits(''), 0)
	assert.equal(failedUnits('smb.service loaded failed failed Samba SMB Daemon\nfoo@1.service loaded failed failed Foo\n'), 2)
	assert.equal(failedUnits('\n  \nnot a unit line\nbad name! loaded failed failed x\n'), 0)
})

const machine = ({files = {}, dirs = {}, kernel = '6.12.1-arch1-1', units = '', code = 0, calls = []} = {}) =>
	createPosture({
		read: async (path) => files[path] ?? '',
		exists: async (path) => path in files || path in dirs,
		listDir: async (path) => dirs[path] ?? [],
		kernel,
		run: async (cmd, args) => (calls.push([cmd, ...args].join(' ')), {code, stdout: units}),
		now: () => machine.now,
	})
machine.now = 0

test('a healthy server: no restart, no failed services, its ports listed', async () => {
	const p = await machine({dirs: {'/usr/lib/modules': ['6.12.1-arch1-1']}, files: {'/proc/net/tcp': HEAD + row('00000000:1E64')}}).get()
	assert.deepEqual(p, {rebootRequired: false, rebootReason: '', securityUpdates: null, listeningPorts: [{port: 7780, proto: 'tcp', addr: '0.0.0.0'}], failedUnits: 0})
})

test('a restart is needed after a kernel update, or when the system says so', async () => {
	const arch = await machine({dirs: {'/usr/lib/modules': ['6.12.2-arch1-1']}}).get()
	assert.equal(arch.rebootRequired, true)
	assert.equal(arch.rebootReason, 'Kernel updated (running 6.12.1-arch1-1)')
	const debian = await machine({files: {'/var/run/reboot-required': ''}, dirs: {'/usr/lib/modules': ['6.12.1-arch1-1']}}).get()
	assert.deepEqual([debian.rebootRequired, debian.rebootReason], [true, 'System updates require a restart'])
	// No modules folder (a container), or one that can't be read: no restart is claimed.
	assert.equal((await machine().get()).rebootRequired, false)
	assert.equal((await machine({dirs: {'/usr/lib/modules': []}}).get()).rebootRequired, false)
})

test('failed services: systemctl is asked once a minute, and a failed ask keeps the last count', async () => {
	const calls = []
	machine.now = 0
	const p = machine({units: 'smb.service loaded failed failed Samba\n', calls})
	assert.equal((await p.get()).failedUnits, 1)
	machine.now = 30_000
	assert.equal((await p.get()).failedUnits, 1)
	assert.equal(calls.length, 1, 'not asked again within a minute')
	assert.equal(calls[0], 'systemctl --system list-units --type=service --state=failed --no-pager --no-legend --plain')
	machine.now = 61_000
	await p.get()
	assert.equal(calls.length, 2)
	machine.now = 0
	assert.equal((await machine({code: 1, units: 'x.service loaded failed failed X\n'}).get()).failedUnits, 0, 'no systemd: zero, not a guess')
})
