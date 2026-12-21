import {execFile} from 'node:child_process'

import {openShell} from './terminal.mjs'

const SERVER_RUNTIME_COMMAND = {
	apt: 'sudo DEBIAN_FRONTEND=noninteractive apt-get install -y podman docker-compose',
	dnf: 'sudo dnf install -y podman docker-compose',
	pacman: 'sudo pacman -S --needed --noconfirm podman docker-compose',
	zypper: 'sudo zypper --non-interactive install podman docker-compose',
}
const PACKAGE_MANAGERS = [['apt', 'apt-get'], ['dnf', 'dnf'], ['pacman', 'pacman'], ['zypper', 'zypper']]
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g
const SUDO_PROMPT = /(?:\[sudo\] password for \S+:[ \t]*|Password:[ \t]*)$/i

export function serverRuntimeCommandFor(pkg) {
	return SERVER_RUNTIME_COMMAND[pkg] || ''
}

function commandExists(bin) {
	if (!/^[A-Za-z0-9._+-]+$/.test(bin)) return Promise.resolve(false)
	return new Promise((resolve) => {
		execFile('sh', ['-c', 'command -v "$1"', 'sh', bin], {timeout: 8_000}, (error) => resolve(!error))
	})
}

export async function detectServerRuntimeCommand(exists = commandExists) {
	for (const [id, bin] of PACKAGE_MANAGERS) {
		if (await exists(bin)) return serverRuntimeCommandFor(id)
	}
	return ''
}

export function createSudoGate() {
	let tail = ''
	let awaiting = false
	let answered = ''
	let line = ''
	return {
		output(text) {
			tail = (tail + String(text ?? '')).slice(-800)
			const clean = tail.replace(ANSI, '').replace(/[\r\n]+$/g, '')
			if (tail !== answered && SUDO_PROMPT.test(clean)) awaiting = true
		},
		input(text) {
			if (!awaiting) return null
			line += String(text ?? '')
			if (line.length > 1024) {
				line = ''
				awaiting = false
				answered = tail
				return null
			}
			const nl = line.search(/[\r\n]/)
			if (nl < 0) return null
			const write = `${line.slice(0, nl)}\n`
			line = ''
			awaiting = false
			answered = tail
			return write
		},
	}
}

export async function attachServerRuntime(ws, {cols = 80, rows = 24, command = null, open = openShell} = {}) {
	const line = command ?? (await detectServerRuntimeCommand())
	if (!line || !Object.values(SERVER_RUNTIME_COMMAND).includes(line)) {
		ws.close(1011, 'This computer’s package manager can’t install Podman from here.')
		return
	}
	const child = open({cols, rows, command: ['bash', '-lc', line]})
	child.stdin.on('error', () => {})
	const gate = createSudoGate()
	const send = (buf) => {
		if (ws.readyState === ws.OPEN && ws.bufferedAmount < 1024 * 1024) ws.send(buf, {binary: true})
	}
	const onData = (buf) => {
		gate.output(buf.toString('utf8'))
		send(buf)
	}
	child.stdout.on('data', onData)
	child.stderr.on('data', onData)
	ws.on('message', (data, isBinary) => {
		if (isBinary) return
		const write = gate.input(Buffer.from(data).toString('utf8'))
		if (write && child.stdin.writable) child.stdin.write(write)
	})
	const stop = () => {
		if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
	}
	ws.on('close', stop)
	child.on('error', () => {
		if (ws.readyState === ws.OPEN) ws.close(1011, 'Podman didn’t install')
	})
	child.on('exit', (code) => {
		if (ws.readyState === ws.OPEN) ws.close(code === 0 ? 1000 : 1011, code === 0 ? '' : 'Podman didn’t install')
	})
}
