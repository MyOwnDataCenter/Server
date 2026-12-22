import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import WebSocket from 'ws'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {isVncInput} from '../omarchyd/hyprland.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'

const KEY_DOWN = Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0xeb])
const KEY_UP = Buffer.from([4, 0, 0, 0, 0, 0, 0xff, 0xeb])
const MOVE = Buffer.from([5, 0, 0, 10, 0, 10])
const CLICK = Buffer.from([5, 1, 0, 10, 0, 10])

test('a key press or a click is input; a release, a move or the handshake is not', () => {
	assert.equal(isVncInput(KEY_DOWN), true)
	assert.equal(isVncInput(CLICK), true)
	assert.equal(isVncInput(KEY_UP), false)
	assert.equal(isVncInput(MOVE), false)
	assert.equal(isVncInput(Buffer.from('RFB 003.008\n')), false)
	assert.equal(isVncInput(Buffer.from([1])), false)
	assert.equal(isVncInput(null), false)
})

test('using the shared screen puts focus back on it before the key reaches the desktop', async (t) => {
	const root = await mkdtemp(join(os.tmpdir(), 'vnc-focus-'))
	t.after(() => rm(root, {recursive: true, force: true}))
	const run = join(root, 'run')
	await mkdir(join(run, 'hypr', 'sig123'), {recursive: true})
	await writeFile(join(run, 'wayland-1'), '')
	await writeFile(join(run, 'hypr', 'sig123', '.socket.sock'), '')
	const events = []
	let railFocused = true
	const monitors = () => [
		{name: 'DP-1', focused: !railFocused, activeWorkspace: {id: 2}, dpmsStatus: true},
		{name: 'RAIL-1', focused: railFocused, activeWorkspace: {id: 50}, dpmsStatus: true},
	]
	const exec = async (cmd, args) => {
		if (cmd === 'hyprctl' && args[0] === 'monitors') return {ok: true, stdout: JSON.stringify(monitors()), stderr: ''}
		if (cmd === 'hyprctl' && (args[0] === 'eval' || args[0] === 'dispatch')) {
			await new Promise((r) => setTimeout(r, 30))
			events.push('focus')
			railFocused = false
			return {ok: true, stdout: 'ok\n', stderr: ''}
		}
		return {ok: false, stdout: '', stderr: ''}
	}
	const sock = join(await mkdtemp('/tmp/vf-'), 'desktop-vnc.sock')
	const vnc = net.createServer((s) => {
		s.write('RFB 003.008\n')
		s.on('data', (d) => {
			for (let i = 0; i < d.length; ) {
				const len = d[i] === 4 ? 8 : d[i] === 5 ? 6 : 1
				events.push(Buffer.from(d.subarray(i, i + len)).toString('hex'))
				i += len
			}
		})
	})
	await new Promise((r) => vnc.listen(sock, r))
	t.after(() => vnc.close())

	const data = join(root, 'data')
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const d = await startOmarchyd({port: 0, dataDir: data, home: root, desktopVncPort: 1, desktopVncSocket: sock, hyprlandOptions: {runtimeDir: run, dataDir: join(root, 'hypr'), vaapiDevice: join(root, 'none'), exec}})
	t.after(() => d.close())
	const login = await (await fetch(`${d.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId: 'owner', password: 'correct horse', client: {id: 't'}})})).json()
	const ticket = (await (await fetch(`${d.url}/trpc/user.createWebSocketTicket`, {method: 'POST', headers: {authorization: `Bearer ${login.result.data.accessToken}`, 'content-type': 'application/json'}, body: JSON.stringify({target: 'machines'})})).json()).result.data
	const ws = new WebSocket(`${d.url.replace('http', 'ws')}/machines/console?machineId=desktop&ticket=${ticket}`, ['binary'])
	t.after(() => ws.terminate())
	await new Promise((r, j) => (ws.once('message', r), ws.once('error', j)))
	await new Promise((r) => setTimeout(r, 100))
	events.length = 0

	railFocused = true
	ws.send(MOVE)
	ws.send(KEY_DOWN)
	ws.send(KEY_UP)
	ws.send(CLICK)
	for (let i = 0; i < 100 && events.length < 5; i++) await new Promise((r) => setTimeout(r, 20))
	assert.deepEqual(events, [MOVE.toString('hex'), 'focus', KEY_DOWN.toString('hex'), KEY_UP.toString('hex'), CLICK.toString('hex')], 'focus first, then the key, everything in order')

	events.length = 0
	await new Promise((r) => setTimeout(r, 1600))
	ws.send(KEY_DOWN)
	for (let i = 0; i < 50 && events.length < 1; i++) await new Promise((r) => setTimeout(r, 20))
	await new Promise((r) => setTimeout(r, 100))
	assert.deepEqual(events, [KEY_DOWN.toString('hex')])
	ws.close()
})
