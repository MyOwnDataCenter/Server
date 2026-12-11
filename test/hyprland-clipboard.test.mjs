// Direct GPU Desktop and RAIL windows watch Hyprland's clipboard and push copies to the browser and Clip book.
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {PassThrough} from 'node:stream'
import {test} from 'node:test'

import {createHyprland} from '../omarchyd/hyprland.mjs'

const flush = (ms = 25) => new Promise((r) => setTimeout(r, ms))

function makeWs() {
	const ws = new EventEmitter()
	ws.OPEN = 1
	ws.readyState = 1
	ws.bufferedAmount = 0
	ws.messages = []
	ws.send = (data, opts) => {
		if (!opts?.binary && typeof data === 'string') {
			ws.messages.push(JSON.parse(data))
		}
	}
	ws.close = () => {
		ws.readyState = 3
		ws.emit('close')
	}
	return ws
}

async function makeHarness({initialClip = '', nowFn = () => Date.now(), plainOnly = false} = {}) {
	const dir = await mkdtemp(join(os.tmpdir(), 'omarchy-hypr-clip-'))
	await writeFile(join(dir, 'wayland-1'), '')
	await mkdir(join(dir, 'hypr', 'sig123'), {recursive: true})
	await writeFile(join(dir, 'hypr', 'sig123', '.socket.sock'), '')

	let clipText = initialClip
	let readCalls = 0
	const watchProcs = []
	const streamChildren = []

	const hypr = createHyprland({
		dataDir: join(dir, 'data'),
		runtimeDir: dir,
		vaapiDevice: join(dir, 'wayland-1'),
		now: nowFn,
		async exec(cmd, args, opts) {
			if (cmd === 'ffmpeg' || cmd === 'python3') return {ok: true, stdout: 'ok', stderr: ''}
			if (cmd === 'pkg-config') return {ok: false, stdout: '', stderr: ''}
			if (cmd === 'hyprctl' && args[0] === 'monitors') {
				return {ok: true, stdout: JSON.stringify([{id: 0, name: 'eDP-1', x: 0, y: 0, width: 1920, height: 1080, scale: 1, refreshRate: 60, dpmsStatus: true, activeWorkspace: {id: 1}}]), stderr: ''}
			}
			if (cmd === 'hyprctl' && args[0] === 'clients') {
				return {ok: true, stdout: '[]', stderr: ''}
			}
			if (cmd === 'wl-copy') {
				clipText = opts?.input ?? ''
				return {ok: true, stdout: '', stderr: ''}
			}
			if (cmd === 'wl-paste') {
				readCalls++
				if (plainOnly && args.includes('text/plain;charset=utf-8')) {
					return {ok: false, stdout: '', stderr: 'No matching type'}
				}
				if (!clipText) return {ok: false, stdout: '', stderr: 'Nothing is copied'}
				return {ok: true, stdout: clipText, stderr: ''}
			}
			return {ok: true, stdout: 'ok', stderr: ''}
		},
		spawnImpl() {
			const child = Object.assign(new EventEmitter(), {
				stdin: new PassThrough(),
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				exitCode: null,
				killed: false,
				kill() {
					child.killed = true
					child.exitCode = 0
				},
			})
			streamChildren.push(child)
			return child
		},
		clipboardWatchSpawn(cmd, args) {
			const wp = Object.assign(new EventEmitter(), {
				cmd,
				args,
				stdout: new PassThrough(),
				exitCode: null,
				killed: false,
				kill() {
					wp.killed = true
					wp.exitCode = 0
					wp.emit('exit', 0, null)
					wp.emit('close', 0, null)
				},
			})
			watchProcs.push(wp)
			return wp
		},
	})

	return {
		hypr,
		watchProcs,
		streamChildren,
		getReadCalls: () => readCalls,
		setClip: (next) => {
			clipText = next
		},
		cleanup: async () => {
			hypr.close()
			await rm(dir, {recursive: true, force: true})
		},
	}
}

const clipEvents = (ws) => ws.messages.filter((m) => m.type === 'clipboard')

test('startup baseline is not broadcast, while a new copy is broadcast with normalized newlines', async () => {
	let clock = 1000
	const h = await makeHarness({initialClip: 'old clip', nowFn: () => clock})
	try {
		const ws = makeWs()
		await h.hypr.attachStream(ws, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await flush()
		assert.equal(h.watchProcs.length, 1)
		assert.deepEqual(h.watchProcs[0].args, ['--type', 'text', '--watch', 'printenv', 'CLIPBOARD_STATE'])

		// Initial wl-paste --watch emission of pre-existing clipboard must be suppressed
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [])

		// A new copy on the machine is read and broadcast with \n line endings
		clock += 50
		h.setClip('line1\r\nline2\rline3')
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [{type: 'clipboard', text: 'line1\nline2\nline3'}])
	} finally {
		await h.cleanup()
	}
})

test('starting with an empty clipboard does not swallow the first copy', async () => {
	let clock = 2000
	const h = await makeHarness({initialClip: '', nowFn: () => clock})
	try {
		const ws = makeWs()
		await h.hypr.attachStream(ws, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await flush()

		// Empty initial emission
		h.watchProcs[0].stdout.write('nil\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [])

		// First real copy immediately after must be broadcast
		clock += 20
		h.setClip('first copy')
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [{type: 'clipboard', text: 'first copy'}])
	} finally {
		await h.cleanup()
	}
})

test('sensitive, nil, and clear states do not read or broadcast, and nil/clear resets startup baseline', async () => {
	let clock = 3000
	const h = await makeHarness({initialClip: 'baseline', nowFn: () => clock})
	try {
		const ws = makeWs()
		await h.hypr.attachStream(ws, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await flush()
		const baselineReads = h.getReadCalls()

		h.setClip('secret-password')
		h.watchProcs[0].stdout.write('sensitive\n')
		h.watchProcs[0].stdout.write('nil\n')
		h.watchProcs[0].stdout.write('clear\n')
		await flush()
		assert.equal(h.getReadCalls(), baselineReads, 'sensitive/nil/clear must not invoke wl-paste')
		assert.deepEqual(clipEvents(ws), [])

		// Because clear reset the baseline, copying 'baseline' now must broadcast
		clock += 50
		h.setClip('baseline')
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [{type: 'clipboard', text: 'baseline'}])
	} finally {
		await h.cleanup()
	}
})

test('clipboardWrite suppresses write echoes inside 1000 ms without extending the deadline', async () => {
	let clock = 5000
	const h = await makeHarness({initialClip: '', nowFn: () => clock})
	try {
		const ws = makeWs()
		await h.hypr.attachStream(ws, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await flush()

		await h.hypr.procedures['hyprland.clipboardWrite'].run({text: 'from browser\r\n'})
		// Echo arrives at 500 ms and again at 999 ms -> suppressed and deadline stays 6000
		clock = 5500
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		clock = 5999
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [])

		// At 1000 ms (6000), the same text is treated as a fresh copy
		clock = 6000
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws), [{type: 'clipboard', text: 'from browser\n'}])
	} finally {
		await h.cleanup()
	}
})

test('clipboardRead falls back to text/plain when text/plain;charset=utf-8 has no matching type', async () => {
	const h = await makeHarness({initialClip: 'plain text fallback', plainOnly: true})
	try {
		const res = await h.hypr.procedures['hyprland.clipboardRead'].run()
		assert.equal(res.text, 'plain text fallback')
	} finally {
		await h.cleanup()
	}
})

test('multiple concurrent streams share one watcher and stop it when the last stream closes', async () => {
	const h = await makeHarness({initialClip: ''})
	try {
		const ws1 = makeWs()
		const ws2 = makeWs()
		await h.hypr.attachStream(ws1, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await h.hypr.attachStream(ws2, {mode: 'window', address: '0x55a1b2c3d4e0', fps: 60, bitrate: 10000})
		await flush()
		assert.equal(h.watchProcs.length, 1, 'concurrent streams must share one wl-paste watcher')

		h.setClip('shared copy')
		h.watchProcs[0].stdout.write('data\n')
		await flush()
		assert.deepEqual(clipEvents(ws1), [{type: 'clipboard', text: 'shared copy'}])
		assert.deepEqual(clipEvents(ws2), [{type: 'clipboard', text: 'shared copy'}])

		// Closing one stream keeps the shared watcher running
		ws1.close()
		await flush()
		assert.equal(h.watchProcs[0].killed, false)

		// Closing the last stream stops the watcher
		ws2.close()
		await flush()
		assert.equal(h.watchProcs[0].killed, true)
	} finally {
		await h.cleanup()
	}
})

test('hypr.close() stops an active clipboard watcher', async () => {
	const h = await makeHarness({initialClip: ''})
	try {
		const ws = makeWs()
		await h.hypr.attachStream(ws, {mode: 'output', output: 'eDP-1', fps: 60, bitrate: 10000})
		await flush()
		assert.equal(h.watchProcs.length, 1)
		h.hypr.close()
		assert.equal(h.watchProcs[0].killed, true)
	} finally {
		await h.cleanup()
	}
})

test('HyprlandView forwards clipboard messages through the echo filter, browser clipboard, and clip book', async () => {
	const source = await readFile(new URL('../web/src/HyprlandView.tsx', import.meta.url), 'utf8')
	const block = source.slice(source.indexOf("msg.type === 'clipboard'"), source.indexOf("msg.type === 'reconfig_applied'"))
	const check = block.indexOf('if (clipEcho.current.isEcho(clean, now)) return')
	const wrote = block.indexOf('clipEcho.current.wrote(clean, now)')
	const write = block.indexOf('writeText(clean)')
	const save = block.indexOf("clipText(clean, 'desktop')")
	assert.ok(check > 0)
	assert.ok(wrote > check)
	assert.ok(write > wrote)
	assert.ok(save > wrote)
})
