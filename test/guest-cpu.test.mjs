import assert from 'node:assert/strict'
import {test} from 'node:test'

import {containerCpuFit, guestCpuLevel, parseCpuFlags} from '../omarchyd/guest-cpu.mjs'

const GRANT = ['cx16', 'lahf_lm', 'pni', 'ssse3', 'sse4_1']
const V2 = [...GRANT, 'popcnt', 'sse4_2']
const V3 = [...V2, 'avx', 'avx2', 'bmi1', 'bmi2', 'f16c', 'fma', 'movbe', 'xsave']

test('OpenSUSE 16 needs x86-64-v2', () => {
	assert.equal(guestCpuLevel('opensuse', '16.1'), 'v2')
	assert.equal(guestCpuLevel('OpenSUSE', '16'), 'v2')
})

test('OpenSUSE Tumbleweed needs x86-64-v2', () => {
	assert.equal(guestCpuLevel('opensuse', 'tumbleweed'), 'v2')
})

test('OpenSUSE 15 does not need x86-64-v2', () => {
	assert.equal(guestCpuLevel('opensuse', '15.6'), null)
})

test('Rocky Linux 9 needs x86-64-v2 and Rocky Linux 10 needs x86-64-v3', () => {
	assert.equal(guestCpuLevel('rockylinux', '9'), 'v2')
	assert.equal(guestCpuLevel('rockylinux', '10.1'), 'v3')
})

test('Debian does not need a raised x86-64 level', () => {
	assert.equal(guestCpuLevel('debian', 'bookworm'), null)
	assert.equal(guestCpuLevel('', ''), null)
})

test('a Core 2 processor cannot run an OpenSUSE 16 container', () => {
	const fit = containerCpuFit({os: 'opensuse', release: '16.1', flags: GRANT})
	assert.equal(fit.ok, false)
	assert.match(fit.reason, /processor/i)
})

test('a processor with x86-64-v2 can run an OpenSUSE 16 container', () => {
	assert.deepEqual(containerCpuFit({os: 'opensuse', release: '16.1', flags: V2}), {ok: true})
})

test('a v2 processor cannot run Rocky Linux 10', () => {
	const fit = containerCpuFit({os: 'rockylinux', release: '10', flags: V2})
	assert.equal(fit.ok, false)
})

test('a v3 processor can run Rocky Linux 10', () => {
	assert.deepEqual(containerCpuFit({os: 'rockylinux', release: '10', flags: V3}), {ok: true})
})

test('Debian still moves onto a Core 2 processor', () => {
	assert.deepEqual(containerCpuFit({os: 'debian', release: 'bookworm', flags: GRANT}), {ok: true})
})

test('a guest that needs v2 is refused when the destination has not reported flags', () => {
	const fit = containerCpuFit({os: 'opensuse', release: '16.1', flags: null})
	assert.equal(fit.ok, false)
})

test('an ARM destination is not refused for missing x86-64 flags', () => {
	assert.deepEqual(containerCpuFit({os: 'opensuse', release: '16.1', flags: ['fp', 'asimd', 'aes'], arch: 'aarch64', sourceArch: 'aarch64'}), {ok: true})
	assert.deepEqual(containerCpuFit({os: 'rockylinux', release: '10', flags: ['fp', 'asimd'], arch: 'arm64', sourceArch: 'arm64'}), {ok: true})
})

test('an x86 container is refused on an ARM computer', () => {
	const fit = containerCpuFit({os: 'opensuse', release: '16.1', flags: ['fp', 'asimd'], arch: 'aarch64', sourceArch: 'x86_64'})
	assert.equal(fit.ok, false)
	assert.match(fit.reason, /processor/i)
	const debian = containerCpuFit({os: 'debian', release: 'bookworm', flags: ['fp', 'asimd'], arch: 'aarch64', sourceArch: 'amd64'})
	assert.equal(debian.ok, false)
})

test('a 32-bit container can move onto a matching 64-bit computer', () => {
	assert.deepEqual(containerCpuFit({os: 'debian', release: 'bookworm', flags: V2, arch: 'x86_64', sourceArch: 'i686'}), {ok: true})
	assert.deepEqual(containerCpuFit({os: 'debian', release: 'bookworm', flags: ['fp', 'asimd'], arch: 'aarch64', sourceArch: 'armv7l'}), {ok: true})
	assert.deepEqual(containerCpuFit({os: 'debian', release: 'bookworm', flags: ['fp', 'asimd'], arch: 'arm64', sourceArch: 'armhf'}), {ok: true})
})

test('a 64-bit container is refused on a matching 32-bit computer', () => {
	const x86 = containerCpuFit({os: 'debian', release: 'bookworm', flags: V2, arch: 'i686', sourceArch: 'x86_64'})
	assert.equal(x86.ok, false)
	const arm = containerCpuFit({os: 'debian', release: 'bookworm', flags: ['fp', 'asimd'], arch: 'armv7l', sourceArch: 'aarch64'})
	assert.equal(arm.ok, false)
})

test('a 32-bit container is refused on the other processor family', () => {
	const fit = containerCpuFit({os: 'debian', release: 'bookworm', flags: ['fp', 'asimd'], arch: 'aarch64', sourceArch: 'i686'})
	assert.equal(fit.ok, false)
})

test('cpu flags are read from the first processor in cpuinfo', () => {
	const text = [
		'processor	: 0',
		'flags		: fpu vme cx16 lahf_lm popcnt pni ssse3 sse4_1 sse4_2',
		'processor	: 1',
		'flags		: fpu vme',
	].join('\n')
	assert.deepEqual(parseCpuFlags(text), ['fpu', 'vme', 'cx16', 'lahf_lm', 'popcnt', 'pni', 'ssse3', 'sse4_1', 'sse4_2'])
})
