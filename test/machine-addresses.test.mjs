import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {agentIpv4, createMachines} from '../omarchyd/machines.mjs'
import {addressLine, pickAddresses} from '../web/src/fleet/rowAddress.ts'

const AGENT_OUT = ` Name       MAC address          Protocol     Address
-------------------------------------------------------------------------------
 lo         00:00:00:00:00:00    ipv4         127.0.0.1/8
 enp1s0     52:54:00:aa:bb:cc    ipv4         192.168.25.140/24
 -          -                    ipv6         fe80::5054:ff:feaa:bbcc/64
 docker0    02:42:00:00:00:01    ipv4         172.17.0.1/16
`

test('the guest agent’s addresses, without loopback or link-local ones', () => {
	assert.deepEqual(agentIpv4(AGENT_OUT), ['192.168.25.140', '172.17.0.1'])
	assert.deepEqual(agentIpv4(''), [])
	assert.deepEqual(agentIpv4(' eth0 x ipv4 169.254.1.2/16\n'), [])
})

test('the Machines tab shows a home-network address first, with how many more', () => {
	assert.deepEqual(pickAddresses(['100.101.1.2', '192.168.25.80', '127.0.0.1', 'fe80::1', '10.0.2.15']), ['192.168.25.80', '10.0.2.15', '100.101.1.2'])
	assert.equal(addressLine(['100.101.1.2', '192.168.25.80']), '192.168.25.80 +1')
	assert.equal(addressLine([{address: '10.89.0.4', family: 'IPv4'}]), '10.89.0.4')
	assert.equal(addressLine(['10.0.2.15'], {private: true}), '10.0.2.15 · private')
	assert.equal(addressLine([]), '')
	assert.equal(addressLine(undefined), '')
})

test('machines.addresses reads each running machine with a guest agent once, and keeps the answer a while', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'machine-addresses-'))
	try {
		const dataDir = join(root, 'data')
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		const vm = (id, extra = {}) => ({id, name: id, osId: 'debian-13-amd64', cores: 1, memoryGb: 1, diskSizeGb: 10, portForwards: [], createdAt: 1, options: {agent: true}, layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []}, ...extra})
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [vm('aaaa0001'), vm('bbbb0002', {lanIdentity: true}), vm('cccc0003'), vm('dddd0004', {options: {agent: false}})]}))
		const asked = []
		const run = async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') return ' Id   Name   State\n------------------\n 1    omarchy-aaaa0001   running\n 2    omarchy-bbbb0002   running\n -    omarchy-cccc0003   shut off\n 3    omarchy-dddd0004   running\n'
			if (a[0] === 'domifaddr') {
				asked.push(a[1])
				return a[1] === 'omarchy-aaaa0001' ? ' eth0 x ipv4 10.0.2.15/24\n' : ' enp1s0 x ipv4 192.168.25.141/24\n'
			}
			return ''
		}
		const api = createMachines({dataDir, catalogUrl: 'https://example.invalid/c.json', fetchImpl: async () => ({ok: false}), run, kvmDevice: join(root, 'kvm'), statsIntervalMs: 60_000, watchIdleMs: 1})
		await api.ready
		const out = await api.procedures['machines.addresses'].run()
		assert.deepEqual(out, {aaaa0001: {ips: ['10.0.2.15'], private: true}, bbbb0002: {ips: ['192.168.25.141'], private: false}})
		assert.deepEqual(asked.sort(), ['omarchy-aaaa0001', 'omarchy-bbbb0002'], 'a stopped machine, or one without the guest agent, is not asked')
		await api.procedures['machines.addresses'].run()
		assert.equal(asked.length, 2, 'asked again within 20 seconds: the kept answer')
	} finally {
		await rm(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 20})
	}
})
