import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {EventEmitter} from 'node:events'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {TMUX_CONF, createOsc52ClipScanner, createTerminalSessions, createTmux, noteSharedClip, parseClientControl} from '../omarchyd/terminal.mjs'

let hasTmux = true
try {
	execFileSync('tmux', ['-V'], {stdio: 'ignore'})
} catch {
	hasTmux = false
}

const fake = () => {
	const ws = Object.assign(new EventEmitter(), {OPEN: 1, readyState: 1, out: '', send(m) {
		if (typeof m !== 'string') this.out += Buffer.from(m).toString()
	}, close() {
		this.readyState = 3
		this.emit('close')
	}})
	return ws
}
const until = async (fn, ms = 8000) => {
	for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await fn()) return
	throw new Error('timed out')
}

test('the settings keep the terminal’s own scrollback and hide the status bar', () => {
	assert.match(TMUX_CONF, /set -g status off/)
	assert.match(TMUX_CONF, /smcup@:rmcup@/)
})

test('your shell is the same after omarchyd restarts', {skip: !hasTmux && 'tmux isn’t installed'}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-tmux-'))
	const socket = `omarchy-test-${process.pid}`
	const tmux = createTmux({conf: join(root, 'tmux.conf'), socket})
	const shell = {home: root, cwd: root, env: {...process.env, SHELL: '/bin/bash'}}
	try {
		const first = createTerminalSessions({tmux})
		const a = fake()
		assert.equal((await first.attach(a, {userId: 'owner', cols: 80, rows: 24, shell})).resumed, false)
		await new Promise((r) => setTimeout(r, 400))
		a.emit('message', 'export KEPT=still-$((20+3)); echo set-$KEPT\r', false)
		await until(() => a.out.includes('set-still-23'))
		assert.match(await readFile(join(root, 'tmux.conf'), 'utf8'), /status off/)
		first.close()
		await new Promise((r) => setTimeout(r, 400))

		const second = createTerminalSessions({tmux})
		const b = fake()
		assert.equal((await second.attach(b, {userId: 'owner', cols: 80, rows: 24, shell})).resumed, true)
		await new Promise((r) => setTimeout(r, 400))
		b.emit('message', 'echo got-$KEPT\r', false)
		await until(() => b.out.includes('got-still-23'))

		const c = fake()
		assert.equal((await second.attach(c, {userId: 'owner', cols: 80, rows: 24, fresh: true, shell})).resumed, false)
		await new Promise((r) => setTimeout(r, 400))
		c.emit('message', 'echo fresh-[$KEPT]\r', false)
		await until(() => c.out.includes('fresh-[]'))
		second.close()

		const third = createTerminalSessions({tmux})
		const d = fake()
		await third.attach(d, {userId: 'owner', appId: 'immich', cols: 80, rows: 24, shell: {...shell, command: ['/bin/sh']}})
		third.close()
	} finally {
		try {
			execFileSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'})
		} catch {
		}
		await rm(root, {recursive: true, force: true})
	}
})

test('opening the terminal sends tmux’s paste buffer', {skip: !hasTmux && 'tmux isn’t installed'}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-tmux-clip-'))
	const socket = `omarchy-test-clip-${process.pid}`
	const tmux = createTmux({conf: join(root, 'tmux.conf'), socket})
	const shell = {home: root, cwd: root, env: {...process.env, SHELL: '/bin/bash'}}
	try {
		execFileSync('tmux', ['-L', socket, 'new-session', '-d', '-s', 'seed', 'sleep', '30'], {stdio: 'ignore'})
		execFileSync('tmux', ['-L', socket, 'set-buffer', '--', 'copied-in-tmux'], {stdio: 'ignore'})
		const sessions = createTerminalSessions({tmux})
		const messages = []
		const ws = Object.assign(new EventEmitter(), {
			OPEN: 1,
			readyState: 1,
			send(m) {
				if (typeof m === 'string') messages.push(JSON.parse(m))
			},
			close() {
				this.readyState = 3
				this.emit('close')
			},
		})
		await sessions.attach(ws, {userId: 'owner', cols: 80, rows: 24, shell})
		assert.deepEqual(
			messages.filter((m) => m.type === 'clipboard'),
			[{type: 'clipboard', text: 'copied-in-tmux'}],
		)
		sessions.close()
	} finally {
		try {
			execFileSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'})
		} catch {
		}
		await rm(root, {recursive: true, force: true})
	}
})

test('a program copy is one clip even when the bytes arrive in pieces', () => {
	const scan = createOsc52ClipScanner()
	const hello = Buffer.from('\x1b]52;c;aGVsbG8=\x07')
	assert.deepEqual(scan.push(hello.subarray(0, 4)), [])
	assert.deepEqual(scan.push(hello.subarray(4)), ['hello'])
	assert.deepEqual(scan.push(Buffer.from('\x1b]52;c;?\x07')), [])
	const state = {userId: '', text: '', at: 0}
	assert.equal(noteSharedClip(state, 'owner', 'hello', 1000), true)
	assert.equal(noteSharedClip(state, 'owner', 'hello', 1500), false)
	assert.equal(noteSharedClip(state, 'owner', 'hello', 2000), true)
	assert.equal(noteSharedClip(state, 'owner', 'other', 2000), true)
})

test('a clipboard frame is not a keystroke', () => {
	assert.deepEqual(parseClientControl(Buffer.from(JSON.stringify({type: 'clipboard-get'})), true), {type: 'clipboard-get'})
	assert.deepEqual(parseClientControl(Buffer.from(JSON.stringify({type: 'clipboard-set', text: 'hi'})), true), {type: 'clipboard-set', text: 'hi'})
	assert.equal(parseClientControl(Buffer.from(JSON.stringify({type: 'resize', cols: 80, rows: 24})), true), null)
	assert.equal(parseClientControl('{"type":"clipboard-get"}', false), null)
	assert.equal(parseClientControl(Buffer.from(JSON.stringify({type: 'clipboard-set', text: ''})), true), null)
	assert.equal(parseClientControl(Buffer.from(JSON.stringify({type: 'clipboard-set', text: 'x'.repeat(128 * 1024 + 1)})), true), null)
})

test('a copy on one terminal tab is MODC’s clipboard on the other', {skip: !hasTmux && 'tmux isn’t installed'}, async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'omarchy-tmux-clip-'))
	const socket = `omarchy-test-clip2-${process.pid}`
	const tmux = createTmux({conf: join(root, 'tmux.conf'), socket})
	const shell = {home: root, cwd: root, env: {...process.env, SHELL: '/bin/bash'}}
	const listen = () => {
		const messages = []
		const ws = Object.assign(new EventEmitter(), {
			OPEN: 1,
			readyState: 1,
			send(m) {
				if (typeof m === 'string') messages.push(JSON.parse(m))
			},
			close() {
				this.readyState = 3
				this.emit('close')
			},
		})
		return {ws, messages}
	}
	try {
		const saved = []
		const sessions = createTerminalSessions({tmux, onSharedClip: (userId, text) => saved.push({userId, text})})
		const a = listen()
		const b = listen()
		await sessions.attach(a.ws, {userId: 'owner', cols: 80, rows: 24, shell})
		await sessions.attach(b.ws, {userId: 'owner', tab: '2', cols: 80, rows: 24, shell})
		a.messages.length = 0
		b.messages.length = 0
		const text = 'from-the-other-tab\nline2'
		a.ws.emit('message', Buffer.from(JSON.stringify({type: 'clipboard-set', text})), true)
		await until(() => b.messages.some((m) => m.type === 'clipboard' && m.text === text))
		assert.equal(execFileSync('tmux', ['-L', socket, 'show-buffer'], {encoding: 'utf8'}), text)
		assert.deepEqual(saved, [{userId: 'owner', text}])
		b.ws.emit('message', Buffer.from(JSON.stringify({type: 'clipboard-get'})), true)
		await until(() => b.messages.some((m) => m.reply === true && m.text === text))
		sessions.close()
	} finally {
		try {
			execFileSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'})
		} catch {
		}
		await rm(root, {recursive: true, force: true})
	}
})
