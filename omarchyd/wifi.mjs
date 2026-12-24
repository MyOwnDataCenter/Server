import {readdir} from 'node:fs/promises'

import {RpcError} from './rpc.mjs'

// nmcli -t separates fields with ":" and puts a "\" before any ":" or "\" inside one.
function splitTerse(line) {
	const out = ['']
	for (let i = 0; i < line.length; i++) {
		if (line[i] === '\\' && i + 1 < line.length) out[out.length - 1] += line[++i]
		else if (line[i] === ':') out.push('')
		else out[out.length - 1] += line[i]
	}
	return out
}

export function parseNmcliNetworks(text) {
	const best = new Map()
	for (const line of String(text ?? '').split('\n')) {
		const f = splitTerse(line)
		if (f.length !== 4 || !f[3]) continue
		const [inUse, signal, security, ssid] = f
		const n = {ssid, signal: Number(signal) || 0, authenticated: !!security && security !== '--', active: inUse === '*'}
		const had = best.get(ssid)
		// One name can come from several access points: keep the one in use, else the strongest.
		if (!had || (n.active && !had.active) || (n.active === had.active && n.signal > had.signal)) best.set(ssid, n)
	}
	return [...best.values()].sort((a, b) => Number(b.active) - Number(a.active) || b.signal - a.signal)
}

const wirelessInterface = async () => {
	const nets = await readdir('/sys/class/net').catch(() => [])
	for (const n of nets) if (await readdir(`/sys/class/net/${n}/wireless`).then(() => true, () => false)) return n
	return null
}

// Omarchy 4 runs Wi-Fi with NetworkManager; earlier versions used iwd.
export function createWifi({sh, helper, iface = wirelessInterface}) {
	const clean = (t) => t.replace(/\x1b\[[0-9;]*m/g, '')
	const networkManager = async () => {
		const r = await sh('nmcli', ['-t', '-f', 'RUNNING', 'general'], 5000)
		return r.ok && r.out.trim() === 'running'
	}
	const nmList = async (i, rescan) => {
		const r = await sh('nmcli', ['-t', '-f', 'IN-USE,SIGNAL,SECURITY,SSID', 'device', 'wifi', 'list', 'ifname', i, '--rescan', rescan], 20_000)
		return r.ok ? parseNmcliNetworks(r.out) : null
	}
	// A service that runs without anyone signed in may not change NetworkManager, so the root helper does.
	const nmChange = async (verb, args, input) => {
		try {
			await helper(verb, args, input)
		} catch (e) {
			if (/Unknown action/.test(e?.message ?? '')) throw new RpcError('PRECONDITION_FAILED', 'Changing Wi-Fi needs an update to this server’s tools. Run the installer again.')
			throw e
		}
		return true
	}
	return {
		async supported() {
			return !!(await iface()) && ((await networkManager()) || (await sh('iwctl', ['--version'], 5000)).ok)
		},
		async connected() {
			const i = await iface()
			if (!i) return {status: 'disconnected'}
			let ssid
			if (await networkManager()) ssid = (await nmList(i, 'no'))?.find((n) => n.active)?.ssid
			else ssid = /Connected network\s+(.+?)\s*$/m.exec(clean((await sh('iwctl', ['station', i, 'show'], 8000)).out))?.[1]
			return ssid ? {status: 'connected', ssid} : {status: 'disconnected'}
		},
		async networks() {
			const i = await iface()
			if (!i) return []
			if (await networkManager()) return (await nmList(i, 'auto')) ?? (await nmList(i, 'no')) ?? []
			await sh('iwctl', ['station', i, 'scan'], 8000)
			const r = await sh('iwctl', ['station', i, 'get-networks'], 8000)
			const out = []
			for (const raw of clean(r.out).split('\n')) {
				const m = /^\s*(>?)\s*(.+?)\s{2,}(psk|open|8021x|wep)\s+(\*+)\s*$/.exec(raw)
				if (m) out.push({ssid: m[2].trim(), signal: Math.round((m[4].length / 4) * 100), authenticated: m[3] !== 'open', active: m[1] === '>'})
			}
			return out
		},
		async connect(input) {
			const i = await iface()
			const ssid = String(input?.ssid ?? '')
			if (!i) throw new RpcError('PRECONDITION_FAILED', 'This server has no Wi-Fi')
			if (!ssid || ssid.length > 64 || /[\x00-\x1f]/.test(ssid)) throw new RpcError('BAD_REQUEST', 'Pick a network')
			const pw = typeof input?.password === 'string' ? input.password : null
			if (await networkManager()) return nmChange('wifi-connect', [i, ssid], pw ?? '')
			const r = await sh('iwctl', [...(pw ? ['--passphrase', pw] : []), 'station', i, 'connect', ssid], 30_000)
			if (!r.ok) throw new RpcError('BAD_GATEWAY', /passphrase|authentication|operation failed/i.test(r.err + r.out) ? 'Couldn’t connect. Check the password.' : `Couldn’t connect to ${ssid}`)
			return true
		},
		async disconnect() {
			const i = await iface()
			if (!i) return true
			if (await networkManager()) return nmChange('wifi-disconnect', [i])
			await sh('iwctl', ['station', i, 'disconnect'], 10_000)
			return true
		},
	}
}
