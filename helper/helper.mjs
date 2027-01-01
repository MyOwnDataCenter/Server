#!/usr/bin/node
import {changeReach, keepReach, reachStatus, undoReach} from './firewallReach.mjs'
import {execFile} from 'node:child_process'
import {realpathSync} from 'node:fs'
import {unlinkSync} from 'node:fs'
import {access as fileAccess, chmod, chown, constants as fsConstants, lstat, mkdir, open as openFile, readdir, readFile, readlink, realpath, rename, stat as fileStat, unlink, writeFile} from 'node:fs/promises'
import {join, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn as spawnProc} from 'node:child_process'

const DEV = /^\/dev\/(sd[a-z]{1,2}|vd[a-z]{1,2}|nvme\d{1,2}n\d{1,2}|mmcblk\d{1,2}|hd[a-z]|pmem\d{1,2})$/
const PMEM = /^pmem\d+$/
const ZONE_DIR = /^[a-z][a-z0-9:_-]{0,63}$/
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/
const HWMON_DIR = /^hwmon\d{1,4}$/
const ENERGY_N = /^energy(\d{1,2})_(input|label)$/
const PACKAGE_PART = /^(?:core|dram|uncore|psys|gpu|ccd|dimm)(?:-?\d+)?$|^(?:ecore|eccd|edram)\d*$/

function microjoules(text) {
	const t = String(text ?? '').trim()
	if (!/^\d{1,15}$/.test(t)) return null
	return Number(t)
}

function packageZone(name) {
	const n = String(name ?? '').trim().toLowerCase()
	if (!/^[a-z][a-z0-9-]{0,31}$/.test(n)) return false
	if (PACKAGE_PART.test(n)) return false
	return /^package(?:-?\d+)?$/.test(n) || /^e?socket\d*$/.test(n) || /^(?:cpu|processor)(?:-?\d+)?$/.test(n)
}

async function powercapZones(fs, root) {
	let names = []
	try {
		names = await fs.readdir(root)
	} catch {
		return []
	}
	const zones = []
	const seen = new Set()
	for (const entry of names) {
		if (typeof entry !== 'string' || !ZONE_DIR.test(entry)) continue
		const dir = `${root}/${entry}`
		let name
		let energy
		try {
			name = String(await fs.readFile(`${dir}/name`, 'utf8')).trim()
			energy = microjoules(await fs.readFile(`${dir}/energy_uj`, 'utf8'))
		} catch {
			continue
		}
		let max = null
		try {
			max = microjoules(await fs.readFile(`${dir}/max_energy_range_uj`, 'utf8'))
		} catch {
			max = null
		}
		if (!ZONE_NAME.test(name) || seen.has(name) || energy == null) continue
		if (max != null && max <= 0) max = null
		seen.add(name)
		zones.push({name, energy, max})
	}
	return zones
}

async function hwmonZones(fs, root) {
	let names = []
	try {
		names = await fs.readdir(root)
	} catch {
		return []
	}
	const zones = []
	const seen = new Set()
	for (const entry of names) {
		if (typeof entry !== 'string' || !HWMON_DIR.test(entry)) continue
		const dir = `${root}/${entry}`
		let files = []
		try {
			files = await fs.readdir(dir)
		} catch {
			continue
		}
		const labels = new Map()
		const inputs = new Map()
		for (const file of files) {
			if (typeof file !== 'string') continue
			const match = ENERGY_N.exec(file)
			if (!match) continue
			let text
			try {
				text = await fs.readFile(`${dir}/${file}`, 'utf8')
			} catch {
				continue
			}
			if (match[2] === 'label') labels.set(match[1], String(text).trim())
			else inputs.set(match[1], microjoules(text))
		}
		for (const [index, energy] of inputs) {
			const name = labels.get(index)
			if (!name || !ZONE_NAME.test(name) || seen.has(name) || energy == null) continue
			seen.add(name)
			zones.push({name, energy, max: null})
		}
	}
	return zones
}

export async function cpuEnergyZones(fs, root = '/sys/class/powercap', hwmonRoot = '/sys/class/hwmon') {
	const powercap = await powercapZones(fs, root)
	if (powercap.some((zone) => packageZone(zone.name))) return powercap
	return [...powercap, ...(await hwmonZones(fs, hwmonRoot))]
}

const BY_ID = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+-]+$/
const NAME = /^[a-z][a-z0-9-]{0,31}$/
const ZFS_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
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
const SKIP_FS = new Set(['crypto_LUKS', 'swap', 'LVM2_member', 'linux_raid_member', 'zfs_member'])
const FAT_FS = new Set(['vfat', 'exfat', 'ntfs', 'msdos', 'fuseblk'])
function safeMountName(s) {
	const n = String(s ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '')
	if (!n || n === '.' || n === '..') return ''
	return n.slice(0, 64)
}
const FSTAB_MARK = '# omarchy-server pool'
const POOL_OPTIONS = 'defaults,noatime,nosuid,nodev,compress=zstd:3,nofail,x-systemd.device-timeout=10s'
const ZFS_MARK = '# omarchy-server zfs'
const PROTECTED = ['/', '/boot', '/efi', '/etc', '/usr', '/var', '/home', '/root', '/opt', '/srv', '/bin', '/sbin', '/lib', '/lib64', '/dev', '/proc', '/sys', '/run', '/tmp']
const SMB_CONF = '/etc/samba/smb.conf'
const SMB_INCLUDE = '/etc/samba/omarchy-server-shares.conf'
const SMB_MARK = '# Managed by Omarchy Server'
const UDEV_SLEEP = '/etc/udev/rules.d/69-omarchy-server-sleep.rules'
const UDEV_USB = '/etc/udev/rules.d/69-omarchy-server-usb.rules'
const USB_SERIAL = /^[A-Za-z0-9._:-]{1,128}$/
const SDDM_ONCE = '/etc/sddm.conf.d/zz-omarchy-server-sign-in.conf'
const GREETD_CONF = '/etc/greetd/config.toml'
const GREETD_SESSION = '/usr/share/omarchy/default/splash/login-session'
// In /run, so a power cut halfway can't leave the desktop signing in by itself.
const GREETD_ONCE = '/run/modc-sign-in/greetd.toml'
const GREETD_ONCE_DROPIN_DIR = '/run/systemd/system/greetd.service.d'
const GREETD_ONCE_DROPIN = `${GREETD_ONCE_DROPIN_DIR}/zz-modc-sign-in.conf`
// greetd makes this when it starts, and signs nobody in by itself while it's there.
const GREETD_RAN = '/run/greetd.run'
const WIFI_IFACE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/
const SESSIONS = ['/usr/share/wayland-sessions/omarchy.desktop', '/usr/share/wayland-sessions/hyprland-uwsm.desktop', '/usr/share/wayland-sessions/hyprland.desktop']
const SLEEP_MINUTES = {0: 0, 10: 120, 20: 240, 30: 241, 60: 242, 120: 244, 240: 248}
const HELPER_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin'

export class HelperError extends Error {}
const fail = (message) => {
	throw new HelperError(message)
}

// greetd's own settings, with one sign-in for this start in place of any it had.
export function greetdSignInConfig(text, userName) {
	const kept = []
	let skip = false
	for (const line of String(text).split('\n')) {
		const section = /^\s*\[([^\]]+)\]/.exec(line)?.[1].trim()
		if (section) skip = section === 'initial_session'
		if (!skip) kept.push(line)
	}
	return `${kept.join('\n').trimEnd()}\n\n[initial_session]\ncommand = "${GREETD_SESSION}"\nuser = "${userName}"\n`
}

function helperChildEnv() {
	const env = {PATH: HELPER_PATH, LC_ALL: 'C'}
	for (const key of ['SUDO_USER', 'SUDO_UID', 'SUDO_GID']) {
		if (process.env[key]) env[key] = process.env[key]
	}
	return env
}

export function defaultRun(cmd, args, {input} = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(cmd, args, {timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024, env: helperChildEnv()}, (error, stdout, stderr) => {
			if (error && !(cmd === 'smartctl' && stdout)) {
				const text = (stderr || error.message).toString().trim()
				const lan = text.split('\n').map((line) => line.trim()).find((line) => line.includes('The LAN address did not arrive'))
				return reject(new HelperError(`${cmd}: ${lan || text.split('\n').slice(-2).join(' ')}`))
			}
			resolve(stdout.toString())
		})
		child.stdin.on('error', () => {})
		if (input !== undefined) child.stdin.end(input)
		else child.stdin.end()
	})
}

const liveFs = {readFile, writeFile, mkdir, chmod, unlink, chown, realpath, rename, readdir, readlink, access: fileAccess, stat: fileStat, lstat, open: openFile}

function defaultSchedule(fn, ms) {
	return setTimeout(fn, ms)
}

function defaultSpawn(cmd, args) {
	const child = spawnProc(cmd, args, {detached: true, stdio: 'ignore', env: helperChildEnv()})
	child.unref()
	return child
}

function defaultKill(pid) {
	process.kill(pid, 'SIGTERM')
}

function ffiLanSocket(dlopen, iface) {
	const lib = dlopen('libc.so.6', {
		socket: {arguments: ['i32', 'i32', 'i32'], return: 'i32'},
		setsockopt: {arguments: ['i32', 'i32', 'i32', 'buffer', 'u32'], return: 'i32'},
		bind: {arguments: ['i32', 'buffer', 'u32'], return: 'i32'},
		sendto: {arguments: ['i32', 'buffer', 'u64', 'i32', 'buffer', 'u32'], return: 'i64'},
		recvfrom: {arguments: ['i32', 'buffer', 'u64', 'i32', 'buffer', 'buffer'], return: 'i64'},
		close: {arguments: ['i32'], return: 'i32'},
	})
	const fd = lib.functions.socket(2, 2, 0)
	if (fd < 0) throw new HelperError('The LAN address did not arrive')
	const handlers = {message: [], error: []}
	let timer = null
	const sock = {
		bindToDevice(name) {
			const dev = Buffer.from(`${name}\0`)
			if (lib.functions.setsockopt(fd, 1, 25, dev, dev.length) !== 0) throw new HelperError('The LAN address did not arrive')
		},
		setBroadcast() {
			const on = Buffer.alloc(4)
			on.writeInt32LE(1, 0)
			lib.functions.setsockopt(fd, 1, 6, on, 4)
		},
		on(event, fn) {
			if (handlers[event]) handlers[event].push(fn)
		},
		bind(port, _addr, cb) {
			const addr = Buffer.alloc(16)
			addr.writeUInt16LE(2, 0)
			addr.writeUInt16BE(port, 2)
			if (lib.functions.bind(fd, addr, 16) !== 0) {
				for (const fn of handlers.error) fn(new HelperError('The LAN address did not arrive'))
				return
			}
			const poll = () => {
				const buf = Buffer.alloc(2048)
				const n = Number(lib.functions.recvfrom(fd, buf, BigInt(buf.length), 0x40, Buffer.alloc(16), Buffer.alloc(4)))
				if (n > 0) for (const fn of handlers.message) fn(buf.subarray(0, n))
				timer = setTimeout(poll, 50)
			}
			timer = setTimeout(poll, 0)
			cb?.()
		},
		send(buf, port, host) {
			const addr = Buffer.alloc(16)
			addr.writeUInt16LE(2, 0)
			addr.writeUInt16BE(port, 2)
			host.split('.').forEach((part, i) => { addr[4 + i] = Number(part) })
			lib.functions.sendto(fd, buf, BigInt(buf.length), 0, addr, 16)
		},
		close() {
			if (timer) clearTimeout(timer)
			timer = null
			lib.functions.close(fd)
		},
	}
	sock.bindToDevice(iface)
	return sock
}

function pythonLanSocket(iface) {
	return new Promise((resolve, reject) => {
		const script = [
			'import json,select,socket,sys',
			'iface=sys.argv[1]',
			's=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)',
			's.setsockopt(socket.SOL_SOCKET,getattr(socket,"SO_BINDTODEVICE",25),iface.encode()+b"\\0")',
			's.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1)',
			's.bind(("0.0.0.0",68))',
			's.setblocking(False)',
			'print(json.dumps({"ready":True}),flush=True)',
			'while True:',
			' r,_,_=select.select([s,sys.stdin],[],[],0.05)',
			' if s in r:',
			'  try:',
			'   data,_=s.recvfrom(2048)',
			'   print(json.dumps({"msg":data.hex()}),flush=True)',
			'  except BlockingIOError:',
			'   pass',
			' if sys.stdin in r:',
			'  line=sys.stdin.readline()',
			'  if not line: break',
			'  cmd=json.loads(line)',
			'  op=cmd.get("op")',
			'  try:',
			'   if op=="broadcast":',
			'    s.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1)',
			'   elif op=="bind":',
			'    s.bind(("0.0.0.0",int(cmd["port"])))',
			'   elif op=="send":',
			'    s.sendto(bytes.fromhex(cmd["data"]),(cmd["host"],int(cmd["port"])))',
			'   elif op=="close":',
			'    break',
			'   print(json.dumps({"ok":True}),flush=True)',
			'  except OSError as err:',
			'   print(json.dumps({"err":str(err)}),flush=True)',
			's.close()',
		].join('\n')
		const child = spawnProc('python3', ['-c', script, iface], {stdio: ['pipe', 'pipe', 'pipe'], env: helperChildEnv()})
		const handlers = {message: [], error: []}
		let buf = ''
		let ready = false
		const failSock = (err) => {
			if (!ready) reject(err instanceof HelperError ? err : new HelperError('The LAN address did not arrive'))
			else for (const fn of handlers.error) fn(err instanceof HelperError ? err : new HelperError('The LAN address did not arrive'))
		}
		child.on('error', failSock)
		child.stderr.on('data', () => {})
		child.stdout.on('data', (chunk) => {
			buf += chunk.toString()
			for (;;) {
				const nl = buf.indexOf('\n')
				if (nl < 0) break
				const line = buf.slice(0, nl)
				buf = buf.slice(nl + 1)
				if (!line) continue
				let row
				try { row = JSON.parse(line) } catch { continue }
				if (row.ready) {
					ready = true
					resolve(sock)
					continue
				}
				if (row.msg) {
					const packet = Buffer.from(row.msg, 'hex')
					for (const fn of handlers.message) fn(packet)
				}
				if (row.err) failSock(new HelperError('The LAN address did not arrive'))
			}
		})
		child.on('exit', () => {
			if (!ready) reject(new HelperError('The LAN address did not arrive'))
		})
		const send = (row) => {
			if (child.stdin.writable) child.stdin.write(`${JSON.stringify(row)}\n`)
		}
		const sock = {
			bindToDevice() {},
			setBroadcast() { send({op: 'broadcast'}) },
			on(event, fn) {
				if (handlers[event]) handlers[event].push(fn)
			},
			bind(_port, _addr, cb) {
				cb?.()
			},
			send(packet, port, host) {
				send({op: 'send', port, host, data: Buffer.from(packet).toString('hex')})
			},
			close() {
				send({op: 'close'})
				child.stdin.end()
				child.kill('SIGTERM')
			},
		}
	})
}

async function defaultLanSocket(iface) {
	try {
		const {dlopen} = await import('node:ffi')
		return ffiLanSocket(dlopen, iface)
	} catch {
		return pythonLanSocket(iface)
	}
}

export function createHelper({run = defaultRun, user, fs = liveFs, openSocket = defaultLanSocket, schedule = defaultSchedule, spawn = defaultSpawn, kill = defaultKill}) {
	if (!user?.name || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user.name) || !Number.isInteger(user.uid) || user.uid === 0 || !user.home?.startsWith('/')) fail('Run this through sudo as the owner of this server')
	const poolsDir = join(user.home, 'Pools')
	const mountOf = (name) => join(poolsDir, name)

	async function blockDevices() {
		const j = JSON.parse(await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TYPE,SIZE,ROTA,FSTYPE,LABEL,UUID,MOUNTPOINTS,SERIAL']))
		return j.blockdevices ?? []
	}
	const flat = (d) => [d, ...(d.children ?? []).flatMap(flat)]
	const mounts = (d) => flat(d).flatMap((x) => (x.mountpoints ?? []).filter(Boolean))
	async function disk(path) {
		if (!DEV.test(path)) fail(`Not a drive: ${path}`)
		const d = (await blockDevices()).find((x) => x.path === path && x.type === 'disk')
		if (!d) fail(`No drive at ${path}`)
		return d
	}
	async function resolveDisk(path) {
		let p = String(path ?? '')
		if (BY_ID.test(p) && !/-part\d+$/.test(p)) p = await fs.realpath(p).catch(() => fail(`No drive at ${path}`))
		return disk(p)
	}
	async function commandOnPath(name) {
		if (typeof fs.access !== 'function') return true
		for (const dir of HELPER_PATH.split(':')) {
			try {
				await fs.access(join(dir, name), fsConstants.X_OK)
				return true
			} catch {
			}
		}
		return false
	}
	function holdSavedProfileLock(fd) {
		return new Promise((resolve, reject) => {
			if (!Number.isInteger(fd) || fd < 0) {
				reject(new Error('lock'))
				return
			}
			const script = [
				'import fcntl,sys,time',
				'end=time.time()+15',
				'while True:',
				' try:',
				'  fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)',
				'  break',
				' except BlockingIOError:',
				'  if time.time()>end: sys.exit(1)',
				'  time.sleep(0.04)',
				'print("ok",flush=True)',
				'sys.stdin.buffer.read()',
			].join('\n')
			const child = spawnProc('python3', ['-c', script], {stdio: ['pipe', 'pipe', 'pipe', fd], env: helperChildEnv()})
			let done = false
			const stop = () => {
				if (done) return
				done = true
				child.kill('SIGTERM')
				reject(new Error('lock'))
			}
			child.once('error', stop)
			child.stderr.resume()
			let out = ''
			child.stdout.on('data', (chunk) => {
				out += chunk.toString()
				if (!done && out.includes('ok')) {
					done = true
					resolve(child)
				}
			})
			child.once('exit', () => {
				if (!done) stop()
			})
		})
	}
	async function releaseSavedProfileLock(holder) {
		if (!holder) return
		holder.stdin.end()
		if (holder.exitCode === null && holder.signalCode === null)
			await new Promise((resolve) => holder.once('exit', resolve))
	}
	async function openSavedPowerProfile() {
		const home = await fs.realpath(user.home).catch(() => '')
		if (!home.startsWith('/') || home === '/') fail('This computer has no place to save the power profile')
		let source = 'ac'
		try {
			const battery = String(await run('busctl', ['get-property', 'org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower', 'OnBattery']))
			if (/\btrue\b/i.test(battery)) source = 'battery'
		} catch {
		}
		if (typeof fs.open !== 'function') fail('The saved power profile could not be written')
		const dirFlags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
		const held = []
		let lock = null
		let holder = null
		const close = async () => {
			await releaseSavedProfileLock(holder).catch(() => {})
			holder = null
			if (lock) {
				await lock.close().catch(() => {})
				lock = null
			}
			while (held.length) await held.pop().close().catch(() => {})
		}
		try {
			let parent
			try {
				parent = await fs.open(home, dirFlags)
			} catch {
				fail('The saved power profile could not be written')
			}
			held.push(parent)
			for (const name of ['.local', 'state', 'omarchy', 'powerprofiles']) {
				const path = `/proc/self/fd/${parent.fd}/${name}`
				let next
				let created = false
				try {
					next = await fs.open(path, dirFlags)
				} catch (error) {
					if (error?.code !== 'ENOENT') fail('The saved power profile could not be written')
					try {
						await fs.mkdir(path, {mode: 0o755})
						created = true
					} catch (mkdirError) {
						if (mkdirError?.code !== 'EEXIST') throw mkdirError
					}
					try {
						next = await fs.open(path, dirFlags)
					} catch {
						fail('The saved power profile could not be written')
					}
				}
				held.push(next)
				if ((created || name === 'powerprofiles') && typeof next.chown === 'function') await next.chown(user.uid, user.gid).catch(() => {})
				parent = next
			}
			const pendingLock = `/proc/self/fd/${parent.fd}/.lock`
			if (typeof fs.lstat === 'function') {
				try {
					const st = await fs.lstat(pendingLock)
					if (st.isSymbolicLink() || !st.isFile()) fail('The saved power profile could not be written')
				} catch (error) {
					if (error?.code !== 'ENOENT') throw error
				}
			}
			try {
				lock = await fs.open(pendingLock, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600)
			} catch {
				fail('The saved power profile could not be written')
			}
			if (typeof lock.chown === 'function') await lock.chown(user.uid, user.gid).catch(() => {})
			try {
				holder = await holdSavedProfileLock(lock.fd)
			} catch {
				fail('The saved power profile could not be written')
			}
			const file = `/proc/self/fd/${parent.fd}/${source}`
			const tmp = `/proc/self/fd/${parent.fd}/.${source}.new`
			const clearTarget = async (path) => {
				if (typeof fs.lstat !== 'function') return
				try {
					const st = await fs.lstat(path)
					if (st.isSymbolicLink()) await fs.unlink(path)
					else if (!st.isFile()) fail('The saved power profile could not be written')
				} catch (error) {
					if (error?.code !== 'ENOENT') throw error
				}
			}
			const writeSaved = async (text) => {
				if (typeof fs.rename !== 'function') fail('The saved power profile could not be written')
				await clearTarget(tmp)
				await clearTarget(file)
				const fh = await fs.open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o644)
				try {
					await fh.writeFile(text.endsWith('\n') ? text : `${text}\n`)
					if (typeof fh.chown === 'function') await fh.chown(user.uid, user.gid).catch(() => {})
				} catch (error) {
					await fh.close().catch(() => {})
					await fs.unlink(tmp).catch(() => {})
					throw error
				}
				await fh.close()
				try {
					await fs.rename(tmp, file)
				} catch (error) {
					await fs.unlink(tmp).catch(() => {})
					throw error
				}
			}
			return {
				async snapshot() {
					await clearTarget(file)
					try {
						const fh = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
						try {
							return {kind: 'file', text: String(await fh.readFile('utf8'))}
						} finally {
							await fh.close()
						}
					} catch (error) {
						if (error?.code === 'ENOENT') return {kind: 'missing'}
						fail('The saved power profile could not be written')
					}
				},
				async write(want) {
					await writeSaved(`${want}\n`)
				},
				async restore(before) {
					if (before?.kind === 'file') {
						await writeSaved(before.text)
						return
					}
					if (typeof fs.lstat !== 'function') return
					try {
						const st = await fs.lstat(file)
						if (st.isSymbolicLink() || st.isFile()) await fs.unlink(file)
					} catch (error) {
						if (error?.code !== 'ENOENT') throw error
					}
				},
				close,
			}
		} catch (error) {
			await close()
			throw error
		}
	}
	async function zfsPoolGuids() {
		const guids = new Set()
		const namesWithoutGuid = new Set()
		for (const name of await zfsPoolNames()) {
			const guid = (await zpool('get', '-H', '-o', 'value', 'guid', name).catch(() => '')).trim()
			if (guid && guid !== '-') guids.add(guid)
			else namesWithoutGuid.add(name)
		}
		return {guids, namesWithoutGuid}
	}
	async function poolMember(d) {
		if (mounts(d).some((m) => /\/Pools\//.test(m))) return true
		const text = await fstab()
		const uuids = new Set(flat(d).map((x) => x.uuid).filter(Boolean))
		if (text.some((l) => l.includes(FSTAB_MARK) && [...uuids].some((u) => l.includes(u)))) return true
		const {guids, namesWithoutGuid} = await zfsPoolGuids()
		return flat(d).some((x) => x.fstype === 'zfs_member' && ((x.uuid && guids.has(x.uuid)) || (x.label && namesWithoutGuid.has(x.label))))
	}
	async function blankDisk(path) {
		const d = await disk(path)
		if (mounts(d).some((m) => isSystemMount(m, user.home))) fail(`${path} holds the system`)
		if (mounts(d).length) fail(`${path} is in use`)
		if ((d.children ?? []).length || d.fstype) fail(`${path} isn’t blank. Format this drive first (choose blank).`)
		const sig = (await run('wipefs', ['--no-act', '--json', path]).catch(() => '')).trim()
		if (sig && (JSON.parse(sig).signatures ?? []).length) fail(`${path} isn’t blank. Format this drive first (choose blank).`)
		return d
	}

	async function fstab() {
		return (await fs.readFile('/etc/fstab', 'utf8').catch(() => '')).split('\n')
	}
	async function writeAtomic(file, text) {
		const tmp = `${file}.omarchy-server.tmp`
		await fs.writeFile(tmp, text, {mode: 0o644})
		await fs.rename(tmp, file)
	}
	async function addFstab(name, uuid) {
		const lines = (await fstab()).filter((l) => !l.endsWith(`${FSTAB_MARK} ${name}`))
		while (lines.length && lines.at(-1) === '') lines.pop()
		lines.push(`UUID=${uuid} ${mountOf(name)} btrfs ${POOL_OPTIONS} 0 0 ${FSTAB_MARK} ${name}`, '')
		await writeAtomic('/etc/fstab', lines.join('\n'))
	}
	async function poolMount(name) {
		if (!NAME.test(name)) fail('Pool names use a-z, 0-9 and -')
		if (!(await fstab()).some((l) => l.endsWith(`${FSTAB_MARK} ${name}`))) fail(`No pool called ${name}`)
		return mountOf(name)
	}
	async function mountPool(name, uuid) {
		await fs.mkdir(mountOf(name), {recursive: true})
		await fs.chown(poolsDir, user.uid, user.gid)
		await addFstab(name, uuid)
		try {
			await run('systemctl', ['daemon-reload'])
			await run('mount', [mountOf(name)])
		} catch (error) {
			await writeAtomic('/etc/fstab', (await fstab()).filter((l) => !l.endsWith(`${FSTAB_MARK} ${name}`)).join('\n')).catch(() => {})
			await run('systemctl', ['daemon-reload']).catch(() => {})
			throw error
		}
		await fs.chown(mountOf(name), user.uid, user.gid)
	}

	async function inHome(path) {
		const home = await fs.realpath(user.home)
		const real = await fs.realpath(path).catch(() => fail(`No folder at ${path}`))
		if (real === home || !real.startsWith(home + sep)) fail('Only folders inside your home can be shared')
		if (real.slice(home.length + 1).split(sep).some((part) => part.startsWith('.'))) fail('Hidden folders can’t be shared')
		return real
	}
	function parseUfwStatus(text) {
		if (!/^Status:\s*active\b/m.test(String(text ?? ''))) return null
		const rules = []
		for (const raw of String(text).split('\n')) {
			const line = raw.replace(/\s+#.*$/, '').trim()
			if (/\(v6\)/.test(line)) continue
			const match = /^(\d+(?::\d+)?\/(?:tcp|udp))(?:\s+on\s+(\S+))?\s+ALLOW(?:\s+IN)?\s+(\S+(?:\s+on\s+\S+)?)$/.exec(line)
			if (!match) continue
			let from = match[3].replace(/\s+/g, ' ')
			if (match[2] && !from.endsWith(` on ${match[2]}`)) from = `${from} on ${match[2]}`
			rules.push({port: match[1], from})
		}
		return rules
	}
	let ufwRules
	function loadUfwRules() {
		ufwRules ??= (async () => {
			try {
				return parseUfwStatus(await run('ufw', ['status']))
			} catch {
				return null
			}
		})()
		return ufwRules
	}
	const ruleIs = (port, proto, from) => (r) => r.port === `${port}/${proto}` && r.from === from
	async function ensureAbsent(match, args) {
		const rules = await loadUfwRules()
		if (rules && !rules.some(match)) return
		try {
			await run('ufw', args)
		} catch {
			return
		}
		if (!rules) return
		const i = rules.findIndex(match)
		if (i >= 0) rules.splice(i, 1)
	}
	async function ensurePresent(match, spec, args) {
		const rules = await loadUfwRules()
		if (rules?.some(match)) return
		await run('ufw', args)
		rules?.push(spec)
	}
	const SMB_LAN = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
	async function ufwDelete(port, proto) {
		const world = ruleIs(port, proto, 'Anywhere')
		await ensureAbsent(world, ['delete', 'allow', `${port}/${proto}`])
		if (Number(port) === 445) {
			for (const cidr of SMB_LAN) await ensureAbsent(ruleIs(445, proto, cidr), ['delete', 'allow', 'from', cidr, 'to', 'any', 'port', '445', 'proto', proto])
			return
		}
		for (const cidr of SMB_LAN) await ensureAbsent(ruleIs(port, proto, cidr), ['delete', 'allow', 'from', cidr, 'to', 'any', 'port', String(port), 'proto', proto])
		await ensureAbsent(ruleIs(port, proto, 'Anywhere on tailscale0'), ['delete', 'allow', 'in', 'on', 'tailscale0', 'to', 'any', 'port', String(port), 'proto', proto])
	}
	async function ufwAllow(port, proto, comment) {
		if (Number(port) === 445) {
			await ensureAbsent(ruleIs(445, proto, 'Anywhere'), ['delete', 'allow', `445/${proto}`])
			for (const cidr of SMB_LAN) await ensurePresent(ruleIs(445, proto, cidr), {port: `445/${proto}`, from: cidr}, ['allow', 'from', cidr, 'to', 'any', 'port', '445', 'proto', proto, 'comment', comment])
			return
		}
		await ensurePresent(ruleIs(port, proto, 'Anywhere'), {port: `${port}/${proto}`, from: 'Anywhere'}, ['allow', `${port}/${proto}`, 'comment', comment])
	}
	async function ufwAllowLocal(port, proto, comment) {
		await ensureAbsent(ruleIs(port, proto, 'Anywhere'), ['delete', 'allow', `${port}/${proto}`])
		for (const cidr of SMB_LAN) await ensurePresent(ruleIs(port, proto, cidr), {port: `${port}/${proto}`, from: cidr}, ['allow', 'from', cidr, 'to', 'any', 'port', String(port), 'proto', proto, 'comment', comment])
		await ensurePresent(ruleIs(port, proto, 'Anywhere on tailscale0'), {port: `${port}/${proto}`, from: 'Anywhere on tailscale0'}, ['allow', 'in', 'on', 'tailscale0', 'to', 'any', 'port', String(port), 'proto', proto, 'comment', comment])
	}

	const zpool = (...a) => run('zpool', a)
	const zfs = (...a) => run('zfs', a)
	async function zfsPoolNames() {
		return (await zpool('list', '-H', '-o', 'name').catch(() => '')).split('\n').map((l) => l.trim()).filter(Boolean)
	}
	async function byId(dev) {
		const dir = '/dev/disk/by-id'
		const names = await fs.readdir(dir).catch(() => [])
		const target = await fs.realpath(dev)
		const matches = []
		for (const n of names) if (!/-part\d+$/.test(n) && (await fs.realpath(join(dir, n)).catch(() => null)) === target) matches.push(n)
		const best = matches.find((n) => /^(nvme|ata|scsi|usb)-/.test(n)) ?? matches.find((n) => !n.startsWith('wwn-')) ?? matches[0]
		return best ? join(dir, best) : dev
	}
	function parseStatus(text) {
		const state = /^\s*state:\s*(\S+)/m.exec(text)?.[1] ?? 'UNKNOWN'
		const scan = /^\s*scan:\s*(.+(?:\n\t.+)*)/m.exec(text)?.[1]?.replace(/\s+/g, ' ').trim() ?? ''
		const errors = /^errors:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? ''
		const cfg = text.split(/^\s*config:\s*$/m)[1]?.split(/^errors:/m)[0] ?? ''
		const layout = new Set()
		const devices = []
		let section = 'data'
		for (const line of cfg.split('\n')) {
			const sec = /^\s+(logs|cache|spares|special|dedup)\s*$/.exec(line)
			if (sec) {
				section = sec[1]
				continue
			}
			if (section !== 'data') continue
			const m = /^\s+(\S+)\s+(ONLINE|DEGRADED|FAULTED|OFFLINE|UNAVAIL|REMOVED)\s+(\d+\S*)\s+(\d+\S*)\s+(\d+\S*)/.exec(line)
			if (!m) continue
			if (/^(mirror|raidz[123]?|draid)/.test(m[1])) layout.add(m[1].replace(/-\d+$/, ''))
			else if (m[1].startsWith('/')) devices.push({path: m[1], state: m[2], errors: [m[3], m[4], m[5]].map(zfsCounter).reduce((a, b) => a + b, 0)})
		}
		return {state, scan, errors, layout: layout.size ? [...layout].sort().join('+') : 'stripe', devices}
	}
	function zfsCounter(raw) {
		const m = /^(\d+(?:\.\d+)?)([KMGTP])?$/i.exec(raw)
		if (!m) return 0
		const unit = (m[2] ?? '').toUpperCase()
		const mult = {K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15}[unit] ?? 1
		return Math.round(Number(m[1]) * mult)
	}
	async function zfsPoolMount(name) {
		if (!ZFS_NAME.test(name ?? '')) fail('Bad pool name')
		if (!(await zfsPoolNames()).includes(name)) fail(`No ZFS pool called ${name}`)
		return name
	}
	async function ensureZfsServices() {
		for (const unit of ['zfs-import-cache.service', 'zfs-mount.service', 'zfs-import.target', 'zfs.target']) await run('systemctl', ['enable', unit]).catch(() => {})
	}

	async function graphicalSessions() {
		const out = []
		for (const line of (await run('loginctl', ['list-sessions', '--no-legend']).catch(() => '')).split('\n')) {
			const id = line.trim().split(/\s+/)[0]
			if (!id || !/^[\w-]+$/.test(id)) continue
			const props = Object.fromEntries(
				(await run('loginctl', ['show-session', id, '-p', 'Name', '-p', 'Type', '-p', 'State', '-p', 'Class']).catch(() => ''))
					.split('\n')
					.map((l) => l.split('='))
					.filter((kv) => kv.length === 2),
			)
			if ((props.Type === 'wayland' || props.Type === 'x11') && props.Class === 'user') out.push({user: props.Name, type: props.Type, state: props.State})
		}
		return out
	}
	const exists = (p) => fs.readFile(p).then(() => true, () => false)

	// An updated computer can have both: greetd in use, and SDDM installed but off.
	async function loginScreen() {
		const says = async (question, name, answer) => (await run('systemctl', [question, `${name}.service`]).catch(() => '')).trim() === answer
		for (const name of ['greetd', 'sddm']) if (await says('is-active', name, 'active')) return name
		for (const name of ['greetd', 'sddm']) if (await says('is-enabled', name, 'enabled')) return name
		return null
	}
	async function waitForSignIn() {
		for (let i = 0; i < 40; i++) {
			if ((await graphicalSessions()).some((x) => x.user === user.name)) return 'signed-in'
			await new Promise((r) => setTimeout(r, 500))
		}
		fail('The desktop didn’t start a session. Check the server’s screen.')
	}
	async function sddmSignIn() {
		let session = null
		for (const f of SESSIONS) if (await exists(f)) (session ??= f.split('/').pop())
		if (!session) fail('No Omarchy desktop session was found to start.')
		await fs.mkdir('/etc/sddm.conf.d', {recursive: true})
		await fs.writeFile(SDDM_ONCE, `[Autologin]\nUser=${user.name}\nSession=${session}\nRelogin=false\n`, {mode: 0o644})
		try {
			await run('systemctl', ['restart', 'sddm.service'])
			return await waitForSignIn()
		} finally {
			await run('rm', ['-f', SDDM_ONCE]).catch(() => {})
		}
	}
	async function clearGreetdOnce() {
		await run('rm', ['-f', GREETD_ONCE_DROPIN, GREETD_ONCE])
		await run('systemctl', ['daemon-reload'])
	}
	async function greetdSignIn() {
		const current = await fs.readFile(GREETD_CONF, 'utf8').catch(() => null)
		if (current === null || !(await exists(GREETD_SESSION))) fail('No Omarchy desktop session was found to start.')
		await fs.mkdir('/run/modc-sign-in', {recursive: true, mode: 0o755})
		await fs.mkdir(GREETD_ONCE_DROPIN_DIR, {recursive: true})
		try {
			await fs.writeFile(GREETD_ONCE, greetdSignInConfig(current, user.name), {mode: 0o644})
			await fs.writeFile(GREETD_ONCE_DROPIN, `[Service]\nExecStart=\nExecStart=/usr/bin/greetd --config ${GREETD_ONCE}\n`, {mode: 0o644})
			await run('systemctl', ['daemon-reload'])
			await run('rm', ['-f', GREETD_RAN])
			await run('systemctl', ['restart', 'greetd.service'])
			return await waitForSignIn()
		} finally {
			await clearGreetdOnce().catch(() => {})
		}
	}

	const samba = async (fn) => {
		try {
			return await fn()
		} catch (error) {
			if (/version [`'"]?SAMBA_[^ ]+ not found|cannot open shared object file|undefined symbol/i.test(String(error?.message ?? error)))
				fail('Samba on this server is half-updated (its programs and libraries are different versions). Update the whole system once (Omarchy menu → Update, or omarchy update in a terminal), then try again.')
			throw error
		}
	}

	const LAN_IFNAME = /^[a-z0-9-]{1,15}$/
	const MACVTAP_NAME = /^mv-[a-z0-9-]{1,12}$/
	const MACVLAN_NAME = /^mc-[a-z0-9-]{1,12}$/

	function ethernetLanLink({iface, type, wireless} = {}) {
		if (wireless === true || type !== 1 || typeof iface !== 'string' || !iface) return {ok: false, reason: 'A wired connection is needed.'}
		return {ok: true, iface}
	}

	function requireUnicastMac(text) {
		const mac = String(text ?? '').toLowerCase()
		if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac) || parseInt(mac.slice(0, 2), 16) & 1) fail('Unknown address')
		return mac
	}

	function requireMacvtapName(name) {
		const n = String(name ?? '')
		if (n.length > 15 || !LAN_IFNAME.test(n) || !MACVTAP_NAME.test(n)) fail('Unknown name')
		return n
	}

	function requireMacvlanName(name) {
		const n = String(name ?? '')
		if (n.length > 15 || !LAN_IFNAME.test(n) || !MACVLAN_NAME.test(n)) fail('Unknown name')
		return n
	}

	async function currentEthernetLanIface() {
		let route = ''
		try {
			route = String(await run('ip', ['-o', 'route', 'show', 'default']))
		} catch {
			fail('A wired connection is needed.')
		}
		const iface = /^default\b.*\bdev\s+(\S+)/m.exec(route)?.[1]
		if (!iface) fail('A wired connection is needed.')
		let links
		try {
			links = JSON.parse(await run('ip', ['-j', 'link', 'show', 'dev', iface]))
		} catch {
			fail('Unknown name')
		}
		const link = Array.isArray(links) ? links.find((x) => x?.ifname === iface) ?? links[0] : null
		if (!link) fail('Unknown name')
		const type = link.link_type === 'ether' ? 1 : Number(link.type) || 0
		let wireless = false
		try {
			wireless = /\bwifi\b/i.test(String(await run('ip', ['-d', 'link', 'show', 'dev', iface])))
		} catch {
			wireless = false
		}
		if (!wireless && typeof fs.readdir === 'function') {
			try {
				await fs.readdir(`/sys/class/net/${iface}/wireless`)
				wireless = true
			} catch {
				wireless = false
			}
		}
		if (!wireless) {
			try {
				const info = String(await run('iw', ['dev', iface, 'info']))
				wireless = /^\s*Interface\s+\S+/m.test(info) || /\btype\s+(managed|AP|IBSS|mesh point)\b/.test(info)
			} catch {
				wireless = false
			}
		}
		const check = ethernetLanLink({iface, type, wireless})
		if (!check.ok) fail(check.reason)
		return check.iface
	}

	async function requireEthernetLanIface(iface) {
		const current = await currentEthernetLanIface()
		if (iface !== current) fail('Unknown name')
		return current
	}

	function splitNetworkAccess(text) {
		return String(text ?? '').split(/[,\s]+/).map((part) => part.trim()).filter(Boolean)
	}

	async function projectNetworkAccess(project) {
		try {
			return String(await run('incus', ['project', 'get', project, 'restricted.networks.access'])).trim()
		} catch {
			return null
		}
	}

	async function allowManagedNetwork(name) {
		for (const project of [`user-${user.uid}`, 'default']) {
			const access = await projectNetworkAccess(project)
			if (access == null) continue
			const names = splitNetworkAccess(access)
			if (!names.length || names.includes(name)) continue
			await run('incus', ['project', 'set', project, `restricted.networks.access=${[...names, name].join(',')}`])
		}
	}

	async function denyManagedNetwork(name) {
		for (const project of [`user-${user.uid}`, 'default']) {
			const access = await projectNetworkAccess(project)
			if (access == null) continue
			const names = splitNetworkAccess(access)
			if (!names.includes(name)) continue
			const next = names.filter((part) => part !== name)
			if (!next.length) continue
			await run('incus', ['project', 'set', project, `restricted.networks.access=${next.join(',')}`])
		}
	}

	async function incusNetworkExists(name) {
		try {
			await run('incus', ['network', 'show', name])
			return true
		} catch {
			return false
		}
	}

	// A udev rule and a conf.d device match add to what NetworkManager leaves alone. unmanaged-devices=
	// would replace the host's own list. Both only match the mc-* devices made here.
	const NM_MACVLAN_UDEV = '/etc/udev/rules.d/80-omarchy-lan-macvlan.rules'
	const NM_MACVLAN_RULE = 'ACTION=="add", SUBSYSTEM=="net", KERNEL=="mc-*", ENV{NM_UNMANAGED}="1"\n'
	const NM_MACVLAN_CONF = '/etc/NetworkManager/conf.d/omarchy-lan-macvlan.conf'
	const NM_MACVLAN_CONF_TEXT = '[device-omarchy-lan-macvlan]\nmatch-device=interface-name:mc-*\nmanaged=0\n'

	async function networkManagerIsRunning() {
		try {
			return String(await run('nmcli', ['-t', '-f', 'RUNNING', 'general'])).trim() === 'running'
		} catch (error) {
			if (/not running/i.test(String(error?.message ?? error))) return false
			fail('NetworkManager could not be kept off mc-*')
		}
	}

	async function ensureMacvlanUnmanagedByNetworkManager() {
		if (!(await commandOnPath('nmcli'))) return
		let current = ''
		try {
			current = String(await fs.readFile(NM_MACVLAN_UDEV, 'utf8'))
		} catch {
			current = ''
		}
		if (current !== NM_MACVLAN_RULE) {
			try {
				await fs.mkdir('/etc/udev/rules.d', {recursive: true})
				await fs.writeFile(NM_MACVLAN_UDEV, NM_MACVLAN_RULE, {mode: 0o644})
				await run('udevadm', ['control', '--reload']).catch(() => {})
			} catch {
				// Best effort: the device is also set unmanaged right after it is made.
			}
		}
		if (!(await networkManagerIsRunning())) return
		try {
			let conf = ''
			try {
				conf = String(await fs.readFile(NM_MACVLAN_CONF, 'utf8'))
			} catch {
				conf = ''
			}
			if (conf !== NM_MACVLAN_CONF_TEXT) {
				await fs.mkdir('/etc/NetworkManager/conf.d', {recursive: true})
				await fs.writeFile(NM_MACVLAN_CONF, NM_MACVLAN_CONF_TEXT, {mode: 0o644})
			}
			await run('nmcli', ['general', 'reload'])
		} catch {
			fail('NetworkManager could not be kept off mc-*')
		}
	}

	async function keepMacvlanFromNetworkManager(dev) {
		if (!(await commandOnPath('nmcli'))) return
		try {
			await run('nmcli', ['device', 'set', dev, 'managed', 'no'])
		} catch {
			if (await networkManagerIsRunning()) fail(`NetworkManager could not be kept off ${dev}`)
		}
	}

	async function deleteLanDevice(name) {
		try {
			await run('ip', ['link', 'delete', name])
		} catch (error) {
			if (/Cannot find device|does not exist|No such device/i.test(String(error?.message ?? error))) return 'ok'
			fail(String(error?.message ?? error))
		}
		return 'ok'
	}

	async function macvtapIndex(name) {
		let links
		try {
			links = JSON.parse(await run('ip', ['-j', 'link', 'show', 'dev', name]))
		} catch {
			fail('Couldn’t give the tap to the user')
		}
		const ifindex = Array.isArray(links) ? links[0]?.ifindex : null
		if (!Number.isInteger(ifindex) || ifindex < 1) fail('Couldn’t give the tap to the user')
		return ifindex
	}

	// The server's own network namespace (init's). LAN addresses and routes are only ever set in a guest's.
	const HOST_NETNS = '/proc/1/ns/net'
	async function netnsOf(path) {
		try {
			return String(await fs.readlink(path))
		} catch {
			return ''
		}
	}
	/** Refuses unless this process is in a guest's network namespace: never touches the server's addresses or routes. */
	async function requireGuestNetns() {
		const self = await netnsOf('/proc/self/ns/net')
		const host = await netnsOf(HOST_NETNS)
		if (!self || !host || self === host) fail('That only runs inside a guest’s network')
	}

	async function requireOwnedPid(pid) {
		const n = String(pid ?? '')
		if (!/^[1-9][0-9]{0,9}$/.test(n)) fail('Unknown name')
		let status = ''
		try {
			status = String(await fs.readFile(`/proc/${n}/status`, 'utf8'))
		} catch {
			fail('Unknown container')
		}
		const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1])
		if (uid !== user.uid) {
			let cgroup = ''
			try {
				cgroup = String(await fs.readFile(`/proc/${n}/cgroup`, 'utf8'))
			} catch {
				cgroup = ''
			}
			const id = /(?:^|[/:])(?:docker|libpod|cri-containerd|crio)[-/]([0-9a-f]{12,64})(?:\.scope|\/|$)/i.exec(cgroup)?.[1]
			const slice = /(?:^|\/)user-(\d+)\.slice(?:\/|$)/.exec(cgroup)?.[1]
			if (uid !== 0 || !id || (slice && Number(slice) !== user.uid)) fail('Unknown container')
			let owned = false
			const home = String(user.home || '').replace(/\/+$/, '')
			const underHome = (path) => Boolean(home && (path === home || path.startsWith(`${home}/`)))
			const safeAbs = (path) => path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..')
			const composeDirOwned = async (workdir) => {
				if (!safeAbs(workdir)) return false
				if (underHome(workdir)) return true
				try {
					const real = String(await fs.realpath(workdir))
					if (!safeAbs(real)) return false
					if (underHome(real)) return true
					return Number((await fs.stat(real)).uid) === user.uid
				} catch {
					return false
				}
			}
			for (const engine of ['podman', 'docker']) {
				try {
					const line = String(await run('runuser', ['-u', user.name, '--', 'env', `HOME=${user.home}`, `XDG_RUNTIME_DIR=/run/user/${user.uid}`, engine, 'inspect', '--format', '{{.State.Pid}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}', id])).trim()
					const [seen, project, ...rest] = line.split(' ')
					const workdir = rest.join(' ')
					if (seen === n && /^omarchy-[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/.test(project) && await composeDirOwned(workdir)) {
						owned = true
						break
					}
				} catch {
				}
			}
			if (!owned) fail('Unknown container')
		}
		// A process in the server's own network (the owner's shell, say) is never a guest to move a LAN device into.
		const theirs = await netnsOf(`/proc/${n}/ns/net`)
		const host = await netnsOf(HOST_NETNS)
		if (!theirs || !host || theirs === host) fail('That process shares this server’s network')
		return n
	}

	function macBytes(text) {
		const parts = String(text ?? '').trim().toLowerCase().split(':')
		if (parts.length !== 6 || parts.some((part) => !/^[0-9a-f]{2}$/.test(part))) fail('Couldn’t read the LAN address')
		return Buffer.from(parts.map((part) => parseInt(part, 16)))
	}

	function dhcpPacket({xid, mac, type, requested, server}) {
		const buf = Buffer.alloc(300)
		buf[0] = 1
		buf[1] = 1
		buf[2] = 6
		buf.writeUInt32BE(xid >>> 0, 4)
		buf.writeUInt16BE(0x8000, 10)
		mac.copy(buf, 28)
		buf.writeUInt32BE(0x63825363, 236)
		let i = 240
		buf[i++] = 53
		buf[i++] = 1
		buf[i++] = type
		if (requested) {
			buf[i++] = 50
			buf[i++] = 4
			requested.split('.').forEach((part) => { buf[i++] = Number(part) })
		}
		if (server) {
			buf[i++] = 54
			buf[i++] = 4
			server.split('.').forEach((part) => { buf[i++] = Number(part) })
		}
		buf[i++] = 55
		buf[i++] = 3
		buf[i++] = 1
		buf[i++] = 3
		buf[i++] = 6
		buf[i++] = 255
		return buf.subarray(0, i)
	}

	function parseDhcp(msg, xid) {
		if (!Buffer.isBuffer(msg) || msg.length < 240) return null
		if (msg.readUInt32BE(4) !== (xid >>> 0) || msg.readUInt32BE(236) !== 0x63825363) return null
		const address = `${msg[16]}.${msg[17]}.${msg[18]}.${msg[19]}`
		let type = 0
		let prefix = 24
		let router = ''
		let server = ''
		let lease = 0
		let renew = 0
		for (let i = 240; i < msg.length; ) {
			const opt = msg[i++]
			if (opt === 255) break
			if (opt === 0) continue
			const len = msg[i++]
			const slice = msg.subarray(i, i + len)
			i += len
			if (opt === 53 && len >= 1) type = slice[0]
			if (opt === 1 && len >= 4) {
				const mask = ((slice[0] << 24) >>> 0) + (slice[1] << 16) + (slice[2] << 8) + slice[3]
				prefix = mask.toString(2).replace(/0/g, '').length
			}
			if (opt === 3 && len >= 4) router = `${slice[0]}.${slice[1]}.${slice[2]}.${slice[3]}`
			if (opt === 54 && len >= 4) server = `${slice[0]}.${slice[1]}.${slice[2]}.${slice[3]}`
			if (opt === 51 && len >= 4) lease = slice.readUInt32BE(0)
			if (opt === 58 && len >= 4) renew = slice.readUInt32BE(0)
		}
		if (!type || address === '0.0.0.0') return null
		return {type, address, prefix, router, server, lease, renew}
	}

	async function dhcpLease(iface) {
		let macText = ''
		try {
			macText = String(await fs.readFile(`/sys/class/net/${iface}/address`, 'utf8'))
		} catch {
			const links = JSON.parse(await run('ip', ['-j', 'link', 'show', 'dev', iface]))
			macText = Array.isArray(links) ? String(links[0]?.address ?? '') : ''
		}
		const mac = macBytes(macText)
		const xid = (Math.random() * 0xffffffff) >>> 0
		const sock = await openSocket(iface)
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				sock.close()
				reject(new HelperError('The LAN address did not arrive'))
			}, 8000)
			const finish = (err, lease) => {
				clearTimeout(timer)
				try { sock.close() } catch {}
				if (err) reject(err instanceof HelperError ? err : new HelperError('The LAN address did not arrive'))
				else resolve(lease)
			}
			sock.on?.('error', (err) => finish(err))
			sock.on('message', (msg) => {
				const parsed = parseDhcp(msg, xid)
				if (!parsed) return
				if (parsed.type === 2) {
					sock.send(dhcpPacket({xid, mac, type: 3, requested: parsed.address, server: parsed.server}), 67, '255.255.255.255')
					return
				}
				if (parsed.type === 5) finish(null, parsed)
			})
			sock.bindToDevice?.(iface)
			sock.bind(68, '0.0.0.0', () => {
				try {
					sock.setBroadcast?.(true)
					sock.send(dhcpPacket({xid, mac, type: 1}), 67, '255.255.255.255')
				} catch (err) {
					finish(err)
				}
			})
		})
	}

	async function applyDhcpLease(dev, lease) {
		await run('ip', ['addr', 'replace', `${lease.address}/${lease.prefix}`, 'dev', dev])
		if (lease.router) await run('ip', ['route', 'replace', 'default', 'via', lease.router, 'dev', dev])
	}

	function leaseWaitMs(lease) {
		return Math.max(30, Number(lease.renew || Math.floor((lease.lease || 120) / 2) || 60)) * 1000
	}

	function renewPidPath(dev) {
		return `/run/omarchy-lan-${dev}.pid`
	}

	async function stopDhcpRenew(dev) {
		const path = renewPidPath(dev)
		let text = ''
		try {
			text = String(await fs.readFile(path, 'utf8')).trim()
		} catch {
			return
		}
		const pid = Number(text)
		if (Number.isInteger(pid) && pid > 1) {
			// Only the renewer for this device: a pid can be reused once it has ended.
			let cmdline = ''
			try {
				cmdline = String(await fs.readFile(`/proc/${pid}/cmdline`, 'utf8'))
			} catch {}
			const argv = cmdline.split('\0')
			if (argv.includes('lan-macvlan-renew') && argv.includes(dev)) {
				try { kill(pid) } catch {}
			}
		}
		try { await fs.unlink(path) } catch {}
	}

	async function keepDhcpLease(dev) {
		await stopDhcpRenew(dev)
		const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'lan-macvlan-renew', dev])
		child?.unref?.()
		const pid = Number(child?.pid)
		if (Number.isInteger(pid) && pid > 1) await fs.writeFile(renewPidPath(dev), `${pid}\n`, {mode: 0o600})
	}

	const verbs = {
		ping: async () => 'ok',
		// MAC is the VM's own: a macvtap delivers by destination MAC, so it must be the guest's for replies
		// to reach it. A device that already exists gets it too. One this made is removed if a step fails.
		'lan-macvtap-add': async ([iface, name, owner, mac]) => {
			const tap = requireMacvtapName(name)
			if (owner !== user.name) fail('Unknown user')
			const address = mac === undefined ? null : requireUnicastMac(mac)
			await requireEthernetLanIface(iface)
			let exists = true
			try {
				await run('ip', ['link', 'show', 'dev', tap])
			} catch {
				exists = false
			}
			let made = false
			try {
				if (!exists) {
					await run('ip', ['link', 'add', 'link', iface, 'name', tap, ...(address ? ['address', address] : []), 'type', 'macvtap', 'mode', 'bridge'])
					made = true
				} else if (address) {
					await run('ip', ['link', 'set', 'dev', tap, 'address', address])
				}
				await run('ip', ['link', 'set', tap, 'up'])
				const tapDev = `/dev/tap${await macvtapIndex(tap)}`
				await fs.chown(tapDev, user.uid, user.gid)
				await fs.chmod(tapDev, 0o660)
			} catch (error) {
				if (made) await deleteLanDevice(tap).catch(() => {})
				throw error
			}
			return tap
		},
		'lan-macvtap-del': async ([name]) => deleteLanDevice(requireMacvtapName(name)),
		'lan-macvlan-add': async ([iface, name]) => {
			const dev = requireMacvlanName(name)
			await requireEthernetLanIface(iface)
			await ensureMacvlanUnmanagedByNetworkManager()
			let exists = true
			try {
				await run('ip', ['link', 'show', 'dev', dev])
			} catch {
				exists = false
			}
			if (exists) {
				await keepMacvlanFromNetworkManager(dev)
				return 'ok'
			}
			await run('ip', ['link', 'add', 'link', iface, 'name', dev, 'type', 'macvlan', 'mode', 'bridge'])
			try {
				await keepMacvlanFromNetworkManager(dev)
			} catch (error) {
				await deleteLanDevice(dev).catch(() => {})
				throw error
			}
			await run('ip', ['link', 'set', dev, 'up'])
			return 'ok'
		},
		'lan-macvlan-del': async ([name]) => {
			const dev = requireMacvlanName(name)
			await stopDhcpRenew(dev)
			return deleteLanDevice(dev)
		},
		'lan-macvlan-attach': async ([name, pid]) => {
			const dev = requireMacvlanName(name)
			const owned = await requireOwnedPid(pid)
			let onHost = true
			try {
				await run('ip', ['link', 'show', 'dev', dev])
			} catch {
				onHost = false
			}
			if (onHost) {
				await keepMacvlanFromNetworkManager(dev)
				try {
					await run('ip', ['link', 'set', dev, 'netns', owned])
				} catch (error) {
					try {
						await run('nsenter', ['-t', owned, '-n', 'ip', 'link', 'show', 'dev', dev])
					} catch {
						fail(String(error?.message ?? error))
					}
				}
			} else {
				try {
					await run('nsenter', ['-t', owned, '-n', 'ip', 'link', 'show', 'dev', dev])
				} catch {
					const iface = await currentEthernetLanIface()
					await requireEthernetLanIface(iface)
					await ensureMacvlanUnmanagedByNetworkManager()
					await run('ip', ['link', 'add', 'link', iface, 'name', dev, 'type', 'macvlan', 'mode', 'bridge'])
					try {
						await keepMacvlanFromNetworkManager(dev)
					} catch (error) {
						await deleteLanDevice(dev).catch(() => {})
						throw error
					}
					await run('ip', ['link', 'set', dev, 'up'])
					await run('ip', ['link', 'set', dev, 'netns', owned])
				}
			}
			await run('nsenter', ['-t', owned, '-n', process.execPath, fileURLToPath(import.meta.url), 'lan-macvlan-dhcp', dev])
			return 'ok'
		},
		'lan-macvlan-dhcp': async ([name]) => {
			const dev = requireMacvlanName(name)
			await requireGuestNetns()
			await run('ip', ['link', 'set', dev, 'up'])
			const lease = await dhcpLease(dev)
			await applyDhcpLease(dev, lease)
			await keepDhcpLease(dev)
			return lease.address
		},
		'lan-macvlan-renew': async ([name]) => {
			const dev = requireMacvlanName(name)
			await requireGuestNetns()
			for (;;) {
				await run('ip', ['link', 'set', dev, 'up'])
				const lease = await dhcpLease(dev)
				await applyDhcpLease(dev, lease)
				await new Promise((resolve) => schedule(resolve, leaseWaitMs(lease)))
			}
		},
		'lan-incus-macvlan-add': async ([iface, name]) => {
			const dev = requireMacvlanName(name)
			await requireEthernetLanIface(iface)
			if (!(await incusNetworkExists(dev))) {
				await run('incus', ['network', 'create', dev, '--type=macvlan', `parent=${iface}`])
			}
			await allowManagedNetwork(dev)
			return 'ok'
		},
		'lan-incus-macvlan-del': async ([name]) => {
			const dev = requireMacvlanName(name)
			await denyManagedNetwork(dev)
			try {
				await run('incus', ['network', 'delete', dev])
			} catch (error) {
				if (!/not found|does not exist|Network not found/i.test(String(error?.message ?? error))) fail(String(error?.message ?? error))
			}
			return 'ok'
		},
		'cpu-energy': async (args) => {
			if (args?.length) fail('cpu-energy takes no arguments')
			return JSON.stringify({zones: await cpuEnergyZones(fs)})
		},
		'power-profile': async (args) => {
			if (args?.length > 1) fail('Use power-profile, or power-profile with one profile name')
			if (!(await commandOnPath('powerprofilesctl'))) fail('This computer has no power profile control')
			const allowed = ['power-saver', 'balanced', 'performance']
			if (args?.length === 1) {
				const want = String(args[0] ?? '')
				if (!allowed.includes(want)) fail('Choose power-saver, balanced, or performance')
				const saved = await openSavedPowerProfile()
				try {
					const before = await saved.snapshot()
					try {
						await saved.write(want)
						await run('powerprofilesctl', ['set', want])
					} catch (error) {
						await saved.restore(before).catch(() => {})
						throw error
					}
				} finally {
					await saved.close()
				}
			}
			const profile = String(await run('powerprofilesctl', ['get'])).trim()
			const listed = String(await run('powerprofilesctl', ['list']))
			const profiles = []
			for (const line of listed.split('\n')) {
				const m = /^\*?\s*([a-z0-9-]+):\s*$/.exec(line)
				if (m && allowed.includes(m[1]) && !profiles.includes(m[1])) profiles.push(m[1])
			}
			return JSON.stringify({profile, profiles: profiles.length ? profiles : allowed})
		},
		'incus-allow-backups': async () => {
			await run('incus', ['project', 'set', `user-${user.uid}`, 'restricted.backups=allow'])
			await run('incus', ['project', 'set', `user-${user.uid}`, 'restricted.snapshots=allow'])
			await run('incus', ['project', 'set', `user-${user.uid}`, 'restricted.devices.proxy=allow'])
			return 'ok'
		},
		'desktop-sign-in': async () => {
			const sessions = await graphicalSessions()
			if (sessions.some((x) => x.user === user.name)) return 'already'
			if (sessions.length) fail('Someone else is signed in to this desktop, so it was left alone.')
			const manager = await loginScreen()
			if (!manager) fail('This desktop doesn’t use greetd or SDDM, so this server can’t sign it in.')
			await run('faillock', ['--user', user.name, '--reset']).catch(() => {})
			return manager === 'greetd' ? greetdSignIn() : sddmSignIn()
		},
		power: async ([what]) => {
			if (what !== 'reboot' && what !== 'poweroff') fail('Use reboot or poweroff')
			await run('systemctl', ['--no-block', what])
			return 'ok'
		},
		hostname: async ([name]) => {
			if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name ?? '')) fail('Use letters, numbers and dashes for the device name')
			await run('hostnamectl', ['set-hostname', name])
			return 'ok'
		},
		'desktop-sign-in-cleanup': async () => {
			await run('rm', ['-f', SDDM_ONCE])
			if (await exists(GREETD_ONCE_DROPIN)) await clearGreetdOnce()
			return 'ok'
		},
		'wifi-connect': async ([iface, ssid], stdin) => {
			if (!WIFI_IFACE.test(iface ?? '')) fail('No such Wi-Fi card')
			if (!ssid || ssid.length > 64 || /[\x00-\x1f]/.test(ssid)) fail('Pick a network')
			const password = String(stdin ?? '').replace(/\n$/, '')
			if (password.length > 128 || /[\x00-\x1f]/.test(password)) fail('That Wi-Fi password can’t be used')
			try {
				await run('nmcli', ['-w', '30', 'device', 'wifi', 'connect', ssid, ...(password ? ['password', password] : []), 'ifname', iface])
			} catch (error) {
				// Never pass the command on: it holds the password.
				fail(/secrets were required|psk|key-mgmt|password/i.test(String(error?.message).replaceAll(password || '\0', '')) ? 'Couldn’t connect. Check the password.' : `Couldn’t connect to ${ssid}`)
			}
			return 'ok'
		},
		'wifi-disconnect': async ([iface]) => {
			if (!WIFI_IFACE.test(iface ?? '')) fail('No such Wi-Fi card')
			await run('nmcli', ['-w', '10', 'device', 'disconnect', iface])
			return 'ok'
		},

		smart: async ([dev]) => {
			await disk(dev)
			return run('smartctl', ['-n', 'standby', '-j', '-a', dev])
		},
		'pmem-info': async () => {
			try {
				return await run('ndctl', ['list', '-DRNH'])
			} catch {
				return '{}'
			}
		},

		sleep: async ([dev, minutes]) => {
			const d = await disk(dev)
			const m = Number(minutes)
			if (!(m in SLEEP_MINUTES)) fail('Choose 0, 10, 20, 30, 60, 120 or 240 minutes')
			if (!(d.rota === true || d.rota === '1' || d.rota === 1)) fail('Only spinning hard drives sleep')
			if (!d.serial || !/^[\w.-]{1,64}$/.test(d.serial)) fail('This drive doesn’t report a serial number, so its setting can’t be kept')
			await run('hdparm', ['-S', String(SLEEP_MINUTES[m]), dev])
			const lines = (await fs.readFile(UDEV_SLEEP, 'utf8').catch(() => '')).split('\n').filter((l) => l && !l.startsWith('#') && !l.includes(`ENV{ID_SERIAL_SHORT}=="${d.serial}"`))
			if (m) lines.push(`ACTION=="add", SUBSYSTEM=="block", ENV{DEVTYPE}=="disk", ENV{ID_SERIAL_SHORT}=="${d.serial}", RUN+="/usr/bin/hdparm -S ${SLEEP_MINUTES[m]} /dev/%k"`)
			await writeAtomic(UDEV_SLEEP, lines.length ? `${lines.join('\n')}\n` : '')
			return 'ok'
		},

		'usb-allow': async ([serial]) => {
			if (!USB_SERIAL.test(serial ?? '')) fail('Use the USB serial, letters numbers . _ - only')
			const keep = (await fs.readFile(UDEV_USB, 'utf8').catch(() => '')).split('\n').filter((l) => l && !l.startsWith('#') && !l.includes(`=="${serial}"`))
			keep.push(
				`SUBSYSTEM=="tty", ENV{ID_USB_SERIAL_SHORT}=="${serial}", OWNER="${user.name}", MODE="0660", TAG+="uaccess"`,
				`SUBSYSTEM=="tty", ENV{ID_SERIAL_SHORT}=="${serial}", OWNER="${user.name}", MODE="0660", TAG+="uaccess"`,
			)
			await writeAtomic(UDEV_USB, `${keep.join('\n')}\n`)
			await run('udevadm', ['control', '--reload']).catch(() => {})
			await run('udevadm', ['trigger', '--subsystem-match=tty', '--action=change']).catch(() => {})
			return 'ok'
		},
		'usb-forget': async ([serial]) => {
			if (!USB_SERIAL.test(serial ?? '')) fail('Use the USB serial, letters numbers . _ - only')
			const keep = (await fs.readFile(UDEV_USB, 'utf8').catch(() => '')).split('\n').filter((l) => l && !l.startsWith('#') && !l.includes(`=="${serial}"`))
			await writeAtomic(UDEV_USB, keep.length ? `${keep.join('\n')}\n` : '')
			await run('udevadm', ['control', '--reload']).catch(() => {})
			await run('udevadm', ['trigger', '--subsystem-match=tty', '--action=change']).catch(() => {})
			return 'ok'
		},

		umount: async ([path]) => {
			const d = await resolveDisk(path)
			if (mounts(d).some((m) => isSystemMount(m, user.home))) fail(`${d.path} holds the system`)
			if (await poolMember(d)) fail(`${d.path} is in a pool`)
			for (const m of mounts(d).slice().sort((a, b) => b.length - a.length)) await run('umount', [m])
			return 'ok'
		},
		mount: async ([path]) => {
			const d = await resolveDisk(path)
			if (mounts(d).some((m) => isSystemMount(m, user.home))) fail(`${d.path} holds the system`)
			if (await poolMember(d)) fail(`${d.path} is in a pool`)
			if (mounts(d).length) fail(`${d.path} is already mounted`)
			const nodes = (d.children ?? []).length ? flat(d).filter((x) => x !== d) : [d]
			const targets = nodes.filter((x) => x.fstype && !SKIP_FS.has(x.fstype))
			if (!targets.length) fail('Nothing to mount')
			const media = join('/run/media', user.name)
			const used = new Set()
			for (const dev of await blockDevices()) {
				for (const m of flat(dev).flatMap((x) => (x.mountpoints ?? []).filter(Boolean))) {
					if (!m.startsWith(`${media}${sep}`)) continue
					const name = m.slice(media.length + 1).split(sep)[0]
					if (name) used.add(name)
				}
			}
			for (const t of targets) {
				let name = safeMountName(t.label) || safeMountName(t.uuid) || safeMountName(t.name) || 'disk'
				const base = name
				let n = 2
				while (used.has(name)) name = `${base}-${n++}`
				used.add(name)
				const parent = join('/run/media', user.name)
				const dest = join(parent, name)
				await fs.mkdir(dest, {recursive: true})
				await fs.chown(parent, user.uid, user.gid).catch(() => {})
				await fs.chown(dest, user.uid, user.gid)
				const flags = ['nosuid', 'nodev']
				if (FAT_FS.has(t.fstype)) flags.push(`uid=${user.uid}`, `gid=${user.gid}`)
				else if (PMEM.test(d.name) && (t.fstype === 'ext4' || t.fstype === 'xfs')) flags.push('dax')
				await run('mount', ['-o', flags.join(','), t.path, dest])
				if (!FAT_FS.has(t.fstype)) await fs.chown(dest, user.uid, user.gid)
			}
			return 'ok'
		},
		format: async ([path, fsKind]) => {
			if (!['blank', 'ext4', 'exfat'].includes(fsKind)) fail('Choose blank, ext4 or exfat')
			const d = await resolveDisk(path)
			if (mounts(d).some((m) => isSystemMount(m, user.home))) fail(`${d.path} holds the system`)
			if (await poolMember(d)) fail(`${d.path} is in a pool`)
			if (mounts(d).length) fail(`${d.path} is in use. Unmount it first.`)
			if (flat(d).some((x) => x !== d && x.type !== 'part')) fail(`${d.path} is in use by encryption, LVM or RAID. Stop that first.`)
			if (fsKind === 'ext4' || fsKind === 'exfat') {
				const prog = fsKind === 'ext4' ? 'mkfs.ext4' : 'mkfs.exfat'
				if (!(await commandOnPath(prog))) fail(fsKind === 'exfat' ? `exFAT tools aren't installed on this computer (exfatprogs): mkfs.exfat` : `mkfs.ext4 isn't installed on this computer`)
			}
			await run('wipefs', ['-a', d.path])
			if (fsKind === 'ext4') await run('mkfs.ext4', ['-F', d.path])
			if (fsKind === 'exfat') await run('mkfs.exfat', [d.path])
			return 'ok'
		},

		'pool-create': async ([name, profile, ...devs]) => {
			if (!NAME.test(name ?? '')) fail('Pool names use a-z, 0-9 and -, starting with a letter')
			if (!['single', 'raid1', 'raid10'].includes(profile)) fail('Choose single, raid1 or raid10')
			if (!devs.length || devs.length > 16 || new Set(devs).size !== devs.length) fail('Choose the drives for the pool')
			if (profile === 'raid1' && devs.length < 2) fail('Mirroring needs at least 2 drives')
			if (profile === 'raid10' && devs.length < 4) fail('RAID 10 needs at least 4 drives')
			if ((await fstab()).some((l) => l.endsWith(`${FSTAB_MARK} ${name}`))) fail(`There’s already a pool called ${name}`)
			for (const d of devs) await blankDisk(d)
			const meta = devs.length === 1 ? 'dup' : profile === 'raid10' ? 'raid10' : 'raid1'
			await run('mkfs.btrfs', ['-L', `omarchy-${name}`, '-d', profile, '-m', meta, ...devs])
			await run('udevadm', ['settle']).catch(() => {})
			const uuid = (await run('blkid', ['-s', 'UUID', '-o', 'value', devs[0]])).trim()
			if (!UUID.test(uuid)) fail('The new pool has no UUID')
			await mountPool(name, uuid)
			return JSON.stringify({name, uuid, mountpoint: mountOf(name)})
		},

		'pool-add': async ([name, dev]) => {
			const mnt = await poolMount(name)
			await blankDisk(dev)
			await run('btrfs', ['device', 'add', dev, mnt])
			await run('btrfs', ['balance', 'start', '--bg', '--full-balance', mnt])
			return 'ok'
		},

		'pool-import': async ([name, uuid]) => {
			if (!NAME.test(name ?? '')) fail('Pool names use a-z, 0-9 and -, starting with a letter')
			if (!UUID.test(uuid ?? '')) fail('Choose a filesystem to import')
			const fs0 = (await blockDevices()).flatMap(flat).filter((x) => x.uuid === uuid)
			if (!fs0.length || fs0.some((x) => x.fstype !== 'btrfs')) fail('Only Btrfs filesystems can be imported')
			if (fs0.some((x) => (x.mountpoints ?? []).some(Boolean))) fail('That filesystem is already mounted')
			if ((await fstab()).some((l) => l.endsWith(`${FSTAB_MARK} ${name}`) || l.includes(`UUID=${uuid} `))) fail('That pool or filesystem is already set up')
			await mountPool(name, uuid)
			return 'ok'
		},

		'pool-forget': async ([name]) => {
			const mnt = await poolMount(name)
			await run('umount', [mnt]).catch((e) => {
				if (!/not mounted/.test(e.message)) throw new HelperError(`${name} is in use. Stop apps and shares using it, then try again.`)
			})
			await writeAtomic('/etc/fstab', (await fstab()).filter((l) => !l.endsWith(`${FSTAB_MARK} ${name}`)).join('\n'))
			await run('systemctl', ['daemon-reload'])
			return 'ok'
		},

		'harden-pools': async () => {
			const ours = (l) => l.includes(FSTAB_MARK) || l.includes(ZFS_MARK)
			let changed = 0
			const out = (await fstab()).map((l) => {
				const f = l.trim().split(/\s+/)
				if (!ours(l) || l.trim().startsWith('#') || f.length < 4) return l
				const opts = f[3].split(',')
				if (opts.includes('nosuid') && opts.includes('nodev')) return l
				changed++
				f[3] = [...opts, ...['nosuid', 'nodev'].filter((o) => !opts.includes(o))].join(',')
				return f.join(' ')
			})
			if (changed) {
				await writeAtomic('/etc/fstab', out.join('\n'))
				await run('systemctl', ['daemon-reload']).catch(() => {})
				for (const l of out) if (ours(l) && !l.trim().startsWith('#')) await run('mount', ['-o', 'remount,nosuid,nodev', l.trim().split(/\s+/)[1]]).catch(() => {})
			}
			let zfsChanged = 0
			const tab = await fstab()
			for (const name of await zfsPoolNames().catch(() => [])) {
				const mp = (await zfs('get', '-H', '-o', 'value', 'mountpoint', name).catch(() => '')).trim()
				if (!(mp.startsWith(`${poolsDir}/`) || tab.some((l) => l.endsWith(`${ZFS_MARK} ${name}`)))) continue
				for (const prop of ['setuid', 'devices']) {
					const v = (await zfs('get', '-H', '-o', 'value,source', prop, name).catch(() => '')).trim().split('\t')
					if (v[0] === 'on' && v[1] !== 'local') { await zfs('set', `${prop}=off`, name).catch(() => {}); zfsChanged++ }
				}
			}
			return JSON.stringify({fstab: changed, zfs: zfsChanged})
		},

		'grow-system': async (_args, stdin) => {
			const passphrase = String(stdin ?? '').replace(/\n$/, '')
			const [source, fstype, target] = (await run('findmnt', ['-n', '-o', 'SOURCE,FSTYPE,TARGET', '-T', user.home])).trim().split(/\s+/)
			const dev = (source ?? '').replace(/\[.*\]$/, '')
			if (!dev.startsWith('/dev/')) fail('The system drive couldn’t be found')
			const chain = JSON.parse(await run('lsblk', ['-J', '-b', '-s', '-o', 'NAME,PATH,SIZE,TYPE', dev])).blockdevices?.[0]
			const layers = []
			for (let n = chain; n; n = n.children?.[0]) layers.push(n)
			if (layers.some((n) => n.type === 'lvm' || /^raid/.test(n.type))) fail('The system is on LVM or RAID. Grow it with lvextend / mdadm instead.')
			const part = layers.find((n) => n.type === 'part')
			const crypt = layers.find((n) => n.type === 'crypt')
			const disk = layers.find((n) => n.type === 'disk')
			if (!part || !disk) fail('The system isn’t on a partition of a drive, so there’s nothing to grow')
			if (layers.indexOf(part) !== layers.length - 2) fail('This layout isn’t supported for growing')
			const tree = JSON.parse(await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,TYPE,START', disk.path])).blockdevices?.[0]
			const parts = (tree?.children ?? []).filter((c) => c.type === 'part')
			const last = parts.reduce((a, c) => (Number(c.start ?? 0) > Number(a?.start ?? -1) ? c : a), null)
			if (last?.path !== part.path) fail(`${part.path} isn’t the last partition on ${disk.path}, so it can’t grow into the new space. Use a partition tool (GParted) from a live USB.`)
			const number = Number(/(\d+)$/.exec(part.name)?.[1])
			if (!Number.isInteger(number)) fail('The partition number couldn’t be read')
			const free = Number(disk.size) - parts.reduce((t, c) => t + Number(c.size || 0), 0)
			const done = []
			if (free > 16 * 1024 * 1024) {
				const table = (await run('sfdisk', ['--dump', disk.path])).match(/^label:\s*(\w+)/m)?.[1]
				if (table === 'gpt') await run('sfdisk', ['--relocate', 'gpt-bak-std', disk.path])
				await run('sfdisk', ['--no-reread', '--force', '-N', String(number), disk.path], {input: ', +\n'})
				await run('partx', ['-u', '-n', String(number), disk.path])
				done.push('partition')
			}
			if (crypt) {
				try {
					await run('cryptsetup', ['resize', crypt.name, ...(passphrase ? ['--key-file', '-'] : [])], passphrase ? {input: passphrase} : {})
				} catch (e) {
					if (/passphrase|key|No key available/i.test(e.message)) fail(passphrase ? 'That disk password didn’t unlock the drive' : 'NEEDS_PASSWORD: The drive is encrypted. Enter its disk password (the one you type when the computer starts).')
					throw e
				}
				done.push('encryption')
			}
			if (fstype === 'btrfs') await run('btrfs', ['filesystem', 'resize', 'max', target])
			else if (fstype === 'ext4' || fstype === 'ext3') await run('resize2fs', [dev])
			else if (fstype === 'xfs') await run('xfs_growfs', [target])
			else fail(`Growing a ${fstype} filesystem isn’t supported`)
			done.push('filesystem')
			return JSON.stringify({grown: done, disk: disk.path, partition: part.path})
		},

		'tailscale-setup': async () => {
			const had = await run('pacman', ['-Q', 'tailscale']).then(() => true, () => false)
			if (!had) {
				const waiting = await run('pacman', ['-Qu']).then((t) => String(t).trim(), () => '')
				if (waiting) fail('This server has system updates waiting. Update it first (Omarchy menu → Update, or omarchy update in a terminal), then install Tailscale.')
				await run('pacman', ['-S', '--needed', '--noconfirm', 'tailscale'])
			}
			await run('systemctl', ['enable', '--now', 'tailscaled.service'])
			let lastError = null
			for (let i = 0; i < 30; i++) {
				try {
					await run('tailscale', ['set', `--operator=${user.name}`])
					return JSON.stringify({installedPackage: !had})
				} catch (error) {
					lastError = error
					await new Promise((r) => setTimeout(r, 500))
				}
			}
			throw lastError
		},
		'tailscale-remove': async () => {
			if (!(await run('pacman', ['-Q', 'tailscale']).then(() => true, () => false))) return 'ok'
			await run('tailscale', ['logout']).catch(() => {})
			await run('systemctl', ['disable', '--now', 'tailscaled.service']).catch(() => {})
			await run('pacman', ['-Rns', '--noconfirm', 'tailscale'])
			return 'ok'
		},

		'pool-scrub': async ([name]) => {
			await run('btrfs', ['scrub', 'start', await poolMount(name)])
			return 'ok'
		},

		'pool-status': async ([name]) => {
			const mnt = await poolMount(name)
			const df = await run('btrfs', ['filesystem', 'df', '-b', mnt])
			const profile = /^Data,\s*(\w+)/m.exec(df)?.[1]?.toLowerCase() ?? 'unknown'
			const stats = await run('btrfs', ['device', 'stats', mnt])
			const devices = {}
			for (const m of stats.matchAll(/^\[(\/dev\/[^\]]+)\]\.(\w+)\s+(\d+)/gm)) (devices[m[1]] ??= {})[m[2]] = Number(m[3])
			const scrub = await run('btrfs', ['scrub', 'status', mnt]).catch(() => '')
			const scrubState = /Status:\s*(\w+)/.exec(scrub)?.[1] ?? (/no stats available/.test(scrub) ? 'never' : 'unknown')
			const scrubErrors = /Error summary:\s*(.*)/.exec(scrub)?.[1]?.trim() ?? ''
			const started = /Scrub started:\s*(.*)/.exec(scrub)?.[1]?.trim() ?? null
			return JSON.stringify({profile, devices, scrub: {state: scrubState, errors: scrubErrors === 'no errors found' ? '' : scrubErrors, started}})
		},

		'zfs-available': async () => ((await run('zpool', ['version']).then(() => true, () => false)) ? 'yes' : 'no'),

		'zfs-pools': async () => {
			const out = []
			const tab = await fstab()
			for (const line of (await zpool('list', '-H', '-p', '-o', 'name,size,alloc,free,health').catch(() => '')).split('\n')) {
				const [name, size, alloc, free, health] = line.split('\t')
				if (!name) continue
				const st = parseStatus(await zpool('status', '-P', name).catch(() => ''))
				const mountpoint = (await zfs('get', '-H', '-o', 'value', 'mountpoint', name).catch(() => '')).trim()
				const space = (await zfs('list', '-H', '-p', '-o', 'used,avail', name).catch(() => '')).trim().split('\n')[0]?.split('\t') ?? []
				const usable = space.length >= 2 && /^\d+$/.test(space[0]) && /^\d+$/.test(space[1])
				const usedBytes = usable ? Number(space[0]) : Number(alloc) || 0
				const freeBytes = usable ? Number(space[1]) : Number(free) || 0
				const sizeBytes = usable ? usedBytes + freeBytes : Number(size) || 0
				const bind = tab.find((l) => l.endsWith(`${ZFS_MARK} ${name}`))
				const folder = bind ? bind.split(/\s+/)[1] : mountpoint.startsWith(`${poolsDir}/`) ? mountpoint : null
				out.push({name, size: sizeBytes, used: usedBytes, free: freeBytes, health, mountpoint, folder, ...st})
			}
			return JSON.stringify(out)
		},

		'zfs-importable': async () => {
			const text = await zpool('import').catch((e) => (/no pools available/i.test(e.message) ? '' : Promise.reject(e)))
			const pools = []
			for (const block of text.split(/^\s*pool:\s*/m).slice(1)) {
				const name = block.split('\n')[0].trim()
				pools.push({
					name,
					id: /^\s*id:\s*(\d+)/m.exec(block)?.[1] ?? null,
					state: /^\s*state:\s*(\S+)/m.exec(block)?.[1] ?? 'UNKNOWN',
					otherSystem: /another system|was last accessed by|-f flag/i.test(block),
					note: /^\s*status:\s*(.+(?:\n\s{2,}.+)*)/m.exec(block)?.[1]?.replace(/\s+/g, ' ').trim() ?? '',
				})
			}
			return JSON.stringify(pools)
		},

		'zfs-create': async ([name, layout, ...devs]) => {
			if (!NAME.test(name ?? '')) fail('Pool names use a-z, 0-9 and -, starting with a letter')
			const min = {stripe: 1, mirror: 2, raidz1: 3, raidz2: 4}[layout]
			if (!min) fail('Choose combined, mirror, raidz1 or raidz2')
			if (!devs.length || devs.length > 24 || new Set(devs).size !== devs.length) fail('Choose the drives for the pool')
			if (devs.length < min) fail(`That layout needs at least ${min} drives`)
			if ((await zfsPoolNames()).includes(name)) fail(`There’s already a ZFS pool called ${name}`)
			if ((await fstab()).some((l) => l.endsWith(`${FSTAB_MARK} ${name}`) || l.endsWith(`${ZFS_MARK} ${name}`))) fail(`There’s already a pool called ${name}`)
			for (const d of devs) await blankDisk(d)
			const ids = []
			for (const d of devs) ids.push(await byId(d))
			await fs.mkdir(poolsDir, {recursive: true})
			await fs.chown(poolsDir, user.uid, user.gid)
			const vdev = layout === 'stripe' ? ids : [layout, ...ids]
			await zpool('create', '-o', 'ashift=12', '-O', 'compression=lz4', '-O', 'atime=off', '-O', 'xattr=sa', '-O', 'acltype=posixacl', '-O', 'setuid=off', '-O', 'devices=off', '-O', `mountpoint=${mountOf(name)}`, name, ...vdev)
			await zpool('set', 'cachefile=/etc/zfs/zpool.cache', name)
			await ensureZfsServices()
			await fs.chown(mountOf(name), user.uid, user.gid)
			return JSON.stringify({name, mountpoint: mountOf(name)})
		},

		'zfs-import': async ([name, force]) => {
			if (!ZFS_NAME.test(name ?? '')) fail('Bad pool name')
			if (force !== undefined && force !== 'force') fail('Bad option')
			if ((await zfsPoolNames()).includes(name)) fail(`${name} is already imported`)
			await zpool('import', '-N', ...(force ? ['-f'] : []), name)
			const datasets = (await zfs('list', '-H', '-o', 'name,mountpoint,canmount', '-r', name)).split('\n').filter(Boolean).map((l) => l.split('\t'))
			const bad = datasets.find(([, mp, can]) => can !== 'off' && mp.startsWith('/') && PROTECTED.some((p) => mp === p || (p !== '/' && mp.startsWith(`${p}/`) && !mp.startsWith(`${poolsDir}/`))))
			if (bad) {
				await zpool('export', name).catch(() => {})
				fail(`${bad[0]} would be mounted at ${bad[1]}, a system folder, so the pool wasn’t imported. Change its mountpoint on the system it came from, or import it by hand.`)
			}
			await zfs('set', 'setuid=off', name)
			await zfs('set', 'devices=off', name)
			await zfs('mount', '-a')
			await zpool('set', 'cachefile=/etc/zfs/zpool.cache', name)
			await ensureZfsServices()
			const top = (datasets.find(([n]) => n === name) ?? [])[1]
			const pretty = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+/, 'p')
			if (top && top.startsWith('/') && top !== mountOf(pretty)) {
				await fs.mkdir(mountOf(pretty), {recursive: true})
				await fs.chown(poolsDir, user.uid, user.gid)
				const lines = (await fstab()).filter((l) => !l.endsWith(`${ZFS_MARK} ${name}`))
				while (lines.length && lines.at(-1) === '') lines.pop()
				lines.push(`${top} ${mountOf(pretty)} none bind,nosuid,nodev,nofail,x-systemd.requires=zfs-mount.service 0 0 ${ZFS_MARK} ${name}`, '')
				await writeAtomic('/etc/fstab', lines.join('\n'))
				await run('systemctl', ['daemon-reload'])
				await run('mount', [mountOf(pretty)])
			}
			return 'ok'
		},

		'zfs-scrub': async ([name]) => {
			await zpool('scrub', await zfsPoolMount(name))
			return 'ok'
		},

		'zfs-export': async ([name]) => {
			await zfsPoolMount(name)
			const bind = (await fstab()).find((l) => l.endsWith(`${ZFS_MARK} ${name}`))
			await zpool('export', name).catch(() => fail(`${name} is in use. Stop apps and shares using it, then try again.`))
			if (bind) {
				const mnt = bind.split(/\s+/)[1]
				await run('umount', [mnt]).catch((e) => {
					if (!/not mounted/.test(e.message)) throw new HelperError(`${name} is in use. Stop apps and shares using it, then try again.`)
				})
				await writeAtomic('/etc/fstab', (await fstab()).filter((l) => l !== bind).join('\n'))
				await run('systemctl', ['daemon-reload'])
			}
			return 'ok'
		},

		'shares-apply': async (_args, stdin) => {
			let body
			try {
				body = JSON.parse(stdin)
			} catch {
				fail('Bad share list')
			}
			if (!Array.isArray(body?.shares) || body.shares.length > 64) fail('Bad share list')
			const seen = new Set()
			const blocks = []
			const anyGuest = body.shares.some((s) => s?.guest === true)
			for (const s of body.shares) {
				const name = String(s?.name ?? '')
				if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/.test(name) || /^(global|homes|printers)$/i.test(name) || seen.has(name.toLowerCase())) fail(`Bad share name: ${name}`)
				seen.add(name.toLowerCase())
				const path = await inHome(String(s?.path ?? ''))
				if (/[\n\r]/.test(path)) fail('Bad folder')
				const written = path.replace(/%/g, '%%')
				const who = s.guest === true ? `   guest ok = yes\n` : `   valid users = ${user.name}\n   force user = ${user.name}\n`
				blocks.push(`[${name}]\n   path = ${written}\n${who}   read only = ${s.readOnly ? 'yes' : 'no'}\n   browseable = yes\n`)
			}
			const shares = `${SMB_MARK}. Edit shares in My Own Data Center.\n\n${blocks.join('\n')}`
			const current = await fs.readFile(SMB_CONF, 'utf8').catch(() => null)
			const guests = anyGuest ? `   map to guest = bad user\n   guest account = nobody\n   restrict anonymous = 0\n` : `   map to guest = never\n   restrict anonymous = 2\n`
			const globalSection = `[global]\n   server string = MODC\n   server min protocol = SMB2_10\n${guests}   disable netbios = yes\n   smb ports = 445\n`
			if (current === null || current.startsWith(SMB_MARK)) await writeAtomic(SMB_CONF, `${SMB_MARK}\n${globalSection}\n${blocks.join('\n')}`)
			else {
				if (anyGuest) fail('This server has its own Samba settings, so shares without a password aren’t available. Use a password instead.')
				await writeAtomic(SMB_INCLUDE, shares)
				if (!current.includes(`include = ${SMB_INCLUDE}`)) await writeAtomic(SMB_CONF, `${current.replace(/\n*$/, '\n')}\n   include = ${SMB_INCLUDE}\n`)
			}
			if (blocks.length) {
				await samba(() => run('smbd', ['-b']))
				await run('systemctl', ['enable', '--now', 'smb.service'])
				await run('smbcontrol', ['smbd', 'reload-config']).catch(() => run('systemctl', ['restart', 'smb.service']))
				await ufwAllow(445, 'tcp', 'Omarchy Server shares')
			} else {
				await run('systemctl', ['disable', '--now', 'smb.service']).catch(() => {})
				await ufwDelete(445, 'tcp')
			}
			return 'ok'
		},

		'smb-password': async (_args, stdin) => {
			const pw = String(stdin ?? '').replace(/\n$/, '')
			if (pw.length < 8 || pw.length > 128 || /[\r\n]/.test(pw)) fail('Bad password')
			if ((await fs.readFile(SMB_CONF, 'utf8').catch(() => null)) === null)
				await writeAtomic(SMB_CONF, `${SMB_MARK}\n[global]\n   server string = MODC\n   server min protocol = SMB2_10\n   map to guest = never\n   restrict anonymous = 2\n   disable netbios = yes\n   smb ports = 445\n`)
			await samba(() => run('smbpasswd', ['-s', '-a', user.name], {input: `${pw}\n${pw}\n`}))
			return 'ok'
		},

		'firewall-open': async ([port, scope]) => {
			const p = Number(port)
			if (!Number.isInteger(p) || p < 1 || p > 65535 || [22, 2021, 5900].includes(p)) fail('Bad port')
			for (const proto of ['tcp', 'udp']) {
				if (scope === 'local' && p !== 445) await ufwAllowLocal(p, proto, 'Omarchy Server app')
				else await ufwAllow(p, proto, 'Omarchy Server app')
			}
			return 'ok'
		},
		'low-ports': async ([n]) => {
			const want = Number(n)
			if (!Number.isInteger(want) || want < 1 || want > 1024) fail('Bad port')
			const now = Number((await run('sysctl', ['-n', 'net.ipv4.ip_unprivileged_port_start'])).trim())
			if (Number.isInteger(now) && now <= want) return 'ok'
			await fs.writeFile('/etc/sysctl.d/60-omarchy-server-ports.conf', `net.ipv4.ip_unprivileged_port_start = ${want}\n`, {mode: 0o644})
			await run('sysctl', ['-w', `net.ipv4.ip_unprivileged_port_start=${want}`])
			return 'ok'
		},
		'snapshot-age': async () => {
			const dirs = ['/timeshift/snapshots', '/run/timeshift/backup/timeshift/snapshots', '/.snapshots']
			const st = fs.stat ?? fileStat
			let found = false
			let best = 0
			for (const dir of dirs) {
				let names
				try {
					names = await fs.readdir(dir)
				} catch (error) {
					if (error?.code === 'ENOENT') continue
					fail('Couldn’t read snapshots')
				}
				found = true
				for (const name of names) {
					if (typeof name !== 'string' || name.startsWith('.')) continue
					try {
						const info = await st(`${dir}/${name}`)
						if (typeof info?.mtimeMs === 'number') best = Math.max(best, info.mtimeMs)
					} catch {
					}
				}
			}
			if (!found || best === 0) return 'none'
			return String(Math.round(best))
		},
		'firewall-reach': async ([mode, port]) => {
			try {
				return await changeReach({run, fs, mode, port})
			} catch (error) {
				fail(error.message)
			}
		},
		'firewall-keep': async () => {
			try {
				return await keepReach({run, fs})
			} catch (error) {
				fail(error.message)
			}
		},
		'firewall-undo': async () => {
			try {
				return await undoReach({run, fs})
			} catch (error) {
				fail(error.message)
			}
		},
		'firewall-status': async ([port]) => {
			try {
				return JSON.stringify(await reachStatus({run, fs, port}))
			} catch (error) {
				fail(error.message)
			}
		},
		'firewall-close': async ([port]) => {
			const p = Number(port)
			if (!Number.isInteger(p) || p < 1 || p > 65535 || [22, 2021, 5900, 7780].includes(p)) fail('Bad port')
			for (const proto of ['tcp', 'udp']) await ufwDelete(p, proto)
			return 'ok'
		},

		'scratch-nas-mount': async ([host, share, folder, mountpoint, dataDir, username], stdin) => {
			const clean = (value, label) => {
				const text = String(value ?? '').trim()
				if (!text || text.includes('\0') || text.includes('/') || text.includes('..')) fail(`Enter a valid NAS ${label} for scratch.`)
				return text
			}
			const nasHost = clean(host, 'name')
			const nasShare = clean(share, 'share')
			const nasFolder = String(folder ?? '').trim()
			if (nasFolder && (nasFolder.includes('\0') || nasFolder.split('/').some((part) => !part || part === '.' || part === '..'))) fail('Enter a valid NAS folder for scratch.')
			const root = String(dataDir ?? '')
			const point = String(mountpoint ?? '')
			if (!root.startsWith('/') || root.includes('..') || point !== join(root, 'scratch-nas')) fail('Scratch can mount the NAS only in its own folder.')
			const nasUser = String(username ?? '').trim()
			if (!nasUser || nasUser.includes('\0') || nasUser.includes('/') || nasUser.includes('\n')) fail('Enter the NAS username for scratch.')
			const password = String(stdin ?? '').replace(/\n$/, '')
			if (!password) fail('Enter the NAS password for scratch.')
			const refuseLink = async (path) => {
				const st = await fs.lstat(path).catch(() => null)
				if (st?.isSymbolicLink?.() || (st && (st.mode & 0o170000) === 0o120000)) fail('Scratch can’t use a link for the NAS mount.')
			}
			await refuseLink(root)
			await refuseLink(point)
			await fs.mkdir(point, {recursive: true})
			await refuseLink(point)
			await fs.chown(point, user.uid, user.gid)
			const cred = `${point}.cred`
			await refuseLink(cred)
			await fs.writeFile(cred, `username=${nasUser}\npassword=${password}\n`, {mode: 0o600})
			await refuseLink(cred)
			const dropCred = () => fs.unlink(cred).catch(() => {})
			const onStop = () => {
				try { unlinkSync(cred) } catch {}
				process.exit(1)
			}
			process.once('SIGTERM', onStop)
			process.once('SIGINT', onStop)
			try {
				await run('mount', ['-t', 'cifs', `//${nasHost}/${nasShare}`, point, '-o', `credentials=${cred},uid=${user.uid},gid=${user.gid},file_mode=0600,dir_mode=0700`])
			} finally {
				process.off('SIGTERM', onStop)
				process.off('SIGINT', onStop)
				await dropCred()
			}
			if (nasFolder) {
				const dir = join(point, nasFolder)
				await refuseLink(dir)
				await fs.mkdir(dir, {recursive: true})
				await refuseLink(dir)
				await fs.chown(dir, user.uid, user.gid)
			}
			return 'ok'
		},

		'scratch-nas-umount': async ([mountpoint, dataDir]) => {
			const root = String(dataDir ?? '')
			const point = String(mountpoint ?? '')
			if (!root.startsWith('/') || point !== join(root, 'scratch-nas')) fail('Scratch can unmount only its own NAS folder.')
			await run('umount', [point]).catch((error) => {
				if (!/not mounted/.test(String(error?.message ?? error))) throw error
			})
			return 'ok'
		},
	}

	return {
		async handle(verb, args = [], stdin = '') {
			if (!Object.hasOwn(verbs, verb)) fail(`Unknown action: ${verb}`)
			return verbs[verb](args, stdin)
		},
	}
}

export async function dispatchMain(verb, args = [], {env = {}, uid = 0, run = defaultRun, fs = liveFs, stdin = '', openSocket, schedule, spawn, kill} = {}) {
	if (verb === 'firewall-undo') return undoReach({run, fs, due: args[0] === 'due'})
	const name = env.SUDO_USER
	const sudoUid = Number(env.SUDO_UID)
	const gid = Number(env.SUDO_GID)
	if (uid !== 0 || !name || !sudoUid) fail('Run this through sudo as the owner of this server')
	const passwd = (await fs.readFile('/etc/passwd', 'utf8')).split('\n').map((l) => l.split(':')).find((f) => f[0] === name && Number(f[2]) === sudoUid)
	if (!passwd) fail('Unknown user')
	const helper = createHelper({run, fs, user: {name, uid: sudoUid, gid, home: passwd[5]}, ...(openSocket ? {openSocket} : {}), ...(schedule ? {schedule} : {}), ...(spawn ? {spawn} : {}), ...(kill ? {kill} : {})})
	return helper.handle(verb, args, stdin)
}

async function main() {
	const [verb, ...args] = process.argv.slice(2)
	try {
		let stdin = ''
		if (verb === 'shares-apply' || verb === 'smb-password' || verb === 'grow-system' || verb === 'wifi-connect' || verb === 'scratch-nas-mount') for await (const c of process.stdin) stdin += c
		process.stdout.write(`${await dispatchMain(verb, args, {env: process.env, uid: process.getuid(), stdin})}\n`)
		return
	} catch (error) {
		process.stderr.write(`${error instanceof HelperError ? error.message : 'The helper failed'}\n`)
		if (!(error instanceof HelperError)) process.stderr.write(`${error?.stack ?? error}\n`)
		process.exit(error instanceof HelperError ? 2 : 1)
	}
}

function ranAsMain() {
	if (typeof import.meta.main === 'boolean') return import.meta.main
	try {
		return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
	} catch {
		return false
	}
}
if (ranAsMain()) main()
