// Your own images for network boot: a virtual machine on this server, published, then started on
// real computers over the network. Any operating system, any distribution, custom ones too: nothing
// inside the machine is changed or needs to be prepared.
//
// A computer that picks an image starts MODC's loader first (netboot-loader/, built by
// scripts/build-netboot-loader.sh and downloaded from this project's GitHub releases). The loader
// reaches the image over NBD and then either:
// - installs it: copies it onto the disk the person at that computer names and confirms, fits it to
//   the disk and adds a boot entry (any OS); a Linux copy also gets its own name, id and SSH keys;
// - runs it from this server (Linux): with the image's own kernel when it has one, else the
//   loader's. The computer's disk is its own small qcow2 layer here on top of the image, so its
//   changes are kept.
//
// Publishing shuts the machine down if it runs, copies its disk, and starts it again.
//
// Served while network boot is on, to the home network only:
// - NBD (qemu-storage-daemon, as this user, port 10809): one read-only export per published version
//   for installs, one writable export per computer that runs an image. Each export's name is a
//   random token that only that computer's start script carries.
// - HTTP (port 8069): only the loader's kernel and start-up.
import {spawn, execFile} from 'node:child_process'
import {createReadStream} from 'node:fs'
import {createHash, randomBytes as rb} from 'node:crypto'
import {mkdir, readFile, readdir, rename, rm, stat} from 'node:fs/promises'
import http from 'node:http'
import {createKept} from './netboot-keep.mjs'
import net from 'node:net'
import {join} from 'node:path'

import {readJsonState, writeAtomic} from './atomic.mjs'
import {RpcError} from './rpc.mjs'

export const IMAGE_ID = /^[0-9a-f]{10}$/
const TOKEN = /^[0-9a-f]{32}$/
const token = () => rb(16).toString('hex')
const NAME = /^[\p{L}\p{N} ._'()+&-]{1,40}$/u

/**
 * MODC's network boot loader, from this project's GitHub releases. Its files are checked against
 * SHA256SUMS from the same release (and against `sha256` here once a release is pinned).
 */
export const LOADER = {
	// 2: drivers uncompressed (1's network drivers didn't load on most real computers), and it says why
	// when there's no network. 3: running an Arch-based image (Omarchy) no longer loops forever
	// looking for its init. 4: the image's own kernel starts with the file-based kexec (UEFI laptops
	// restarted instead), shows its messages, and says how it went so the server can fall back.
	release: 'netboot-loader-4',
	base: 'https://github.com/MyOwnDataCenter/Server/releases/download/netboot-loader-4',
	files: ['vmlinuz', 'loader.img'],
	sha256: null,
	maxBytes: 400 * 1024 * 1024,
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
/** SHA256SUMS text → {file: sum}. */
export function parseSums(text) {
	const out = {}
	for (const line of String(text ?? '').split('\n')) {
		const m = /^([0-9a-f]{64})\s+\*?([\w.-]+)$/.exec(line.trim())
		if (m) out[m[2]] = m[1]
	}
	return out
}
/** Kernel arguments safe to pass on: plain words, nothing about where the system is. */
export function safeArgs(text) {
	return String(text ?? '')
		.split(/\s+/)
		.filter((a) => a && a.length <= 200 && /^[A-Za-z0-9._,:=/@+%-]+$/.test(a) && !/^(root|rootflags|rootfstype|initrd|BOOT_IMAGE|nbdroot|ip|BOOTIF|modc\.[a-z]+)=/.test(a))
		.slice(0, 40)
}

/** A computer name from a person's label: letters, digits and dashes, as a hostname allows. */
export function hostName(label, mac) {
	const clean = String(label ?? '')
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
		.replace(/-+$/, '')
	return clean || `modc-${String(mac ?? '').replace(/:/g, '').slice(-6) || 'computer'}`
}

/** A name safe on an iPXE menu line: printable ASCII, nothing iPXE would expand. */
export const menuLabel = (name) =>
	String(name ?? '')
		.normalize('NFKD')
		.replace(/[^\x20-\x7e]/g, '')
		.replace(/[${}\\]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 40) || 'Image'

/**
 * The iPXE script that starts the loader for one image on one computer. mode is 'run' (its own layer
 * on this server) or 'install' (the image, read-only). args are the image's own kernel arguments.
 */
export function imageScript({serverIp, httpPort, nbdPort, exportName, mode, name, id, label, firmware = 'efi', args = [], console: consoleArgs = 'console=tty0', note = false, loaderKernel = false}) {
	const base = `http://${serverIp}:${httpPort}/loader`
	const hex = Buffer.from(args.join(' ').slice(0, 600)).toString('hex')
	const words = ['initrd=loader.img', consoleArgs, 'quiet', `modc.mode=${mode}`, `modc.nbd=${serverIp}:${nbdPort}:${exportName}`, `modc.name=${name}`, `modc.id=${id}`, `modc.label=${menuLabel(label).replace(/ /g, '_')}`, `modc.fw=${firmware === 'bios' ? 'bios' : 'efi'}`]
	if (hex) words.push(`modc.args=${hex}`)
	// Where the loader says how the start went, and whether to skip the image's own kernel.
	if (note && /^[0-9a-f]{16}$/.test(id)) words.push(`modc.note=http://${serverIp}:${httpPort}/note/${id}`)
	if (loaderKernel) words.push('modc.kernel=loader')
	words.push('BOOTIF=01-${netX/mac:hexhyp}')
	return [
		'#!ipxe',
		`# Made by My Own Data Center: ${mode === 'run' ? 'run an image from this server' : 'install an image on this computer'}.`,
		`echo Loading ${menuLabel(label)} from ${serverIp}...`,
		`kernel ${base}/vmlinuz ${words.join(' ')} || goto failed`,
		`initrd ${base}/loader.img || goto failed`,
		'boot || goto refused',
		':failed',
		'echo This server did not send the loader. Check that network boot is on.',
		'goto back',
		// Downloaded, then the computer wouldn't start it: on UEFI that's Secure Boot (the loader isn't signed).
		':refused',
		...(firmware === 'bios'
			? ['echo This computer would not start the loader.']
			: [
					'echo This computer would not start the loader. Secure Boot is probably on.',
					'echo The menu starts with Secure Boot on, but this image needs it off:',
					'echo Turn Secure Boot off in the firmware settings of this computer, then start from the network again.',
				]),
		':back',
		'prompt --timeout 30000 Press any key to go back ||',
		'exit 1',
		'',
	].join('\n')
}

/** An iPXE script that only says something, then goes back to the menu. Lines are plain ASCII. */
export function messageScript(lines) {
	const safe = (l) => String(l).replace(/[^\x20-\x7e]/g, '').replace(/[${}\\'"]/g, '').trim()
	return ['#!ipxe', ...lines.map((l) => `echo ${safe(l)}`), 'prompt --timeout 30000 Press any key to go back ||', 'exit 1', ''].join('\n')
}

// ---- QMP: talking to qemu-storage-daemon -----------------------------------------------------

export function createQmp(path) {
	let sock = null
	let buf = ''
	let ready = null
	const waiting = []
	function connect() {
		ready ??= new Promise((resolve, reject) => {
			sock = net.connect(path)
			let greeted = false
			sock.on('error', (e) => {
				ready = null
				reject(e)
				while (waiting.length) waiting.shift().reject(e)
			})
			sock.on('close', () => {
				ready = null
				const e = new Error('The disk sharing service closed')
				while (waiting.length) waiting.shift().reject(e)
			})
			sock.on('data', (d) => {
				buf += d.toString('utf8')
				let i
				while ((i = buf.indexOf('\n')) >= 0) {
					const line = buf.slice(0, i).trim()
					buf = buf.slice(i + 1)
					if (!line) continue
					let msg
					try {
						msg = JSON.parse(line)
					} catch {
						continue
					}
					if (msg.QMP && !greeted) {
						greeted = true
						send({execute: 'qmp_capabilities'}).then(() => resolve(), reject)
						continue
					}
					if (msg.event) continue
					const w = waiting.shift()
					if (!w) continue
					if (msg.error) w.reject(Object.assign(new Error(msg.error.desc ?? 'QMP error'), {qmpClass: msg.error.class}))
					else w.resolve(msg.return)
				}
			})
		})
		return ready
	}
	function send(cmd) {
		return new Promise((resolve, reject) => {
			waiting.push({resolve, reject})
			sock.write(`${JSON.stringify(cmd)}\n`)
		})
	}
	return {
		async run(execute, args) {
			await connect()
			return send(args ? {execute, arguments: args} : {execute})
		},
		close() {
			try {
				sock?.destroy()
			} catch {
				/* closed */
			}
			ready = null
		},
	}
}

// ---- the service ------------------------------------------------------------------------------

function execP(cmd, args, {timeout = 60 * 60_000} = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, {timeout, maxBuffer: 4 * 1024 * 1024, env: {...process.env, LC_ALL: 'C'}}, (error, stdout, stderr) => {
			if (error) {
				error.message = `${cmd}: ${(stderr || error.message).toString().trim().split('\n').slice(-2).join(' ')}`
				return reject(error)
			}
			resolve(stdout.toString())
		})
	})
}

const sleep = (ms) =>
	new Promise((r) => {
		const t = setTimeout(r, ms)
		t.unref?.()
	})

function cleanState(raw) {
	const s = raw && typeof raw === 'object' ? raw : {}
	const images = (Array.isArray(s.images) ? s.images : [])
		.filter((i) => IMAGE_ID.test(i?.id) && typeof i.name === 'string')
		.map((i) => ({
			id: i.id,
			name: i.name,
			machineId: typeof i.machineId === 'string' ? i.machineId : null,
			os: typeof i.os === 'string' ? i.os : '',
			firmware: i.firmware === 'bios' ? 'bios' : 'efi',
			versions: (Array.isArray(i.versions) ? i.versions : [])
				.filter((v) => Number.isInteger(v?.v) && v.v > 0 && TOKEN.test(v.token))
				.map((v) => ({v: v.v, at: v.at, token: v.token, args: Array.isArray(v.args) ? v.args.filter((a) => typeof a === 'string') : []})),
		}))
		.filter((i) => i.versions.length)
	const disks = (Array.isArray(s.disks) ? s.disks : []).filter((d) => /^[0-9a-f]{12}$/.test(d?.mac) && IMAGE_ID.test(d.imageId) && Number.isInteger(d.v) && TOKEN.test(d.token))
	return {images, disks}
}

export function createNetbootImages({
	dataDir,
	machineSource = null, // async (machineId) => {name, state(), firmware, disk: {file}, agent, shutdown(), start()}
	ports = {nbd: 10809, http: 8069},
	run = execP,
	spawnImpl = spawn,
	log = (m) => console.error(m),
	now = () => Date.now(),
	waitMs = {shutdown: 5 * 60_000, poll: 2_000},
	fetchImpl = globalThis.fetch,
	loader = LOADER,
	console: consoleArgs = 'console=tty0',
	kept: keptOptions = {},
	procDir = '/proc',
	killImpl = (pid, sig) => process.kill(pid, sig),
	machineSink = null, // async ({name, firmware, file}) => the new machine: copies a disk into a new VM here
}) {
	const root = join(dataDir, 'netboot', 'images')
	const disksDir = join(dataDir, 'netboot', 'disks')
	const stateFile = join(dataDir, 'netboot', 'images.json')
	const qmpPath = join(dataDir, 'netboot', 'disks.qmp')
	const loaderDir = join(dataDir, 'netboot', 'loader')
	let state = {images: [], disks: []}
	let loaded = null
	let daemon = null
	let qmp = null
	let httpServer = null
	let serving = false
	let ready = false // sharing has started: disks can be shared and the loader is here
	let liveLoader = null // the folder computers get the loader from
	let loaderUpgrade = null // a newer loader downloading while the one here keeps working
	let stopping = false
	const exported = new Set()
	// How each run went, by its id: kexec (about to start the image's own kernel), up (it came up),
	// up-loader (started with the loader's kernel), failed. A computer that asks again after kexec or
	// failed, without up, restarted under its own kernel: it gets the loader's kernel from then on.
	const notes = new Map() // id → {last, at, ownBad}
	const NOTE_STEPS = new Set(['kexec', 'up', 'up-loader', 'failed'])
	function noteFrom(url) {
		const m = /^\/note\/([0-9a-f]{16})\/([a-z-]{2,9})$/.exec(url)
		if (!m || !NOTE_STEPS.has(m[2])) return false
		const prev = notes.get(m[1]) ?? {ownBad: false}
		notes.delete(m[1])
		notes.set(m[1], {...prev, last: m[2], at: now(), ownBad: m[2] === 'up' ? false : prev.ownBad})
		while (notes.size > 500) notes.delete(notes.keys().next().value)
		if (m[2] === 'failed' || m[2] === 'up-loader') log(`[netboot] run ${m[1]}: ${m[2]}`)
		return true
	}
	function ownKernelBad(id) {
		const n = notes.get(id)
		if (!n) return false
		if (n.last === 'kexec' || n.last === 'failed') n.ownBad = true
		return n.ownBad
	}
	// netboot.xyz's live images, kept here after their first download (netboot-keep.mjs).
	const kept = createKept({dir: join(dataDir, 'netboot', 'kept'), fetchImpl, log, ...keptOptions})
	let job = null // {imageId?, machineId, name, phase, percent, error, done}

	const load = () =>
		(loaded ??= (async () => {
			const r = await readJsonState(stateFile, {label: 'netboot images', log})
			if (r.status === 'ok') state = cleanState(r.value)
		})())
	const save = () => writeAtomic(stateFile, () => JSON.stringify(state))
	const versionDir = (id, v) => join(root, id, `v${v}`)
	const diskFile = (d) => join(disksDir, `${d.mac}-${d.imageId}.qcow2`)
	const image = (id) => state.images.find((i) => i.id === id)
	const latest = (img) => img.versions[img.versions.length - 1]

	// ---- sharing ----

	// The service keeps its programs running across its own restarts (KillMode=process), so disk sharing
	// started before an update is still there holding its port. It's ours when it listens on our own
	// control socket: end it before starting again. Anything else using the port is left alone.
	const alive = (pid) => {
		try {
			killImpl(pid, 0)
			return true
		} catch {
			return false
		}
	}
	async function endStrays() {
		const ours = `socket,id=qmp,path=${qmpPath},server=on,wait=off`
		const found = []
		for (const pid of await readdir(procDir).catch(() => [])) {
			if (!/^\d+$/.test(pid) || Number(pid) === daemon?.pid) continue
			const argv = (await readFile(join(procDir, pid, 'cmdline'), 'utf8').catch(() => '')).split('\0')
			if (/(^|\/)qemu-storage-daemon$/.test(argv[0] ?? '') && argv.includes(ours)) found.push(Number(pid))
		}
		if (!found.length) return
		for (const pid of found) {
			try {
				killImpl(pid, 'SIGTERM')
			} catch {
				/* already gone */
			}
		}
		for (let i = 0; i < 30 && found.some(alive); i++) await sleep(100)
		for (const pid of found.filter(alive)) {
			try {
				killImpl(pid, 'SIGKILL')
			} catch {
				/* already gone */
			}
		}
		for (let i = 0; i < 20 && found.some(alive); i++) await sleep(100)
		log(`[netboot] ended disk sharing left running from before (${found.join(', ')})`)
	}

	async function startDaemon() {
		await mkdir(join(dataDir, 'netboot'), {recursive: true, mode: 0o700})
		await endStrays()
		await rm(qmpPath, {force: true})
		const child = spawnImpl('qemu-storage-daemon', ['--nbd-server', `addr.type=inet,addr.host=0.0.0.0,addr.port=${ports.nbd},max-connections=128`, '--chardev', `socket,id=qmp,path=${qmpPath},server=on,wait=off`, '--monitor', 'chardev=qmp'], {stdio: ['ignore', 'ignore', 'pipe']})
		let errText = ''
		child.stderr?.on('data', (d) => (errText = (errText + d.toString()).slice(-600)))
		const exited = new Promise((resolve) => child.once('exit', resolve))
		child.once('error', (e) => {
			errText = e.code === 'ENOENT' ? 'qemu-storage-daemon isn’t installed. Install QEMU on this server.' : e.message
		})
		daemon = child
		exported.clear()
		for (let i = 0; i < 50; i++) {
			if (child.exitCode != null || child.signalCode) break
			if (await stat(qmpPath).catch(() => null)) break
			await sleep(100)
		}
		if (child.exitCode != null || child.signalCode || !(await stat(qmpPath).catch(() => null))) {
			daemon = null
			if (/Address already in use/i.test(errText)) throw new Error(`Something else on this server already uses port ${ports.nbd}, which disk sharing needs.`)
			throw new Error(errText.trim().split('\n').pop() || 'The disk sharing service didn’t start')
		}
		qmp = createQmp(qmpPath)
		exited.then(async () => {
			qmp?.close()
			qmp = null
			daemon = null
			exported.clear()
			if (serving && !stopping) {
				log(`[netboot] disk sharing stopped (${errText.trim().split('\n').pop() ?? ''}); starting it again`)
				await sleep(3000)
				if (serving && !stopping) await startDaemon().then(shareAll).catch((e) => log(`[netboot] disk sharing: ${e.message}`))
			}
		})
	}

	async function addExport(name, file, writable) {
		if (exported.has(name)) return
		if (!qmp) throw new Error('Disk sharing isn’t running')
		const node = `n${name.slice(-28)}`
		await qmp.run('blockdev-add', {driver: 'qcow2', 'node-name': node, 'read-only': !writable, file: {driver: 'file', filename: file}})
		await qmp.run('block-export-add', {type: 'nbd', id: node, 'node-name': node, name, writable})
		exported.add(name)
	}

	async function dropExport(name) {
		if (!exported.has(name) || !qmp) return exported.delete(name)
		const node = `n${name.slice(-28)}`
		await qmp.run('block-export-del', {id: node, mode: 'hard'}).catch(() => {})
		for (let i = 0; i < 50; i++) {
			try {
				await qmp.run('blockdev-del', {'node-name': node})
				break
			} catch {
				await sleep(100)
			}
		}
		exported.delete(name)
	}

	const baseExport = (v) => `img-${v.token}`
	const diskExport = (d) => `run-${d.token}`

	async function shareAll() {
		for (const img of state.images) for (const v of img.versions) await addExport(baseExport(v), join(versionDir(img.id, v.v), 'disk.qcow2'), false).catch((e) => log(`[netboot] ${img.name} v${v.v}: ${e.message}`))
		for (const d of state.disks) await addExport(diskExport(d), diskFile(d), true).catch((e) => log(`[netboot] disk ${d.mac}: ${e.message}`))
	}

	function startHttp() {
		return new Promise((resolve, reject) => {
			const server = http.createServer(async (req, res) => {
				if (await kept.handle(req, res).catch(() => (res.headersSent ? res.destroy() : res.writeHead(500).end(), true))) return
				if ((req.url ?? '').startsWith('/note/')) return void res.writeHead(noteFrom(req.url) ? 204 : 404).end()
				const m = /^\/loader\/(vmlinuz|loader\.img)$/.exec(req.url ?? '')
				if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) {
					res.writeHead(404, {'content-type': 'text/plain'}).end('Not found\n')
					return
				}
				if (!liveLoader) return void res.writeHead(503).end()
				const file = join(liveLoader, m[1])
				const st = await stat(file).catch(() => null)
				if (!st?.isFile()) return void res.writeHead(404).end()
				res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store'})
				if (req.method === 'HEAD') return void res.end()
				createReadStream(file).on('error', () => res.destroy()).pipe(res)
			})
			server.once('error', reject)
			server.listen(ports.http, '0.0.0.0', () => {
				server.removeListener('error', reject)
				httpServer = server
				resolve()
			})
		})
	}

	/** Start sharing (network boot turned on). Throws with a message when it can't. */
	async function startServing() {
		await load()
		if (serving) return
		stopping = false
		serving = true
		try {
			await ensureLoader()
			await startHttp()
			await startDaemon()
			await shareAll()
			ready = true
		} catch (e) {
			await stopServing()
			if (e?.code === 'EADDRINUSE') throw new Error(`Something else on this server already uses port ${e.port ?? ports.http}.`)
			throw e
		}
	}

	async function stopServing() {
		stopping = true
		serving = false
		ready = false
		qmp?.close()
		qmp = null
		if (daemon) {
			const d = daemon
			daemon = null
			// Wait for it to go, so its port is free for the next start.
			const gone = d.exitCode != null || d.signalCode ? Promise.resolve() : new Promise((r) => (d.once('exit', r), setTimeout(r, 3000).unref?.()))
			d.kill('SIGTERM')
			await gone
		}
		exported.clear()
		await new Promise((r) => (httpServer ? httpServer.close(() => r()) : r()))
		httpServer?.closeAllConnections?.()
		httpServer = null
	}

	// ---- boot scripts ----

	/**
	 * The start script for one computer: tftp name modc/run/<image>/<mac>.ipxe or
	 * modc/install/<image>/<mac>.ipxe. `who` says whether that computer is answered and its name.
	 */
	async function script(name, {serverIp, who}) {
		await load()
		const m = /^modc\/(run|install)\/([0-9a-f]{10})\/([0-9a-f]{12})\.ipxe$/.exec(name)
		if (!m || !serverIp) return null
		const [, mode, imageId, machex] = m
		const mac = machex.match(/../g).join(':')
		const allowed = who(mac)
		if (!allowed) return null
		const img = image(imageId)
		if (!img) return null
		// Asked before sharing is ready (the loader downloading, say) or while it isn't working: say so,
		// rather than "Not found".
		if (!serving) return messageScript(['Your own images are not being shared by this server right now.', 'In MODC, open Network boot to see why.'])
		if (!ready) return messageScript(['This server is still getting ready to share images.', 'Try again in a minute.'])
		try {
			return await scriptFor({mode, img, machex, mac, host: hostName(allowed.name, mac), serverIp})
		} catch (e) {
			log(`[netboot] ${img.name} for ${mac}: ${e?.message ?? e}`)
			return messageScript([`This server could not share ${menuLabel(img.name)}.`, 'In MODC, open Network boot to see why.'])
		}
	}

	async function scriptFor({mode, img, machex, mac, host, serverIp}) {
		const imageId = img.id
		if (mode === 'install') {
			const v = latest(img)
			await addExport(baseExport(v), join(versionDir(img.id, v.v), 'disk.qcow2'), false)
			return imageScript({serverIp, httpPort: ports.http, nbdPort: ports.nbd, exportName: baseExport(v), mode, name: host, id: token().slice(0, 16), label: img.name, firmware: img.firmware, args: v.args, console: consoleArgs})
		}
		let d = state.disks.find((x) => x.mac === machex && x.imageId === imageId)
		if (!d) {
			const v = latest(img)
			d = {mac: machex, imageId, v: v.v, token: token(), at: now()}
			await mkdir(disksDir, {recursive: true, mode: 0o700})
			await run('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', join(versionDir(img.id, v.v), 'disk.qcow2'), '-F', 'qcow2', diskFile(d)], {timeout: 60_000})
			state.disks.push(d)
			await save()
			log(`[netboot] ${mac} runs ${img.name} from this server`)
		}
		const v = img.versions.find((x) => x.v === d.v) ?? latest(img)
		await addExport(diskExport(d), diskFile(d), true)
		const id = d.token.slice(0, 16)
		return imageScript({serverIp, httpPort: ports.http, nbdPort: ports.nbd, exportName: diskExport(d), mode, name: host, id, label: img.name, firmware: img.firmware, args: v.args, console: consoleArgs, note: true, loaderKernel: ownKernelBad(id)})
	}

	// ---- publishing ----

	// The loader's kernel and start-up: downloaded once per release, checked, kept. Each release has
	// its own folder (older servers kept one in the loader folder itself). A server that holds an older
	// release keeps starting computers with it while the new one downloads, then switches; if the
	// download fails it keeps the old one. Only a server with no loader at all waits for it.
	const releaseName = /^[\w.-]{1,64}$/
	async function validIn(dir) {
		const sums = parseSums(await readFile(join(dir, 'SHA256SUMS'), 'utf8').catch(() => ''))
		for (const f of loader.files) {
			const want = loader.sha256?.[f] ?? sums[f]
			const buf = want ? await readFile(join(dir, f)).catch(() => null) : null
			if (!buf || sha256(buf) !== want) return false
		}
		return true
	}
	async function ensureLoader() {
		await mkdir(loaderDir, {recursive: true, mode: 0o755})
		const want = loader.release && releaseName.test(loader.release) ? loader.release : null
		const held = (await readFile(join(loaderDir, 'RELEASE'), 'utf8').catch(() => '')).trim()
		if (want && held === want && (await validIn(join(loaderDir, want)))) {
			liveLoader = join(loaderDir, want)
			return
		}
		// What there is to start computers with now.
		if (held && releaseName.test(held) && (await validIn(join(loaderDir, held)))) liveLoader = join(loaderDir, held)
		else if (await validIn(loaderDir)) liveLoader = loaderDir
		else liveLoader = null
		if (liveLoader && (!want || !loader.base)) return
		if (!loader.base) throw new Error('The network boot loader isn’t on this server')
		const target = want ? join(loaderDir, want) : loaderDir
		const fetching = download(target).then(async () => {
			const old = liveLoader
			liveLoader = target
			if (want) await writeAtomic(join(loaderDir, 'RELEASE'), `${want}\n`, {mode: 0o644})
			if (old && old !== target) log(`[netboot] loader ${want ?? ''} is ready`)
			if (old === loaderDir && target !== loaderDir) for (const f of [...loader.files, 'SHA256SUMS']) await rm(join(loaderDir, f), {force: true})
			else if (old && old !== target) await rm(old, {recursive: true, force: true})
		})
		if (!liveLoader) return fetching
		loaderUpgrade = fetching
			.catch((e) => log(`[netboot] keeping the loader already here: ${want} didn’t download (${e?.message ?? e})`))
			.finally(() => (loaderUpgrade = null))
	}
	async function download(dir) {
		await mkdir(dir, {recursive: true, mode: 0o755})
		if (!loader.base) throw new Error('The network boot loader isn’t on this server')
		const get = async (name) => {
			const res = await fetchImpl(`${loader.base}/${name}`, {redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000)})
			if (!res.ok) throw new Error(`The network boot loader didn’t download (${res.status})`)
			const buf = Buffer.from(await res.arrayBuffer())
			if (buf.length > loader.maxBytes) throw new Error('The network boot loader is bigger than expected')
			return buf
		}
		const sumsText = (await get('SHA256SUMS')).toString('utf8')
		const sums = parseSums(sumsText)
		const got = {}
		for (const f of loader.files) {
			const want = loader.sha256?.[f] ?? sums[f]
			if (!want) throw new Error(`The loader release doesn’t list ${f}`)
			const buf = await get(f)
			if (sha256(buf) !== want) throw new Error(`The loader’s ${f} doesn’t match its checksum`)
			got[f] = buf
		}
		for (const f of loader.files) await writeAtomic(join(dir, f), got[f], {mode: 0o644})
		await writeAtomic(join(dir, 'SHA256SUMS'), sumsText, {mode: 0o644})
	}

	// The machine's own kernel arguments, when its guest agent can say (nice to have, not needed).
	async function guestArgs(agent) {
		try {
			const started = await Promise.race([agent.exec({path: '/bin/cat', args: ['/proc/cmdline']}), sleep(10_000).then(() => null)])
			if (!started?.pid) return []
			for (let i = 0; i < 20; i++) {
				const r = await agent.status(started.pid)
				if (r?.exited) return safeArgs(r.out)
				await sleep(250)
			}
		} catch {
			/* no agent, or it can't run commands: fine */
		}
		return []
	}

	function setJob(patch) {
		job = {...job, ...patch}
	}

	async function publishJob({machineId, imageId, name}) {
		const src = await machineSource(machineId)
		const img = imageId ? image(imageId) : null
		const id = img?.id ?? rb(5).toString('hex')
		const v = (img ? latest(img).v : 0) + 1
		const dir = versionDir(id, v)
		const part = `${dir}.part`
		await rm(part, {recursive: true, force: true})
		await mkdir(part, {recursive: true, mode: 0o755})
		let restart = false
		try {
			let args = img ? latest(img).args : []
			let os = img?.os ?? ''
			const vmState = await src.state()
			if (vmState === 'running') {
				if (src.agent) {
					const seen = await guestArgs(src.agent)
					if (seen.length) args = seen
					const info = await Promise.race([src.agent.osInfo?.().catch(() => null), sleep(5000).then(() => null)])
					const pretty = String(info?.['pretty-name'] ?? info?.name ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 60)
					if (pretty) os = pretty
				}
				setJob({phase: 'stopping', message: `Shutting down ${src.name} to copy its disk`})
				restart = true
				await src.shutdown()
				const until = now() + waitMs.shutdown
				while ((await src.state()) !== 'stopped') {
					if (now() > until) throw new RpcError('GATEWAY_TIMEOUT', `${src.name} didn’t shut down. Shut it down yourself and publish again.`)
					await sleep(waitMs.poll)
				}
			} else if (vmState !== 'stopped') throw new RpcError('PRECONDITION_FAILED', `${src.name} is ${vmState}. Publish it when it’s running or shut down.`)
			setJob({phase: 'copying', message: 'Copying its disk'})
			await run('qemu-img', ['convert', '-O', 'qcow2', src.disk.file, join(part, 'disk.qcow2')], {timeout: 6 * 60 * 60_000})
			await rm(dir, {recursive: true, force: true})
			await rename(part, dir)
			const entry = {v, at: now(), token: token(), args}
			if (img) {
				img.versions.push(entry)
				img.os = os
				img.firmware = src.firmware === 'bios' ? 'bios' : 'efi'
			} else state.images.push({id, name, machineId, os, firmware: src.firmware === 'bios' ? 'bios' : 'efi', versions: [entry]})
			await save()
			await pruneVersions(id)
			if (serving) await addExport(baseExport(entry), join(dir, 'disk.qcow2'), false).catch((e) => log(`[netboot] ${e.message}`))
			if (restart) setJob({imageId: id, phase: 'starting', message: `Starting ${src.name} again`})
		} catch (e) {
			await rm(part, {recursive: true, force: true})
			throw e
		} finally {
			if (restart && (await src.state().catch(() => null)) === 'stopped') await src.start().catch((e) => log(`[netboot] start ${src.name}: ${e.message}`))
		}
	}

	async function publish(input = {}) {
		await load()
		if (!machineSource) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines aren’t available on this server')
		if (job && !job.done) throw new RpcError('CONFLICT', 'An image is already being published')
		const machineId = String(input.machineId ?? '')
		const img = input.imageId ? image(input.imageId) : null
		if (input.imageId && !img) throw new RpcError('NOT_FOUND', 'That image is gone')
		const name = String(input.name ?? img?.name ?? '').trim()
		if (!img && !NAME.test(name)) throw new RpcError('BAD_REQUEST', 'Give the image a name of up to 40 letters and numbers')
		if (!img && state.images.some((i) => i.name.toLowerCase() === name.toLowerCase())) throw new RpcError('CONFLICT', 'There’s already an image with that name')
		const ticket = token()
		job = {ticket, machineId, imageId: img?.id ?? null, name: img?.name ?? name, phase: 'starting', message: 'Starting', at: now(), done: false, error: null}
		publishJob({machineId, imageId: img?.id, name})
			.then(() => {
				if (job?.ticket === ticket) setJob({done: true, phase: 'done', message: 'Published'})
			})
			.catch((e) => {
				if (job?.ticket === ticket) setJob({done: true, phase: 'failed', error: String(e?.message ?? e)})
				log(`[netboot] publish: ${e?.message ?? e}`)
			})
		return status()
	}

	// Keep the newest version and any version a computer's own disk still builds on.
	async function pruneVersions(id) {
		const img = image(id)
		if (!img) return
		const keep = new Set([latest(img).v, ...state.disks.filter((d) => d.imageId === id).map((d) => d.v)])
		const gone = img.versions.filter((v) => !keep.has(v.v))
		img.versions = img.versions.filter((v) => keep.has(v.v))
		for (const v of gone) {
			await dropExport(baseExport(v)).catch(() => {})
			await rm(versionDir(id, v.v), {recursive: true, force: true})
		}
		if (gone.length) await save()
	}

	async function remove(input = {}) {
		await load()
		const img = image(String(input.imageId ?? ''))
		if (!img) throw new RpcError('NOT_FOUND', 'That image is gone')
		if (job && !job.done && job.imageId === img.id) throw new RpcError('CONFLICT', 'That image is being published')
		for (const d of state.disks.filter((x) => x.imageId === img.id)) await forgetDisk(d)
		for (const v of img.versions) await dropExport(baseExport(v)).catch(() => {})
		state.images = state.images.filter((i) => i !== img)
		await save()
		await rm(join(root, img.id), {recursive: true, force: true})
		return status()
	}

	async function forgetDisk(d) {
		await dropExport(diskExport(d)).catch(() => {})
		state.disks = state.disks.filter((x) => x !== d)
		await save()
		await rm(diskFile(d), {force: true})
	}

	/** Delete one computer's own layer: its next start from the server is fresh, on the newest version. */
	async function resetDisk(input = {}) {
		await load()
		const mac = String(input.mac ?? '')
			.toLowerCase()
			.replace(/[^0-9a-f]/g, '')
		const d = state.disks.find((x) => x.mac === mac && x.imageId === input.imageId)
		if (!d) throw new RpcError('NOT_FOUND', 'That computer has no disk on this server for that image')
		await forgetDisk(d)
		await pruneVersions(d.imageId)
		return status()
	}

	// Save as a machine: a computer's disk on this server (it ran an image from here) becomes a new
	// machine here, for keeps: use it on the server, change it, and push it to the network again.
	// Its disk stops being shared while it's copied, so the copy is whole; then it's shared again.
	let saving = null // {mac, imageId, name, phase, done, error}
	async function saveDisk(input = {}) {
		await load()
		if (!machineSink) throw new RpcError('PRECONDITION_FAILED', 'Virtual machines aren’t available on this server')
		if (saving && !saving.done) throw new RpcError('CONFLICT', 'A computer’s disk is already being saved')
		const mac = String(input.mac ?? '')
			.toLowerCase()
			.replace(/[^0-9a-f]/g, '')
		const d = state.disks.find((x) => x.mac === mac && x.imageId === input.imageId)
		if (!d) throw new RpcError('NOT_FOUND', 'That computer has no disk on this server for that image')
		const name = String(input.name ?? '').trim()
		if (!name || [...name].length > 64) throw new RpcError('BAD_REQUEST', 'Give the machine a name of up to 64 characters')
		const ticket = token()
		saving = {ticket, mac: d.mac.match(/../g).join(':'), imageId: d.imageId, name, phase: 'copying', done: false, error: null}
		const set = (patch) => saving?.ticket === ticket && Object.assign(saving, patch)
		saveJob(d, name)
			.then(() => set({phase: 'done', done: true}))
			.catch((e) => {
				set({phase: 'failed', done: true, error: String(e?.message ?? e)})
				log(`[netboot] save ${d.mac} as ${name}: ${e?.message ?? e}`)
			})
		return status()
	}
	async function saveJob(d, name) {
		const img = image(d.imageId)
		const tmp = join(disksDir, `${d.mac}-${d.imageId}.save-${token().slice(0, 8)}.qcow2`)
		const name_ = diskExport(d)
		const shared = exported.has(name_)
		try {
			await dropExport(name_)
			// Standalone: the image it was built on is folded in.
			await run('qemu-img', ['convert', '-O', 'qcow2', diskFile(d), tmp], {timeout: 12 * 60 * 60_000})
		} catch (e) {
			await rm(tmp, {force: true}).catch(() => {})
			throw e
		} finally {
			if (shared && serving && qmp) await addExport(name_, diskFile(d), true).catch((e) => log(`[netboot] disk ${d.mac}: ${e.message}`))
		}
		try {
			await machineSink({name, firmware: img?.firmware ?? 'efi', file: tmp, like: img?.machineId ?? null})
		} catch (e) {
			await rm(tmp, {force: true}).catch(() => {})
			throw e
		}
	}

	async function rename_(input = {}) {
		await load()
		const img = image(String(input.imageId ?? ''))
		if (!img) throw new RpcError('NOT_FOUND', 'That image is gone')
		const name = String(input.name ?? '').trim()
		if (!NAME.test(name)) throw new RpcError('BAD_REQUEST', 'Give the image a name of up to 40 letters and numbers')
		img.name = name
		await save()
		return status()
	}

	const sizeOf = async (file) => (await stat(file).catch(() => null))?.blocks * 512 || 0

	async function status() {
		await load()
		const images = []
		for (const img of state.images) {
			const v = latest(img)
			images.push({
				id: img.id,
				name: img.name,
				machineId: img.machineId,
				os: img.os,
				firmware: img.firmware,
				version: v.v,
				publishedAt: v.at,
				bytes: await sizeOf(join(versionDir(img.id, v.v), 'disk.qcow2')),
			})
		}
		const disks = []
		for (const d of state.disks) {
			const img = image(d.imageId)
			disks.push({mac: d.mac.match(/../g).join(':'), imageId: d.imageId, version: d.v, behind: img ? latest(img).v > d.v : false, at: d.at, bytes: await sizeOf(diskFile(d))})
		}
		return {images, disks, job: job && {...job, ticket: undefined}, saving: saving && {...saving, ticket: undefined}, serving, ports, kept: await kept.status()}
	}

	/** Menu entries: id, label, firmware. */
	const menuImages = () => state.images.map((i) => ({id: i.id, name: menuLabel(i.name), firmware: i.firmware}))

	/** Files nobody points at any more, left by a stop part way through. */
	async function sweep() {
		await load()
		for (const id of await readdir(root).catch(() => [])) {
			if (!image(id)) {
				if (job && !job.done) continue
				await rm(join(root, id), {recursive: true, force: true})
				continue
			}
			for (const v of await readdir(join(root, id)).catch(() => [])) if (v.endsWith('.part') && !(job && !job.done)) await rm(join(root, id, v), {recursive: true, force: true})
		}
	}

	return {load, status, publish, remove, rename: rename_, resetDisk, saveDisk, startServing, stopServing, script, menuImages, sweep, ports, isServing: () => serving, clearKept: async () => (await kept.clear(), status()), keptSettled: () => kept.settled(), loaderSettled: () => loaderUpgrade ?? Promise.resolve()}
}
