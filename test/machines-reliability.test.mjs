import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, stat, statfs, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'
import {RpcError} from '../omarchyd/rpc.mjs'

async function makeEnv(t, {machines = [], run, kvm = false, files = null} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchyd-rel-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const dataDir = join(root, 'data')
	const catalog = join(root, 'catalog.json')
	await writeFile(
		catalog,
		JSON.stringify({
			version: 1,
			images: [{id: 'testos-amd64', familyId: 'debian', name: 'TestOS', version: '1', arch: 'amd64', kind: 'cloud', url: 'https://example.test/os.qcow2', sha256: 'a'.repeat(64), sizeMb: 1, adminGroup: 'sudo'}],
		}),
	)
	const kvmDevice = join(root, 'kvm')
	if (kvm) await writeFile(kvmDevice, '')
	await mkdir(join(dataDir, 'machines', 'vms'), {recursive: true})
	if (machines.length) {
		await writeFile(join(dataDir, 'machines', 'machines.json'), JSON.stringify({machines}, null, 2))
	}
	const open = (overrides = {}) =>
		createMachines({
			dataDir,
			catalogUrl: `file://${catalog}`,
			fetchImpl: async () => {
				throw new Error('no network in test')
			},
			run: overrides.run ?? run ?? (async () => ''),
			kvmDevice,
			files: overrides.files ?? files,
			statsIntervalMs: 60_000,
			watchIdleMs: 1,
		})
	return {root, dataDir, kvmDevice, open}
}

function makeMachineRecord(dataDir, overrides = {}) {
	const id = overrides.id ?? 'a1b2c3d4'
	const dir = join(dataDir, 'machines', 'vms', id)
	return {
		id,
		vmid: 100,
		name: 'Box',
		osId: 'testos-amd64',
		sockets: 1,
		cores: 2,
		cpuType: 'host',
		memoryMb: 1024,
		memoryGb: 1,
		diskSizeGb: 20,
		mac: '52:54:00:11:22:33',
		portForwards: [],
		createdAt: 1760000000000,
		boot: ['disk0'],
		options: {},
		cloudInit: {username: 'chris', hostname: 'box', sshKeys: []},
		layout: {
			firmware: 'bios',
			machineType: 'q35',
			nic: 'virtio',
			video: 'vga',
			disks: [
				{id: 'disk0', file: join(dir, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 20},
				{id: 'seed', role: 'seed', file: join(dir, 'seed.iso'), device: 'cdrom', bus: 'sata', format: 'raw'},
			],
		},
		...overrides,
	}
}

test('#201: port forwarding tracks ports across all machines and resets form only on success', async () => {
	const {PORT_MAX, PORT_MIN, nextFreePort, takenPorts} = await import('../web/src/machines/portForwardingState.ts')
	assert.equal(PORT_MIN, 40_000)
	assert.equal(PORT_MAX, 49_999)

	const machineA = {id: 'aaaa1111', portForwards: [{id: 'f1', protocol: 'tcp', hostPort: 42222, guestPort: 22}]}
	const machineB = {id: 'bbbb2222', portForwards: [{id: 'f2', protocol: 'tcp', hostPort: 49999, guestPort: 80}]}

	const taken = takenPorts([machineA, machineB], machineB)
	assert.equal(taken.has('tcp:42222'), true)
	assert.equal(taken.has('tcp:49999'), true)
	assert.equal(nextFreePort(42222, taken, 'tcp'), 42223)
	assert.equal(nextFreePort(49999, taken, 'tcp'), PORT_MIN)

	const src = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	assert.match(src, /useMachines\(/)
	assert.match(src, /takenPorts\(/)
	const saveBlock = src.match(/const save = \(next: PortForward\[\], done: string, onSuccess\?: \(\) => void\) => \{[\s\S]*?\n\t\}/)?.[0] ?? ''
	assert.match(saveBlock, /onSuccess \? \{onSuccess\}/, 'the clearer is only the mutation onSuccess')
	const openAt = src.indexOf('onOpen: () => {')
	const openBlock = src.slice(openAt, src.indexOf('},', openAt))
	assert.ok(openAt !== -1, 'open handler found')
	const saveAt = openBlock.indexOf('save(')
	assert.ok(saveAt !== -1, 'open handler calls save')
	const args = []
	let depth = 0
	let argStart = 0
	const call = openBlock.slice(saveAt)
	for (let i = call.indexOf('('); i < call.length; i++) {
		const c = call[i]
		if (c === '(' || c === '[' || c === '{') {
			if (depth === 0) argStart = i + 1
			depth++
		} else if (c === ')' || c === ']' || c === '}') {
			depth--
			if (depth === 0) {
				args.push(call.slice(argStart, i).trim())
				break
			}
		} else if (c === ',' && depth === 1) {
			args.push(call.slice(argStart, i).trim())
			argStart = i + 1
		}
	}
	assert.equal(args.length, 3, 'save takes the new forwards, the message, and onSuccess')
	const success = args[2]
	assert.match(success, /^\(\)\s*=>\s*\{/)
	assert.match(success, /setHostPort\(''\)/)
	assert.match(success, /setGuestPort\(''\)/)
	const beforeCallback = openBlock.slice(0, openBlock.indexOf(success))
	assert.equal(beforeCallback.includes("setHostPort('')"), false, 'the server port is not cleared before onSuccess')
	assert.equal(beforeCallback.includes("setGuestPort('')"), false, 'the inside port is not cleared before onSuccess')
})

test('#208: flipping an Options switch leaves open Name and Start order editors intact', async () => {
	const vm = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const section = await readFile(new URL('../web/src/machines/page/OptionsSection.tsx', import.meta.url), 'utf8')
	const toggle = vm.match(/onToggle: \(on\) => set\(\{[^}]+\}, `Start at boot[^`]*`\)/)?.[0] ?? ''
	assert.ok(toggle.length > 0, 'Start at boot toggle found')
	assert.match(toggle, /onBoot: on/)
	assert.equal(/\bname\b/.test(toggle), false, 'the switch must not rename')
	assert.equal(/setOpen\(/.test(toggle), false, 'the switch must not close an editor')
	assert.equal(/startupOrder/.test(toggle), false, 'the switch must not save the start order')
	assert.match(vm, /onRename: \(name\) => set\(\{name\}, 'Renamed'\)/)
	assert.match(vm, /onSaveOrder: \(order, delay\) => set\(\{startupOrder:/)
	const boot = section.slice(section.indexOf('title="Start at boot"'), section.indexOf('title="Signing in"'))
	const switchLine = boot.split('\n').find((line) => line.includes('<Switch') && line.includes('Start at boot')) ?? ''
	assert.match(switchLine, /onChange=\{autostart\.onToggle\}/)
	assert.equal(/setNameValue|setOrder|onRename|onSaveOrder|setOpen/.test(switchLine), false)
})

test('#659: tasks left running when omarchyd restarted are marked error on startup', async (t) => {
	const id = 'a1b2c3d4'
	const env = await makeEnv(t, {
		run: async (cmd, args) => (cmd === 'virsh' && args.includes('list') ? ' Id   Name   State\n------------------\n' : ''),
	})
	const rec = makeMachineRecord(env.dataDir, {
		id,
		tasks: [
			{id: 't2', type: 'backup', detail: '100-box-20261120-000000', status: 'running', startedAt: 1760000002000},
			{id: 't1', type: 'start', status: 'ok', startedAt: 1760000000000, endedAt: 1760000001000},
		],
	})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec]}))

	const m = env.open()
	await m.ready

	const tasks = await m.procedures['machines.tasks'].run()
	const det = await m.procedures['machines.details'].run({id})
	for (const list of [tasks, det.tasks]) {
		const backupTask = list.find((x) => x.id === 't2')
		assert.equal(backupTask.status, 'error')
		assert.equal(typeof backupTask.endedAt, 'number')
		assert.equal(backupTask.message, 'Interrupted by a restart')
		const okTask = list.find((x) => x.id === 't1')
		assert.equal(okTask.status, 'ok')
		assert.equal(okTask.endedAt, 1760000001000)
	}
	const saved = JSON.parse(await readFile(join(env.dataDir, 'machines', 'machines.json'), 'utf8'))
	assert.equal(saved.machines[0].tasks.find((x) => x.id === 't2').status, 'error')
})

test('#663: Start and pending Restart redefine the domain so missing definitions and KVM changes take effect', async (t) => {
	const id = 'a1b2c3d4'
	const errId = 'e1e2e3e4'
	const doms = new Map()
	const definedXml = []
	const definedFor = []
	const env = await makeEnv(t, {
		kvm: false,
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') {
				return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
			}
			if (a[0] === 'define') {
				const xmlText = await readFile(a[1], 'utf8')
				definedXml.push(xmlText)
				const name = /<name>(.+?)<\/name>/.exec(xmlText)[1]
				definedFor.push(name)
				if (!doms.has(name)) doms.set(name, 'shut off')
				return ''
			}
			if (a[0] === 'start') {
				if (!doms.has(a[1])) throw new Error(`virsh start: error: failed to get domain '${a[1]}'`)
				doms.set(a[1], 'running')
				return ''
			}
			if (a[0] === 'shutdown' || a[0] === 'destroy') {
				doms.set(a[1], 'shut off')
				return ''
			}
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	const errDir = join(env.dataDir, 'machines', 'vms', errId)
	await mkdir(vmDir, {recursive: true})
	await mkdir(errDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(errDir, 'disk.qcow2'), 'd1')
	const rec = makeMachineRecord(env.dataDir, {id, vmid: 100, name: 'Box'})
	const errRec = makeMachineRecord(env.dataDir, {id: errId, vmid: 101, name: 'Recover', state: 'error', errorMessage: 'define failed'})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec, errRec]}))

	const m = env.open()
	await m.ready

	assert.equal(await m.procedures['machines.start'].run({id}), true)
	assert.equal(doms.get(`omarchy-${id}`), 'running')
	assert.match(definedXml.at(-1), /<domain type='qemu'>/)

	await m.procedures['machines.forceStop'].run({id})
	await m.procedures['machines.updateOptions'].run({id, notes: 'while no kvm'})
	assert.match(definedXml.at(-1), /<domain type='qemu'>/)
	await writeFile(env.kvmDevice, '')
	await m.procedures['machines.start'].run({id})
	assert.match(definedXml.at(-1), /<domain type='kvm'>/)

	await m.procedures['machines.updateOptions'].run({id, agent: true})
	const beforeRestart = definedXml.length
	await m.procedures['machines.restart'].run({id})
	assert.equal(definedXml.length, beforeRestart + 1)
	assert.match(definedXml.at(-1), /<domain type='kvm'>/)

	const errBefore = definedFor.filter((n) => n === `omarchy-${errId}`).length
	await m.procedures['machines.start'].run({id: errId})
	assert.equal(definedFor.filter((n) => n === `omarchy-${errId}`).length, errBefore + 1)
})

test('Start redefines an existing domain with the uuid libvirt already assigned', async (t) => {
	const id = 'd1d2d3d4'
	const name = `omarchy-${id}`
	const uuid = '35cecdb6-f38e-4387-8129-fccaeb954369'
	const doms = new Map()
	const env = await makeEnv(t, {
		kvm: true,
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') return ` Id   Name   State\n------------------\n${[...doms].map(([n, d]) => ` -    ${n}   ${d.state}`).join('\n')}\n`
			if (a[0] === 'domuuid') {
				const found = doms.get(a[1])
				if (!found) throw new Error(`virsh domuuid: error: failed to get domain '${a[1]}'`)
				return `${found.uuid}\n`
			}
			if (a[0] === 'define') {
				const xmlText = await readFile(a[1], 'utf8')
				const xmlName = /<name>(.+?)<\/name>/.exec(xmlText)[1]
				const xmlUuid = /<uuid>(.+?)<\/uuid>/.exec(xmlText)?.[1] ?? ''
				const existing = doms.get(xmlName)
				if (existing && xmlUuid !== existing.uuid) throw new Error(`virsh define: error: Failed to define domain from ${a[1]} error: operation failed: domain '${xmlName}' already exists with uuid ${existing.uuid}`)
				if (!existing) doms.set(xmlName, {uuid: xmlUuid || uuid, state: 'shut off'})
				return ''
			}
			if (a[0] === 'start') {
				const found = doms.get(a[1])
				if (!found) throw new Error(`virsh start: error: failed to get domain '${a[1]}'`)
				found.state = 'running'
				return ''
			}
			if (a[0] === 'destroy') {
				const found = doms.get(a[1])
				if (found) found.state = 'shut off'
				return ''
			}
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [makeMachineRecord(env.dataDir, {id})]}))
	const m = env.open()
	await m.ready
	assert.equal(await m.procedures['machines.start'].run({id}), true)
	assert.equal(doms.get(name).state, 'running')
	await m.procedures['machines.forceStop'].run({id})
	assert.equal(await m.procedures['machines.start'].run({id}), true)
	assert.equal(doms.get(name).state, 'running')
	assert.match(await readFile(join(vmDir, 'domain.xml'), 'utf8'), new RegExp(`<uuid>${uuid}</uuid>`))
})

test('a failed VM start returns the engine error instead of Internal error', async (t) => {
	const id = 'b1b2c3d4'
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
			if (a[0] === 'define') return ''
			if (a[0] === 'start') throw new Error('virsh start: error: Failed to start domain: cannot find firmware')
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [makeMachineRecord(env.dataDir, {id})]}))
	const m = env.open()
	await m.ready
	await assert.rejects(() => m.procedures['machines.start'].run({id}), (err) => {
		assert.ok(err instanceof RpcError)
		assert.equal(err.message.includes('Internal error'), false)
		assert.match(err.message, /couldn’t start/)
		assert.match(err.message, /cannot find firmware/)
		return true
	})
})

test('starting a domain that is already active counts as started', async (t) => {
	const id = 'c1c2c3c4'
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') return ' Id   Name   State\n------------------\n'
			if (a[0] === 'define') return ''
			if (a[0] === 'start') throw new Error('virsh start: error: Domain is already active')
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [makeMachineRecord(env.dataDir, {id})]}))
	const m = env.open()
	await m.ready
	assert.equal(await m.procedures['machines.start'].run({id}), true)
})

test('#200: port forwards added while running are marked pending until restart and UI warns instead of opening immediately', async (t) => {
	const id = 'a1b2c3d4'
	const doms = new Map()
	let ignoreShutdown = false
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') {
				return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
			}
			if (a[0] === 'define') {
				const xmlText = await readFile(a[1], 'utf8')
				const name = /<name>(.+?)<\/name>/.exec(xmlText)[1]
				if (!doms.has(name)) doms.set(name, 'shut off')
				return ''
			}
			if (a[0] === 'start') {
				doms.set(a[1], 'running')
				return ''
			}
			if (a[0] === 'shutdown') {
				if (!ignoreShutdown) doms.set(a[1], 'shut off')
				return ''
			}
			if (a[0] === 'destroy') {
				doms.set(a[1], 'shut off')
				return ''
			}
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	const rec = makeMachineRecord(env.dataDir, {
		id,
		portForwards: [{id: 'f1', protocol: 'tcp', hostPort: 42222, guestPort: 22}],
	})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec]}))

	const untilRunning = async () => {
		const end = Date.now() + 5000
		for (;;) {
			const x = (await m.procedures['machines.list'].run()).find((v) => v.id === id)
			if (x?.state === 'running') return x
			if (Date.now() > end) throw new Error(`did not reach running (got ${x?.state})`)
			await new Promise((r) => setTimeout(r, 50))
		}
	}

	const m = env.open()
	await m.ready
	await m.procedures['machines.start'].run({id})
	await untilRunning()

	await m.procedures['machines.updateSettings'].run({
		id,
		portForwards: [
			{id: 'f1', protocol: 'tcp', hostPort: 42222, guestPort: 22},
			{id: 'f2', protocol: 'tcp', hostPort: 48080, guestPort: 80},
		],
	})

	const listed = (await m.procedures['machines.list'].run()).find((x) => x.id === id)
	const det = await m.procedures['machines.details'].run({id})
	for (const view of [listed, det]) {
		assert.equal(view.pending, true)
		assert.equal(view.portForwards.find((f) => f.id === 'f1').pending, undefined)
		assert.equal(view.portForwards.find((f) => f.id === 'f2').pending, true)
	}

	ignoreShutdown = true
	await m.procedures['machines.stop'].run({id})
	// The guest ignored Shut down: it is still on, shown as Stopping while the server waits to turn it off,
	// and the new forward stays pending because the machine never restarted.
	const stillUp = (await m.procedures['machines.list'].run()).find((x) => x.id === id)
	assert.equal(stillUp.state, 'stopping')
	assert.equal(doms.get(`omarchy-${id}`), 'running')
	assert.equal(stillUp.portForwards.find((f) => f.id === 'f2').pending, true)
	ignoreShutdown = false
	await m.procedures['machines.forceStop'].run({id})
	await m.procedures['machines.start'].run({id})
	await untilRunning()
	await m.procedures['machines.updateSettings'].run({
		id,
		portForwards: [
			{id: 'f1', protocol: 'tcp', hostPort: 42222, guestPort: 22},
			{id: 'f2', protocol: 'tcp', hostPort: 48080, guestPort: 80},
		],
	})
	await m.procedures['machines.restart'].run({id})
	const afterRestart = await untilRunning()
	assert.equal(afterRestart.pending, undefined)
	assert.equal(afterRestart.portForwards.find((f) => f.id === 'f2').pending, undefined)

	const {forwardAddMessage, forwardRemoveMessage} = await import('../web/src/machines/portForwardingState.ts')
	assert.match(forwardAddMessage('Box', 'my.host', 48080, true), /applies the next time Box starts/)
	assert.match(forwardAddMessage('Box', 'my.host', 48080, false), /when it starts/)
	assert.match(forwardRemoveMessage('Box', 48080, true), /applies the next time Box starts/)
	assert.equal(forwardRemoveMessage('Box', 48080, false), 'Removed port 48080')

	const pfSrc = await readFile(new URL('../web/src/machines/page/VmMachinePage.tsx', import.meta.url), 'utf8')
	const netSrc = await readFile(new URL('../web/src/machines/page/NetworkSection.tsx', import.meta.url), 'utf8')
	assert.match(pfSrc, /<PendingBanner d=\{m\} \/>/)
	assert.match(pfSrc, /f\.pending/)
	assert.match(netSrc, /After restart/)
})

test('#314: ejecting CD/DVD media from a running machine reports QEMU errors and preserves media', async (t) => {
	const id = 'a1b2c3d4'
	let failEject = true
	let lastXml = ''
	const doms = new Map([[`omarchy-${id}`, 'running']])
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			if (a[0] === 'list') {
				return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
			}
			if (a[0] === 'define') {
				lastXml = await readFile(a[1], 'utf8')
				return ''
			}
			if (a[0] === 'change-media' && a.includes('--eject') && failEject) {
				throw new Error("virsh change-media: error: internal error: unable to execute QEMU command 'eject': Device 'sata0-0-0' is locked and force was not specified")
			}
			return ''
		},
	})
	const homeDir = join(env.root, 'home')
	await mkdir(homeDir, {recursive: true})
	const isoPath = join(homeDir, 'boot.iso')
	await writeFile(isoPath, 'iso')
	const files = {resolve: async (p) => ({real: p === '/Home' ? homeDir : join(homeDir, p.replace(/^\/Home\/?/, ''))})}

	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	const rec = makeMachineRecord(env.dataDir, {id})
	rec.layout.disks.push({id: 'cd0', file: isoPath, device: 'cdrom', bus: 'sata', format: 'raw'})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec]}))

	const m = env.open({files})
	await m.ready

	await assert.rejects(() => m.procedures['machines.setMedia'].run({id, diskId: 'cd0', iso: null}), /locked/)
	const afterFail = await m.procedures['machines.details'].run({id})
	assert.equal(afterFail.hardware.disks.find((d) => d.id === 'cd0').media, 'Home/boot.iso')
	assert.equal(afterFail.tasks[0].type, 'eject-media')
	assert.equal(afterFail.tasks[0].status, 'error')

	failEject = false
	assert.equal(await m.procedures['machines.setMedia'].run({id, diskId: 'cd0', iso: null}), true)
	const afterOk = await m.procedures['machines.details'].run({id})
	assert.equal(afterOk.hardware.disks.find((d) => d.id === 'cd0').media, null)
	assert.equal(lastXml.includes('boot.iso'), false)
})

test('#605: live backup requires space for two copies and cleans up each live copy after conversion', async (t) => {
	const id = 'a1b2c3d4'
	const doms = new Map([[`omarchy-${id}`, 'running']])
	let disk0GoneDuringDisk1Convert = false
	let usedBytes = 0
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd === 'virsh') {
				const a = args[0] === '-c' ? args.slice(2) : args
				if (a[0] === 'list') {
					return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
				}
				if (a[0] === 'backup-begin') {
					const bx = await readFile(a[3], 'utf8')
					for (const [, f] of bx.matchAll(/<target file='([^']+)'/g)) await writeFile(f, 'live-copy')
					return ''
				}
				if (a[0] === 'domjobinfo') return a.includes('--completed') ? 'Job type: Completed\n' : 'Job type: None\n'
				if (a[0] === 'destroy') {
					doms.set(a[1], 'shut off')
					return ''
				}
				return ''
			}
			if (cmd === 'qemu-img' && args[0] === 'info') {
				return JSON.stringify({'virtual-size': usedBytes, 'actual-size': usedBytes})
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				const src = args.at(-2)
				const dst = args.at(-1)
				if (src.endsWith('disk1.qcow2') && src.includes('.live')) {
					disk0GoneDuringDisk1Convert = !(await stat(src.replace('disk1.qcow2', 'disk0.qcow2')).then(() => true, () => false))
				}
				await writeFile(dst, 'compressed')
				return ''
			}
			return ''
		},
	})
	const homeDir = join(env.root, 'home')
	await mkdir(homeDir, {recursive: true})
	const files = {resolve: async (p) => ({real: p === '/Home' ? homeDir : join(homeDir, p.replace(/^\/Home\/?/, ''))})}

	const fs = await statfs(homeDir)
	const freeGb = (fs.bavail * fs.bsize) / 1024 ** 3
	const needGb = Math.max(1, Math.round(freeGb * 0.65 * 10) / 10)
	usedBytes = Math.round(needGb * 1024 ** 3)

	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(vmDir, 'disk1.qcow2'), 'd1')
	const rec = makeMachineRecord(env.dataDir, {id})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec]}))

	const m = env.open({files})
	await m.ready

	await assert.rejects(
		() => m.procedures['machines.backup'].run({id}),
		(err) => err instanceof RpcError && err.code === 'PRECONDITION_FAILED' && err.message.includes(`about ${Math.ceil(needGb * 2)} GB`),
	)

	await m.procedures['machines.forceStop'].run({id})
	const {backupId: stoppedBackup} = await m.procedures['machines.backup'].run({id})
	const end = Date.now() + 5000
	while (!(await m.procedures['machines.backups'].run({id})).some((b) => b.id === stoppedBackup)) {
		if (Date.now() > end) throw new Error('stopped backup did not finish')
		await new Promise((r) => setTimeout(r, 20))
	}

	usedBytes = Math.round(0.1 * 1024 ** 3)
	rec.layout.disks.push({id: 'disk1', file: join(vmDir, 'disk1.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 10})
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [rec]}))
	const m2 = env.open({files})
	await m2.ready
	await m2.procedures['machines.start'].run({id})
	doms.set(`omarchy-${id}`, 'running')
	const {backupId: liveBackup} = await m2.procedures['machines.backup'].run({id})
	const end2 = Date.now() + 5000
	while (!(await m2.procedures['machines.backups'].run({id})).some((b) => b.id === liveBackup)) {
		if (Date.now() > end2) throw new Error('live backup did not finish')
		await new Promise((r) => setTimeout(r, 20))
	}
	assert.equal(disk0GoneDuringDisk1Convert, true)
})

test('#664: protection, onBoot, startup order, notes, and rename apply without marking restart pending', async (t) => {
	const id = 'a1b2c3d4'
	const doms = new Map([[`omarchy-${id}`, 'running']])
	const virshCalls = []
	let lastXml = ''
	const env = await makeEnv(t, {
		run: async (cmd, args) => {
			if (cmd !== 'virsh') return ''
			const a = args[0] === '-c' ? args.slice(2) : args
			virshCalls.push(a.join(' '))
			if (a[0] === 'list') {
				return ` Id   Name   State\n------------------\n${[...doms].map(([n, s]) => ` -    ${n}   ${s}`).join('\n')}\n`
			}
			if (a[0] === 'define') {
				lastXml = await readFile(a[1], 'utf8')
				return ''
			}
			if (a[0] === 'shutdown' || a[0] === 'destroy') {
				doms.set(a[1], 'shut off')
				return ''
			}
			if (a[0] === 'start') {
				doms.set(a[1], 'running')
				return ''
			}
			return ''
		},
	})
	const vmDir = join(env.dataDir, 'machines', 'vms', id)
	await mkdir(vmDir, {recursive: true})
	await writeFile(join(vmDir, 'disk.qcow2'), 'd0')
	await writeFile(join(env.dataDir, 'machines', 'machines.json'), JSON.stringify({machines: [makeMachineRecord(env.dataDir, {id})]}))

	const m = env.open()
	await m.ready

	for (const patch of [{protection: true}, {onBoot: true}, {startupOrder: 2, startupDelay: 10}, {notes: 'hi'}, {name: 'Renamed'}]) {
		await m.procedures['machines.updateOptions'].run({id, ...patch})
		const listed = (await m.procedures['machines.list'].run()).find((x) => x.id === id)
		const det = await m.procedures['machines.details'].run({id})
		assert.equal(listed.pending, undefined)
		assert.equal(det.pending, false)
	}
	assert.match(lastXml, /<title>Renamed<\/title>/)
	assert.match(lastXml, /<description>hi<\/description>/)

	virshCalls.length = 0
	await m.procedures['machines.restart'].run({id})
	assert.equal(virshCalls.includes(`reboot omarchy-${id}`), true)
	assert.equal(virshCalls.includes(`shutdown omarchy-${id}`), false)

	const end = Date.now() + 5000
	while ((await m.procedures['machines.list'].run()).find((x) => x.id === id).state !== 'running') {
		if (Date.now() > end) throw new Error('did not settle to running')
		await new Promise((r) => setTimeout(r, 50))
	}

	await m.procedures['machines.updateOptions'].run({id, agent: true})
	assert.equal((await m.procedures['machines.list'].run()).find((x) => x.id === id).pending, true)
	assert.equal((await m.procedures['machines.details'].run({id})).pending, true)

	await m.procedures['machines.updateOptions'].run({id, protection: false})
	assert.equal((await m.procedures['machines.details'].run({id})).pending, true)

	await m.procedures['machines.restart'].run({id})
	const end2 = Date.now() + 5000
	while ((await m.procedures['machines.list'].run()).find((x) => x.id === id).state !== 'running') {
		if (Date.now() > end2) throw new Error('did not settle to running after second restart')
		await new Promise((r) => setTimeout(r, 50))
	}
	assert.equal((await m.procedures['machines.details'].run({id})).pending, false)

	await m.procedures['machines.updateOptions'].run({id, tablet: false})
	assert.equal((await m.procedures['machines.details'].run({id})).pending, true)
})
