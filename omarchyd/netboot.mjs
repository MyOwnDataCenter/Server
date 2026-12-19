// Network boot: computers on your network start from a menu of images this server lists, with no
// USB stick.
//
// How it works, in order:
// 1. A computer set to start from the network asks for an address (DHCP) and says it wants to boot
//    ("PXEClient"). Your router still gives it its address. This server answers only the boot part,
//    as a "proxy" DHCP server: it never hands out addresses, so it can't clash with the router.
// 2. Its answer names a small start program to fetch from this server over TFTP: iPXE. On a UEFI
//    computer that is iPXE's own signed shim and iPXE (from iPXE's release), so it also starts with
//    Secure Boot on. On an older BIOS computer it is netboot.xyz's build of iPXE, because iPXE's own
//    BIOS build can't use https.
// 3. iPXE asks again, and gets this server's menu (menu.ipxe), or one computer's own start
//    (MAC-<address>.ipxe) when you picked what it starts next.
// 4. Each menu entry is a netboot.xyz menu. The image itself downloads from its own project over
//    https when you pick it, so nothing large is stored here.
//
// Off until the owner turns it on. Only computers you allowed are answered unless you choose "any
// computer". The start programs are downloaded once, from fixed addresses, and must match the
// checksums below or they are not used. TFTP here only reads, and only the names in serveFile().
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import dgram from 'node:dgram'
import {createHash} from 'node:crypto'
import {mkdir, readFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {gunzipSync} from 'node:zlib'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

// ---- what this server can offer ------------------------------------------------------------------

/** netboot.xyz menus, by their file name on boot.netboot.xyz. `x86` means 64-bit PCs only. */
export const CATALOG = [
	{id: 'live-omarchy', name: 'Omarchy (try it live)', group: 'Desktops', x86: true},
	{id: 'live-ubuntu', name: 'Ubuntu (try it live)', group: 'Desktops', x86: true},
	{id: 'live-mint', name: 'Linux Mint (try it live)', group: 'Desktops', x86: true},
	{id: 'live-popos', name: 'Pop!_OS (try it live)', group: 'Desktops', x86: true},
	{id: 'live-fedora', name: 'Fedora (try it live)', group: 'Desktops', x86: true},
	{id: 'live-debian', name: 'Debian (try it live)', group: 'Desktops', x86: true},
	{id: 'ubuntu', name: 'Ubuntu (install)', group: 'Install'},
	{id: 'debian', name: 'Debian (install)', group: 'Install'},
	{id: 'fedora', name: 'Fedora (install)', group: 'Install'},
	{id: 'archlinux', name: 'Arch Linux (install)', group: 'Install', x86: true},
	{id: 'nixos', name: 'NixOS (install)', group: 'Install'},
	{id: 'alpinelinux', name: 'Alpine Linux (install)', group: 'Install'},
	{id: 'proxmox', name: 'Proxmox (install)', group: 'Servers', x86: true},
	{id: 'talos', name: 'Talos Linux (install)', group: 'Servers'},
	{id: 'gparted', name: 'GParted (disk partitions)', group: 'Tools', x86: true},
	{id: 'clonezilla', name: 'Clonezilla (copy or back up a disk)', group: 'Tools', x86: true},
	{id: 'rescuezilla', name: 'Rescuezilla (back up or restore)', group: 'Tools', x86: true},
	{id: 'systemrescue', name: 'SystemRescue (repair)', group: 'Tools', x86: true},
	{id: 'tools', name: 'Memory test and other tools', group: 'Tools'},
]
const CATALOG_IDS = new Set(CATALOG.map((c) => c.id))
// Not images: start from the computer's own disk, or netboot.xyz's whole menu.
export const LOCAL = 'local'
export const EVERYTHING = 'everything'
const PICKS = new Set([...CATALOG_IDS, LOCAL, EVERYTHING])
/** A pick that starts one of your own images: run:<id> (from this server) or install:<id>. */
export const IMAGE_PICK = /^(run|install):([0-9a-f]{10})$/
export const DEFAULT_CHOSEN = ['live-omarchy', 'live-ubuntu', 'ubuntu', 'debian', 'proxmox', 'clonezilla', 'tools']
const TIMEOUTS = [0, 5, 10, 30, 60, 300]
const NBX = 'https://boot.netboot.xyz'
const LIVE_ENDPOINT = /^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}\/nbx$/

// The start programs, from fixed release addresses, checked against these SHA-256 sums.
// iPXE 2.0.0's release (ipxeboot.tar.gz) has iPXE's shim, signed for Secure Boot, and iPXE signed for
// that shim. netboot.xyz 3.0.3 has the BIOS build with https.
export const SOURCES = {
	ipxe: {
		url: 'https://github.com/ipxe/ipxe/releases/download/v2.0.0/ipxeboot.tar.gz',
		sha256: '01a526d4cc791fc30362259c609d6c506cc64a7bdff51b9a5eb788354e17eee1',
		maxBytes: 40 * 1024 * 1024,
		files: {
			'x86_64/ipxe-shim.efi': {from: 'ipxeboot/x86_64-sb/shimx64.efi', sha256: '83ad71c7d4f2cf328b75b653d09bf3bea5f29bee2e67ca058f37d83c07133885'},
			'x86_64/ipxe.efi': {from: 'ipxeboot/x86_64-sb/ipxe.efi', sha256: '6558e37887516b246d6a97122e8d18bedfe4197b7ba7f67bf1bf102a16678d33'},
			'arm64/ipxe-shim.efi': {from: 'ipxeboot/arm64-sb/shimaa64.efi', sha256: '8c13ca9078279c4012dc26dbd095bbebd54553db88af0b67a76b1641cf7b1a87'},
			'arm64/ipxe.efi': {from: 'ipxeboot/arm64-sb/ipxe.efi', sha256: '01b2438e6dc354c343590c308f1d4f000bc098be4d2237540432023abdbddcb8'},
		},
	},
	nbxBios: {
		url: 'https://github.com/netbootxyz/netboot.xyz/releases/download/3.0.3/netboot.xyz-undionly.kpxe',
		sha256: '19dd8d0f81e52b59ac6f02445eae6686643fe14d27a2803351044b30e7a15604',
		maxBytes: 4 * 1024 * 1024,
		files: {'netboot.xyz-undionly.kpxe': {sha256: '19dd8d0f81e52b59ac6f02445eae6686643fe14d27a2803351044b30e7a15604'}},
	},
}
export const BOOT_FILES = Object.values(SOURCES).flatMap((s) => Object.keys(s.files))
const fileOnDisk = (name) => name.replace('/', '-')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

// ---- names and addresses -------------------------------------------------------------------------

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/
/** A network card address as aa:bb:cc:dd:ee:ff, or null. Takes colons, dashes or none. */
export function cleanMac(raw) {
	const hex = String(raw ?? '')
		.toLowerCase()
		.replace(/[^0-9a-f]/g, '')
	if (hex.length !== 12) return null
	const mac = hex.match(/../g).join(':')
	return MAC.test(mac) && mac !== '00:00:00:00:00:00' && mac !== 'ff:ff:ff:ff:ff:ff' ? mac : null
}
const macFileNames = (mac) => [`mac-${mac.replace(/:/g, '')}.ipxe`, `mac-${mac.replace(/:/g, '-')}.ipxe`]

const ipToInt = (ip) => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0
const sameSubnet = (a, b, mask) => (ipToInt(a) & ipToInt(mask)) === (ipToInt(b) & ipToInt(mask))
const isIpv4 = (s) => typeof s === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split('.').every((p) => Number(p) <= 255)

/** The account created on a computer the first time it starts one of your images. Not root. */
export const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/
const CLIENT_MS = 2 * 60 * 60 * 1000
const execP = promisify(execFile)

export function cleanAccount(raw) {
	if (!raw || typeof raw !== 'object') return null
	const username = typeof raw.username === 'string' ? raw.username : ''
	const hash = typeof raw.hash === 'string' ? raw.hash : ''
	if (!USER_NAME.test(username) || username === 'root') return null
	if (!hash.startsWith('$6$') || hash.length > 200 || /[\r\n]/.test(hash)) return null
	return {username, hash}
}

/** Remember the address a card sent from. A later packet from a new address replaces it. 0.0.0.0 is not an address. */
export function rememberClient(map, mac, ip, nowMs, ttl = CLIENT_MS) {
	const clean = cleanMac(mac)
	const addr = typeof ip === 'string' ? ip.replace(/^::ffff:/, '') : ''
	if (!clean || !isIpv4(addr) || addr === '0.0.0.0') return null
	map.set(clean, {ip: addr, at: nowMs})
	for (const [k, v] of map) if (nowMs - v.at > ttl) map.delete(k)
	return addr
}

/** The address last learned for this card, while it is still fresh. */
export function clientAddress(map, mac, nowMs, ttl = CLIENT_MS) {
	const clean = cleanMac(mac)
	const v = clean ? map.get(clean) : null
	if (!v || nowMs - v.at > ttl) return null
	return v.ip
}

const macInImageScript = (name) => {
	const m = /^modc\/(?:run|install)\/[0-9a-f]{10}\/([0-9a-f]{12})\.ipxe$/.exec(String(name ?? '').toLowerCase())
	return m ? m[1].match(/../g).join(':') : null
}

async function defaultHashPassword(password) {
	const {stdout} = await execP('openssl', ['passwd', '-6', '-stdin'], {input: password, encoding: 'utf8', timeout: 15_000})
	const hash = String(stdout).trim()
	if (!hash.startsWith('$6$')) throw new RpcError('BAD_REQUEST', 'The password couldn’t be saved.')
	return hash
}

/** This server's own IPv4 addresses on real networks (not loopback, containers or VMs' bridges). */
export function serverAddresses(ifaces = os.networkInterfaces()) {
	const out = []
	for (const [name, list] of Object.entries(ifaces ?? {})) {
		if (/^(lo|docker\d*|podman\d*|veth|virbr|vnet|cni|flannel|incusbr|lxdbr|lxcbr|br-[0-9a-f]{6,}|tailscale|wg)/.test(name)) continue
		for (const i of list ?? []) if (i && (i.family === 'IPv4' || i.family === 4) && !i.internal && isIpv4(i.address)) out.push({iface: name, address: i.address, netmask: i.netmask})
	}
	return out
}

/** The interface the default route leaves by, from /proc/net/route text. */
export function defaultRouteIface(text) {
	for (const line of String(text ?? '').split('\n').slice(1)) {
		const f = line.trim().split(/\s+/)
		if (f.length >= 8 && f[1] === '00000000' && f[7] === '00000000') return f[0]
	}
	return null
}

/**
 * The address to give as this server for a client. One on the client's own network when that is
 * known (it came through a relay, or already has an address), else the one on the default route.
 */
export function pickAddress({addresses, near = null, routeIface = null, chosen = null}) {
	if (chosen && addresses.some((a) => a.address === chosen)) return chosen
	if (near && isIpv4(near) && near !== '0.0.0.0') {
		const hit = addresses.find((a) => a.netmask && sameSubnet(a.address, near, a.netmask))
		if (hit) return hit.address
	}
	return addresses.find((a) => a.iface === routeIface)?.address ?? addresses[0]?.address ?? null
}

// ---- DHCP packets --------------------------------------------------------------------------------

const COOKIE = 0x63825363
const DISCOVER = 1
const OFFER = 2
const REQUEST = 3
const ACK = 5
const INFORM = 8

/** A DHCP request from a client, or null when it isn't one this server reads. */
export function parseDhcp(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 240) return null
	if (buf[0] !== 1 || buf[1] !== 1 || buf[2] !== 6) return null
	if (buf.readUInt32BE(236) !== COOKIE) return null
	const options = new Map()
	for (let i = 240; i < buf.length; ) {
		const code = buf[i]
		if (code === 0) {
			i += 1
			continue
		}
		if (code === 255) break
		if (i + 1 >= buf.length) return null
		const len = buf[i + 1]
		if (i + 2 + len > buf.length) return null
		// Long options may come in several parts (RFC 3396); join them.
		const part = buf.subarray(i + 2, i + 2 + len)
		options.set(code, options.has(code) ? Buffer.concat([options.get(code), part]) : Buffer.from(part))
		i += 2 + len
	}
	const ip = (o) => [...buf.subarray(o, o + 4)].join('.')
	const type = options.get(53)?.[0] ?? 0
	return {
		xid: buf.readUInt32BE(4),
		secs: buf.readUInt16BE(8),
		flags: buf.readUInt16BE(10),
		ciaddr: ip(12),
		giaddr: ip(24),
		chaddr: Buffer.from(buf.subarray(28, 44)),
		mac: cleanMac(buf.subarray(28, 34).toString('hex')),
		type,
		options,
	}
}

/** Sub-options inside an encapsulated option (43 or 175). */
function subOptions(buf) {
	const out = new Map()
	if (!buf) return out
	for (let i = 0; i + 1 < buf.length; ) {
		const code = buf[i]
		if (code === 0) {
			i += 1
			continue
		}
		if (code === 255) break
		const len = buf[i + 1]
		out.set(code, buf.subarray(i + 2, i + 2 + len))
		i += 2 + len
	}
	return out
}

/** What the client says it is: a network boot? which kind of computer? already iPXE with https? */
export function describeClient(req) {
	const vendor = req.options.get(60)?.toString('latin1') ?? ''
	const archCode = req.options.get(93)?.length >= 2 ? req.options.get(93).readUInt16BE(0) : vendor.match(/Arch:(\d{5})/) ? Number(vendor.match(/Arch:(\d{5})/)[1]) : null
	const userClass = req.options.get(77)?.toString('latin1') ?? ''
	const eb = req.options.get(175)
	const ipxe = Boolean(eb) || /iPXE/.test(userClass)
	const https = Boolean(eb) && subOptions(eb).has(0x14)
	const arch = archCode === 0 ? 'bios' : archCode === 7 || archCode === 9 ? 'uefi' : archCode === 11 ? 'arm64' : archCode == null ? null : 'other'
	return {pxe: vendor.startsWith('PXEClient'), arch, archCode, ipxe, https}
}

/**
 * The file a client should fetch next, or null when this server has nothing for it.
 * BIOS: netboot.xyz's iPXE, every time (its own start script finds this server's menu).
 * UEFI: iPXE's signed shim, then iPXE, then (once it is iPXE with https) the menu or its own start.
 */
export function bootFileFor({arch, ipxe, https}, script, serverIp) {
	if (arch === 'bios') return 'netboot.xyz-undionly.kpxe'
	const dir = arch === 'uefi' ? 'x86_64' : arch === 'arm64' ? 'arm64' : null
	if (!dir) return null
	if (ipxe && https) return `tftp://${serverIp}/${script}`
	return ipxe ? `${dir}/ipxe.efi` : `${dir}/ipxe-shim.efi`
}

/**
 * The proxy answer: no address for the client, only where to boot from.
 * `hold` withholds the boot file. iPXE skips its later request when the offer already names a
 * file, and that later request is the one sent from the address the router gave it.
 */
export function buildReply(req, {type, serverIp, file, hold = false}) {
	const head = Buffer.alloc(240)
	head[0] = 2
	head[1] = 1
	head[2] = 6
	head.writeUInt32BE(req.xid, 4)
	head.writeUInt16BE(req.flags & 0x8000, 10)
	const ip = (s) => Buffer.from(s.split('.').map(Number))
	if (type === ACK && req.ciaddr !== '0.0.0.0') ip(req.ciaddr).copy(head, 12)
	if (!hold) ip(serverIp).copy(head, 20)
	ip(req.giaddr).copy(head, 24)
	req.chaddr.copy(head, 28, 0, 16)
	if (!hold) Buffer.from(file, 'latin1').copy(head, 108, 0, 127)
	head.writeUInt32BE(COOKIE, 236)
	const opts = []
	const add = (code, value) => opts.push(Buffer.from([code, value.length]), value)
	add(53, Buffer.from([type]))
	add(54, ip(serverIp))
	add(60, Buffer.from('PXEClient'))
	const guid = req.options.get(97)
	if (guid && guid.length <= 255) add(97, guid)
	if (!hold) {
		// PXE discovery control 8: use the boot file in this answer, no boot server discovery or menu.
		add(43, Buffer.from([6, 1, 8, 255]))
		add(66, Buffer.from(serverIp))
		add(67, Buffer.from(file.slice(0, 255), 'latin1'))
	}
	opts.push(Buffer.from([255]))
	const out = Buffer.concat([head, ...opts])
	// Some PXE firmware drops a reply shorter than a classic BOOTP packet.
	return out.length < 300 ? Buffer.concat([out, Buffer.alloc(300 - out.length)]) : out
}

// ---- iPXE scripts --------------------------------------------------------------------------------

const ARCH_LINES = ['isset ${arch} && goto modc_arch_known ||', 'cpuid --ext 29 && set arch x86_64 || set arch i386', 'iseq ${buildarch} arm64 && set arch arm64 ||', ':modc_arch_known']

function itemLine(c) {
	const line = `item ${c.id} \${space} ${c.name}`
	return c.x86 ? `iseq \${arch} x86_64 && ${line} ||` : line
}

/**
 * The menu, or (with `pick`) one computer's start that goes straight to that entry. Plain ASCII:
 * a computer's text screen may not show anything else.
 */
export function bootScript({chosen = DEFAULT_CHOSEN, defaultEntry = LOCAL, timeoutSeconds = 10, pick = null, title = 'My Own Data Center', images = [], liveEndpoint = null} = {}) {
	const items = CATALOG.filter((c) => chosen.includes(c.id))
	// Your own images: run from this server (any 64-bit PC), or install (the same firmware as the
	// machine it was made on). Ids are checked hex; names come cleaned (netboot-images menuLabel).
	const own = images
		.filter((i) => /^[0-9a-f]{10}$/.test(i.id))
		.map((i) => ({...i, name: String(i.name ?? '').replace(/[^\x20-\x7e]|[${}\\]/g, '').trim().slice(0, 40) || 'Image'}))
	const ownItems = own.flatMap((i) => [
		`iseq \${arch} x86_64 && item modc_run_${i.id} \${space} ${i.name}: run from this server ||`,
		`iseq \${arch} x86_64 && iseq \${platform} ${i.firmware === 'bios' ? 'pcbios' : 'efi'} && item modc_install_${i.id} \${space} ${i.name}: install on this computer ||`,
	])
	const ownGo = own.flatMap((i) => [`iseq \${modc_pick} modc_run_${i.id} && goto modc_run_${i.id} ||`, `iseq \${modc_pick} modc_install_${i.id} && goto modc_install_${i.id} ||`])
	const ownLabels = own.flatMap((i) =>
		['run', 'install'].flatMap((mode) => [`:modc_${mode}_${i.id}`, `chain modc/${mode}/${i.id}/\${netX/mac:hexraw}.ipxe || goto modc_failed`, 'goto modc_menu']),
	)
	const imagePick = IMAGE_PICK.exec(pick ?? '')
	if (imagePick) pick = `modc_${imagePick[1]}_${imagePick[2]}`
	const fallback = items.find((c) => c.id === defaultEntry)
	const safeTitle = String(title).replace(/[^\x20-\x7e]/g, '').replace(/[${}]/g, '').trim().slice(0, 40) || 'My Own Data Center'
	const lines = [
		'#!ipxe',
		'# Made by My Own Data Center. Changes here are replaced: choose images in Network boot.',
		`set modc_nbx ${NBX}`,
		'set space:hex 20:20',
		'set space ${space:string}',
		...ARCH_LINES,
	]
	if (pick === LOCAL) lines.push('goto modc_local')
	if (imagePick) lines.push(`set modc_pick ${pick}`, 'goto modc_go')
	lines.push('echo Loading the netboot.xyz settings...', 'chain --autofree ${modc_nbx}/boot.cfg || echo Could not reach netboot.xyz. This computer needs internet access for the images.')
	// Live images through this server, which keeps them after their first download (netboot-keep.mjs).
	if (LIVE_ENDPOINT.test(liveEndpoint ?? '')) lines.push(`set live_endpoint ${liveEndpoint}`)
	if (pick && !imagePick) lines.push(`set modc_pick ${pick}`, 'goto modc_go')
	lines.push(
		':modc_menu',
		'clear menu',
		`menu ${safeTitle} - network boot`,
		...(ownItems.length ? ['item --gap Your images', ...ownItems] : []),
		...(items.length ? ['item --gap Images', ...items.map(itemLine)] : []),
		'item --gap More',
		`item ${EVERYTHING} \${space} Everything on netboot.xyz`,
		`item ${LOCAL} \${space} Start from the disk in this computer`,
		// The default has to be on the menu, or iPXE starts the first entry when time runs out.
		fallback?.x86 ? `iseq \${arch} x86_64 && set modc_default ${fallback.id} || set modc_default ${LOCAL}` : `set modc_default ${fallback ? fallback.id : LOCAL}`,
		timeoutSeconds > 0 ? `choose --timeout ${timeoutSeconds * 1000} --default \${modc_default} modc_pick || goto modc_local` : 'choose --default ${modc_default} modc_pick || goto modc_local',
		':modc_go',
		`iseq \${modc_pick} ${LOCAL} && goto modc_local ||`,
		`iseq \${modc_pick} ${EVERYTHING} && goto modc_everything ||`,
		...ownGo,
		'iseq ${modc_pick} tools && iseq ${arch} arm64 && set modc_pick utils-arm ||',
		'iseq ${modc_pick} tools && iseq ${platform} efi && set modc_pick utils-efi ||',
		'iseq ${modc_pick} tools && set modc_pick utils-pcbios-64 ||',
		'set menu ${modc_pick}',
		'chain ${modc_nbx}/${modc_pick}.ipxe || goto modc_failed',
		'goto modc_menu',
		':modc_everything',
		'clear menu',
		// netboot.xyz's menu swaps in its own start program when this isn't its version.
		'set version 3.x',
		'chain ${modc_nbx}/menu.ipxe || goto modc_failed',
		'goto modc_menu',
		...ownLabels,
		':modc_failed',
		'echo',
		'echo That did not load. netboot.xyz images download from the internet; your own images come from this server.',
		'prompt --timeout 10000 Press any key to go back to the menu ||',
		'goto modc_menu',
		':modc_local',
		'echo Starting from the disk in this computer...',
		// BIOS: boot the first disk directly. Leaving iPXE could land back in netboot.xyz's own menu.
		'iseq ${platform} pcbios && sanboot --no-describe --drive 0x80 ||',
		'exit 1',
		'',
	)
	return lines.join('\n')
}

// netboot.xyz's BIOS start program reads this first: use this server, the proxy, for the menu.
export const LOCAL_VARS = '#!ipxe\n# Made by My Own Data Center.\nset use_proxydhcp_settings true\n'

// ---- TFTP ----------------------------------------------------------------------------------------

const RRQ = 1
const WRQ = 2
const DATA = 3
const TACK = 4
const ERROR = 5
const OACK = 6
const MAX_BLOCK = 1468 // keeps each packet in one Ethernet frame
const MAX_TRANSFERS = 24

function tftpError(code, message) {
	const msg = Buffer.from(message, 'latin1')
	const out = Buffer.alloc(5 + msg.length)
	out.writeUInt16BE(ERROR, 0)
	out.writeUInt16BE(code, 2)
	msg.copy(out, 4)
	return out
}

/** A read request: the name, the mode and lowercase options. Null when it isn't one. */
export function parseTftpRequest(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 4) return null
	const op = buf.readUInt16BE(0)
	const parts = buf.subarray(2).toString('latin1').split('\0')
	if (parts.length < 3) return {op, name: '', mode: '', options: {}}
	const [name, mode, ...rest] = parts
	const options = {}
	for (let i = 0; i + 1 < rest.length; i += 2) if (rest[i]) options[rest[i].toLowerCase()] = rest[i + 1]
	return {op, name, mode: mode.toLowerCase(), options}
}

/** A requested name in the form this server matches: no leading slash, forward slashes. */
export const tftpName = (raw) =>
	String(raw ?? '')
		.replace(/\\/g, '/')
		.replace(/^(\.?\/)+/, '')
		.trim()

/**
 * A read-only TFTP server for the names `lookup` knows. `lookup(name, from)` returns
 * {data, done?} or null. A transfer uses its own port (as TFTP does) and resends a lost block.
 */
export function createTftpServer({lookup, log = () => {}, resendMs = 1000, tries = 5, bind = dgram.createSocket}) {
	const transfers = new Set()
	let sock = null

	function start(port, address = '0.0.0.0') {
		return new Promise((resolve, reject) => {
			sock = bind({type: 'udp4', reuseAddr: true})
			sock.once('error', reject)
			sock.on('message', async (msg, from) => {
				let req
				try {
					req = parseTftpRequest(msg)
				} catch {
					return
				}
				if (!req) return
				if (req.op === WRQ) return void sock.send(tftpError(2, 'This server only sends files'), from.port, from.address)
				if (req.op !== RRQ) return
				if (transfers.size >= MAX_TRANSFERS) return void sock.send(tftpError(0, 'Busy, try again'), from.port, from.address)
				const name = tftpName(req.name)
				let hit = null
				try {
					hit = await lookup(name, from)
				} catch (e) {
					log(`[netboot] ${name}: ${e?.message ?? e}`)
				}
				if (!sock) return
				if (!hit) return void sock.send(tftpError(1, 'File not found'), from.port, from.address)
				send(hit, req, from)
			})
			sock.bind(port, address, () => {
				sock.removeListener('error', reject)
				sock.on('error', (e) => log(`[netboot] tftp: ${e.message}`))
				resolve(sock.address().port)
			})
		})
	}

	function send(hit, req, to) {
		const data = hit.data
		const t = {sock: bind({type: 'udp4'}), timer: null, tries: 0, last: null, block: 0, done: false}
		transfers.add(t)
		let size = 512
		const ack = {}
		if (req.options.blksize) {
			const want = Number.parseInt(req.options.blksize, 10)
			if (want >= 8) {
				size = Math.min(want, MAX_BLOCK)
				ack.blksize = String(size)
			}
		}
		if (req.options.tsize !== undefined) ack.tsize = String(data.length)
		let wait = resendMs
		if (req.options.timeout) {
			const s = Number.parseInt(req.options.timeout, 10)
			if (s >= 1 && s <= 255) {
				wait = s * 1000
				ack.timeout = String(s)
			}
		}
		const blocks = Math.floor(data.length / size) + 1 // the last one is short (maybe empty)
		const end = (ok) => {
			if (t.done) return
			t.done = true
			clearTimeout(t.timer)
			transfers.delete(t)
			try {
				t.sock.close()
			} catch {
				/* already closed */
			}
			if (ok) hit.done?.()
		}
		const put = (packet) => {
			t.last = packet
			t.tries = 0
			t.sock.send(packet, to.port, to.address)
			arm()
		}
		const arm = () => {
			clearTimeout(t.timer)
			t.timer = setTimeout(() => {
				if (++t.tries > tries) return end(false)
				t.sock.send(t.last, to.port, to.address)
				arm()
			}, wait)
			t.timer.unref?.()
		}
		const dataBlock = (n) => {
			const body = data.subarray((n - 1) * size, Math.min(data.length, n * size))
			const out = Buffer.alloc(4 + body.length)
			out.writeUInt16BE(DATA, 0)
			out.writeUInt16BE(n & 0xffff, 2)
			body.copy(out, 4)
			return out
		}
		t.sock.on('error', () => end(false))
		t.sock.on('message', (msg, from) => {
			if (from.address !== to.address || from.port !== to.port) {
				t.sock.send(tftpError(5, 'Unknown transfer'), from.port, from.address)
				return
			}
			if (msg.length < 4) return
			const op = msg.readUInt16BE(0)
			// The client stops here after reading the size, which is normal for PXE firmware.
			if (op === ERROR) return end(false)
			if (op !== TACK) return
			// Only the block just sent moves on. A late copy of an older one is ignored, or each
			// block would be sent twice from then on.
			if (msg.readUInt16BE(2) !== (t.block & 0xffff)) return
			if (t.block === blocks) return end(true)
			t.block += 1
			put(dataBlock(t.block))
		})
		t.sock.bind(0, () => {
			if (Object.keys(ack).length) {
				const parts = Object.entries(ack).flatMap(([k, v]) => [Buffer.from(`${k}\0${v}\0`, 'latin1')])
				const head = Buffer.alloc(2)
				head.writeUInt16BE(OACK, 0)
				put(Buffer.concat([head, ...parts]))
			} else {
				t.block = 1
				put(dataBlock(1))
			}
		})
	}

	function close() {
		for (const t of [...transfers]) {
			clearTimeout(t.timer)
			try {
				t.sock.close()
			} catch {
				/* closed */
			}
		}
		transfers.clear()
		try {
			sock?.close()
		} catch {
			/* closed */
		}
		sock = null
	}

	return {start, close, active: () => transfers.size}
}

// ---- downloading the start programs --------------------------------------------------------------

/** Regular files in a tar archive, by name. */
export function untar(buf) {
	const out = new Map()
	for (let off = 0; off + 512 <= buf.length; ) {
		const header = buf.subarray(off, off + 512)
		if (header.every((b) => b === 0)) break
		const str = (a, b) => header.subarray(a, b).toString('latin1').replace(/\0[\s\S]*$/, '')
		const prefix = str(345, 500)
		const name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100)
		const size = Number.parseInt(str(124, 136).trim() || '0', 8)
		const type = String.fromCharCode(header[156] || 48)
		if (!Number.isFinite(size) || size < 0) break
		if (type === '0') out.set(name, buf.subarray(off + 512, off + 512 + size))
		off += 512 + Math.ceil(size / 512) * 512
	}
	return out
}

async function download(fetchImpl, url, maxBytes) {
	const res = await fetchImpl(url, {redirect: 'follow', signal: AbortSignal.timeout(180_000)})
	if (!res.ok) throw new Error(`the download answered ${res.status}`)
	const length = Number(res.headers?.get?.('content-length') ?? 0)
	if (length > maxBytes) throw new Error('the download is bigger than expected')
	const buf = Buffer.from(await res.arrayBuffer())
	if (buf.length > maxBytes) throw new Error('the download is bigger than expected')
	return buf
}

// ---- the service ---------------------------------------------------------------------------------

const MAX_MACHINES = 64
const MAX_SEEN = 24
const NAME = /^[\p{L}\p{N} ._'()+&-]{1,40}$/u

function cleanState(raw) {
	const s = raw && typeof raw === 'object' ? raw : {}
	const chosen = Array.isArray(s.chosen) ? s.chosen.filter((id) => CATALOG_IDS.has(id)) : DEFAULT_CHOSEN
	const machines = (Array.isArray(s.machines) ? s.machines : [])
		.map((m) => {
			const mac = cleanMac(m?.mac)
			if (!mac) return null
			const next = m?.next && (PICKS.has(m.next.pick) || IMAGE_PICK.test(m.next.pick)) ? {pick: m.next.pick, once: m.next.once !== false} : null
			const account = cleanAccount(m.account)
			return {mac, name: typeof m.name === 'string' && NAME.test(m.name) ? m.name : '', allowed: m.allowed !== false, next, ...(account ? {account} : {}), ...(m.lastBoot ? {lastBoot: m.lastBoot} : {})}
		})
		.filter(Boolean)
		.slice(0, MAX_MACHINES)
	return {
		on: s.on === true,
		chosen,
		defaultEntry: s.defaultEntry === LOCAL || chosen.includes(s.defaultEntry) ? s.defaultEntry : LOCAL,
		timeoutSeconds: TIMEOUTS.includes(s.timeoutSeconds) ? s.timeoutSeconds : 10,
		who: s.who === 'everyone' ? 'everyone' : 'chosen',
		address: isIpv4(s.address) ? s.address : null,
		machines,
		seen: (Array.isArray(s.seen) ? s.seen : []).filter((x) => cleanMac(x?.mac)).slice(0, MAX_SEEN),
	}
}

export function createNetboot({
	dataDir,
	firewall = null,
	fetchImpl = globalThis.fetch,
	sources = SOURCES,
	ports = {dhcp: 67, pxe: 4011, tftp: 69},
	interfaces = () => os.networkInterfaces(),
	readRoute = () => readFile('/proc/net/route', 'utf8'),
	sendWol = null,
	now = () => Date.now(),
	bind = dgram.createSocket,
	log = (m) => console.error(m),
	serverName = () => os.hostname(),
	images = null, // your own images (omarchyd/netboot-images.mjs)
	hashPassword = defaultHashPassword,
}) {
	const file = join(dataDir, 'netboot.json')
	const dir = join(dataDir, 'netboot')
	const bootFiles = Object.values(sources).flatMap((s) => Object.keys(s.files))
	let state = cleanState({})
	let loaded = null
	let files = new Map() // boot file name → bytes, once checked
	let sockets = []
	const senders = new Map() // this server's address → a socket bound to it, to send replies from
	let tftp = null
	let running = false
	let problem = null // {kind, message}
	let imagesProblem = null
	let routeIface = null
	let busy = null
	let saveTimer = null
	// The address each card asked from. The image script is only sent back there.
	// A boot-file download is not that ask: anyone can fetch the shim. Only a DHCP packet counts.
	const clients = new Map()
	const noteClient = (mac, ip) => {
		const addr = rememberClient(clients, mac, ip, now())
		if (!addr) return null
		// A packet sent from an address settles it. Naming an address in a request does not.
		const clean = cleanMac(mac)
		for (const [k, v] of clients) if (k !== clean && v.ip === addr) clients.delete(k)
		return addr
	}
	// A discover often comes from 0.0.0.0. The address is the one this packet was sent from, or the one the client already holds.
	function noteFromDhcp(req, from) {
		if (!req?.mac) return
		if (!noteClient(req.mac, from?.address)) noteClient(req.mac, req.ciaddr)
	}
	function noteDhcp(msg, from) {
		noteFromDhcp(parseDhcp(msg), from)
	}

	const save = () => writeAtomic(file, () => JSON.stringify(state))
	const saveSoon = () => {
		if (saveTimer) return
		saveTimer = setTimeout(() => {
			saveTimer = null
			save().catch(() => {})
		}, 5000)
		saveTimer.unref?.()
	}

	function load() {
		loaded ??= (async () => {
			const r = await readJsonState(file, {label: 'netboot', log})
			if (r.status === 'ok') state = cleanState(r.value)
		})()
		return loaded
	}

	// The checked start programs, downloading any that are missing or don't match.
	async function ensureFiles() {
		await mkdir(dir, {recursive: true, mode: 0o700})
		const have = new Map()
		for (const name of bootFiles) {
			const want = Object.values(sources).find((s) => s.files[name]).files[name].sha256
			const buf = await readFile(join(dir, fileOnDisk(name))).catch(() => null)
			if (buf && sha256(buf) === want) have.set(name, buf)
		}
		for (const source of Object.values(sources)) {
			const missing = Object.keys(source.files).filter((n) => !have.has(n))
			if (!missing.length) continue
			const buf = await download(fetchImpl, source.url, source.maxBytes)
			if (sha256(buf) !== source.sha256) throw new Error(`${new URL(source.url).hostname} sent a file that doesn’t match its known checksum`)
			const inside = source.url.endsWith('.tar.gz') ? untar(gunzipSync(buf, {maxOutputLength: 128 * 1024 * 1024})) : null
			for (const name of missing) {
				const spec = source.files[name]
				const bytes = inside ? inside.get(spec.from) : buf
				if (!bytes || sha256(bytes) !== spec.sha256) throw new Error(`${name} didn’t match its known checksum`)
				await writeAtomic(join(dir, fileOnDisk(name)), bytes, {mode: 0o644})
				have.set(name, Buffer.from(bytes))
			}
		}
		files = have
	}

	const machine = (mac) => state.machines.find((m) => m.mac === mac)

	function remember(mac, client) {
		const at = now()
		const m = machine(mac)
		if (m) {
			m.lastAsked = at
			return
		}
		const prev = state.seen.find((s) => s.mac === mac)
		const entry = {mac, arch: client.arch ?? 'other', at}
		state.seen = [entry, ...state.seen.filter((s) => s.mac !== mac)].slice(0, MAX_SEEN)
		if (!prev || at - (prev.at ?? 0) > 60_000) saveSoon()
	}

	const addresses = () => serverAddresses(interfaces())
	const addressFor = (near) => pickAddress({addresses: addresses(), near, routeIface, chosen: state.address})

	function scriptFor(mac) {
		const m = mac && machine(mac)
		return m?.next ? `MAC-${mac.replace(/:/g, '')}.ipxe` : 'menu.ipxe'
	}

	// A DHCP request on port 67 (DISCOVER) or 4011 (REQUEST/INFORM): the proxy answer, or null.
	// Whether to answer this request at all. Notes the computer either way.
	function decide(req) {
		if (!req?.mac) return null
		const client = describeClient(req)
		if (!client.pxe) return null
		const isNew = !machine(req.mac) && !state.seen.some((s) => s.mac === req.mac)
		remember(req.mac, client)
		if (isNew) log(`[netboot] ${req.mac} asked to start from the network (${client.arch ?? 'unknown'})`)
		const m = machine(req.mac)
		if (state.who !== 'everyone' && !m?.allowed) return null
		if (m && !m.allowed) return null
		return {client, script: scriptFor(req.mac)}
	}
	const fileFor = (d, serverIp) => (serverIp ? bootFileFor(d.client, d.script, serverIp) : null)

	// The answer for a client, with the address picked for where it is.
	function answer(req, near) {
		const d = decide(req)
		if (!d) return null
		const serverIp = addressFor(near)
		const file = fileFor(d, serverIp)
		return file ? {serverIp, file} : null
	}

	// Who may start one of your own images, and the name it gets: null when not answered.
	function who(mac) {
		const m = machine(mac)
		if (m && !m.allowed) return null
		if (!m && state.who !== 'everyone') return null
		return {name: m?.name ?? '', account: m?.account ?? null}
	}
	const ownImages = () => images?.menuImages?.() ?? []
	// Where computers get netboot.xyz's live images: this server, while it's sharing (it keeps them).
	const liveFor = (from) => {
		if (!images?.isServing?.()) return null
		const ip = addressFor(from?.address ?? null)
		return ip ? `http://${ip}:${images.ports.http}/nbx` : null
	}

	async function lookup(name, from) {
		const lower = name.toLowerCase()
		for (const n of bootFiles) if (n.toLowerCase() === lower && files.has(n)) return {data: files.get(n)}
		if (lower === 'local-vars.ipxe') return {data: Buffer.from(LOCAL_VARS)}
		const liveEndpoint = liveFor(from)
		if (lower === 'menu.ipxe') return {data: Buffer.from(bootScript({...state, title: serverName(), images: ownImages(), liveEndpoint}))}
		if (lower.startsWith('modc/') && images) {
			// The name is the card's address. Answer only the address that card asked from, so knowing
			// the name is not enough to read the image.
			const mac = macInImageScript(lower)
			const known = mac ? clientAddress(clients, mac, now()) : null
			const clientIp = String(from?.address ?? '').replace(/^::ffff:/, '')
			if (!mac || !known || clientIp !== known) return null
			const text = await images.script(lower, {serverIp: addressFor(from?.address ?? null), who, clientIp, knownIp: known})
			return text ? {data: Buffer.from(text)} : null
		}
		const m = state.machines.find((x) => x.next && macFileNames(x.mac).includes(lower))
		if (m) {
			const pick = m.next.pick
			return {
				data: Buffer.from(bootScript({...state, pick, title: serverName(), images: ownImages(), liveEndpoint})),
				done: () => {
					m.lastBoot = {pick, at: now()}
					if (m.next?.once) m.next = null
					save().catch(() => {})
				},
			}
		}
		return null
	}

	async function bindUdp(port, onMessage, address = '0.0.0.0') {
		const sock = bind({type: 'udp4', reuseAddr: true})
		await new Promise((resolve, reject) => {
			sock.once('error', (e) => {
				try {
					sock.close()
				} catch {
					/* never opened */
				}
				reject(e)
			})
			sock.bind(port, address, () => {
				sock.removeAllListeners('error')
				resolve()
			})
		})
		sock.setBroadcast(true)
		sock.on('error', (e) => log(`[netboot] port ${port}: ${e.message}`))
		sock.on('message', (msg, from) => {
			try {
				onMessage(sock, msg, from)
			} catch (e) {
				log(`[netboot] ${e?.message ?? e}`)
			}
		})
		sockets.push(sock)
		return sock
	}

	function portProblem(e, port) {
		if (e?.code === 'EACCES') return {kind: 'ports', message: `This server isn’t allowed to use system port ${port} yet.`}
		if (e?.code === 'EADDRINUSE') return {kind: 'busy', message: `Something else on this server already uses port ${port} (another DHCP, PXE or TFTP server).`}
		return {kind: 'error', message: `Port ${port}: ${e?.message ?? e}`}
	}

	// A broadcast DISCOVER doesn't say which network it came in on. Unless one address was chosen,
	// answer on every network this server is on, each with its own address: only the network the
	// computer is on hears it. A relayed request is answered toward the relay.
	function onDiscover(msg, sock, from) {
		const req = parseDhcp(msg)
		noteFromDhcp(req, from)
		if (!req || req.type !== DISCOVER) return
		const d = decide(req)
		if (!d) return
		const relayed = req.giaddr !== '0.0.0.0'
		const near = relayed ? req.giaddr : req.ciaddr !== '0.0.0.0' ? req.ciaddr : null
		const ips = state.address || near ? [addressFor(near)] : addresses().map((a) => a.address)
		for (const serverIp of ips) {
			const file = fileFor(d, serverIp)
			if (!file) continue
			const reply = buildReply(req, {type: OFFER, serverIp, file, hold: d.client.ipxe})
			const out = senders.get(serverIp) ?? sock
			if (relayed) out.send(reply, 67, req.giaddr)
			else if (req.ciaddr !== '0.0.0.0' && !(req.flags & 0x8000)) out.send(reply, 68, req.ciaddr)
			else out.send(reply, 68, '255.255.255.255')
		}
	}

	async function listen() {
		stopListening()
		routeIface = defaultRouteIface(await readRoute().catch(() => ''))
		let port = ports.dhcp
		try {
			await bindUdp(ports.dhcp, (sock, msg, from) => onDiscover(msg, sock, from))
			// One more socket per address of this server, to send from. A reply to 255.255.255.255
			// leaves by the interface that owns the address it is sent from, so a server on two
			// networks answers each on its own. Without one, the main socket sends (default route).
			for (const a of addresses()) {
				try {
					senders.set(a.address, await bindUdp(ports.dhcp, (sock, msg, from) => onDiscover(msg, sock, from), a.address))
				} catch {
					/* that address's port is taken: the main socket sends for it */
				}
			}
			port = ports.pxe
			await bindUdp(ports.pxe, (sock, msg, from) => {
				const req = parseDhcp(msg)
				noteFromDhcp(req, from)
				if (!req || (req.type !== REQUEST && req.type !== INFORM)) return
				const a = answer(req, from.address)
				if (!a) return
				sock.send(buildReply(req, {type: ACK, serverIp: a.serverIp, file: a.file}), from.port, from.address)
			})
			port = ports.tftp
			tftp = createTftpServer({lookup, log, bind})
			await tftp.start(ports.tftp)
		} catch (e) {
			stopListening()
			throw Object.assign(new Error('port'), {problem: portProblem(e, port)})
		}
		running = true
		problem = null
	}

	function stopListening() {
		for (const s of sockets) {
			try {
				s.close()
			} catch {
				/* closed */
			}
		}
		sockets = []
		senders.clear()
		tftp?.close()
		tftp = null
		running = false
	}

	async function openFirewall() {
		if (!firewall?.open) return
		// DHCP requests come from 0.0.0.0 (the computer has no address yet), so port 67 can't be
		// limited to the home network by address. It only ever answers network boot requests.
		await firewall.open(ports.dhcp)
		await firewall.open(ports.tftp, 'local')
		await firewall.open(ports.pxe, 'local')
		if (images) {
			await firewall.open(images.ports.http, 'local')
			await firewall.open(images.ports.nbd, 'local')
		}
	}

	// Turn on (or start again at startup). Downloads and checks the start programs first.
	async function bringUp({allowPorts = false} = {}) {
		try {
			await ensureFiles()
		} catch (e) {
			problem = {kind: 'download', message: `Couldn’t get the start programs: ${e.message}`}
			return
		}
		try {
			await listen()
		} catch (e) {
			problem = e.problem ?? {kind: 'error', message: String(e?.message ?? e)}
			if (problem.kind === 'ports' && allowPorts && firewall?.lowPorts) {
				try {
					await firewall.lowPorts(Math.min(ports.dhcp, ports.tftp))
					await listen()
				} catch (e2) {
					problem = e2.problem ?? {kind: 'error', message: `Couldn’t allow the system ports: ${e2?.message ?? e2}`}
				}
			}
		}
		if (running) await openFirewall().catch((e) => log(`[netboot] firewall: ${e.message}`))
		imagesProblem = null
		if (running && images) {
			try {
				await images.startServing()
			} catch (e) {
				imagesProblem = `Your own images aren’t being shared: ${e?.message ?? e}`
				log(`[netboot] ${imagesProblem}`)
			}
		}
	}

	const one = (fn) => async (...a) => {
		while (busy) await busy.catch(() => {})
		busy = fn(...a)
		try {
			return await busy
		} finally {
			busy = null
		}
	}

	async function status() {
		await load()
		return {
			on: state.on,
			running,
			problem,
			imagesProblem,
			addresses: addresses().map((a) => a.address),
			address: running ? addressFor(null) : null,
			chosenAddress: state.address,
			catalog: CATALOG.map(({id, name, group, x86}) => ({id, name, group, pcOnly: x86 === true})),
			chosen: state.chosen,
			defaultEntry: state.defaultEntry,
			timeoutSeconds: state.timeoutSeconds,
			timeouts: TIMEOUTS,
			who: state.who,
			machines: state.machines.map((m) => ({mac: m.mac, name: m.name, allowed: m.allowed, next: m.next, account: m.account?.username ?? null, lastBoot: m.lastBoot ?? null, lastAsked: m.lastAsked ?? null})),
			seen: state.seen.filter((s) => !machine(s.mac)),
			wake: Boolean(sendWol),
		}
	}

	const turnOn = one(async ({allowPorts = false} = {}) => {
		await load()
		state.on = true
		await save()
		await bringUp({allowPorts: allowPorts === true})
		return status()
	})

	const turnOff = one(async () => {
		await load()
		state.on = false
		stopListening()
		await images?.stopServing()
		problem = null
		imagesProblem = null
		await save()
		return status()
	})

	async function settings(input = {}) {
		await load()
		if (input.chosen !== undefined) {
			if (!Array.isArray(input.chosen) || input.chosen.some((id) => !CATALOG_IDS.has(id))) throw new RpcError('BAD_REQUEST', 'That image isn’t on the list')
			state.chosen = CATALOG.map((c) => c.id).filter((id) => input.chosen.includes(id))
			if (state.defaultEntry !== LOCAL && !state.chosen.includes(state.defaultEntry)) state.defaultEntry = LOCAL
		}
		if (input.defaultEntry !== undefined) {
			if (input.defaultEntry !== LOCAL && !state.chosen.includes(input.defaultEntry)) throw new RpcError('BAD_REQUEST', 'Pick one of the images on the menu')
			state.defaultEntry = input.defaultEntry
		}
		if (input.timeoutSeconds !== undefined) {
			if (!TIMEOUTS.includes(input.timeoutSeconds)) throw new RpcError('BAD_REQUEST', 'Pick one of the waits on the list')
			state.timeoutSeconds = input.timeoutSeconds
		}
		if (input.who !== undefined) {
			if (input.who !== 'everyone' && input.who !== 'chosen') throw new RpcError('BAD_REQUEST', 'Choose which computers can start from the network')
			state.who = input.who
		}
		if (input.address !== undefined) {
			if (input.address !== null && !addresses().some((a) => a.address === input.address)) throw new RpcError('BAD_REQUEST', 'That isn’t one of this server’s addresses')
			state.address = input.address
		}
		await save()
		return status()
	}

	async function setMachine(input = {}) {
		await load()
		const mac = cleanMac(input.mac)
		if (!mac) throw new RpcError('BAD_REQUEST', 'That isn’t a network card address. It looks like aa:bb:cc:dd:ee:ff.')
		let m = machine(mac)
		if (!m) {
			if (state.machines.length >= MAX_MACHINES) throw new RpcError('BAD_REQUEST', `At most ${MAX_MACHINES} computers`)
			m = {mac, name: '', allowed: true, next: null}
			state.machines.push(m)
			state.seen = state.seen.filter((s) => s.mac !== mac)
		}
		if (input.name !== undefined) {
			const name = String(input.name ?? '').trim()
			if (name && !NAME.test(name)) throw new RpcError('BAD_REQUEST', 'Use up to 40 letters, numbers and spaces for the name')
			m.name = name
		}
		if (input.allowed !== undefined) m.allowed = input.allowed === true
		if (input.username !== undefined || input.password !== undefined) {
			const username = String(input.username ?? '').trim()
			const password = String(input.password ?? '')
			if (!USER_NAME.test(username) || username === 'root') throw new RpcError('BAD_REQUEST', 'Choose a username of letters, numbers, _ or -, up to 32 characters, and not root.')
			if (password.length < 1 || password.length > 256 || /[\x00-\x1f\x7f]/.test(password)) throw new RpcError('BAD_REQUEST', 'Choose a password of up to 256 characters.')
			m.account = {username, hash: await hashPassword(password)}
		}
		if (input.next !== undefined) {
			if (input.next === null) m.next = null
			else if (!PICKS.has(input.next?.pick) && !(IMAGE_PICK.test(input.next?.pick) && images?.menuImages().some((i) => i.id === IMAGE_PICK.exec(input.next.pick)[2]))) throw new RpcError('BAD_REQUEST', 'Pick one of the images on the list')
			else m.next = {pick: input.next.pick, once: input.next.once !== false}
		}
		await save()
		return status()
	}

	async function forgetMachine(input = {}) {
		await load()
		const mac = cleanMac(input.mac)
		state.machines = state.machines.filter((m) => m.mac !== mac)
		state.seen = state.seen.filter((s) => s.mac !== mac)
		await save()
		return status()
	}

	async function wake(input = {}) {
		await load()
		const mac = cleanMac(input.mac)
		if (!mac || !machine(mac)) throw new RpcError('NOT_FOUND', 'That computer isn’t on the list')
		if (!sendWol) throw new RpcError('PRECONDITION_FAILED', 'This server can’t send a wake packet')
		await sendWol(mac)
		return {ok: true}
	}

	// At startup: listen again if it was on. Never asks for the ports: that needs the owner.
	async function start() {
		await load()
		if (state.on) await one(() => bringUp())()
	}

	function close() {
		clearTimeout(saveTimer)
		saveTimer = null
		stopListening()
		images?.stopServing().catch(() => {})
	}

	return {status, turnOn, turnOff, settings, setMachine, forgetMachine, wake, start, close, lookup, answer, ensureFiles, noteClient, noteDhcp}
}
