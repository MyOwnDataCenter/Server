import {plainObject, writeAtomic} from './atomic.mjs'
import {execFile} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {access, readFile, readdir, realpath, rm, statfs, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'

import {RpcError} from './rpc.mjs'
import {stoppedMessage} from './exec-error.mjs'

export const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
const FSTAB_MARK = '# omarchy-server pool'
const NAME = /^[a-z][a-z0-9-]{0,31}$/
const SYSTEM_MOUNTS = new Set(['/', '/home', '[SWAP]'])
const SYSTEM_MOUNT_PREFIXES = ['/boot', '/efi', '/var', '/usr', '/opt', '/srv', '/nix']
const cleanMount = (m) => (typeof m === 'string' && m.length > 1 ? m.replace(/\/+$/, '') || '/' : m)
function isSystemMount(m, home) {
	const p = cleanMount(m)
	if (!p) return false
	if (SYSTEM_MOUNTS.has(p)) return true
	const ownerHome = cleanMount(home)
	if (ownerHome && p === ownerHome) return true
	return SYSTEM_MOUNT_PREFIXES.some((pre) => p === pre || p.startsWith(`${pre}/`))
}

function execP(cmd, args, {input, timeout = 10 * 60_000, env} = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(cmd, args, {timeout, maxBuffer: 16 * 1024 * 1024, ...(env ? {env} : {})}, (error, stdout, stderr) => {
			if (error) {
				const e = new Error(stoppedMessage(cmd, error, timeout) ?? (stderr || error.message).toString().trim().split('\n')[0])
				e.code = error.code
				return reject(e)
			}
			resolve(stdout.toString())
		})
		if (input !== undefined) child.stdin.end(input)
	})
}
export function zfsScrub(scan) {
	const text = String(scan ?? '').trim()
	const none = !text || /^none requested$/i.test(text)
	const state = !none && /in progress/i.test(text) ? 'running' : none ? 'never' : 'finished'
	const errors = none || / 0B repaired.* 0 errors| with 0 errors/.test(text) ? '' : /errors/.test(text) ? text : ''
	return {state, errors, started: null, summary: none ? '' : text}
}

const flat = (d) => [d, ...(d.children ?? []).flatMap(flat)]
const truthy = (v) => v === true || v === 1 || v === '1'
const PMEM_NAME = /^pmem\d+$/
const OPTANE_SSD = [
	[/SSDPE21K/, 'Intel Optane SSD DC P4800X'],
	[/SSDPF21Q/, 'Intel Optane SSD DC P5800X'],
	[/SSDPED1D/, 'Intel Optane SSD 900P'],
	[/SSDPE21D/, 'Intel Optane SSD 905P'],
]
function pmemLabel(id) {
	const parts = String(id ?? '').toLowerCase().split('-')
	if (parts[0] !== '8089' || !/^[0-9a-f]{1,4}$/.test(parts[1] ?? '')) return null
	return parts[1] === 'a2' ? 'Intel Optane DC persistent memory 200 Series' : 'Intel Optane DC persistent memory'
}
function optaneSsdLabel(model) {
	const m = String(model ?? '').trim()
	const hit = OPTANE_SSD.find(([re]) => re.test(m))
	return hit ? hit[1] : null
}

function parseSmart(j) {
	const standby =
		/^(standby|sleep)$/i.test(String(j?.power_mode ?? '')) ||
		(j?.smartctl?.messages ?? []).some((m) => /\b(standby|sleep)\b/i.test(m?.string ?? ''))
	const attrs = Object.fromEntries((j?.ata_smart_attributes?.table ?? []).map((a) => [a.id, a.raw?.value]))
	const nvme = j?.nvme_smart_health_information_log
	const hasData =
		j?.smart_status != null ||
		j?.temperature != null ||
		j?.power_on_time != null ||
		nvme != null ||
		Object.keys(attrs).length > 0
	if ((standby && !hasData) || (!hasData && j?.smartctl?.exit_status === 2)) return {standby: true, value: null}
	if (!hasData) return {standby: false, value: null}
	return {
		standby: false,
		value: {
			passed: j.smart_status?.passed ?? null,
			temperature: j.temperature?.current ?? nvme?.temperature ?? null,
			powerOnHours: j.power_on_time?.hours ?? nvme?.power_on_hours ?? null,
			lifetimeUsed: nvme?.percentage_used ?? null,
			reallocated: attrs[5] ?? null,
			pending: attrs[197] ?? null,
		},
	}
}

export function createStorage({dataDir, home = os.homedir(), files, run = execP, fstabPath = '/etc/fstab', user = os.userInfo().username, helperFile = HELPER, smbConf = '/etc/samba/smb.conf', now = Date.now, byIdDir = '/dev/disk/by-id', byIdFs = {readdir, realpath}, inUse = async () => []}) {
	const sharesFile = join(dataDir, 'shares.json')
	const sleepFile = join(dataDir, 'drive-sleep.json')
	const passwordFile = join(dataDir, 'share-password')
	const pendingApplyFile = join(dataDir, 'shares-apply-pending')
	const smartCache = new Map()
	let sharesApplyPending = false

	const withCLocale = (opts = {}) => ({...opts, env: {...process.env, LC_ALL: 'C'}})
	const helper = async (verb, args = [], input) => {
		try {
			return (await run('sudo', ['-n', HELPER, verb, ...args], withCLocale({input}))).trim()
		} catch (error) {
			throw new RpcError('PRECONDITION_FAILED', /a password is required|not allowed|no such file|command not found/i.test(error.message) ? 'Storage tools aren’t set up. Run the installer again.' : error.message)
		}
	}
	const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2))
	async function readSleepMap() {
		let raw
		try {
			raw = await readFile(sleepFile, 'utf8')
		} catch (error) {
			if (error?.code === 'ENOENT') return {}
			throw new RpcError('PRECONDITION_FAILED', 'drive-sleep.json is damaged and was left unchanged.')
		}
		if (raw.trim() === '') return {}
		let parsed
		try {
			parsed = JSON.parse(raw)
		} catch {
			throw new RpcError('PRECONDITION_FAILED', 'drive-sleep.json is damaged and was left unchanged.')
		}
		if (!plainObject(parsed)) throw new RpcError('PRECONDITION_FAILED', 'drive-sleep.json is damaged and was left unchanged.')
		return parsed
	}

	async function blockDevices() {
		const j = JSON.parse(await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TYPE,SIZE,ROTA,TRAN,MODEL,SERIAL,FSTYPE,LABEL,UUID,MOUNTPOINTS,RM,HOTPLUG']))
		return (j.blockdevices ?? []).filter((d) => d.type === 'disk' && !/^(zram|loop|sr|ram)|^mmcblk\d+boot|rpmb$/.test(d.name) && Number(d.size) > 0)
	}
	async function fstabPools() {
		const text = await readFile(fstabPath, 'utf8').catch(() => '')
		return text
			.split('\n')
			.filter((l) => l.includes(FSTAB_MARK))
			.map((l) => ({uuid: /^UUID=(\S+)/.exec(l)?.[1], mountpoint: l.split(/\s+/)[1], name: l.slice(l.indexOf(FSTAB_MARK) + FSTAB_MARK.length).trim()}))
			.filter((p) => p.uuid && NAME.test(p.name))
	}

	async function health(path) {
		const hit = smartCache.get(path)
		if (hit && now() - hit.at < 10 * 60_000) return hit.value
		let value = null
		try {
			const res = parseSmart(JSON.parse(await helper('smart', [path])))
			value = res.standby ? (hit?.value ?? null) : res.value
		} catch (error) {
			if (/\b(standby|sleep)\b/i.test(error?.message ?? '') && hit?.value) value = hit.value
		}
		smartCache.set(path, {at: now(), value})
		return value
	}

	async function byId(dev) {
		const names = await byIdFs.readdir(byIdDir).catch(() => [])
		const target = await byIdFs.realpath(dev).catch(() => null)
		if (!target) return dev
		const matches = []
		for (const n of names) if (!/-part\d+$/.test(n) && (await byIdFs.realpath(join(byIdDir, n)).catch(() => null)) === target) matches.push(n)
		const best = matches.find((n) => /^(nvme|ata|scsi|usb)-/.test(n)) ?? matches.find((n) => !n.startsWith('wwn-')) ?? matches[0]
		return best ? join('/dev/disk/by-id', best) : dev
	}
	let pmemCache = null
	async function pmemInfo() {
		if (pmemCache && now() - pmemCache.at < 60_000) return pmemCache.value
		const out = new Map()
		try {
			const j = JSON.parse(await helper('pmem-info'))
			const dimms = new Map(
				(j?.dimms ?? [])
					.map((x) => [String(x?.dev ?? ''), x])
					.filter(([k]) => k),
			)
			for (const r of j?.regions ?? []) {
				const dimm = dimms.get(String(r?.mappings?.[0]?.dimm ?? ''))
				const h = dimm?.health
				const health = h
					? {
							passed: h.health_state === 'ok',
							temperature: typeof h.temperature_celsius === 'number' ? h.temperature_celsius : null,
							powerOnHours: null,
							lifetimeUsed: typeof h.life_used_percentage === 'number' ? h.life_used_percentage : null,
							reallocated: null,
							pending: null,
						}
					: null
				for (const ns of r?.namespaces ?? []) {
					if (typeof ns?.blockdev !== 'string' || !ns.blockdev) continue
					out.set(ns.blockdev, {
						model: pmemLabel(dimm?.id) ?? 'Intel Optane persistent memory',
						serial: dimm?.id ?? null,
						health,
					})
				}
			}
		} catch {
		}
		pmemCache = {at: now(), value: out}
		return out
	}

	async function disks() {
		const [devs, pools, sleep, helperOk, zp] = await Promise.all([blockDevices(), fstabPools(), readSleepMap().catch(() => ({})), status().then((s) => s.helperAvailable), zfsPools()])
		const pmem = helperOk ? await pmemInfo() : new Map()
		const poolByUuid = new Map(pools.map((p) => [p.uuid, p.name]))
		const zfsGuidToName = new Map()
		const namesWithoutGuid = new Set()
		for (const z of zp) {
			const guid = String(await run('zpool', ['get', '-H', '-o', 'value', 'guid', z.name]).catch(() => '')).trim()
			if (guid && guid !== '-') zfsGuidToName.set(guid, z.name)
			else namesWithoutGuid.add(z.name)
		}
		return Promise.all(
			devs.map(async (d) => {
				const all = flat(d)
				const mounts = all.flatMap((x) => (x.mountpoints ?? []).filter(Boolean))
				const btrfs = all.find((x) => x.fstype === 'btrfs')
				const zmember = all.find((x) => x.fstype === 'zfs_member')
				const memberId = String(zmember?.uuid ?? '')
				const pool = btrfs ? (poolByUuid.get(btrfs.uuid) ?? null) : zfsGuidToName.has(memberId) ? zfsGuidToName.get(memberId) : zmember && namesWithoutGuid.has(zmember.label) ? zmember.label : null
				const system = mounts.some((m) => isSystemMount(m, home))
				const blank = !d.fstype && !(d.children ?? []).length && !mounts.length
				const isPmem = PMEM_NAME.test(d.name)
				const info = isPmem ? (pmem.get(d.name) ?? null) : null
				const nvme = d.tran === 'nvme' || d.name.startsWith('nvme')
				const mountList = mounts.filter(Boolean)
				const model = isPmem ? (info?.model ?? 'Intel Optane persistent memory') : (optaneSsdLabel(d.model) ?? ((d.model ?? '').trim() || null))
				return {
					path: d.path,
					id: await byId(d.path),
					name: d.name,
					model,
					serial: info?.serial ?? d.serial ?? null,
					size: Number(d.size),
					kind: isPmem ? 'pmem' : nvme ? 'nvme' : truthy(d.rota) ? 'hdd' : 'ssd',
					transport: d.tran ?? null,
					removable: truthy(d.rm) || truthy(d.hotplug),
					role: system ? 'system' : pool ? 'pool' : blank ? 'blank' : 'data',
					pool,
					mounted: mountList.length > 0,
					mounts: mountList,
					btrfs: btrfs && !pool ? {uuid: btrfs.uuid, label: btrfs.label ?? null, mounted: !!(btrfs.mountpoints ?? []).some(Boolean)} : null,
					zfs: zmember && !pool ? {pool: zmember.label ?? null} : null,
					sleepMinutes: d.serial && sleep[d.serial] !== undefined ? sleep[d.serial] : null,
					health: helperOk ? (info ? info.health : await health(d.path)) : null,
				}
			}),
		)
	}

	async function zfsPools() {
		if (!(await status()).zfsAvailable) return []
		return helper('zfs-pools').then((t) => JSON.parse(t), () => [])
	}
	async function pools() {
		const [devs, list] = await Promise.all([blockDevices(), fstabPools()])
		const btrfs = await Promise.all(
			list.map(async (p) => {
				const members = devs.filter((d) => flat(d).some((x) => x.uuid === p.uuid)).map((d) => d.path)
				const mounted = devs.flatMap(flat).some((x) => x.uuid === p.uuid && (x.mountpoints ?? []).includes(p.mountpoint))
				let size = null
				let free = null
				if (mounted) {
					const s = await statfs(p.mountpoint).catch(() => null)
					if (s) (size = s.blocks * s.bsize), (free = s.bavail * s.bsize)
				}
				let detail = null
				if (mounted) detail = await helper('pool-status', [p.name]).then((t) => JSON.parse(t), () => null)
				const errors = detail ? Object.values(detail.devices).reduce((n, d) => n + Object.values(d).reduce((a, b) => a + b, 0), 0) : 0
				return {kind: 'btrfs', name: p.name, uuid: p.uuid, mountpoint: p.mountpoint, folder: `/Home/Pools/${p.name}`, mounted, devices: members, size, free, profile: detail?.profile ?? null, errors, scrub: detail?.scrub ?? null}
			}),
		)
		const virtualOf = (real) => (real && real.startsWith(`${home}/`) ? `/Home${real.slice(home.length)}` : null)
		const zfsList = (await zfsPools()).map((z) => ({
			kind: 'zfs',
			name: z.name,
			uuid: `zfs:${z.name}`,
			mountpoint: z.mountpoint,
			folder: virtualOf(z.folder),
			mounted: true,
			devices: z.devices.map((d) => d.path),
			size: z.size,
			free: z.free,
			profile: z.layout,
			health: z.health,
			errors: z.devices.reduce((n, d) => n + d.errors, 0) + (z.errors && z.errors !== 'No known data errors' ? 1 : 0),
			scrub: zfsScrub(z.scan),
		}))
		return [...btrfs, ...zfsList]
	}

	// The mounted pools with their real folders, for virtual machine disks (see disk-places.mjs).
	async function placePools() {
		const [devs, list] = await Promise.all([blockDevices(), fstabPools()])
		const btrfs = []
		for (const p of list) {
			const mounted = devs.flatMap(flat).some((x) => x.uuid === p.uuid && (x.mountpoints ?? []).includes(p.mountpoint))
			btrfs.push({kind: 'btrfs', name: p.name, dir: p.mountpoint, mounted})
		}
		const zfs = (await zfsPools()).map((z) => ({kind: 'zfs', name: z.name, dir: z.folder || z.mountpoint, mounted: true}))
		return [...btrfs, ...zfs]
	}
	// Refuse to take a drive away while a virtual machine keeps a disk on it.
	async function assertUnused(dirs, what) {
		const names = (await inUse(dirs.filter(Boolean))) ?? []
		if (names.length) throw new RpcError('PRECONDITION_FAILED', `${what} holds a disk for ${names.join(', ')}. Move or delete that disk first.`)
	}

	async function importable() {
		const [devs, list] = await Promise.all([blockDevices(), fstabPools()])
		const known = new Set(list.map((p) => p.uuid))
		const byUuid = new Map()
		for (const d of devs)
			for (const x of flat(d))
				if (x.fstype === 'btrfs' && x.uuid && !known.has(x.uuid) && !(x.mountpoints ?? []).some(Boolean)) {
					const e = byUuid.get(x.uuid) ?? {uuid: x.uuid, label: x.label ?? null, devices: []}
					e.devices.push(x.path)
					byUuid.set(x.uuid, e)
				}
		const zfsImport = (await status()).zfsAvailable ? await helper('zfs-importable').then((t) => JSON.parse(t), () => []) : []
		return [...[...byUuid.values()].map((b) => ({kind: 'btrfs', ...b})), ...zfsImport.map((z) => ({kind: 'zfs', uuid: `zfs:${z.name}`, label: z.name, devices: [], state: z.state, otherSystem: z.otherSystem, note: z.note}))]
	}

	let statusCache = null
	async function status() {
		if (statusCache && Date.now() - statusCache.at < 30_000) return statusCache.value
		const helperAvailable = await run('sudo', ['-n', HELPER, 'ping'], withCLocale()).then((t) => t.trim() === 'ok', () => false)
		const zfsAvailable = helperAvailable && (await helper('zfs-available').then((t) => t === 'yes', () => false))
		statusCache = {at: Date.now(), value: {helperAvailable, zfsAvailable}}
		return statusCache.value
	}

	let shareQueue = Promise.resolve()
	function withShares(fn) {
		const run = shareQueue.then(fn, fn)
		shareQueue = run.then(() => {}, () => {})
		return run
	}
	const SAMBA_RESERVED = new Set(['global', 'homes', 'printers'])
	function allocateShareName(path, shares) {
		const base = (String(path ?? '').split('/').pop() || 'Share').replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 28).replace(/^[^A-Za-z0-9]+/, '') || 'Share'
		let name = base
		const nameTaken = (n) => SAMBA_RESERVED.has(n.toLowerCase()) || shares.some((s) => s.name.toLowerCase() === n.toLowerCase())
		for (let n = 2; nameTaken(name); n++) name = `${base} ${n}`
		return name
	}
	async function readSharesFile() {
		let raw
		try {
			raw = await readFile(sharesFile, 'utf8')
		} catch (error) {
			if (error?.code === 'ENOENT') return []
			throw new RpcError('PRECONDITION_FAILED', 'shares.json is damaged and was left unchanged.')
		}
		let parsed
		try {
			parsed = JSON.parse(raw)
		} catch {
			throw new RpcError('PRECONDITION_FAILED', 'shares.json is damaged and was left unchanged.')
		}
		if (!Array.isArray(parsed)) throw new RpcError('PRECONDITION_FAILED', 'shares.json is damaged and was left unchanged.')
		return parsed
	}
	async function readShares() {
		const shares = await readSharesFile()
		if (!shares.some((s) => typeof s?.name === 'string' && SAMBA_RESERVED.has(s.name.toLowerCase()))) return shares
		const next = shares.map((s) => (s && typeof s === 'object' ? {...s} : s))
		for (let i = 0; i < next.length; i++) {
			const current = next[i]
			if (typeof current?.name !== 'string' || !SAMBA_RESERVED.has(current.name.toLowerCase())) continue
			current.name = allocateShareName(current.path, next.filter((_, j) => j !== i))
		}
		await writeJson(sharesFile, next)
		return next
	}
	async function sharesApplyIsPending() {
		if (sharesApplyPending) return true
		try {
			await access(pendingApplyFile)
		} catch {
			return false
		}
		sharesApplyPending = true
		return true
	}
	async function applyShares(shares) {
		const out = []
		for (const s of shares) {
			const r = await files.resolve(s.path).catch(() => null)
			if (r && r.top === 'Home') out.push({name: s.name, path: r.real, readOnly: !!s.readOnly, ...(s.guest ? {guest: true} : {})})
		}
		try {
			await helper('shares-apply', [], JSON.stringify({shares: out}))
		} catch (error) {
			sharesApplyPending = true
			await writeFile(pendingApplyFile, '1', {mode: 0o600}).catch(() => {})
			throw error
		}
		sharesApplyPending = false
		await rm(pendingApplyFile, {force: true}).catch(() => {})
	}
	async function flushPendingApply() {
		if (!(await sharesApplyIsPending())) return
		await applyShares(await readShares())
	}
	async function shareList() {
		return withShares(async () => {
			await flushPendingApply()
			const shares = await readShares()
			return Promise.all(
				shares.map(async (s) => ({
					name: s.name,
					path: s.path,
					sharename: s.name,
					password: !s.guest,
					readOnly: !!s.readOnly,
					available: await files.resolve(s.path).then(() => true, () => false),
				})),
			)
		})
	}
	async function relocateShares(from, to) {
		if (typeof from !== 'string' || !from.startsWith('/Home/')) return
		if (to != null && (typeof to !== 'string' || !to.startsWith('/Home/'))) return
		await withShares(async () => {
			let shares
			try {
				shares = await readShares()
			} catch {
				console.error('[omarchyd] shares.json')
				return
			}
			const under = (p) => p === from || (typeof p === 'string' && p.startsWith(from + '/'))
			const next = to == null ? shares.filter((s) => !under(s.path)) : shares.map((s) => (under(s.path) ? {...s, path: to + s.path.slice(from.length)} : s))
			if (next.length === shares.length && next.every((s, i) => s.path === shares[i].path)) return
			await writeJson(sharesFile, next)
			await applyShares(next)
		})
	}
	const helperKnowsGuests = () => readFile(helperFile, 'utf8').then((t) => t.includes('guest ok = yes'), () => false)
	const onOmarchy = () => run('sh', ['-c', 'command -v omarchy']).then((t) => !!String(t).trim(), () => false)
	async function sambaFix(missing) {
		if (await onOmarchy()) return missing ? 'omarchy update && omarchy pkg add samba' : 'omarchy update'
		return 'sudo pacman -Syu --needed samba'
	}
	async function sambaHealth() {
		const version = (pkg) => run('pacman', ['-Q', pkg]).then((t) => String(t).trim().split(/\s+/)[1] ?? null, () => null)
		const [samba, smbclient, libwbclient] = await Promise.all(['samba', 'smbclient', 'libwbclient'].map(version))
		if (!samba) return {ok: false, problem: 'missing', command: await sambaFix(true)}
		const parts = {samba, smbclient, libwbclient}
		const off = Object.entries(parts).filter(([, v]) => v && v !== samba)
		if (off.length) return {ok: false, problem: 'mismatch', command: await sambaFix(false), versions: parts}
		return {ok: true}
	}
	async function requireSamba() {
		const h = await sambaHealth()
		if (h.ok) return
		throw new RpcError(
			'PRECONDITION_FAILED',
			h.problem === 'missing'
				? `Samba (for network shares) isn’t installed. Run this once in a terminal on the server: ${h.command}`
				: `Samba on this server is half-updated (samba ${h.versions.samba}, its libraries ${h.versions.smbclient}). Update the system once in a terminal on the server: ${h.command}`,
		)
	}
	async function shareSettings(input) {
		const out = {}
		if (input?.password !== undefined) out.guest = input.password === false
		if (input?.readOnly !== undefined) out.readOnly = input.readOnly === true
		if (out.guest && !(await helperKnowsGuests())) throw new RpcError('PRECONDITION_FAILED', 'Sharing without a password needs the installer to run once more on this server. Shares with a password work now.')
		return out
	}
	async function ensureSambaConfig(shares) {
		if (await access(smbConf).then(() => true, () => false)) return
		await applyShares(shares)
	}
	async function sharePassword() {
		try {
			const text = await readFile(passwordFile, 'utf8')
			return text.endsWith('\n') ? text.slice(0, -1) : text
		} catch (error) {
			if (error?.code !== 'ENOENT') throw new RpcError('PRECONDITION_FAILED', 'share-password is damaged and was left unchanged.')
			const words = Array.from({length: 4}, () => randomBytes(3).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 4))
			const pw = words.join('-')
			await helper('smb-password', [], `${pw}\n`)
			await writeFile(passwordFile, pw, {mode: 0o600})
			return pw
		}
	}

	files.followShares?.(relocateShares)
	withShares(() => flushPendingApply()).catch(() => {})

	return {
		helper,
		placePools,
		procedures: {
			'storage.status': {kind: 'query', run: status},
			'storage.disks': {kind: 'query', run: disks},
			'storage.pools': {kind: 'query', run: pools},
			'storage.importable': {kind: 'query', run: importable},
			'storage.createPool': {
				kind: 'mutation',
				run: async (input) => {
					const name = String(input?.name ?? '')
					const devices = Array.isArray(input?.devices) ? input.devices.map(String) : []
					if (!NAME.test(name)) throw new RpcError('BAD_REQUEST', 'Pool names use a-z, 0-9 and -, starting with a letter')
					if ((await pools()).some((p) => p.name === name)) throw new RpcError('CONFLICT', `There’s already a pool called ${name}`)
					await helper(input?.fs === 'zfs' ? 'zfs-create' : 'pool-create', [name, String(input?.profile ?? ''), ...devices])
					return true
				},
			},
			'storage.addToPool': {kind: 'mutation', run: async (input) => (await helper('pool-add', [String(input?.name ?? ''), String(input?.device ?? '')]), true)},
			'storage.importPool': {
				kind: 'mutation',
				run: async (input) => {
					const uuid = String(input?.uuid ?? '')
					if (uuid.startsWith('zfs:')) await helper('zfs-import', [uuid.slice(4), ...(input?.force === true ? ['force'] : [])])
					else await helper('pool-import', [String(input?.name ?? ''), uuid])
					return true
				},
			},
			'storage.forgetPool': {
				kind: 'mutation',
				run: async (input) => {
					const name = String(input?.name ?? '')
					const kind = input?.kind === 'zfs' ? 'zfs' : 'btrfs'
					const pool = (await placePools()).find((p) => p.kind === kind && p.name === name)
					if (pool) await assertUnused([pool.dir], `The pool ${name}`)
					await helper(kind === 'zfs' ? 'zfs-export' : 'pool-forget', [name])
					return true
				},
			},
			'storage.scrub': {kind: 'mutation', run: async (input) => (await helper(input?.kind === 'zfs' ? 'zfs-scrub' : 'pool-scrub', [String(input?.name ?? '')]), true)},
			'storage.setSleep': {
				kind: 'mutation',
				run: async (input) => {
					const device = String(input?.device ?? '')
					const minutes = Number(input?.minutes)
					const sleep = await readSleepMap()
					await helper('sleep', [device, String(minutes)])
					const d = (await blockDevices()).find((x) => x.path === device)
					if (d?.serial) {
						sleep[d.serial] = minutes
						await writeJson(sleepFile, sleep)
					}
					return true
				},
			},
			'storage.unmount': {
				kind: 'mutation',
				run: async (input) => {
					const device = String(input?.device ?? '')
					const d = (await blockDevices()).find((x) => x.path === device)
					if (d) await assertUnused(flat(d).flatMap((x) => (x.mountpoints ?? []).filter(Boolean)), 'That drive')
					await helper('umount', [device])
					return true
				},
			},
			'storage.mount': {
				kind: 'mutation',
				run: async (input) => (await helper('mount', [String(input?.device ?? '')]), true),
			},
			'storage.format': {
				kind: 'mutation',
				run: async (input) => {
					const filesystem = String(input?.filesystem ?? '')
					if (!['blank', 'ext4', 'exfat'].includes(filesystem)) throw new RpcError('BAD_REQUEST', 'Choose blank, ext4 or exfat')
					await helper('format', [String(input?.device ?? ''), filesystem])
					return true
				},
			},
			'files.shares': {kind: 'query', run: shareList},
			'files.sharePassword': {kind: 'query', run: () => withShares(async () => (await flushPendingApply(), sharePassword()))},
			'files.shareOptions': {kind: 'query', run: async () => ({noPassword: await helperKnowsGuests(), samba: await sambaHealth()})},
			'files.setSharePassword': {
				kind: 'mutation',
				run: (input) => withShares(async () => {
					const pw = String(input?.password ?? '')
					if (pw.length < 8 || pw.length > 128 || /[\r\n]/.test(pw)) throw new RpcError('BAD_REQUEST', 'Use 8 to 128 characters, on one line.')
					await requireSamba()
					await flushPendingApply()
					await ensureSambaConfig(await readShares())
					await helper('smb-password', [], `${pw}\n`)
					await writeFile(passwordFile, pw, {mode: 0o600})
					return true
				}),
			},
			'files.updateShare': {
				kind: 'mutation',
				run: (input) => withShares(async () => {
					await flushPendingApply()
					const path = String(input?.path ?? '')
					const shares = await readShares()
					const i = shares.findIndex((s) => s.path === path)
					if (i < 0) throw new RpcError('NOT_FOUND', 'That folder isn’t shared')
					await requireSamba()
					const settings = await shareSettings(input)
					const {guest, readOnly, ...rest} = {...shares[i], ...settings}
					const next = shares.map((s, j) => (j === i ? {...rest, ...(guest ? {guest: true} : {}), ...(readOnly ? {readOnly: true} : {})} : s))
					if (!guest) await ensureSambaConfig(shares), await sharePassword()
					await applyShares(next)
					await writeJson(sharesFile, next)
					return true
				}),
			},
			'files.addShare': {
				kind: 'mutation',
				run: (input) => withShares(async () => {
					await flushPendingApply()
					const path = String(input?.path ?? '')
					const r = await files.resolve(path)
					if (r.top !== 'Home' || path === '/Home') throw new RpcError('BAD_REQUEST', 'Choose a folder inside Home to share')
					const shares = await readShares()
					const already = shares.find((s) => s.path === path)
					if (already) return already.name
					const name = allocateShareName(path, shares)
					await requireSamba()
					const settings = await shareSettings(input)
					const next = [...shares, {name, path, ...(settings.guest ? {guest: true} : {}), ...(settings.readOnly ? {readOnly: true} : {})}]
					if (!settings.guest) await ensureSambaConfig(shares), await sharePassword()
					await applyShares(next)
					await writeJson(sharesFile, next)
					return name
				}),
			},
			'files.removeShare': {
				kind: 'mutation',
				run: (input) => withShares(async () => {
					await flushPendingApply()
					const next = (await readShares()).filter((s) => s.path !== String(input?.path ?? ''))
					await applyShares(next)
					await writeJson(sharesFile, next)
					return true
				}),
			},
		},
		async clearShares() {
			await withShares(async () => {
				await applyShares([]).catch((e) => console.error('[omarchyd] reset shares', e.message))
				await rm(sharesFile, {force: true})
				await rm(passwordFile, {force: true})
			})
		},
		firewall: {
			open: (port, scope) => helper('firewall-open', scope === 'local' ? [String(port), 'local'] : [String(port)]).catch(() => {}),
			close: (port) => helper('firewall-close', [String(port)]).catch(() => {}),
			lowPorts: (n) => helper('low-ports', [String(n)]),
		},
	}
}
