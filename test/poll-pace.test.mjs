import assert from 'node:assert/strict'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

import {createSampler, DEFAULT_INTERVALS} from '../omarchyd/stats.mjs'
import {createMachines} from '../omarchyd/machines.mjs'
import {
	BROWSER_MS,
	CONNECTOR_S,
	CONTAINER_MS,
	HARDWARE_MS,
	LEVELS,
	RANK,
	REPORT_S,
	VM_MS,
	WATCH_MS,
	WHENS,
	classifyTarget,
	containerPaceId,
	createPollPace,
	freshMs,
	paceIdShape,
	pointFresh,
	resolvePace,
} from '../omarchyd/poll-pace.mjs'
import * as web from '../web/src/pollPace.ts'

const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})

async function paceFile() {
	const dir = await mkdtemp(join(os.tmpdir(), 'poll-pace-'))
	tempDirs.push(dir)
	return {dir, file: join(dir, 'poll-pace.json'), pace: createPollPace({file: join(dir, 'poll-pace.json')})}
}

test('the browser table matches the server table', () => {
	assert.deepEqual(web.HARDWARE_MS, HARDWARE_MS)
	assert.deepEqual(web.CONNECTOR_S, CONNECTOR_S)
	assert.deepEqual(web.REPORT_S, REPORT_S)
	assert.deepEqual(web.VM_MS, VM_MS)
	assert.deepEqual(web.WATCH_MS, WATCH_MS)
	assert.deepEqual(web.CONTAINER_MS, CONTAINER_MS)
	assert.deepEqual(web.BROWSER_MS, BROWSER_MS)
	assert.deepEqual(web.RANK, RANK)
	for (const system of [...LEVELS, 'nope', '']) {
		assert.equal(web.resolvePace(system, null), resolvePace(system, null))
		for (const level of [...LEVELS, 'nope']) {
			for (const when of [...WHENS, 'sideways']) {
				const override = {level, when}
				assert.equal(web.resolvePace(system, override), resolvePace(system, override), `${system} ${level} ${when}`)
			}
		}
	}
	for (const level of LEVELS) assert.equal(web.freshMs(level), freshMs(level))
	assert.equal(web.pointFresh('ultra', 'normal'), pointFresh('ultra', 'normal'))
	assert.equal(web.containerPaceId('web', 'server'), containerPaceId('web', 'server'))
	assert.equal(web.containerPaceId('web', '0123456789ab'), containerPaceId('web', '0123456789ab'))
	assert.equal(web.paceIdShape('c:abcd1234'), paceIdShape('c:abcd1234'))
})

test('a rule applies only when it is strictly faster or strictly slower', () => {
	assert.equal(resolvePace('low', null), 'low')
	assert.equal(resolvePace('low', {level: 'low', when: 'above'}), 'low')
	assert.equal(resolvePace('low', {level: 'low', when: 'below'}), 'low')
	assert.equal(resolvePace('low', {level: 'low', when: 'fixed'}), 'low')
	assert.equal(resolvePace('low', {level: 'normal', when: 'above'}), 'normal')
	assert.equal(resolvePace('normal', {level: 'low', when: 'above'}), 'normal')
	assert.equal(resolvePace('normal', {level: 'ultra', when: 'below'}), 'ultra')
	assert.equal(resolvePace('ultra', {level: 'normal', when: 'below'}), 'ultra')
	assert.equal(resolvePace('ultra', {level: 'normal', when: 'fixed'}), 'normal')
	assert.equal(resolvePace('nope', null), 'ultra')
	assert.equal(resolvePace('normal', {level: 'slow', when: 'fixed'}), 'normal')
	assert.equal(resolvePace('low', {level: 'normal', when: 'beside'}), 'low')
})

test('Normal matches today’s sampler, and Low and Ultra are slower on every row', () => {
	assert.deepEqual(HARDWARE_MS.normal, DEFAULT_INTERVALS)
	assert.equal(HARDWARE_MS.normal.net, undefined)
	assert.equal(CONNECTOR_S.normal.package, 5)
	for (const key of Object.keys(HARDWARE_MS.normal)) {
		assert.ok(HARDWARE_MS.low[key] > HARDWARE_MS.normal[key], key)
		assert.ok(HARDWARE_MS.ultra[key] > HARDWARE_MS.low[key], key)
	}
	for (const key of Object.keys(CONNECTOR_S.normal)) {
		assert.ok(CONNECTOR_S.low[key] >= CONNECTOR_S.normal[key], key)
		assert.ok(CONNECTOR_S.ultra[key] >= CONNECTOR_S.low[key], key)
	}
	assert.equal(BROWSER_MS.ultra.swarm, 25_000)
	assert.equal(BROWSER_MS.low.machinesBusy, 2_000)
	assert.equal(BROWSER_MS.ultra.machinesBusy, 2_000)
	assert.equal(BROWSER_MS.ultra.detailsBusy, 5_000)
	assert.equal(freshMs('normal'), 30_000)
	assert.equal(freshMs('low'), 70_000)
	assert.equal(freshMs('ultra'), 360_000)
	assert.equal(pointFresh('ultra', 'normal'), 301_000)
})

test('a guest breakdown window follows this server’s own pace', async () => {
	const {pace} = await paceFile()
	await pace.setSystem('normal')
	await pace.setOverride('server', {level: 'ultra', when: 'fixed'})
	await pace.setOverride('abcd1234', {level: 'ultra', when: 'fixed'})
	assert.equal(pace.pointFreshMs('abcd1234'), pointFresh('ultra', 'ultra'))
	assert.equal(pace.pointFreshMs('abcd1234'), 360_000)
	await pace.clear('server')
	assert.equal(pace.pointFreshMs('abcd1234'), pointFresh('normal', 'ultra'))
})

test('sentences say when a rule is waiting, and when the host is still faster', () => {
	const base = {system: 'normal', effective: 'normal', shared: null, sharedNoun: null}
	assert.equal(web.paceSentence({...base, override: null}), 'This machine follows the system: Normal.')
	assert.equal(web.paceSentence({...base, override: {level: 'low', when: 'fixed'}, effective: 'low'}), 'This machine is fixed at Low frequency.')
	assert.equal(web.paceSentence({...base, system: 'low', override: {level: 'normal', when: 'above'}, effective: 'normal'}), 'This machine is checked more often: Normal.')
	assert.equal(web.paceSentence({...base, override: {level: 'low', when: 'above'}, effective: 'normal'}), 'More often is waiting, because the system is already Normal.')
	assert.equal(web.paceSentence({...base, override: {level: 'ultra', when: 'below'}, effective: 'ultra'}), 'This machine is checked less often: Ultra low frequency.')
	assert.equal(
		web.paceSentence({...base, system: 'ultra', override: {level: 'low', when: 'below'}, effective: 'ultra'}),
		'Less often is waiting, because the system is already Ultra low frequency.',
	)
	const hosted = web.paceSentence({
		system: 'normal',
		override: {level: 'ultra', when: 'below'},
		effective: 'ultra',
		shared: 'normal',
		sharedNoun: 'virtual machines',
	})
	assert.match(hosted, /^This machine is checked less often: Ultra low frequency\. /)
	assert.match(hosted, /still checks its virtual machines at Normal\./)
	assert.equal(hosted.includes('waiting'), false)
	const boxed = web.paceSentence({
		system: 'normal',
		override: {level: 'ultra', when: 'fixed'},
		effective: 'ultra',
		shared: 'low',
		sharedNoun: 'system containers',
	})
	assert.match(boxed, /still checks its system containers at Low frequency\./)
	assert.equal(
		web.paceSentence({system: 'normal', override: {level: 'ultra', when: 'fixed'}, effective: 'ultra', shared: 'ultra', sharedNoun: 'virtual machines'}).includes('still checks'),
		false,
	)
	const snap = {level: 'normal', damaged: false, overrides: {server: {level: 'ultra', when: 'fixed'}, abcd1234: {level: 'ultra', when: 'fixed'}}, listLevel: 'normal', browser: web.BROWSER_MS}
	assert.equal(web.fastestEffective(snap, ['server', 'abcd1234']), 'ultra')
	assert.equal(web.fastestEffective(snap, []), 'normal')
})

test('a container pace id cannot be a virtual machine id', () => {
	assert.equal(paceIdShape('abcd1234'), 'vm')
	assert.equal(paceIdShape('c:abcd1234'), 'container')
	assert.notEqual(containerPaceId('abcd1234', 'server'), 'abcd1234')
	assert.equal(containerPaceId('web', null), 'c:web')
	assert.equal(containerPaceId('web', '0123456789ab'), 'c:0123456789ab:web')
	assert.equal(paceIdShape('0123456789ab'), 'agent')
	assert.equal(paceIdShape('server'), 'server')
	assert.equal(paceIdShape('c:web:extra'), '')
	assert.equal(classifyTarget('abcd1234', {vmIds: new Set(['abcd1234'])}), 'ok')
	assert.equal(classifyTarget('abcd1234', {vmIds: new Set()}), 'unknown')
	assert.equal(classifyTarget('0123456789ab', {agents: [{id: '0123456789ab', guestOf: 'abcd1234'}]}), 'guest-agent')
	assert.equal(classifyTarget('0123456789ab', {agents: [{id: '0123456789ab', containerOf: 'web'}]}), 'guest-agent')
	assert.equal(classifyTarget('0123456789ab', {agents: [{id: '0123456789ab'}]}), 'ok')
	assert.equal(classifyTarget('c:web', {containerIds: new Set(['c:web'])}), 'ok')
	assert.equal(classifyTarget('nope', {}), 'unknown')
})

test('the saved rate reloads, and a bad file does not fall back to Normal', async () => {
	const {file, pace} = await paceFile()
	assert.equal((await pace.load()).level, 'normal')
	assert.equal(await readFile(file, 'utf8').catch(() => ''), '')
	await pace.setSystem('low')
	await pace.setOverride('server', {level: 'normal', when: 'fixed'})
	await pace.setOverride('abcd1234', {level: 'ultra', when: 'below'})
	const again = createPollPace({file})
	const snap = await again.load()
	assert.equal(snap.level, 'low')
	assert.equal(snap.damaged, false)
	assert.deepEqual(snap.overrides.server, {level: 'normal', when: 'fixed'})
	assert.equal(again.effective('abcd1234'), 'ultra')
	assert.equal(again.effective('0123456789ab'), 'low')
	assert.equal(snap.listLevel, 'normal')
	await again.clear('abcd1234')
	assert.equal(again.has('abcd1234'), false)
	await assert.rejects(again.clear('abcd1234'), /doesn’t have its own check rate/)
	await assert.rejects(again.setSystem('sometimes'), /Choose Normal/)
	await assert.rejects(again.setOverride('server', {level: 'low', when: 'beside'}), /More often/)
	const moved = await again.retarget('server', 'c:web')
	assert.equal(moved, true)
	assert.equal(again.has('server'), false)
	assert.deepEqual(again.snapshot().overrides['c:web'], {level: 'normal', when: 'fixed'})
	await again.setOverride('c:box', {level: 'ultra', when: 'fixed'})
	await again.retarget('c:web', 'c:box')
	assert.deepEqual(again.snapshot().overrides['c:box'], {level: 'normal', when: 'fixed'})
	assert.equal(again.has('c:web'), false)
})

test('a damaged pace file uses the last good copy, and two damaged files stay slow', async () => {
	const {file, pace} = await paceFile()
	await pace.setSystem('low')
	const good = await readFile(file, 'utf8')
	await writeFile(file, '{')
	const recovered = createPollPace({file})
	assert.equal((await recovered.load()).level, 'low')
	assert.equal((await recovered.load()).damaged, false)
	assert.equal(await readFile(file, 'utf8'), good)
	await writeFile(file, '{')
	await writeFile(`${file}.last`, '{')
	const before = await readFile(file, 'utf8')
	const broken = createPollPace({file})
	const snap = await broken.load()
	assert.equal(snap.level, 'ultra')
	assert.equal(snap.damaged, true)
	assert.deepEqual(snap.overrides, {})
	assert.equal(await readFile(file, 'utf8'), before)
	assert.equal(broken.hardware('server').cpu, HARDWARE_MS.ultra.cpu)
})

test('the sampler will not go faster than Normal, and it does not grow a network interval', async () => {
	let t = 0
	let cpu = 0
	let nets = 0
	const sampler = createSampler({
		now: () => t,
		mono: () => t,
		read: {
			cpu: async () => (cpu++, {threads: 1, totalUsed: 10}),
			net: async () => (nets++, {rx: 1, tx: 1}),
		},
	})
	const before = {...DEFAULT_INTERVALS}
	await sampler.tick()
	sampler.setIntervals({cpu: 100, memory: 100, gpu: 100, net: 2_000})
	t = 500
	await sampler.tick()
	assert.equal(cpu, 1)
	assert.equal(nets, 1)
	t = 1_000
	await sampler.tick()
	assert.equal(cpu, 2)
	assert.equal(nets, 1)
	assert.deepEqual(DEFAULT_INTERVALS, before)
	sampler.setIntervals({cpu: 30_000, memory: 30_000, gpu: 30_000, temp: 60_000, battery: 60_000, disk: 600_000, uptime: 900_000, breakdown: 300_000, cpuPower: 60_000})
	t = 1_000 + 20_000
	await sampler.tick()
	assert.equal(sampler.history('1h').length, 1)
	t = 1_000 + 30_000
	await sampler.tick()
	assert.equal(sampler.history('1h').length, 2)
})

test('a slower pace does not call virsh again until its gap, and a breakdown-old guest stays', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'running', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('low')
	let allowStats = true
	let domstats = 0
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'domstats') {
			domstats++
			if (!allowStats) return ''
			return `Domain: '${domain}'\n  cpu.time=${domstats}000000000\n  balloon.rss=${64 * 1024 * 1024}\n  net.0.rx.bytes=0\n  net.0.tx.bytes=0\n  block.0.rd.bytes=0\n  block.0.wr.bytes=0\n`
		}
		if (cmd === 'virsh' && a[0] === 'list') return ` Id   Name   State\n------------------\n -    ${domain}   running\n`
		if (cmd === 'virsh' && a[0] === 'version') return 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n'
		if (cmd === 'virsh' && a[0] === '--version') return '10.0.0\n'
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 20, watchIdleMs: 60_000})
		await mx.procedures['machines.list'].run()
		await new Promise((r) => setTimeout(r, 80))
		assert.equal(domstats, 1)
		clock.t += 10_000
		await new Promise((r) => setTimeout(r, 60))
		const first = await mx.procedures['machines.stats'].run({id})
		assert.ok(first.last)
		assert.equal(domstats, 2)
		allowStats = false
		const point = first.last.t
		clock.t = point + 50_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), true)
		clock.t = point + 90_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), false)
		await pace.setSystem('normal')
		clock.t = point + 20_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), true)
		clock.t = point + 40_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), false)
		await pace.setOverride('server', {level: 'ultra', when: 'fixed'})
		clock.t = point + 40_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), true)
		clock.t = point + 302_000
		assert.equal(mx.usage().some((row) => row.id === `machine:${id}`), false)
	} finally {
		Date.now = realNow
	}
})

test('a failed virsh list is not remembered as every machine stopped', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-fail-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'running', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let lists = 0
	let fail = false
	let word = 'running'
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'list') {
			lists++
			if (fail) throw new Error('virsh down')
			return ` Id   Name   State\n------------------\n -    ${domain}   ${word}\n`
		}
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 60_000, watchIdleMs: 60_000})
		const stateOf = async () => (await mx.procedures['machines.list'].run()).find((row) => row.id === id)?.state
		assert.equal(await stateOf(), 'running')
		await new Promise((r) => setTimeout(r, 40))
		const warm = lists
		assert.ok(warm >= 1)
		assert.equal(await stateOf(), 'running')
		assert.equal(lists, warm)
		const detail = await mx.procedures['machines.details'].run({id})
		assert.equal(detail.state, 'running')
		const node = await mx.procedures['machines.node'].run()
		assert.equal(node.counts.running, 1)
		assert.equal(lists, warm, 'an open machine reuses the last good list')
		clock.t += 60_000
		fail = true
		assert.equal(await stateOf(), 'running')
		const failedAt = lists
		assert.ok(failedAt > warm)
		assert.equal(await stateOf(), 'running')
		assert.ok(lists > failedAt, 'a failed list does not extend the cache')
		assert.equal((await mx.procedures['machines.details'].run({id})).state, 'running')
		fail = false
		word = 'shut off'
		assert.equal(await stateOf(), 'stopped')
		const seen = lists
		assert.equal(await stateOf(), 'stopped')
		assert.equal(lists, seen, 'a good list is reused until its gap')
	} finally {
		Date.now = realNow
	}
})

test('a failed counter read does not use up the pace gap', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-retry-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'running', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let domstats = 0
	let throwStats = false
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'domstats') {
			domstats++
			if (throwStats) throw new Error('domstats down')
			return `Domain: '${domain}'\n  cpu.time=${domstats}000000000\n  balloon.rss=${64 * 1024 * 1024}\n  net.0.rx.bytes=0\n  net.0.tx.bytes=0\n  block.0.rd.bytes=0\n  block.0.wr.bytes=0\n`
		}
		if (cmd === 'virsh' && a[0] === 'list') return ` Id   Name   State\n------------------\n -    ${domain}   running\n`
		if (cmd === 'virsh' && a[0] === 'version') return 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n'
		if (cmd === 'virsh' && a[0] === '--version') return '10.0.0\n'
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 20, watchIdleMs: 600_000})
		await mx.procedures['machines.list'].run()
		await new Promise((r) => setTimeout(r, 80))
		assert.equal(domstats, 1)
		throwStats = true
		clock.t += 60_000
		await new Promise((r) => setTimeout(r, 80))
		const failedAt = domstats
		assert.ok(failedAt > 1)
		await new Promise((r) => setTimeout(r, 80))
		assert.ok(domstats > failedAt, 'a failed counter read is tried again inside the same gap')
	} finally {
		Date.now = realNow
	}
})

test('an empty counter read does not use up the pace gap', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-empty-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'running', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let domstats = 0
	let empty = false
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'domstats') {
			domstats++
			if (empty) return ''
			return `Domain: '${domain}'\n  cpu.time=${domstats}000000000\n  balloon.rss=${64 * 1024 * 1024}\n  net.0.rx.bytes=0\n  net.0.tx.bytes=0\n  block.0.rd.bytes=0\n  block.0.wr.bytes=0\n`
		}
		if (cmd === 'virsh' && a[0] === 'list') return ` Id   Name   State\n------------------\n -    ${domain}   running\n`
		if (cmd === 'virsh' && a[0] === 'version') return 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n'
		if (cmd === 'virsh' && a[0] === '--version') return '10.0.0\n'
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 20, watchIdleMs: 600_000})
		await mx.procedures['machines.list'].run()
		await new Promise((r) => setTimeout(r, 80))
		assert.equal(domstats, 1)
		empty = true
		clock.t += 60_000
		await new Promise((r) => setTimeout(r, 80))
		const missed = domstats
		assert.ok(missed > 1)
		await new Promise((r) => setTimeout(r, 80))
		assert.ok(domstats > missed, 'an empty counter read is tried again inside the same gap')
	} finally {
		Date.now = realNow
	}
})

test('an empty counter read on another computer does not use up the pace gap', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-remote-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const host = '0123456789ab'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', hostId: host, state: 'running', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let stats = 0
	let empty = false
	const connector = {
		list: async () => [{id: host, online: true, name: 'Other'}],
		call: async (_id, name) => {
			if (name === 'vm-state') return {[domain]: 'running'}
			if (name === 'vm-stats') {
				stats++
				if (empty) return ''
				return `Domain: '${domain}'\n  cpu.time=${stats}000000000\n  balloon.rss=${64 * 1024 * 1024}\n  net.0.rx.bytes=0\n  net.0.tx.bytes=0\n  block.0.rd.bytes=0\n  block.0.wr.bytes=0\n`
			}
			return ''
		},
	}
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'version') return 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n'
		if (cmd === 'virsh' && a[0] === '--version') return '10.0.0\n'
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, connector, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 20, watchIdleMs: 600_000})
		await mx.procedures['machines.list'].run()
		await new Promise((r) => setTimeout(r, 80))
		assert.ok(stats >= 1)
		const first = stats
		empty = true
		clock.t += 60_000
		await new Promise((r) => setTimeout(r, 80))
		const missed = stats
		assert.ok(missed > first)
		await new Promise((r) => setTimeout(r, 80))
		assert.ok(stats > missed, 'an empty counter read is tried again inside the same gap')
	} finally {
		Date.now = realNow
	}
})

test('a state read while a machine is starting is not kept for the slow pace', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-settle-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'stopped', cores: 2, sockets: 1, memoryMb: 2048, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let lists = 0
	let word = 'shut off'
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'list') {
			lists++
			return ` Id   Name   State\n------------------\n -    ${domain}   ${word}\n`
		}
		if (cmd === 'virsh' && (a[0] === 'version' || a[0] === '--version' || a[0] === 'domuuid' || a[0] === 'define' || a[0] === 'start')) return a[0] === 'version' ? 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n' : '10.0.0\n'
		return ''
	}
	const realNow = Date.now
	const clock = {t: 10_000_000_000}
	Date.now = () => clock.t
	try {
		const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 60_000, watchIdleMs: 600_000})
		await mx.procedures['machines.start'].run({id})
		const stateOf = async () => (await mx.procedures['machines.list'].run()).find((row) => row.id === id)?.state
		assert.equal(await stateOf(), 'starting')
		await new Promise((r) => setTimeout(r, 50))
		const cached = lists
		await new Promise((r) => setTimeout(r, 1700))
		clock.t += 500
		assert.equal(await stateOf(), 'stopped')
		assert.equal(lists, cached, 'the short busy-window reading is still in date')
		clock.t += 2_500
		word = 'running'
		assert.equal(await stateOf(), 'running')
		assert.ok(lists > cached, 'the slow pace does not keep the state from before the machine started')
	} finally {
		Date.now = realNow
	}
})

test('after start on boot, a paced list does not keep the shut-off snapshot', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-boot-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'stopped', cores: 2, sockets: 1, memoryMb: 2048, options: {onBoot: true}, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let word = 'shut off'
	let started = false
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'list') {
			return ` Id   Name   State\n------------------\n -    ${domain}   ${word}\n`
		}
		if (cmd === 'virsh' && a[0] === 'start') {
			word = 'running'
			started = true
			return ''
		}
		if (cmd === 'virsh' && (a[0] === 'version' || a[0] === '--version' || a[0] === 'domuuid' || a[0] === 'define')) {
			return a[0] === 'version' ? 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n' : '10.0.0\n'
		}
		return ''
	}
	const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 60_000, watchIdleMs: 600_000})
	await mx.ready
	const end = Date.now() + 2000
	while (!started && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
	assert.equal(started, true)
	await new Promise((r) => setTimeout(r, 1700))
	const row = (await mx.procedures['machines.list'].run()).find((m) => m.id === id)
	assert.equal(row.state, 'running')
})

test('during a start-on-boot delay, a paced list does not keep the shut-off snapshot', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-vm-boot-delay-'))
	tempDirs.push(root)
	const dataDir = join(root, 'data')
	await mkdir(join(dataDir, 'machines'), {recursive: true})
	const id = 'abcd1234'
	const domain = `omarchy-${id}`
	await writeFile(
		join(dataDir, 'machines', 'machines.json'),
		JSON.stringify({
			machines: [{id, name: 'Box', state: 'stopped', cores: 2, sockets: 1, memoryMb: 2048, options: {onBoot: true, startupDelay: 3}, layout: {machineType: 'q35', disks: [{id: 'disk0', device: 'disk', bus: 'virtio', file: 'disk.qcow2', sizeGb: 10}]}}],
		}),
	)
	const {pace} = await paceFile()
	await pace.setSystem('ultra')
	let word = 'shut off'
	let started = false
	let startHeld = false
	let releaseStart
	const holdStart = new Promise((resolve) => {
		releaseStart = resolve
	})
	const run = async (cmd, args) => {
		const a = args[0] === '-c' ? args.slice(2) : args
		if (cmd === 'virsh' && a[0] === 'list') {
			return ` Id   Name   State\n------------------\n -    ${domain}   ${word}\n`
		}
		if (cmd === 'virsh' && a[0] === 'start') {
			startHeld = true
			await holdStart
			word = 'running'
			started = true
			return ''
		}
		if (cmd === 'virsh' && (a[0] === 'version' || a[0] === '--version' || a[0] === 'domuuid' || a[0] === 'define')) {
			return a[0] === 'version' ? 'Compiled against library: libvirt 10.0.0\nRunning hypervisor: QEMU 9.0.0\n' : '10.0.0\n'
		}
		return ''
	}
	const mx = createMachines({dataDir, run, pace, catalogUrl: 'https://example.test/catalog.json', fetchImpl: async () => new Response('{}'), statsIntervalMs: 60_000, watchIdleMs: 600_000})
	try {
		await mx.ready
		const heldUntil = Date.now() + 2000
		while (!startHeld && Date.now() < heldUntil) await new Promise((r) => setTimeout(r, 20))
		assert.equal(startHeld, true)
		await mx.procedures['machines.list'].run()
		releaseStart()
		const end = Date.now() + 2000
		while (!started && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
		assert.equal(started, true)
		await new Promise((r) => setTimeout(r, 1700))
		const row = (await mx.procedures['machines.list'].run()).find((m) => m.id === id)
		assert.equal(row.state, 'running')
	} finally {
		releaseStart()
	}
})

test('a member can read the check rate, and only the owner can change it', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'poll-pace-auth-'))
	tempDirs.push(root)
	const home = join(root, 'home')
	const data = join(root, 'data')
	await mkdir(join(home, 'Documents'), {recursive: true})
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	const d = await startOmarchyd({port: 0, dataDir: data, home, updaterOptions: {autoCheck: false, installerCheck: true}})
	const call = async (kind, path, input, headers) => {
		const url = new URL(`${d.url}/trpc/${path}`)
		const init = {method: kind === 'mutation' ? 'POST' : 'GET', headers: {...headers}}
		if (kind === 'mutation') {
			init.headers['content-type'] = 'application/json'
			init.body = JSON.stringify(input ?? null)
		} else if (input !== undefined) url.searchParams.set('input', JSON.stringify(input))
		const r = await fetch(url, init)
		return {status: r.status, body: await r.json()}
	}
	const login = async (userId) => {
		const r = await call('mutation', 'user.loginNative', {userId, password: 'correct horse', client: {id: 't'}})
		assert.equal(r.status, 200)
		return {authorization: `Bearer ${r.body.result.data.accessToken}`}
	}
	try {
		const member = await login('member')
		const owner = await login('owner')
		const refused = await call('mutation', 'system.setPollPace', {level: 'low'}, member)
		assert.equal(refused.status, 403)
		assert.match(refused.body.error.message, /owner/i)
		const seen = await call('query', 'system.pollPace', undefined, member)
		assert.equal(seen.status, 200)
		assert.equal(seen.body.result.data.level, 'normal')
		const saved = await call('mutation', 'system.setPollPace', {level: 'low'}, owner)
		assert.equal(saved.status, 200)
		assert.equal(saved.body.result.data.level, 'low')
		const followed = await call('query', 'system.pollPace', undefined, member)
		assert.equal(followed.body.result.data.level, 'low')
		const fixed = await call('mutation', 'system.setPollPace', {id: 'server', level: 'ultra', when: 'fixed'}, owner)
		assert.equal(fixed.status, 200)
		assert.equal(fixed.body.result.data.overrides.server.level, 'ultra')
		assert.equal(fixed.body.result.data.overrides.server.when, 'fixed')
		const missing = await call('mutation', 'system.setPollPace', {id: 'abcd1234', level: 'low', when: 'fixed'}, owner)
		assert.equal(missing.status, 404)
		assert.match(missing.body.error.message, /doesn’t have its own check rate/)
		const cleared = await call('mutation', 'system.setPollPace', {id: 'server', clear: true}, owner)
		assert.equal(cleared.status, 200)
		assert.equal(cleared.body.result.data.overrides.server, undefined)
	} finally {
		await d.close()
	}
})
