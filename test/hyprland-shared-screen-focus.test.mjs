// Apps opened from the screen-share view open on the screen being shared, not on the headless RAIL-1
// display that desktop-mode app windows use (opening the shared screen puts focus back on it).
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {createHyprland} from '../omarchyd/hyprland.mjs'

async function setup(monitors) {
	const dir = await mkdtemp(join(os.tmpdir(), 'hypr-focus-'))
	await writeFile(join(dir, 'wayland-1'), '')
	await mkdir(join(dir, 'hypr', 'sig123'), {recursive: true})
	await writeFile(join(dir, 'hypr', 'sig123', '.socket.sock'), '')
	const sent = []
	const hypr = createHyprland({
		dataDir: join(dir, 'data'),
		runtimeDir: dir,
		vaapiDevice: join(dir, 'none'),
		async exec(cmd, args) {
			if (cmd === 'hyprctl' && args[0] === 'monitors') return {ok: true, stdout: JSON.stringify(monitors), stderr: ''}
			if (cmd === 'hyprctl' && (args[0] === 'eval' || args[0] === 'dispatch')) return sent.push(args), {ok: true, stdout: 'ok\n', stderr: ''}
			return {ok: false, stdout: '', stderr: ''}
		},
	})
	return {hypr, sent, done: () => rm(dir, {recursive: true, force: true})}
}

test('focus on the headless display goes back to the shared screen', async () => {
	const t = await setup([
		{id: 0, name: 'eDP-1', width: 1920, height: 1200, focused: false, activeWorkspace: {id: 2}},
		{id: 1, name: 'RAIL-1', width: 3840, height: 2160, focused: true, activeWorkspace: {id: 11}},
	])
	try {
		assert.equal(await t.hypr.focusSharedScreen(), true)
		const all = t.sent.map((a) => a.join(' ')).join('\n')
		assert.match(all, /workspace = 2|workspace 2/)
		assert.doesNotMatch(all, /11/)
	} finally {
		await t.done()
	}
})

test('nothing happens when the shared screen already has focus, or there is no headless display', async () => {
	for (const mons of [
		[
			{id: 0, name: 'eDP-1', focused: true, activeWorkspace: {id: 1}},
			{id: 1, name: 'RAIL-1', focused: false, activeWorkspace: {id: 11}},
		],
		[{id: 0, name: 'eDP-1', focused: true, activeWorkspace: {id: 1}}],
	]) {
		const t = await setup(mons)
		try {
			assert.equal(await t.hypr.focusSharedScreen(), false)
			assert.equal(t.sent.length, 0)
		} finally {
			await t.done()
		}
	}
})

test('wayvnc capturing RAIL-1 is switched back to the real display even when focus is already on the real display', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'hypr-wayvnc-out-'))
	try {
		await writeFile(join(dir, 'wayland-1'), '')
		await mkdir(join(dir, 'hypr', 'sig123'), {recursive: true})
		await writeFile(join(dir, 'hypr', 'sig123', '.socket.sock'), '')
		await mkdir(join(dir, 'omarchy-server'), {recursive: true})
		await writeFile(join(dir, 'omarchy-server', 'wayvncctl'), '')

		let capturedOutput = 'RAIL-1'
		const wayvncCalls = []
		const hypr = createHyprland({
			dataDir: join(dir, 'data'),
			runtimeDir: dir,
			vaapiDevice: join(dir, 'none'),
			async exec(cmd, args) {
				if (cmd === 'hyprctl' && args[0] === 'monitors') {
					return {
						ok: true,
						stdout: JSON.stringify([
							{id: 0, name: 'eDP-1', width: 1280, height: 800, focused: true, activeWorkspace: {id: 1}},
							{id: 1, name: 'RAIL-1', width: 3840, height: 2160, focused: false, activeWorkspace: {id: 11}},
						]),
						stderr: '',
					}
				}
				if (cmd === 'wayvncctl') {
					wayvncCalls.push(args)
					if (args.includes('output-list')) {
						return {
							ok: true,
							stdout: JSON.stringify([
								{name: 'eDP-1', captured: capturedOutput === 'eDP-1'},
								{name: 'RAIL-1', captured: capturedOutput === 'RAIL-1'},
							]),
							stderr: '',
						}
					}
					if (args.includes('output-set')) {
						capturedOutput = args.at(-1)
						return {ok: true, stdout: '', stderr: ''}
					}
				}
				return {ok: false, stdout: '', stderr: ''}
			},
		})

		// First call detects wayvnc capturing RAIL-1 and switches it to eDP-1
		assert.equal(await hypr.focusSharedScreen(), true)
		assert.equal(capturedOutput, 'eDP-1')
		assert.ok(wayvncCalls.some((a) => a.includes('output-set') && a.at(-1) === 'eDP-1'))

		// Immediate second call is throttled and does not spam wayvncctl once verified on eDP-1
		const countAfterFix = wayvncCalls.length
		assert.equal(await hypr.focusSharedScreen(), false)
		assert.equal(wayvncCalls.length, countAfterFix)
		hypr.close()
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})

test('multi-monitor wayvnc recovery switches capture to the focused physical monitor and deduplicates concurrent callers', async () => {
	const dir = await mkdtemp(join(os.tmpdir(), 'hypr-wayvnc-multi-'))
	try {
		await writeFile(join(dir, 'wayland-1'), '')
		await mkdir(join(dir, 'hypr', 'sig123'), {recursive: true})
		await writeFile(join(dir, 'hypr', 'sig123', '.socket.sock'), '')
		const customCtl = join(dir, 'custom-wayvncctl')
		await writeFile(customCtl, '')

		let capturedOutput = 'RAIL-1'
		let listCalls = 0
		const setTargets = []
		const hypr = createHyprland({
			dataDir: join(dir, 'data'),
			runtimeDir: dir,
			wayvncCtlPath: customCtl,
			vaapiDevice: join(dir, 'none'),
			async exec(cmd, args) {
				if (cmd === 'hyprctl' && args[0] === 'monitors') {
					return {
						ok: true,
						stdout: JSON.stringify([
							{id: 0, name: 'DP-1', width: 1920, height: 1080, focused: false, activeWorkspace: {id: 1}},
							{id: 1, name: 'DP-2', width: 2560, height: 1440, focused: true, activeWorkspace: {id: 2}},
							{id: 2, name: 'RAIL-1', width: 3840, height: 2160, focused: false, activeWorkspace: {id: 11}},
						]),
						stderr: '',
					}
				}
				if (cmd === 'wayvncctl') {
					if (args.includes('output-list')) {
						listCalls++
						await new Promise((r) => setTimeout(r, 25))
						return {
							ok: true,
							stdout: JSON.stringify([
								{name: 'DP-1', captured: capturedOutput === 'DP-1'},
								{name: 'DP-2', captured: capturedOutput === 'DP-2'},
								{name: 'RAIL-1', captured: capturedOutput === 'RAIL-1'},
							]),
							stderr: '',
						}
					}
					if (args.includes('output-set')) {
						capturedOutput = args.at(-1)
						setTargets.push(capturedOutput)
						return {ok: true, stdout: '', stderr: ''}
					}
				}
				return {ok: false, stdout: '', stderr: ''}
			},
		})

		// Concurrent callers share one in-flight recovery and switch wayvnc to focused DP-2 (not DP-1)
		const [r1, r2] = await Promise.all([hypr.focusSharedScreen(), hypr.focusSharedScreen()])
		assert.equal(r1, true)
		assert.equal(r2, true)
		assert.equal(capturedOutput, 'DP-2')
		assert.deepEqual(setTargets, ['DP-2'])
		assert.equal(listCalls, 1)
		hypr.close()
	} finally {
		await rm(dir, {recursive: true, force: true})
	}
})
