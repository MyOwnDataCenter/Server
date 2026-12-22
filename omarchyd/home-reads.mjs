
import {execFile} from 'node:child_process'

import {appRequestEvents} from './app-requests.mjs'
import {isNixosGuest, nixosGuestExec} from './guest-install.mjs'
import {createQemuAgent} from './qemu-agent.mjs'
import {remoteGuestAgentRun} from './remote-guest-agent.mjs'
import {signInsQuery} from './sign-ins.mjs'

export function readRequestEvents(now = Date.now()) {
	return appRequestEvents(now)
}

export function readSignIns({machines, run} = {}) {
	return signInsQuery({machines, run})
}

export async function readPlaces(list) {
	if (typeof list !== 'function') return null
	try {
		const rows = await list()
		return Array.isArray(rows) ? rows : null
	} catch {
		return null
	}
}

export function signInTargets({guests, computers} = {}) {
	const machines = []
	for (const guest of Array.isArray(guests) ? guests : []) {
		const id = guest && typeof guest.id === 'string' ? guest.id : ''
		if (!id) continue
		const row = {id, kind: 'guest', hostId: typeof guest.hostId === 'string' && guest.hostId ? guest.hostId : 'server'}
		if (typeof guest.osId === 'string') row.osId = guest.osId
		if (guest.nixos === true) row.nixos = true
		machines.push(row)
	}
	for (const computer of Array.isArray(computers) ? computers : []) {
		const id = computer && typeof computer.id === 'string' ? computer.id : ''
		if (!id || computer.guestOf || computer.containerOf) continue
		machines.push({id, kind: 'computer'})
	}
	return machines
}

export async function guestCommandOut(agent, cmd, waitMs = 2_500) {
	try {
		const started = await agent.exec(cmd)
		if (!started?.pid) return null
		const until = Date.now() + waitMs
		while (Date.now() < until) {
			const result = await agent.status(started.pid)
			if (result?.exited) return result.exitcode === 0 ? String(result.out ?? '') : null
			await new Promise((resolve) => setTimeout(resolve, 40))
		}
		return null
	} catch {
		return null
	}
}

function virsh(cmd, args) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, {timeout: 8_000, maxBuffer: 1024 * 1024, env: {...process.env, LC_ALL: 'C'}}, (error, stdout, stderr) => {
			if (error) {
				error.message = String(stderr || error.message || 'loginctl failed')
				reject(error)
				return
			}
			resolve(String(stdout ?? ''))
		})
	})
}

export async function guestLoginctl(machine, args, call) {
	const hostId = machine?.hostId && machine.hostId !== 'server' ? machine.hostId : null
	const domain = `omarchy-${machine.id}`
	const agent = hostId
		? createQemuAgent({run: remoteGuestAgentRun({call: (name, body) => call(hostId, name, body, 8_000), guestId: machine.id}), domain})
		: createQemuAgent({run: virsh, domain})
	const cmd = isNixosGuest(machine?.osId, machine?.nixos) ? nixosGuestExec({path: 'loginctl', args}) : {path: 'loginctl', args}
	return guestCommandOut(agent, cmd)
}

export async function computerLoginctl(machine, args, call) {
	if (typeof call !== 'function') return null
	try {
		const out = await call(machine.id, 'sign-ins', {args}, 8_000)
		return typeof out === 'string' ? out : null
	} catch {
		return null
	}
}
