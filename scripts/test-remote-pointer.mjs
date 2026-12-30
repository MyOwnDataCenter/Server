#!/usr/bin/env node
// Move and click through each guest monitor's remote desktop, then check the guest pointer.
import {execFile} from 'node:child_process'
import net from 'node:net'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'

import {guestPointer} from '../web/src/consoleHelpers.ts'
import {pointerLayoutCommand, pointerSpans} from '../omarchyd/pointerLayout.mjs'

const execFileAsync = promisify(execFile)
const TOLERANCE = 4
const ID = process.env.OMARCHY_POINTER_ID || '4f672b90'

function argValue(flag, fallback) {
	const index = process.argv.indexOf(flag)
	if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
	return fallback
}

const machineId = argValue('--id', ID)
const domain = `omarchy-${machineId}`
const vmDir = argValue('--vm-dir', join(homedir(), '.local/share/omarchy-server/omarchyd/machines/vms', machineId))

function vncPath(monitor) {
	return join(vmDir, monitor === 1 ? 'vnc.sock' : `vnc-${monitor - 1}.sock`)
}

async function virsh(uri, args) {
	const {stdout} = await execFileAsync('virsh', ['-c', uri, ...args], {timeout: 15000})
	return stdout
}

async function libvirtUri() {
	const uid = process.getuid?.() ?? 1000
	const uris = [
		'qemu:///session',
		`qemu+unix:///session?socket=/run/user/${uid}/libvirt/virtqemud-sock`,
	]
	for (const uri of uris) {
		try {
			const state = (await virsh(uri, ['domstate', domain])).trim()
			if (state === 'running') return uri
		} catch {
			// Try the other session daemon. A newer socket can miss a guest the older one still owns.
		}
	}
	throw new Error(`${domain} is not running`)
}

async function guestExec(uri, script) {
	const started = JSON.parse(await virsh(uri, ['qemu-agent-command', domain, JSON.stringify({
		execute: 'guest-exec',
		arguments: {path: '/bin/sh', arg: ['-c', script], 'capture-output': true},
	})]))
	const pid = started.return.pid
	for (let i = 0; i < 50; i++) {
		const status = JSON.parse(await virsh(uri, ['qemu-agent-command', domain, JSON.stringify({
			execute: 'guest-exec-status',
			arguments: {pid},
		})])).return
		if (status.exited) {
			const out = Buffer.from(status['out-data'] || '', 'base64').toString()
			const err = Buffer.from(status['err-data'] || '', 'base64').toString()
			if (status.exitcode) throw new Error(err || out || `guest command failed: ${status.exitcode}`)
			return out
		}
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	throw new Error('guest command timed out')
}

const XENV = 'auth=$(ps -eo args | sed -n "s/^\\(Xorg\\|Xwayland\\|.*\\/Xorg\\|.*\\/Xwayland\\) .* -auth \\([^ ]*\\).*/\\2/p" | head -1); export DISPLAY=:0 XAUTHORITY="$auth"'

async function readSpans(uri) {
	const command = pointerLayoutCommand()
	const text = await guestExec(uri, command.args[1])
	return {text, spans: pointerSpans(text)}
}

function parseActive(text) {
	const rows = []
	for (const line of String(text).split('\n')) {
		const hit = /^\s*(\d+):\s+\+?\*?(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(\d+)\+(\d+)/.exec(line)
		if (!hit) continue
		rows.push({name: hit[2], w: Number(hit[3]), h: Number(hit[4]), x: Number(hit[5]), y: Number(hit[6])})
	}
	return rows
}

async function setLayout(uri, layout) {
	const body = layout === 'single'
		? 'xrandr --output Virtual-1 --mode 1280x800 --pos 0x0 --primary --output Virtual-2 --off'
		: layout === 'horizontal'
			? 'xrandr --output Virtual-1 --mode 1280x800 --pos 0x0 --primary --output Virtual-2 --mode 1280x800 --pos 1280x0'
			: 'xrandr --output Virtual-1 --mode 1280x800 --pos 0x0 --primary --output Virtual-2 --mode 1280x800 --pos 0x800'
	await guestExec(uri, `${XENV}; ${body}`)
	await new Promise((resolve) => setTimeout(resolve, 400))
}

async function restoreLayout(uri, saved) {
	if (!saved.length) return
	const parts = saved.map((row, index) => {
		const primary = index === 0 ? ' --primary' : ''
		return `--output ${row.name} --mode ${row.w}x${row.h} --pos ${row.x}x${row.y}${primary}`
	})
	await guestExec(uri, `${XENV}; xrandr ${parts.join(' ')}`)
}

function reader(socket) {
	let buf = Buffer.alloc(0)
	const waiters = []
	const fail = (err) => {
		while (waiters.length) waiters.shift().reject(err)
	}
	socket.on('data', (chunk) => {
		buf = Buffer.concat([buf, chunk])
		while (waiters.length && buf.length >= waiters[0].size) {
			const waiter = waiters.shift()
			const out = buf.subarray(0, waiter.size)
			buf = buf.subarray(waiter.size)
			waiter.resolve(out)
		}
	})
	socket.on('error', fail)
	socket.on('close', () => fail(new Error('VNC connection closed')))
	return (size) => new Promise((resolve, reject) => {
		if (buf.length >= size) {
			const out = buf.subarray(0, size)
			buf = buf.subarray(size)
			resolve(out)
			return
		}
		const timer = setTimeout(() => reject(new Error('VNC read timed out')), 8000)
		waiters.push({
			size,
			resolve: (value) => {
				clearTimeout(timer)
				resolve(value)
			},
			reject: (err) => {
				clearTimeout(timer)
				reject(err)
			},
		})
	})
}

async function openVnc(path) {
	const socket = net.connect(path)
	await new Promise((resolve, reject) => {
		socket.once('connect', resolve)
		socket.once('error', reject)
	})
	const readExact = reader(socket)
	const version = await readExact(12)
	if (!version.toString().startsWith('RFB ')) throw new Error(`not a VNC server: ${path}`)
	socket.write('RFB 003.008\n')
	const count = (await readExact(1))[0]
	if (!count) throw new Error(`VNC server refused ${path}`)
	const types = await readExact(count)
	if (!types.includes(1)) throw new Error(`VNC server wants authentication: ${path}`)
	socket.write(Buffer.from([1]))
	const auth = (await readExact(4)).readUInt32BE(0)
	if (auth !== 0) throw new Error(`VNC authentication failed: ${path}`)
	socket.write(Buffer.from([1]))
	const init = await readExact(24)
	const width = init.readUInt16BE(0)
	const height = init.readUInt16BE(2)
	const nameLen = init.readUInt32BE(20)
	if (nameLen) await readExact(nameLen)
	const encodings = Buffer.alloc(8)
	encodings[0] = 2
	encodings.writeUInt16BE(1, 2)
	encodings.writeInt32BE(0, 4)
	socket.write(encodings)
	const update = Buffer.alloc(10)
	update[0] = 3
	update.writeUInt16BE(width, 6)
	update.writeUInt16BE(height, 8)
	socket.write(update)
	return {socket, width, height}
}

function sendPointer(socket, x, y, mask) {
	const buf = Buffer.alloc(6)
	buf[0] = 5
	buf[1] = mask
	buf.writeUInt16BE(x, 2)
	buf.writeUInt16BE(y, 4)
	socket.write(buf)
}

async function guestPointerState(uri) {
	const out = await guestExec(uri, `${XENV}; python3 - <<'PY'
import ctypes, ctypes.util
x11 = ctypes.cdll.LoadLibrary(ctypes.util.find_library("X11"))
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XQueryPointer.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_uint)]
x11.XQueryPointer.restype = ctypes.c_int
display = x11.XOpenDisplay(None)
if not display:
    raise SystemExit("cannot open display")
root = x11.XDefaultRootWindow(display)
root_return = ctypes.c_ulong()
child = ctypes.c_ulong()
root_x = ctypes.c_int()
root_y = ctypes.c_int()
win_x = ctypes.c_int()
win_y = ctypes.c_int()
mask = ctypes.c_uint()
ok = x11.XQueryPointer(display, root, ctypes.byref(root_return), ctypes.byref(child), ctypes.byref(root_x), ctypes.byref(root_y), ctypes.byref(win_x), ctypes.byref(win_y), ctypes.byref(mask))
if not ok:
    raise SystemExit("cannot read the pointer")
print(f"{root_x.value} {root_y.value} {mask.value}")
PY`)
	const [x, y, mask] = out.trim().split(/\s+/).map(Number)
	return {x, y, mask}
}

function near(actual, expected) {
	return Math.abs(actual - expected) <= TOLERANCE
}

function pointsFor(span) {
	return [
		{x: 40, y: 30},
		{x: Math.floor(span.w / 2), y: Math.floor(span.h / 2)},
		{x: span.w - 41, y: span.h - 31},
	]
}

async function checkMonitor(uri, layout, monitor, count, fb, spans) {
	const span = spans[monitor - 1]
	const vnc = await openVnc(vncPath(monitor))
	try {
		if (vnc.width !== fb.w || vnc.height !== fb.h) {
			throw new Error(`${layout} monitor ${monitor} picture is ${vnc.width}x${vnc.height}, guest screen is ${fb.w}x${fb.h}`)
		}
		for (const point of pointsFor(span)) {
			const mapped = guestPointer(point, monitor, count, fb, count > 1 ? spans : null)
			const want = {x: span.x + point.x, y: span.y + point.y}
			sendPointer(vnc.socket, mapped.x, mapped.y, 0)
			await new Promise((resolve) => setTimeout(resolve, 150))
			const moved = await guestPointerState(uri)
			if (!near(moved.x, want.x) || !near(moved.y, want.y)) {
				throw new Error(`${layout} monitor ${monitor} move ${point.x},${point.y} landed at ${moved.x},${moved.y}, expected ${want.x},${want.y}`)
			}
			sendPointer(vnc.socket, mapped.x, mapped.y, 1)
			await new Promise((resolve) => setTimeout(resolve, 120))
			const clicked = await guestPointerState(uri)
			sendPointer(vnc.socket, mapped.x, mapped.y, 0)
			await new Promise((resolve) => setTimeout(resolve, 80))
			if ((clicked.mask & 256) === 0) {
				throw new Error(`${layout} monitor ${monitor} click ${point.x},${point.y} did not press the button`)
			}
			if (!near(clicked.x, want.x) || !near(clicked.y, want.y)) {
				throw new Error(`${layout} monitor ${monitor} click ${point.x},${point.y} landed at ${clicked.x},${clicked.y}, expected ${want.x},${want.y}`)
			}
			console.log(`ok ${layout} monitor ${monitor} ${point.x},${point.y} -> ${clicked.x},${clicked.y}`)
		}
	} finally {
		vnc.socket.end()
	}
}

async function spansFor(uri, layout) {
	const {text, spans} = await readSpans(uri)
	const active = parseActive(text)
	if (layout === 'single') {
		if (active.length !== 1) throw new Error(`single monitor layout still has ${active.length} screens`)
		return active.map(({x, y, w, h}) => ({x, y, w, h}))
	}
	if (spans.length < 2) throw new Error(`${layout} layout did not report both screens`)
	if (layout === 'horizontal' && !(spans[1].x >= spans[0].x + spans[0].w - 1 && spans[1].y === spans[0].y)) {
		throw new Error(`horizontal layout is ${JSON.stringify(spans)}`)
	}
	if (layout === 'vertical' && !(spans[1].y >= spans[0].y + spans[0].h - 1 && spans[1].x === spans[0].x)) {
		throw new Error(`vertical layout is ${JSON.stringify(spans)}`)
	}
	return spans
}

const uri = await libvirtUri()
const saved = parseActive((await readSpans(uri)).text)
let failed = false
try {
	for (const layout of ['single', 'horizontal', 'vertical']) {
		await setLayout(uri, layout)
		const spans = await spansFor(uri, layout)
		const count = spans.length
		const fb = {w: spans[0].w, h: spans[0].h}
		for (let monitor = 1; monitor <= count; monitor++) {
			await checkMonitor(uri, layout, monitor, count, fb, spans)
		}
	}
	console.log('REMOTE_POINTER: pass')
} catch (err) {
	failed = true
	console.error(err instanceof Error ? err.message : err)
	console.log('REMOTE_POINTER: fail')
} finally {
	try {
		await restoreLayout(uri, saved)
	} catch (err) {
		failed = true
		console.error(`restore failed: ${err instanceof Error ? err.message : err}`)
	}
}
process.exit(failed ? 1 : 0)
