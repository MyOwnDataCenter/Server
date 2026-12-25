// Move from Proxmox: connect to a Proxmox VE server over SSH, see its virtual machines and LXC
// containers, and bring the chosen ones over. Proxmox itself isn't changed, except that a running VM
// is shut down while its disks are copied (only when that's asked for), and a container is backed up
// with vzdump (live by default; stop mode, which starts it again afterwards, when asked).
//
// - SSH as root, with password, pasted private key, or this server's own SSH key. Secrets stay in
//   memory (or a 0o600 temp key file removed on disconnect) and reach ssh through SSH_ASKPASS, never
//   a command line. One ControlMaster connection is reused. Proxmox's host key is recorded on first
//   connect (its fingerprint is shown) and required after.
// - VMs: `qm config` gives cores, memory, firmware, machine type, network card and disks. Each disk's
//   place comes from `pvesm path`. Block devices (LVM-thin, ZFS) are streamed with dd over SSH,
//   compressed with zstd when both sides can, and written here as sparse files; file disks (qcow2, raw)
//   come over with rsync. A UEFI VM's EFI disk (its boot entries) comes too. Then the VM is made here
//   like any imported VM (machines.importVm). Disks on Ceph or other network storage, passed-through
//   drives and devices, and the TPM aren't brought over (said per VM).
// - Containers: `vzdump --stdout` streams a backup into Home/Proxmox, it's imported as a template, and
//   a container is made from it with the same cores, memory and disk size.
// Owner only (server.mjs wraps the procedures).
import {spawn as nodeSpawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {chmod, mkdir, open, readFile, readdir, rm, stat, statfs, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {Writable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import zlib from 'node:zlib'

import {writeAtomic} from './atomic.mjs'
import {defaultSpawn} from './backups.mjs'
import {RpcError} from './rpc.mjs'

const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*|\d{1,3}(?:\.\d{1,3}){3})$/
const VMID = /^[1-9]\d{2,8}$/
const VOLID = /^[A-Za-z0-9][A-Za-z0-9_.-]*:[A-Za-z0-9_./+-]+$/
export const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const canUnzstd = typeof zlib.createZstdDecompress === 'function'
// The part of an EFI disk that holds the firmware's settings: OVMF's 4 MB build and the older 2 MB one.
const EFI_VARS_BYTES = {'4m': 540672, '2m': 131072}

/** `qm config` / `pct config`: key: value lines, up to the first snapshot section. */
export function parseConfig(text) {
	const out = {}
	for (const raw of String(text ?? '').split('\n')) {
		const line = raw.trim()
		if (line.startsWith('[')) break
		const m = /^([a-z][a-z0-9_-]*):\s?(.*)$/.exec(line)
		if (m) out[m[1]] = m[2]
	}
	return out
}
/** "volid,key=value,…" → {first, o}. */
export function options(value) {
	const parts = String(value ?? '').split(',')
	const first = parts.shift() ?? ''
	const o = {}
	for (const p of parts) {
		const i = p.indexOf('=')
		if (i > 0) o[p.slice(0, i)] = p.slice(i + 1)
	}
	return {first, o}
}
/** Proxmox sizes: "32G", "512M", "1T", "4096" (bytes). */
export function sizeBytes(s) {
	const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(String(s ?? '').trim())
	if (!m) return 0
	return Math.round(Number(m[1]) * 1024 ** ' KMGT'.indexOf((m[2] || ' ').toUpperCase()))
}
export function slug(name, fallback = 'guest') {
	const s = String(name ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 50)
		.replace(/-+$/, '')
	return /^[a-z]/.test(s) ? s : `${fallback}${s ? `-${s}` : ''}`.slice(0, 50)
}
const listOf = (conf, re) => Object.keys(conf).filter((k) => re.test(k))

/** A VM's `qm config` → what's needed to make it here, and what doesn't come along. */
export function vmPlan(vmid, conf, state = '', cpuCount = os.cpus().length) {
	const notes = []
	const problems = []
	const disks = []
	const bootOrder = /order=([^,]+)/.exec(conf.boot ?? '')?.[1]?.split(';') ?? []
	for (const key of listOf(conf, /^(virtio|scsi|sata|ide)\d+$/)) {
		const {first, o} = options(conf[key])
		if (o.media === 'cdrom' || first === 'none' || first === 'cdrom') continue
		if (first.startsWith('/')) {
			notes.push(`A whole drive passed to it (${first}) isn’t brought over.`)
			continue
		}
		if (!VOLID.test(first)) {
			notes.push(`Its disk ${key} (${first}) isn’t brought over.`)
			continue
		}
		disks.push({key, volid: first, bus: key.startsWith('virtio') ? 'virtio' : 'sata', size: sizeBytes(o.size)})
	}
	// The disk it starts from first.
	disks.sort((a, b) => {
		const ia = bootOrder.indexOf(a.key)
		const ib = bootOrder.indexOf(b.key)
		return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
	})
	const firmware = conf.bios === 'ovmf' ? 'efi' : 'bios'
	let efi = null
	if (firmware === 'efi' && conf.efidisk0) {
		const {first, o} = options(conf.efidisk0)
		if (VOLID.test(first)) efi = {volid: first, type: o.efitype === '4m' ? '4m' : '2m'}
	}
	const cores = Math.max(1, (Number(conf.cores) || 1) * (Number(conf.sockets) || 1))
	const memoryMb = Math.max(256, Number(/(\d+)/.exec(conf.memory ?? '')?.[1] ?? 2048))
	const net = conf.net0 ? options(conf.net0) : null
	const [model, mac] = net ? net.first.split('=') : []
	if (listOf(conf, /^hostpci\d+$/).length || listOf(conf, /^usb\d+$/).length) notes.push('Hardware passed through to it (a graphics card or USB device) isn’t brought over.')
	if (conf.tpmstate0) notes.push('Its TPM isn’t brought over.')
	if (disks.some((d) => d.key.startsWith('scsi') || d.key.startsWith('ide'))) notes.push('Its SCSI and IDE disks are SATA disks here. Most systems start from them as they are.')
	if (mac) notes.push(`It gets a new network card address (it had ${mac}), so a fixed address on your router needs updating.`)
	if (conf.template === '1') notes.push('It’s a template on Proxmox; here it’s an ordinary machine.')
	const cpuLimit = cpuCount > 0 ? cpuCount : 1
	if (cores > cpuLimit) notes.push(`It has ${cores} CPU cores. This server has ${cpuLimit}, so it comes over with ${cpuLimit}.`)
	if (conf.lock) problems.push(`It’s locked on Proxmox (${conf.lock}). Wait for that to finish, then look again.`)
	if (!disks.length) problems.push('It has no disks this can bring over')
	return {
		vmid: String(vmid),
		name: conf.name || `VM ${vmid}`,
		state,
		os: conf.ostype ?? '',
		cores,
		memoryMb,
		firmware,
		machineType: /q35/.test(conf.machine ?? '') ? 'q35' : 'pc',
		nic: /^e1000/.test(model ?? '') ? 'e1000e' : 'virtio',
		disks,
		efi,
		notes,
		problems,
	}
}

/** A container's `pct config` → what's needed to make it here. */
export function ctPlan(vmid, conf, state = '', cpuCount = os.cpus().length) {
	const notes = []
	const problems = []
	const rootfs = conf.rootfs ? options(conf.rootfs) : null
	const diskGiB = Math.max(1, Math.ceil(sizeBytes(rootfs?.o.size) / 1024 ** 3) || 8)
	const cores = Math.min(Math.max(1, Number(conf.cores) || 1), cpuCount > 0 ? cpuCount : 1)
	if (listOf(conf, /^mp\d+$/).length) notes.push('Its mount points come along only if Proxmox backs them up (their Backup box); they end up inside its own disk here.')
	for (const key of listOf(conf, /^net\d+$/)) {
		const ip = options(conf[key]).o.ip
		if (ip && ip !== 'dhcp' && ip !== 'manual') notes.push(`It had the fixed address ${ip}. Here it gets one from your network; set it again inside it if it needs that one.`)
	}
	if (/nesting=1/.test(conf.features ?? '')) notes.push(`It ran with nesting on (for Docker inside it). If it needs that here, run incus config set ${slug(conf.hostname || `ct-${vmid}`, 'ct')} security.nesting=true in a terminal on this server, then restart it.`)
	if (listOf(conf, /^(dev|lxc\.)/).length) notes.push('Devices passed through to it aren’t brought over.')
	if (conf.template === '1') notes.push('It’s a template on Proxmox; here it’s an ordinary container.')
	if (conf.lock) problems.push(`It’s locked on Proxmox (${conf.lock}). Wait for that to finish, then look again.`)
	if (!rootfs) problems.push('It has no root disk to back up')
	return {
		vmid: String(vmid),
		name: conf.hostname || `ct-${vmid}`,
		state,
		os: conf.ostype ?? '',
		cores,
		memoryMb: Math.max(128, Number(conf.memory) || 512),
		diskGiB,
		notes,
		problems,
	}
}

/** Writes what it's given at the right place, leaving all-zero stretches as holes. */
export function sparseWriter(fh, onBytes = () => {}) {
	const B = 64 * 1024
	const zero = Buffer.alloc(B)
	let pos = 0
	const w = new Writable({
		highWaterMark: 8 * 1024 * 1024,
		write(chunk, _enc, cb) {
			;(async () => {
				for (let i = 0; i < chunk.length; i += B) {
					const part = chunk.subarray(i, Math.min(i + B, chunk.length))
					if (!part.equals(zero.subarray(0, part.length))) await fh.write(part, 0, part.length, pos)
					pos += part.length
				}
				onBytes(pos)
			})().then(() => cb(), cb)
		},
		final(cb) {
			fh.truncate(pos).then(() => cb(), cb)
		},
	})
	w.bytes = () => pos
	return w
}

export function createProxmox({dataDir, files, machines, containers, run = defaultSpawn, spawnImpl = nodeSpawn, now = () => Date.now(), user = 'root', runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir(), pollMs = 3000, cpuCount = os.cpus().length}) {
	const dir = join(dataDir, 'proxmox')
	const knownHosts = join(dir, 'known_hosts')
	const askpass = join(dir, 'askpass.sh')
	const stagingDir = join(dir, 'staging')
	const jobFile = join(dir, 'job.json')
	const controlPath = join(runtimeDir, `modc-proxmox-${process.getuid?.() ?? 0}-%C`)
	let session = null // {host, port, authMode, password, keyFile, version, node, fingerprint, zstd, scan}
	let job = null
	let starting = false
	let idle = null
	let current = null // the copy running now, to stop it on Cancel

	const ready = (async () => {
		await mkdir(dir, {recursive: true, mode: 0o700})
		for (const f of await readdir(dir).catch(() => [])) if (/^key-[0-9a-f]{16}$/.test(f)) await rm(join(dir, f), {force: true}).catch(() => {})
		await rm(stagingDir, {recursive: true, force: true}).catch(() => {})
		await writeFile(askpass, '#!/bin/sh\nprintf \'%s\\n\' "$MODC_PROXMOX_SECRET"\n', {mode: 0o700})
		await chmod(askpass, 0o700)
		try {
			const saved = JSON.parse(await readFile(jobFile, 'utf8'))
			if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
				job = saved
				if (!job.endedAt) {
					Object.assign(job, {endedAt: now(), stopped: 'The server restarted. Choose Done, then connect again to bring over what’s left.'})
					for (const item of job.items ?? []) {
						if (item.status === 'running') Object.assign(item, {status: 'failed', error: 'Stopped when the server restarted'})
						else if (item.status === 'waiting') item.status = 'skipped'
						delete item.step
					}
				}
			}
		} catch {
			/* no earlier move */
		}
	})()
	const saveJob = () => writeAtomic(jobFile, JSON.stringify(job, null, '\t'), {mode: 0o600}).catch(() => {})

	function baseEnv() {
		const env = {LC_ALL: 'C'}
		for (const k of ['PATH', 'HOME', 'USER', 'LANG', 'XDG_RUNTIME_DIR', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k]
		return env
	}
	const sshOpts = (first = false) => {
		const common = ['-o', `ControlPath=${controlPath}`, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=20m', '-o', `UserKnownHostsFile=${knownHosts}`, '-o', `StrictHostKeyChecking=${first ? 'accept-new' : 'yes'}`, '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-p', String(session.port), '-l', user]
		if (session.authMode === 'key') return [...common, '-i', session.keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no', ...(session.password ? [] : ['-o', 'BatchMode=yes'])]
		if (session.authMode === 'hostKey') return [...common, '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no', '-o', 'BatchMode=yes']
		return [...common, '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1']
	}
	const sshEnv = () => (session?.password ? {...baseEnv(), SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', MODC_PROXMOX_SECRET: session.password} : baseEnv())
	function touch() {
		clearTimeout(idle)
		idle = setTimeout(() => (job && !job.endedAt ? touch() : forget()), 2 * 60 * 60_000)
		idle.unref?.()
	}
	function forget() {
		if (!session) return Promise.resolve()
		const old = session
		session = null
		run('ssh', ['-o', `ControlPath=${controlPath}`, '-O', 'exit', '-p', String(old.port), '-l', user, old.host], {env: baseEnv(), timeout: 10_000}).catch(() => {})
		return old.keyFile ? rm(old.keyFile, {force: true}).catch(() => {}) : Promise.resolve()
	}
	function sshError(e) {
		const msg = String(e?.message ?? e)
		if (e?.code === 'ENOENT') return new RpcError('PRECONDITION_FAILED', 'This server needs ssh. Run the installer once more.')
		if (/Permission denied|Authentication failed/i.test(msg))
			return new RpcError('FORBIDDEN', session?.authMode === 'password' ? 'Proxmox didn’t accept that password (it’s root’s password, the one for Proxmox’s web page with “Linux PAM”).' : 'Proxmox didn’t accept that SSH key. Add its public key to /root/.ssh/authorized_keys on Proxmox.')
		if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(msg)) return new RpcError('FORBIDDEN', 'That server isn’t the one you connected to before (its key changed). If you reinstalled Proxmox, choose Forget this server’s key and connect again.')
		if (/Connection refused/i.test(msg)) return new RpcError('PRECONDITION_FAILED', 'Proxmox isn’t accepting SSH on that port.')
		if (/timed out|No route|Could not resolve|Name or service not known/i.test(msg)) return new RpcError('PRECONDITION_FAILED', 'Couldn’t reach that server. Check its name or address, and that it’s on.')
		return new RpcError('INTERNAL_SERVER_ERROR', msg.replace(/^ssh: /, '').slice(0, 300))
	}
	async function remote(command, {timeout = 120_000, first = false} = {}) {
		if (!session) throw new RpcError('PRECONDITION_FAILED', 'Connect to your Proxmox server first')
		touch()
		try {
			const {stdout} = await run('ssh', [...sshOpts(first), session.host, command], {env: sshEnv(), timeout})
			return String(stdout)
		} catch (e) {
			throw sshError(e)
		}
	}
	function parseHostPort(input = {}) {
		let host = String(input.host ?? '')
			.trim()
			.replace(/^https?:\/\//, '')
			.replace(/\/.*$/, '')
		let port = 22
		const hp = /^(.+):(\d{1,5})$/.exec(host)
		if (hp) [host, port] = [hp[1], Number(hp[2])]
		// Proxmox's web page is on 8006; SSH is what's used here.
		if (port === 8006) port = 22
		if (input.port !== undefined && input.port !== null && input.port !== '') port = Number(input.port)
		return {host, port}
	}

	// ---- connect and look around -----------------------------------------------------------------
	async function connect(input = {}) {
		await ready
		if (job && !job.endedAt) throw new RpcError('CONFLICT', 'A move is running')
		const {host, port} = parseHostPort(input)
		if (!HOST.test(host) || !Number.isInteger(port) || !(port > 0 && port < 65536)) throw new RpcError('BAD_REQUEST', 'Enter your Proxmox server’s name or address, like pve.local or 192.168.1.20')
		const privateKey = typeof input.privateKey === 'string' ? input.privateKey.trim() : ''
		const authMode = input.authMode === 'hostKey' ? 'hostKey' : input.authMode === 'key' || privateKey ? 'key' : 'password'
		let password = ''
		let keyFile = null
		if (authMode === 'password') {
			password = String(input.password ?? '')
			if (!password || /[\r\n]/.test(password) || password.length > 512) throw new RpcError('BAD_REQUEST', 'Enter Proxmox’s root password')
		} else if (authMode === 'key') {
			if (!privateKey || privateKey.length > 32_768 || !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(privateKey)) throw new RpcError('BAD_REQUEST', 'Paste a valid OpenSSH or PEM private key')
			const pass = String(input.passphrase ?? '')
			if (/[\r\n]/.test(pass) || pass.length > 512) throw new RpcError('BAD_REQUEST', 'Invalid key passphrase')
			password = pass
			keyFile = join(dir, `key-${randomBytes(8).toString('hex')}`)
			await writeFile(keyFile, `${privateKey}\n`, {mode: 0o600})
		}
		await forget()
		session = {host, port, authMode, password, keyFile}
		try {
			const out = await remote('pveversion 2>/dev/null; echo; echo "node=$(hostname)"; for t in qm pct pvesm pvesh vzdump rsync zstd; do command -v $t >/dev/null && echo has-$t; done', {first: true, timeout: 40_000})
			const version = /pve-manager\/([\w.-]+)/.exec(out)?.[1] ?? null
			if (!version) throw new RpcError('PRECONDITION_FAILED', 'That server doesn’t look like Proxmox VE')
			for (const t of ['qm', 'pct', 'pvesm', 'pvesh', 'vzdump']) if (!out.includes(`has-${t}`)) throw new RpcError('PRECONDITION_FAILED', `That Proxmox server is missing ${t}`)
			// Proxmox names a node by its short host name, even when the host's name is a full one (pve.lan).
			const node = (/node=([A-Za-z0-9.-]+)/.exec(out)?.[1] ?? '').split('.')[0]
			const fp = await run('ssh-keygen', ['-l', '-F', port === 22 ? host : `[${host}]:${port}`, '-f', knownHosts], {env: baseEnv(), timeout: 10_000}).then(
				(r) => /(SHA256:[A-Za-z0-9+/=]+)/.exec(r.stdout)?.[1] ?? null,
				() => null,
			)
			Object.assign(session, {version, node, fingerprint: fp, rsync: out.includes('has-rsync'), zstd: out.includes('has-zstd') && canUnzstd})
			return {host, port, authMode, version, node, fingerprint: fp}
		} catch (e) {
			await forget()
			throw e
		}
	}
	async function forgetHost(input = {}) {
		await ready
		const {host, port} = parseHostPort(input)
		if (!HOST.test(host) || !Number.isInteger(port) || !(port > 0 && port < 65536)) throw new RpcError('BAD_REQUEST', 'Bad host')
		await run('ssh-keygen', ['-R', port === 22 ? host : `[${host}]:${port}`, '-f', knownHosts], {env: baseEnv(), timeout: 10_000}).catch(() => {})
		return true
	}

	// A disk file's format and size come from qemu-img's JSON, read as JSON (Perl is on every Proxmox host): QEMU 8
	// and later list the file layer under "children" first, whose format is "file". -U reads a running VM's image,
	// which QEMU keeps locked.
	// Where each disk is and how big: "volid|block|bytes|path", "volid|file|bytes|path|format", "volid|other|0|path",
	// and "volid|lvoff|bytes|path" for an LVM volume that isn't active: on Proxmox's default local-lvm (LVM-thin), a
	// stopped VM's disks usually have no device until Proxmox activates them. The copy activates such a disk only
	// while it reads it, and switches it off again after.
	async function placesOf(volids) {
		if (!volids.length) return new Map()
		const script = `for v in ${volids.map(sq).join(' ')}; do p=$(pvesm path "$v" 2>/dev/null); if [ -b "$p" ]; then echo "$v|block|$(blockdev --getsize64 "$p")|$p"; elif [ -f "$p" ]; then i=$(qemu-img info -U --output=json "$p" 2>/dev/null | perl -MJSON::PP -0777 -ne '$j = eval { decode_json($_) } or exit; print(($j->{format} // ""), "|", ($j->{"virtual-size"} // ""))'); f=\${i%%|*}; s=\${i#*|}; echo "$v|file|\${s:-$(stat -c %s "$p")}|$p|$f"; elif [ "\${p#/dev/}" != "$p" ] && s=$(lvs --noheadings --nosuffix --units b -o lv_size "$p" 2>/dev/null | tr -d ' ') && [ -n "$s" ]; then echo "$v|lvoff|$s|$p"; else echo "$v|other|0|$p"; fi; done`
		const out = await remote(script, {timeout: 120_000})
		const map = new Map()
		for (const line of out.split('\n')) {
			const [volid, kind, bytes, path, format] = line.split('|')
			if (volid && kind) map.set(volid, {kind, bytes: Number(bytes) || 0, path: path ?? '', format: format || null})
		}
		return map
	}

	async function scan() {
		await ready
		if (!session) throw new RpcError('PRECONDITION_FAILED', 'Connect to your Proxmox server first')
		let resources = []
		try {
			resources = JSON.parse(await remote('pvesh get /cluster/resources --type vm --output-format json', {timeout: 60_000}))
		} catch (e) {
			if (e instanceof RpcError) throw e
			throw new RpcError('INTERNAL_SERVER_ERROR', 'Proxmox’s list of guests couldn’t be read')
		}
		const here = resources.filter((r) => r?.node === session.node && VMID.test(String(r?.vmid)))
		const elsewhere = resources.filter((r) => r?.node && r.node !== session.node).map((r) => ({vmid: String(r.vmid), name: String(r.name ?? ''), node: String(r.node), type: r.type === 'lxc' ? 'ct' : 'vm'}))
		const vmIds = here.filter((r) => r.type === 'qemu').map((r) => String(r.vmid))
		const ctIds = here.filter((r) => r.type === 'lxc').map((r) => String(r.vmid))
		const confText = vmIds.length || ctIds.length ? await remote(`for id in ${vmIds.join(' ')}; do echo "@@vm $id"; qm config "$id" 2>&1; done; for id in ${ctIds.join(' ')}; do echo "@@ct $id"; pct config "$id" 2>&1; done`, {timeout: 120_000}) : ''
		const confs = {}
		for (const part of confText.split(/^@@/m).slice(1)) {
			const nl = part.indexOf('\n')
			confs[part.slice(0, nl).trim()] = parseConfig(part.slice(nl + 1))
		}
		const stateOf = (id) => String(here.find((r) => String(r.vmid) === id)?.status ?? '')
		const vms = vmIds.map((id) => vmPlan(id, confs[`vm ${id}`] ?? {}, stateOf(id), cpuCount))
		const places = await placesOf([...new Set(vms.flatMap((v) => [...v.disks.map((d) => d.volid), ...(v.efi ? [v.efi.volid] : [])]))])
		for (const v of vms) {
			for (const d of v.disks) {
				const p = places.get(d.volid)
				d.kind = p?.kind === 'lvoff' ? 'block' : (p?.kind ?? 'other')
				if (p?.kind === 'lvoff') d.inactive = true
				d.path = p?.path ?? ''
				d.format = p?.format ?? null
				if (p?.bytes) d.size = p.bytes
				if (d.kind === 'other') v.problems.push(`Its disk ${d.key} is on storage this can’t read directly (${d.path || d.volid}). On Proxmox, move it to local storage (the disk’s Move Storage), then look again.`)
				else if (d.kind === 'file' && !['raw', 'qcow2'].includes(d.format ?? '')) v.problems.push(`Its disk ${d.key} is a ${d.format ?? 'disk'} file. On Proxmox, move it to local storage as raw or qcow2 (Move Storage), then look again.`)
				else if (d.kind === 'file' && !session.rsync) v.problems.push('Proxmox needs rsync to copy its disk files (apt install rsync).')
			}
			if (v.efi) {
				const p = places.get(v.efi.volid)
				if (p && p.kind !== 'other') Object.assign(v.efi, {path: p.path, kind: p.kind === 'lvoff' ? 'block' : p.kind, ...(p.kind === 'lvoff' ? {inactive: true} : {})})
				else {
					v.efi = null
					v.notes.push('Its saved boot entries (its EFI disk) aren’t brought over. If it doesn’t start, choose its system disk from the firmware’s boot menu.')
				}
			}
			v.size = v.disks.reduce((n, d) => n + (d.size || 0), 0)
			v.installed = Boolean(machines?.importedVm?.(v.name))
		}
		const cts = ctIds.map((id) => ctPlan(id, confs[`ct ${id}`] ?? {}, stateOf(id), cpuCount))
		for (const c of cts) c.size = c.diskGiB * 1024 ** 3
		await mkdir(dir, {recursive: true, mode: 0o700})
		const free = await statfs(dir).then((s) => s.bavail * s.bsize, () => null)
		session.scan = {vms, cts}
		return {node: session.node, version: session.version, vms, cts, elsewhere, freeBytes: free, at: now()}
	}

	// ---- copying ------------------------------------------------------------------------------------
	/** Read a disk that may be an LVM volume that isn't switched on. Whether it is on is checked now, not at
	 * scan time (Proxmox switches plain LVM off when a VM stops). Only a volume this run switched on is switched
	 * off again. -aey: exclusive on this node, as Proxmox does for LVM; -K: also template and snapshot volumes,
	 * which Proxmox marks to skip activation. A volume that can't be switched off again is said so in its note. */
	async function whileActive(disk, read, item) {
		if (disk?.kind !== 'block' || !disk.path?.startsWith('/dev/')) return read()
		let switched = false
		try {
			const out = await remote(`if [ -b ${sq(disk.path)} ]; then echo on; else lvchange -aey -K ${sq(disk.path)} && echo switched; fi`, {timeout: 60_000})
			switched = /switched/.test(String(out))
		} catch (e) {
			throw new Error(`Its disk ${disk.key ?? '(boot entries)'} on Proxmox couldn’t be switched on to read it: ${String(e?.message ?? e).slice(0, 200)}`)
		}
		try {
			return await read()
		} finally {
			if (switched) {
				await remote(`lvchange -an ${sq(disk.path)}`, {timeout: 60_000}).catch(() => {
					if (item) item.note = [item.note, `On Proxmox, ${disk.path} was left switched on (lvchange -an didn’t work). Proxmox switches it off when it next stops the VM, or run lvchange -an ${disk.path} there.`].filter(Boolean).join(' ')
				})
			}
		}
	}
	/** Run `command` on Proxmox and write what it prints into `file` (sparse), uncompressing zstd when asked. */
	function streamTo(command, file, {unzstd = false, onBytes = () => {}} = {}) {
		return (async () => {
			const fh = await open(file, 'w', 0o600)
			const child = spawnImpl('ssh', [...sshOpts(false), session.host, command], {env: sshEnv(), stdio: ['ignore', 'pipe', 'pipe']})
			current = child
			let err = ''
			child.stderr?.on('data', (d) => (err = `${err}${d}`.slice(-2000)))
			const exited = new Promise((res) => child.once('close', (code, signal) => res({code, signal})))
			const writer = sparseWriter(fh, onBytes)
			try {
				await pipeline(...(unzstd ? [child.stdout, zlib.createZstdDecompress(), writer] : [child.stdout, writer]))
				const {code, signal} = await exited
				if (job?.cancelled) throw new Error('Cancelled')
				if (code !== 0) throw sshError(new Error(err.trim() || `ssh ended with ${signal ?? code}`))
				return writer.bytes()
			} catch (e) {
				child.kill('SIGTERM')
				throw job?.cancelled ? new Error('Cancelled') : e
			} finally {
				current = null
				await fh.close().catch(() => {})
			}
		})()
	}
	const zstdPipe = () => (session.zstd ? ' | zstd -1 -T0 -q -c' : '')

	// A status Proxmox didn't give isn't "stopped": copying a disk that's still in use makes a broken copy.
	const vmStatus = async (v) => (await remote(`qm status ${v.vmid}`)).replace(/^status:\s*/, '').trim()
	async function waitVmStopped(v, item) {
		let st = await vmStatus(v).catch(() => '')
		if (!st) throw new Error(`Couldn’t ask Proxmox whether ${v.name} is running. Try again.`)
		if (st === 'stopped') return
		if (!job.shutdownRunning) throw new Error(`Shut down ${v.name} on Proxmox first (it’s ${st}), or choose to have it shut down`)
		item.step = 'Shutting down on Proxmox'
		await remote(`qm shutdown ${v.vmid} --timeout 180`, {timeout: 200_000}).catch(() => {})
		const deadline = now() + 60_000
		for (;;) {
			st = await vmStatus(v).catch(() => st)
			if (st === 'stopped') break
			if (job.cancelled) throw new Error('Cancelled')
			if (now() > deadline) throw new Error(`${v.name} didn’t shut down (still ${st}). Shut it down on Proxmox, then try again.`)
			await new Promise((r) => setTimeout(r, pollMs))
		}
		item.note = `${v.name} is shut down on Proxmox. Start it there again if you still need it.`
	}

	async function importVm(item, v) {
		if (machines?.importedVm?.(v.name)) throw new Error('It’s already here')
		await waitVmStopped(v, item)
		const stage = join(stagingDir, `vm-${v.vmid}-${randomBytes(4).toString('hex')}`)
		await mkdir(stage, {recursive: true, mode: 0o700})
		try {
			const total = v.disks.reduce((n, d) => n + (d.size || 0), 0) || 1
			let doneBytes = 0
			const local = []
			let i = 0
			for (const d of v.disks) {
				i++
				item.step = `Copying disk ${i} of ${v.disks.length}`
				if (d.kind === 'block') {
					const to = join(stage, `d${i}.raw`)
					const got = await whileActive(d, () =>
						streamTo(`dd if=${sq(d.path)} bs=4M status=none${zstdPipe()}`, to, {
							unzstd: session.zstd,
							onBytes: (n) => (item.progress = 0.85 * ((doneBytes + n) / total)),
						}),
						item,
					)
					if (d.size && got !== d.size) throw new Error(`Its disk ${d.key} came over short (${got} of ${d.size} bytes)`)
					local.push({file: to, bus: d.bus, format: 'raw'})
				} else {
					const to = join(stage, `d${i}`)
					await mkdir(to)
					const e = ['ssh', ...sshOpts(false)].map((a) => (/[\s'"]/.test(a) ? `'${a}'` : a)).join(' ')
					if (job.cancelled) throw new Error('Cancelled')
					await run('rsync', ['-t', '--partial', '--sparse', '--protect-args', '--info=progress2', '-e', e, `${session.host}:${d.path}`, `${to}/`], {
						env: sshEnv(),
						// Stop ends this copy too, not only the streamed ones.
						onChild: (child) => {
							current = child
							if (job.cancelled) child.kill('SIGTERM')
						},
						timeout: 7 * 24 * 60 * 60_000,
						split: /[\r\n]/,
						onLine: (l) => {
							const p = /\s(\d{1,3})%\s/.exec(l)
							if (p) item.progress = 0.85 * ((doneBytes + (Number(p[1]) / 100) * (d.size || 0)) / total)
						},
					})
						.catch((err) => {
							if (job.cancelled) throw new Error('Cancelled')
							throw new Error(`Copying its disk didn’t finish: ${String(err.message).slice(0, 200)}`)
						})
						.finally(() => {
							current = null
						})
					local.push({file: join(to, d.path.slice(d.path.lastIndexOf('/') + 1)), bus: d.bus, format: d.format === 'qcow2' ? 'qcow2' : 'raw'})
				}
				doneBytes += d.size || 0
				if (job.cancelled) throw new Error('Cancelled')
			}
			// Its boot entries: the firmware's settings part of its EFI disk.
			let nvram = null
			if (v.efi?.path) {
				item.step = 'Copying its boot entries'
				const to = join(stage, 'VARS.fd')
				const want = EFI_VARS_BYTES[v.efi.type]
				try {
					const got = await whileActive(v.efi, () => streamTo(`head -c ${want} ${sq(v.efi.path)}`, to), item)
					if (got === want) nvram = to
				} catch {
					nvram = null
				}
			}
			item.step = 'Making the machine'
			item.progress = 0.88
			const {id} = await machines.importVm({name: v.name, cores: v.cores, memoryMb: v.memoryMb, firmware: v.firmware, machineType: v.machineType, nic: v.nic, disks: local, ...(nvram ? {nvram} : {})})
			const end = now() + 12 * 60 * 60_000
			let final
			for (;;) {
				const s = machines.importState(id)
				if (s.done) {
					if (s.error) throw new Error(s.error)
					final = s
					break
				}
				if (now() > end) throw new Error('Making the machine took too long')
				await new Promise((r) => setTimeout(r, pollMs))
			}
			item.machineId = id
			const notes = [...(item.note ? [item.note] : []), ...v.notes.filter((n) => !(nvram && /boot entries/.test(n)))]
			if (v.efi && !nvram) notes.push('Its saved boot entries didn’t come along. If it doesn’t start, choose its system disk from the firmware’s boot menu.')
			if (final?.name && final.name !== v.name) notes.unshift(`Saved here as “${final.name}” because a machine named ${v.name} already existed.`)
			item.note = notes.join(' ') || undefined
		} finally {
			await rm(stage, {recursive: true, force: true}).catch(() => {})
		}
	}

	async function importCt(item, c) {
		const call = (p, input) => containers.procedures[p].run(input, {})
		const taken = new Set(((await call('containers.list', {}).catch(() => [])) ?? []).map((x) => x.name))
		let ctName = slug(c.name, 'ct')
		if (taken.has(ctName)) ctName = `${ctName.slice(0, 40)}-${c.vmid}`
		if (taken.has(ctName)) throw new Error(`A container named ${ctName} is already here`)
		const {real: folder} = await files.resolve('/Home/Proxmox', {mustExist: false})
		await mkdir(folder, {recursive: true})
		const ext = session.zstd ? 'tar.zst' : 'tar.gz'
		let base = `${slug(c.name, 'ct')}-${c.vmid}`
		while (await stat(join(folder, `${base}.${ext}`)).catch(() => null)) base = `${slug(c.name, 'ct')}-${c.vmid}-${randomBytes(2).toString('hex')}`
		const fileName = `${base}.${ext}`
		const mode = job.shutdownRunning && c.state === 'running' ? 'stop' : 'snapshot'
		item.step = mode === 'stop' ? 'Backing it up on Proxmox (stopped, then started again)' : 'Backing it up on Proxmox'
		const compress = session.zstd ? ' | zstd -1 -T0 -q -c' : ' | gzip -1'
		const archive = join(folder, fileName)
		try {
			// Already compressed: written as it comes (no holes to keep).
			await streamTo(`vzdump ${c.vmid} --stdout --mode ${mode} 2>/dev/null${compress}`, archive, {
				onBytes: (n) => (item.step = `Copying its backup: ${(n / 1024 ** 3).toFixed(1)} GB`),
			})
		} catch (e) {
			await rm(archive, {force: true}).catch(() => {})
			throw e
		}
		if ((await stat(archive)).size < 1024) {
			await rm(archive, {force: true}).catch(() => {})
			throw new Error('Proxmox’s backup of it came back empty. Check that vzdump works for it on Proxmox.')
		}
		item.progress = 0.7
		item.step = 'Making it a template'
		const t = slug(`proxmox-${ctName}`, 'proxmox').slice(0, 63)
		const templates = await call('containers.templates', {}).catch(() => [])
		const template = templates.some((x) => x.name === t) ? `${t.slice(0, 54)}-${randomBytes(3).toString('hex')}` : t
		await call('containers.importTemplate', {path: `/Home/Proxmox/${fileName}`, template})
		const end = now() + 2 * 60 * 60_000
		for (;;) {
			const pending = containers.templateImport?.(template)
			if (pending?.error) throw new Error(`Its backup couldn’t be made a template: ${pending.error}`)
			if (!pending && (await call('containers.templates', {}).catch(() => [])).some((x) => x.alias === `modc/${template}`)) break
			if (now() > end) throw new Error('Making it a template took too long')
			await new Promise((r) => setTimeout(r, pollMs))
		}
		item.progress = 0.85
		item.step = 'Making the container'
		await call('containers.create', {name: ctName, image: `template:modc/${template}`, cpus: c.cores, memoryMiB: c.memoryMb, diskGiB: c.diskGiB})
		item.containerName = ctName
		const notes = [...c.notes, `Its backup is kept in Home/Proxmox/${fileName}, and as the template ${template}.`]
		if (ctName !== slug(c.name, 'ct')) notes.unshift(`Saved here as ${ctName} because that name was taken.`)
		item.note = notes.join(' ')
	}

	async function start(input = {}) {
		await ready
		if (!session?.scan) throw new RpcError('PRECONDITION_FAILED', 'Look at your Proxmox server first')
		if ((job && !job.endedAt) || starting) throw new RpcError('CONFLICT', 'A move is already running')
		const pick = (list, ids) => {
			const want = new Set((Array.isArray(ids) ? ids : []).map(String))
			return list.filter((x) => want.has(x.vmid))
		}
		const vms = pick(session.scan.vms, input.vms)
		const cts = pick(session.scan.cts, input.cts)
		if (!vms.length && !cts.length) throw new RpcError('BAD_REQUEST', 'Choose at least one machine or container')
		if (vms.length && !machines?.importVm) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines aren’t available on this server')
		if (cts.length && !containers?.procedures?.['containers.create']) throw new RpcError('PRECONDITION_FAILED', 'Containers aren’t available on this server')
		for (const x of [...vms, ...cts]) if (x.problems.length) throw new RpcError('BAD_REQUEST', `${x.name}: ${x.problems[0]}`)
		starting = true
		try {
			job = {
				id: randomBytes(6).toString('hex'),
				startedAt: now(),
				host: session.host,
				shutdownRunning: input.shutdownRunning === true,
				items: [...vms.map((v) => ({key: `vm:${v.vmid}`, kind: 'vm', vmid: v.vmid, name: v.name, status: 'waiting'})), ...cts.map((c) => ({key: `ct:${c.vmid}`, kind: 'ct', vmid: c.vmid, name: c.name, status: 'waiting'}))],
			}
			await saveJob()
		} finally {
			starting = false
		}
		const timer = setInterval(saveJob, 5000)
		timer.unref?.()
		;(async () => {
			for (const item of job.items) {
				if (job.cancelled) {
					item.status = 'skipped'
					continue
				}
				item.status = 'running'
				item.progress = 0
				try {
					if (item.kind === 'vm') await importVm(item, vms.find((v) => v.vmid === item.vmid))
					else await importCt(item, cts.find((c) => c.vmid === item.vmid))
					item.status = 'done'
					item.progress = 1
				} catch (e) {
					item.status = job.cancelled ? 'skipped' : 'failed'
					item.error = String(e?.message ?? e).slice(0, 400)
				}
				delete item.step
				await saveJob()
			}
			job.endedAt = now()
			clearInterval(timer)
			await saveJob()
		})()
		return {id: job.id}
	}

	async function status() {
		await ready
		return {
			connected: session ? {host: session.host, port: session.port, authMode: session.authMode, version: session.version, node: session.node, fingerprint: session.fingerprint} : null,
			scanned: Boolean(session?.scan),
			job,
		}
	}
	async function cancel() {
		await ready
		if (job && !job.endedAt) {
			job.cancelled = true
			current?.kill('SIGTERM')
		}
		return true
	}
	async function done() {
		await ready
		if (job && !job.endedAt) throw new RpcError('CONFLICT', 'A move is running')
		job = null
		await rm(jobFile, {force: true}).catch(() => {})
		return true
	}
	async function disconnect() {
		await ready
		if (job && !job.endedAt) throw new RpcError('CONFLICT', 'A move is running')
		await forget()
		return true
	}

	return {
		ready,
		close: () => (clearTimeout(idle), forget()),
		procedures: {
			'proxmox.status': {kind: 'query', run: status},
			'proxmox.connect': {kind: 'mutation', run: connect},
			'proxmox.scan': {kind: 'mutation', run: scan},
			'proxmox.start': {kind: 'mutation', run: start},
			'proxmox.cancel': {kind: 'mutation', run: cancel},
			'proxmox.done': {kind: 'mutation', run: done},
			'proxmox.disconnect': {kind: 'mutation', run: disconnect},
			'proxmox.forgetHost': {kind: 'mutation', run: forgetHost},
		},
	}
}
