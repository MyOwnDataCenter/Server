import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

const id = 'abcd1234'

function listen(path) {
	return new Promise((resolve) => {
		const server = net.createServer()
		server.listen(path, () => resolve(server))
	})
}

function qemu(args = []) {
	const spec = args.join(' ')
	if (spec.includes(',help')) {
		if (spec.includes('virtio-vga,help') || spec.includes('qxl-vga,help')) return 'max_outputs=<uint32> - (default: 1)\n'
		return 'vgamem_mb=<uint32>\n'
	}
	return 'name "virtio-vga", bus PCI\nname "qxl-vga", bus PCI\nname "bochs-display", bus PCI\nname "cirrus-vga", bus PCI\n'
}

function machine(extra) {
	return {
		id,
		name: 'Desk',
		osId: 'x',
		cores: 1,
		memoryGb: 1,
		memoryMb: 1024,
		diskSizeGb: 10,
		portForwards: [],
		createdAt: 1,
		mac: '52:54:00:11:22:33',
		boot: ['disk0'],
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: []},
		...extra,
	}
}

test('each display that can show more than one monitor keeps its own card', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-monitors-'))
	const servers = []
	try {
		const dataDir = join(root, 'data')
		const vm = join(dataDir, 'machines', 'vms', id)
		await mkdir(vm, {recursive: true})
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine()]}))
		let xml = ''
		let running = false
		const run = async (cmd, args = []) => {
			if (cmd === 'qemu-system-x86_64') return qemu(args)
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'define') xml = await readFile(a[1], 'utf8')
			if (a[0] === 'start') running = true
			if (a[0] === 'list') return running ? ` Id   Name   State\n------------------\n -    omarchy-${id}   running\n` : ' Id   Name   State\n------------------\n'
			if (a[0] === 'domuuid') throw new Error('no domain')
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'no-kvm')})
		await machines.ready
		const saved = async () => JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines[0]
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, monitors: 5}), /between 1 and 4/)
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, monitors: 3}), /can’t show more than one monitor/)
		assert.equal((await saved()).layout.video, 'vga')
		assert.equal((await saved()).monitors, undefined)
		for (const video of ['bochs', 'cirrus']) {
			await assert.rejects(machines.procedures['machines.updateHardware'].run({id, video, monitors: 3}), /can’t show more than one monitor/)
			assert.equal((await saved()).layout.video, 'vga')
		}
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, video: 'none', monitors: 2}), /no display/)
		await machines.procedures['machines.updateHardware'].run({id, video: 'virtio', monitors: 3})
		assert.match(xml, /<video><model type='virtio' heads='3'\/><\/video>/)
		assert.match(xml, /<emulator>[^<]*virtio-multi-output<\/emulator>/)
		assert.match(xml, new RegExp(`<graphics type='vnc' socket='[^']*${id}/vnc\\.sock'/>`))
		assert.match(xml, /vnc=unix:[^']*vnc-1\.sock,display=video0,head=1/)
		assert.match(xml, /vnc=unix:[^']*vnc-2\.sock,display=video0,head=2/)
		assert.doesNotMatch(xml, /vnc-3\.sock/)
		assert.equal((await saved()).monitors, 3)
		assert.equal((await saved()).layout.video, 'virtio')
		await machines.procedures['machines.updateHardware'].run({id, video: 'qxl'})
		assert.match(xml, /<video><model type='qxl' heads='3'\/><\/video>/)
		assert.doesNotMatch(xml, /virtio-multi-output/)
		assert.match(xml, /vnc=unix:[^']*vnc-1\.sock,display=video0,head=1/)
		assert.equal((await saved()).layout.video, 'qxl')
		assert.equal((await saved()).monitors, 3)
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, video: 'vga'}), /can’t show more than one monitor/)
		assert.equal((await saved()).layout.video, 'qxl')
		const details = await machines.procedures['machines.details'].run({id})
		assert.equal(details.hardware.monitors, 3)
		const listed = (await machines.procedures['machines.list'].run()).find((row) => row.id === id)
		assert.equal(listed.monitors, 3)
		const node = await machines.procedures['machines.node'].run()
		assert.deepEqual(node.multiHeadModels, ['virtio', 'qxl'])
		servers.push(await listen(join(vm, 'vnc.sock')), await listen(join(vm, 'vnc-1.sock')), await listen(join(vm, 'vnc-2.sock')))
		assert.equal(await machines.vncSocket(id), join(vm, 'vnc.sock'))
		assert.equal(await machines.vncSocket(`${id}.2`), join(vm, 'vnc-1.sock'))
		assert.equal(await machines.vncSocket(`${id}.3`), join(vm, 'vnc-2.sock'))
		await assert.rejects(machines.vncSocket(`${id}.4`), (e) => e.code === 'PRECONDITION_FAILED' && /doesn’t have that monitor/.test(e.message) && !/isn’t running/.test(e.message))
		await machines.procedures['machines.start'].run({id})
		assert.equal(await machines.vncSocket(id), join(vm, 'vnc.sock'))
		await assert.rejects(machines.vncSocket(`${id}.4`), (e) => e.code === 'PRECONDITION_FAILED' && /doesn’t have that monitor/.test(e.message) && !/isn’t running/.test(e.message))
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, monitors: 2}), /Shut down Desk first/)
		assert.equal((await saved()).monitors, 3)
	} finally {
		for (const server of servers) server.close()
		await rm(root, {recursive: true, force: true})
	}
})

test('a restart keeps extra monitors on a capable display, including one hosted elsewhere', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-monitors-load-'))
	try {
		const dataDir = join(root, 'data')
		await mkdir(join(dataDir, 'machines'), {recursive: true})
		const row = (name, video, monitors, hostId) => ({
			id: name,
			name,
			osId: 'x',
			cores: 1,
			memoryGb: 1,
			memoryMb: 1024,
			diskSizeGb: 10,
			portForwards: [],
			createdAt: 1,
			mac: '52:54:00:11:22:33',
			boot: ['disk0'],
			layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video, disks: []},
			monitors,
			...(hostId ? {hostId} : {}),
		})
		await writeFile(
			join(dataDir, 'machines', 'machines.json'),
			JSON.stringify({
				machines: [
					row('aaaa0001', 'virtio', 3),
					row('aaaa0002', 'qxl', 2),
					row('aaaa0003', 'virtio', 3, 'abc123abc123'),
					row('aaaa0004', 'vga', 3),
				],
			}),
		)
		const run = async (cmd, args = []) => {
			if (cmd !== 'qemu-system-x86_64') return ''
			const spec = args.join(' ')
			if (spec.includes('qxl-vga,help')) return 'max_outputs=<uint32> - (default: 1)\n'
			if (spec.includes(',help')) return ''
			return 'name "qxl-vga", bus PCI\n'
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'no-kvm')})
		await machines.ready
		const rows = JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines
		const byId = Object.fromEntries(rows.map((m) => [m.id, m]))
		assert.equal(byId.aaaa0001.layout.video, 'vga')
		assert.equal(byId.aaaa0001.monitors, undefined)
		assert.equal(byId.aaaa0002.layout.video, 'qxl')
		assert.equal(byId.aaaa0002.monitors, 2)
		assert.equal(byId.aaaa0003.layout.video, 'virtio')
		assert.equal(byId.aaaa0003.monitors, 3)
		assert.equal(byId.aaaa0004.layout.video, 'vga')
		assert.equal(byId.aaaa0004.monitors, undefined)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a display probe that fails leaves saved monitors in place', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-monitors-probe-'))
	try {
		const dataDir = join(root, 'data')
		const vm = join(dataDir, 'machines', 'vms', id)
		await mkdir(vm, {recursive: true})
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [machine({layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'virtio', disks: []}, monitors: 3})]}))
		let fail = true
		let xml = ''
		const run = async (cmd, args = []) => {
			if (cmd === 'qemu-system-x86_64') {
				const spec = args.join(' ')
				if (fail && spec.includes(',help')) throw new Error('qemu timed out')
				if (spec.includes('virtio-vga,help')) return 'max_outputs=<uint32> - (default: 1)\n'
				if (spec.includes(',help')) return ''
				return 'name "virtio-vga", bus PCI\n'
			}
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'define') xml = await readFile(a[1], 'utf8')
			if (a[0] === 'domuuid') throw new Error('no domain')
			return ''
		}
		const machines = createMachines({dataDir, run, kvmDevice: join(root, 'no-kvm')})
		await machines.ready
		const read = async () => JSON.parse(await readFile(join(dataDir, 'machines', 'machines.json'), 'utf8')).machines[0]
		assert.equal((await read()).layout.video, 'virtio')
		assert.equal((await read()).monitors, 3)
		await machines.procedures['machines.updateHardware'].run({id, memoryMb: 1536})
		assert.equal((await read()).memoryMb, 1536)
		assert.equal((await read()).monitors, 3)
		await assert.rejects(machines.procedures['machines.updateHardware'].run({id, monitors: 2}), /Try again/)
		assert.equal((await read()).monitors, 3)
		fail = false
		await machines.procedures['machines.updateHardware'].run({id, video: 'virtio', monitors: 3})
		assert.match(xml, /<video><model type='virtio' heads='3'\/><\/video>/)
		assert.match(xml, /<emulator>[^<]*virtio-multi-output<\/emulator>/)
		assert.match(xml, /display=video0,head=1/)
		assert.equal((await read()).layout.video, 'virtio')
		assert.equal((await read()).monitors, 3)
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('a desktop window is one monitor, including a touch screen', async () => {
	const consoleSrc = await readFile(new URL('../web/src/Console.tsx', import.meta.url), 'utf8')
	const deskSrc = await readFile(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')
	assert.match(consoleSrc, /const phoneMonitors = embedded \? 1 : guestMonitorCount\(machine\.monitors\)/)
	assert.match(deskSrc, /monitors: 1/)
	assert.match(deskSrc, /pointerMonitors: guestMonitorCount\(base\.monitors\)/)
})

test('the virtio wrapper gives every extra head a resolution', async () => {
	const {spawnSync} = await import('node:child_process')
	const script = new URL('../omarchyd/virtio-multi-output', import.meta.url)
	const device = JSON.stringify({driver: 'virtio-vga', id: 'video0', max_outputs: 2})
	const result = spawnSync('python3', ['-c', `
import importlib.machinery, json, sys
loader = importlib.machinery.SourceFileLoader('virtio_multi_output', sys.argv[1])
mod = loader.load_module()
print(json.dumps(mod.rewrite(['-device', sys.argv[2]])))
`, script.pathname, device], {encoding: 'utf8', env: {...process.env, UP_VIRTIO_OUTPUTS: '1'}})
	assert.equal(result.status, 0, result.stderr)
	const rewritten = JSON.parse(result.stdout)
	const parsed = JSON.parse(rewritten[1])
	assert.equal(parsed.outputs.length, 2)
	assert.equal(parsed.outputs[1].name, 'Virtual-2')
	assert.equal(parsed.outputs[1].xres, 1280)
	assert.equal(parsed.outputs[1].yres, 800)
})

test('the virtio wrapper leaves outputs off when QEMU cannot set a head resolution', async () => {
	const {spawnSync} = await import('node:child_process')
	const script = new URL('../omarchyd/virtio-multi-output', import.meta.url)
	const device = JSON.stringify({driver: 'virtio-vga', id: 'video0', max_outputs: 2})
	const result = spawnSync('python3', ['-c', `
import importlib.machinery, json, sys
loader = importlib.machinery.SourceFileLoader('virtio_multi_output', sys.argv[1])
mod = loader.load_module()
print(json.dumps(mod.rewrite(['-device', sys.argv[2]])))
`, script.pathname, device], {encoding: 'utf8', env: {...process.env, UP_VIRTIO_OUTPUTS: '0'}})
	assert.equal(result.status, 0, result.stderr)
	const rewritten = JSON.parse(result.stdout)
	const parsed = JSON.parse(rewritten[1])
	assert.equal(parsed.outputs, undefined)
	assert.equal(parsed.max_outputs, 2)
})
