import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'

const DEST = 'def456def456'
const SOURCE = 'abc123abc123'

function agent(id) {
	return {id, name: id, online: true, allowed: {vms: true}, on: {vms: true}}
}

function scratchStore() {
	const stored = new Map()
	return {
		stored,
		handle(verb, args) {
			if (verb === 'scratch-write') {
				const prev = stored.get(args.name) ?? Buffer.alloc(0)
				const chunk = Buffer.from(String(args.data ?? ''), 'base64')
				const next = Buffer.alloc(Math.max(prev.length, Number(args.offset) + chunk.length))
				prev.copy(next)
				chunk.copy(next, Number(args.offset) || 0)
				stored.set(args.name, next)
				return {ok: true}
			}
			if (verb === 'scratch-read') {
				const data = stored.get(args.name) ?? Buffer.alloc(0)
				const offset = Number(args.offset) || 0
				const slice = data.subarray(offset, offset + (Number(args.length) || 0))
				return {data: slice.toString('base64'), bytes: slice.length}
			}
			if (verb === 'scratch-stat') return {size: stored.get(args.name)?.length ?? 0}
			if (verb === 'scratch-convert') {
				stored.set(args.dest, stored.get(args.src) ?? Buffer.from('converted'))
				return {ok: true}
			}
			if (verb === 'scratch-delete') {
				stored.delete(args.name)
				return {ok: true}
			}
			return undefined
		},
	}
}

async function harness({hostId = 'server', running = false, failDelete = false, lockInfo = false} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'scratch-joined-move-'))
	const data = join(root, 'data')
	const guest = join(data, 'machines', 'vms', 'abcd1234')
	await mkdir(guest, {recursive: true})
	await writeFile(join(guest, 'disk.qcow2'), 'disk-bytes')
	const machine = {
		id: 'abcd1234',
		name: 'Desk',
		osId: 'debian',
		cores: 1,
		memoryGb: 1,
		diskSizeGb: 8,
		state: running ? 'running' : 'stopped',
		hostId,
		layout: {firmware: 'bios', machineType: 'q35', nic: 'virtio', video: 'vga', disks: [{id: 'disk0', file: join(guest, 'disk.qcow2'), device: 'disk', bus: 'virtio', format: 'qcow2', sizeGb: 8}]},
	}
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({machines: [machine]}))
	const scratch = scratchStore()
	const calls = []
	const infos = []
	let domainState = running ? 'running' : 'shut off'
	const blobs = {'disk0.qcow2': Buffer.from('disk-bytes'), 'machine.json': Buffer.from('{"ok":true}')}
	const destGuests = new Set()
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args = []) => {
			if (cmd === 'qemu-img' && args[0] === 'info') {
				infos.push([...args])
				if (lockInfo && !args.includes('-U')) throw new Error('disk is locked')
				return '{"format":"qcow2"}'
			}
			if (cmd === 'qemu-img' && args[0] === 'convert') {
				await writeFile(args[args.length - 1], 'disk-bytes')
				return ''
			}
			if (cmd === 'virsh') {
				const verb = args[0] === '-c' ? args[2] : args[0]
				if (verb === 'list') return ` Id   Name   State\n------------------\n -    omarchy-abcd1234   ${domainState}\n`
				if (verb === 'suspend') domainState = 'paused'
				if (verb === 'destroy') domainState = 'shut off'
				if (verb === 'resume' || verb === 'start') domainState = 'running'
				return '10\n'
			}
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
		resourceScratch: () => ({kind: 'joined', computerId: DEST, path: '/var/scratch'}),
		connector: {
			list: async () => [agent(SOURCE), agent(DEST)],
			call: async (id, name, args, timeout) => {
				calls.push({id, name, args, timeout})
				const scratched = scratch.handle(name, args ?? {})
				if (scratched !== undefined) return scratched
				if (name === 'vm-migrate-probe') return {ok: true}
				if (name === 'vm-status') return {libvirt: true, kvm: true, arch: 'amd64', freeGb: 40}
				if (name === 'vm-state') return {'omarchy-abcd1234': running ? 'running' : 'shut off'}
				if (name === 'vm-suspend' || name === 'vm-resume' || name === 'vm-start' || name === 'vm-backup' || name === 'vm-drop-domain' || name === 'vm-undefine') return 'ok'
				if (name === 'vm-backup-delete') {
					if (failDelete) throw new Error('backup delete failed')
					return 'ok'
				}
				if (name === 'vm-backup-files') return {files: Object.entries(blobs).map(([file, buf]) => ({name: file, size: buf.length}))}
				if (name === 'vm-backup-chunk') {
					const buf = blobs[args.name]
					const slice = buf.subarray(args.offset, args.offset + args.length)
					return {data: slice.toString('base64'), bytes: slice.length}
				}
				if (name === 'vm-backup-put') return 'ok'
				if (name === 'vm-backup-import') {
					destGuests.add(id)
					return 'ok'
				}
				if (name === 'vm-define') return 'ok'
				throw new Error(`unexpected ${name}`)
			},
		},
	})
	await machines.ready
	return {root, machines, calls, infos}
}

test('a live joined-scratch move reads the paused disk with a shared lock', async () => {
	const env = await harness({running: true, lockInfo: true})
	try {
		const result = await env.machines.procedures['machines.move'].run({id: 'abcd1234', hostId: DEST, mode: 'live', useScratch: true})
		assert.deepEqual(result, {id: 'abcd1234', hostId: DEST})
		assert.equal(env.infos.some((args) => args.includes('-U')), true)
	} finally {
		await rm(env.root, {recursive: true, force: true})
	}
})

test('a joined-scratch move lets the disk conversion run for six hours', async () => {
	const env = await harness()
	try {
		await env.machines.procedures['machines.move'].run({id: 'abcd1234', hostId: DEST, mode: 'offline', useScratch: true})
		const convert = env.calls.find((call) => call.name === 'scratch-convert')
		assert.equal(convert.timeout >= 6 * 60 * 60_000, true)
	} finally {
		await rm(env.root, {recursive: true, force: true})
	}
})

test('a joined server move claims the original disk and the converted copy', async () => {
	const env = await harness()
	try {
		const plan = await env.machines.movePlan({id: 'abcd1234', hostId: DEST, mode: 'offline'})
		const scratch = plan.scratchSteps.find((step) => step.operation === 'scratch.write')
		assert.equal(scratch.claims[0].amount, 16 * 1024 ** 3)
	} finally {
		await rm(env.root, {recursive: true, force: true})
	}
})

test('a move keeps going when the source backup cannot be deleted', async () => {
	const env = await harness({hostId: SOURCE, failDelete: true})
	try {
		const result = await env.machines.procedures['machines.move'].run({id: 'abcd1234', hostId: DEST, mode: 'offline', useScratch: true})
		assert.deepEqual(result, {id: 'abcd1234', hostId: DEST})
		const saved = JSON.parse(await readFile(join(env.root, 'data', 'machines', 'machines.json'), 'utf8'))
		assert.equal(saved.machines.find((row) => row.id === 'abcd1234').hostId, DEST)
	} finally {
		await rm(env.root, {recursive: true, force: true})
	}
})
