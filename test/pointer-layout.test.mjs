import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createMachines} from '../omarchyd/machines.mjs'
import {parseDrmPointerSpans, parseXrandrPointerSpans, pointerLayoutCommand, pointerSpans} from '../omarchyd/pointerLayout.mjs'
import {guestPointer} from '../web/src/consoleHelpers.ts'

const row = `
connector[41]: Virtual-1
	crtc=crtc-0
connector[49]: Virtual-2
	crtc=crtc-1
plane[35]: plane-0
	crtc=crtc-0
	src-pos=1280.000000x800.000000+0.000000+0.000000
plane[43]: plane-2
	crtc=crtc-1
	src-pos=1280.000000x800.000000+1280.000000+0.000000
`

const stack = `
connector[49]: Virtual-2
	crtc=crtc-1
connector[41]: Virtual-1
	crtc=crtc-0
plane[43]: plane-2
	crtc=crtc-1
	src-pos=1280.000000x800.000000+0.000000+800.000000
plane[35]: plane-0
	crtc=crtc-0
	src-pos=1280.000000x800.000000+0.000000+0.000000
`

test('drm scanouts keep each screen’s place, including one above the other', () => {
	assert.deepEqual(parseDrmPointerSpans(row), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 1280, y: 0, w: 1280, h: 800},
	])
	assert.deepEqual(parseDrmPointerSpans(stack), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
	assert.deepEqual(parseDrmPointerSpans(row + '\n' + row).length, 2)
})

test('xrandr positions are used when the kernel does not place the screens', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'Monitors: 2',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+0+800  Virtual-2',
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
	assert.deepEqual(parseXrandrPointerSpans(text)[1], {x: 0, y: 800, w: 1280, h: 800})
})

test('three screens in a row keep each screen’s place', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'connector[57]: Virtual-3',
		'\tcrtc=crtc-2',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+1280.000000+0.000000',
		'plane[51]: plane-4',
		'\tcrtc=crtc-2',
		'\tsrc-pos=1280.000000x800.000000+2560.000000+0.000000',
		'---XRANDR---',
		'Monitors: 3',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+1280+0  Virtual-2',
		' 2: +Virtual-3 1280/325x800/203+2560+0  Virtual-3',
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 1280, y: 0, w: 1280, h: 800},
		{x: 2560, y: 0, w: 1280, h: 800},
	])
})

test('mirrored screens keep the shared rectangle so the pointer is not divided', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'connector[57]: Virtual-3',
		'\tcrtc=crtc-2',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'plane[51]: plane-4',
		'\tcrtc=crtc-2',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'Monitors: 3',
		' 0: +*Virtual-1 1280/325x800/203+0+0  Virtual-1',
		' 1: +Virtual-2 1280/325x800/203+0+0  Virtual-2',
		' 2: +Virtual-3 1280/325x800/203+0+0  Virtual-3',
	].join('\n')
	const spans = pointerSpans(text)
	assert.deepEqual(spans, [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 0, w: 1280, h: 800},
	])
	const fb = {w: 1280, h: 800}
	assert.deepEqual(guestPointer({x: 640, y: 400}, 1, 3, fb, spans), {x: 640, y: 400})
	assert.deepEqual(guestPointer({x: 640, y: 400}, 2, 3, fb, spans), {x: 640, y: 400})
	assert.deepEqual(guestPointer({x: 100, y: 20}, 3, 3, fb, spans), {x: 100, y: 20})
})

test('xrandr still places screens when Wayland names them unlike Virtual-N', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'Monitors: 2',
		' 0: +*XWAYLAND0 1280/325x800/203+0+0  XWAYLAND0',
		' 1: +XWAYLAND1 1280/325x800/203+0+800  XWAYLAND1',
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
	assert.deepEqual(parseXrandrPointerSpans(text)[1], {x: 0, y: 800, w: 1280, h: 800})
})

test('a joined guest reports its screen layout through the remote agent', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'pointer-joined-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({
		machines: [{
			id: 'abcd1234',
			name: 'Desk',
			osId: 'debian',
			cores: 1,
			memoryGb: 1,
			diskSizeGb: 8,
			hostId: 'abc123abc123',
			monitors: 2,
			state: 'running',
		}],
	}))
	const layout = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+800.000000',
	].join('\n')
	const machines = createMachines({
		dataDir: data,
		run: async () => {
			throw new Error('local virsh')
		},
		kvmDevice: join(root, 'no-kvm'),
		connector: {
			pair: async () => {
				throw new Error('no pair')
			},
			list: async () => [{id: 'abc123abc123', name: 'PC', online: true, allowed: {vms: true}, on: {vms: true}}],
			progress: () => null,
			call: async (_id, name) => {
				if (name === 'vm-state') return {'omarchy-abcd1234': 'running'}
				if (name === 'vm-ga-exec') return {pid: 7}
				if (name === 'vm-ga-status') return {exited: true, exitcode: 0, out: layout, err: ''}
				return 'ok'
			},
		},
	})
	try {
		await machines.ready
		assert.deepEqual(await machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'}), {
			spans: [
				{x: 0, y: 0, w: 1280, h: 800},
				{x: 0, y: 800, w: 1280, h: 800},
			],
		})
	} finally {
		await rm(root, {recursive: true, force: true})
	}
})

test('drm uses the primary plane when an overlay is listed first', () => {
	const text = `
connector[41]: Virtual-1
	crtc=crtc-0
connector[49]: Virtual-2
	crtc=crtc-1
plane[10]: overlay-0
	crtc=crtc-0
	type=Overlay
	src-pos=100.000000x100.000000+50.000000+50.000000
plane[35]: plane-0
	crtc=crtc-0
	type=Primary
	src-pos=1280.000000x800.000000+0.000000+0.000000
plane[11]: overlay-1
	crtc=crtc-1
	type=Overlay
	src-pos=100.000000x100.000000+50.000000+50.000000
plane[43]: plane-2
	crtc=crtc-1
	type=Primary
	src-pos=1280.000000x800.000000+0.000000+800.000000
`
	assert.deepEqual(parseDrmPointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
})

test('hyprland monitor places are used when the kernel and xrandr do not place the screens', () => {
	const text = [
		'---DRM---',
		'connector[41]: Virtual-1',
		'\tcrtc=crtc-0',
		'plane[35]: plane-0',
		'\tcrtc=crtc-0',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'connector[49]: Virtual-2',
		'\tcrtc=crtc-1',
		'plane[43]: plane-2',
		'\tcrtc=crtc-1',
		'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
		'---XRANDR---',
		'---HYPR---',
		JSON.stringify([
			{name: 'Virtual-1', width: 1280, height: 800, x: 0, y: 0},
			{name: 'Virtual-2', width: 1280, height: 800, x: 0, y: 800},
		]),
	].join('\n')
	assert.deepEqual(pointerSpans(text), [
		{x: 0, y: 0, w: 1280, h: 800},
		{x: 0, y: 800, w: 1280, h: 800},
	])
})

test('the layout probe asks Hyprland and reads -auth only from Xorg or Xwayland', () => {
	const script = pointerLayoutCommand().args[1]
	assert.match(script, /hyprctl monitors -j/)
	assert.match(script, /Xorg|Xwayland/)
	assert.doesNotMatch(script, /ps -eo args \| sed -n 's\/\.\*-auth/)
})

const STACK = [
	'---DRM---',
	'connector[41]: Virtual-1',
	'\tcrtc=crtc-0',
	'plane[35]: plane-0',
	'\tcrtc=crtc-0',
	'\tsrc-pos=1280.000000x800.000000+0.000000+0.000000',
	'connector[49]: Virtual-2',
	'\tcrtc=crtc-1',
	'plane[43]: plane-2',
	'\tcrtc=crtc-1',
	'\tsrc-pos=1280.000000x800.000000+0.000000+800.000000',
].join('\n')

function b64(text) {
	return Buffer.from(text, 'utf8').toString('base64')
}

async function localGuest({state = 'running', status} = {}) {
	const root = await mkdtemp(join(os.tmpdir(), 'pointer-local-'))
	const data = join(root, 'data')
	await mkdir(join(data, 'machines'), {recursive: true})
	await writeFile(join(data, 'machines', 'machines.json'), JSON.stringify({
		machines: [{id: 'abcd1234', name: 'Desk', osId: 'debian', cores: 1, memoryGb: 1, diskSizeGb: 8, monitors: 2, state, lanIdentity: true, skipConnector: true}],
	}))
	const calls = {exec: 0, status: 0}
	const machines = createMachines({
		dataDir: data,
		run: async (cmd, args) => {
			if (cmd === 'virsh' && args.includes('list') && args.includes('--all')) {
				return ` Id   Name                State\n------------------------------\n 1    omarchy-abcd1234    ${state === 'running' ? 'running' : 'shut off'}\n`
			}
			if (cmd === 'virsh' && args.includes('qemu-agent-command')) {
				const payload = JSON.parse(args[args.length - 1])
				if (payload.execute === 'guest-exec') {
					if (payload.arguments?.path === '/bin/sh') calls.exec++
					return JSON.stringify({return: {pid: 7}})
				}
				if (payload.execute === 'guest-exec-status') {
					calls.status++
					return JSON.stringify({return: status ? status(calls) : {exited: true, exitcode: 0, 'out-data': b64(STACK), 'err-data': ''}})
				}
			}
			return ''
		},
		kvmDevice: join(root, 'no-kvm'),
	})
	await machines.ready
	return {machines, calls, done: () => rm(root, {recursive: true, force: true})}
}

test('a stopped guest reports no screen layout and does not run the probe', async () => {
	const guest = await localGuest({state: 'stopped'})
	try {
		assert.deepEqual(await guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'}), {spans: []})
		assert.equal(guest.calls.exec, 0)
	} finally {
		await guest.done()
	}
})

test('a layout probe that exits with an error reports no spans', async () => {
	const guest = await localGuest({
		status: () => ({exited: true, exitcode: 1, 'out-data': '', 'err-data': b64('fail')}),
	})
	try {
		assert.deepEqual(await guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'}), {spans: []})
	} finally {
		await guest.done()
	}
})

test('two layout reads close together share one guest probe', async () => {
	const guest = await localGuest()
	try {
		const first = guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'})
		const second = guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'})
		assert.deepEqual(await first, {
			spans: [
				{x: 0, y: 0, w: 1280, h: 800},
				{x: 0, y: 800, w: 1280, h: 800},
			],
		})
		assert.deepEqual(await second, await first)
		assert.equal(guest.calls.exec, 1)
		assert.deepEqual(await guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'}), await first)
		assert.equal(guest.calls.exec, 1)
	} finally {
		await guest.done()
	}
})

test('a layout probe that runs past the wait still has its guest-exec status read', async () => {
	let late = false
	const guest = await localGuest({
		status: () => late
			? {exited: true, exitcode: 0, 'out-data': b64(STACK), 'err-data': ''}
			: {exited: false, exitcode: null, 'out-data': '', 'err-data': ''},
	})
	try {
		const started = Date.now()
		assert.deepEqual(await guest.machines.procedures['machines.pointerLayout'].run({id: 'abcd1234'}), {spans: []})
		assert.ok(Date.now() - started >= 2400)
		const before = guest.calls.status
		late = true
		const until = Date.now() + 1000
		while (Date.now() < until && guest.calls.status === before) await new Promise((r) => setTimeout(r, 20))
		assert.ok(guest.calls.status > before, 'qemu-ga keeps the exec record until status is read')
	} finally {
		await guest.done()
	}
})
