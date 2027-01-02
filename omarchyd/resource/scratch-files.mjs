import {execFile, spawn} from 'node:child_process'
import {createReadStream, createWriteStream} from 'node:fs'
import {mkdir, open, readFile, rename, rm, stat, writeFile} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {lstat, realpath} from 'node:fs/promises'
import {promisify} from 'node:util'

import {RpcError} from '../rpc.mjs'

const exec = promisify(execFile)
const HELPER = '/usr/local/libexec/omarchy-server/helper.mjs'
export const SCRATCH_CHUNK = 256 * 1024
const SAFE_NAME = /^[A-Za-z0-9._-]{1,180}$/

function scratchName(name) {
	const file = basename(String(name ?? ''))
	if (!SAFE_NAME.test(file)) throw new RpcError('BAD_REQUEST', 'That scratch file name isn’t valid.')
	return file
}

function sudoWithInput(args, input) {
	return new Promise((resolve, reject) => {
		const child = spawn('sudo', args, {stdio: ['pipe', 'pipe', 'pipe']})
		let stderr = ''
		child.stderr.on('data', (chunk) => {
			stderr += chunk
		})
		child.stdin.on('error', () => {})
		child.on('error', reject)
		const timer = setTimeout(() => {
			child.kill('SIGTERM')
			reject(new Error('sudo timed out'))
		}, 30_000)
		child.on('close', (code) => {
			clearTimeout(timer)
			if (code === 0) resolve('')
			else reject(new Error(stderr.trim() || `sudo exited ${code}`))
		})
		child.stdin.end(input)
	})
}

function unescapeMount(value) {
	return String(value ?? '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
}

async function mountedSource(mountpoint) {
	const text = await readFile('/proc/mounts', 'utf8').catch(() => '')
	for (const line of text.split('\n')) {
		const [dev, point] = line.split(' ')
		if (unescapeMount(point) === mountpoint) return unescapeMount(dev)
	}
	return ''
}

function scratchFolder(folder) {
	const text = String(folder ?? '').trim()
	if (!text) return ''
	if (text.includes('\0') || text.startsWith('/') || text.split('/').some((part) => !part || part === '.' || part === '..')) {
		throw new RpcError('BAD_REQUEST', 'Enter a valid NAS folder for scratch.')
	}
	return text
}

async function safeScratchDir(mountpoint, folder) {
	const dir = folder ? join(mountpoint, folder) : mountpoint
	const checkLinks = async () => {
		let current = mountpoint
		for (const part of folder ? folder.split('/') : []) {
			current = join(current, part)
			const st = await lstat(current).catch(() => null)
			if (st?.isSymbolicLink()) throw new RpcError('PRECONDITION_FAILED', 'Scratch can’t use a link for the NAS folder.')
		}
	}
	await checkLinks()
	await mkdir(dir, {recursive: true, mode: 0o700})
	await checkLinks()
	const root = await realpath(mountpoint)
	const target = await realpath(dir)
	if (target !== root && !target.startsWith(`${root}/`)) throw new RpcError('PRECONDITION_FAILED', 'Scratch can’t use a link for the NAS folder.')
	return dir
}

async function helperMount({place, password, dataDir, run}) {
	const mountpoint = join(dataDir, 'scratch-nas')
	const folder = scratchFolder(place.folder)
	const dir = folder ? join(mountpoint, folder) : mountpoint
	const source = `//${place.host}/${place.share}`
	const call = async (args, input) => {
		if (run) await run('sudo', args, input === undefined ? undefined : {input})
		else if (input === undefined) await exec('sudo', args, {timeout: 30_000})
		else await sudoWithInput(args, input)
	}
	try {
		const current = await mountedSource(mountpoint)
		if (current === source) return safeScratchDir(mountpoint, folder)
		if (current) await call(['-n', HELPER, 'scratch-nas-umount', mountpoint, dataDir])
		await mkdir(mountpoint, {recursive: true, mode: 0o700})
		await call(['-n', HELPER, 'scratch-nas-mount', place.host, place.share, place.folder || '', mountpoint, dataDir, place.username || ''], `${password ?? ''}\n`)
	} catch (error) {
		throw new RpcError('PRECONDITION_FAILED', 'This server can’t mount the NAS scratch place. Run the installer again.')
	}
	if ((await mountedSource(mountpoint)) !== source && (await mountedSource(mountpoint)) !== '') {
		throw new RpcError('PRECONDITION_FAILED', 'This server can’t mount the NAS scratch place. Run the installer again.')
	}
	return safeScratchDir(mountpoint, folder)
}

export async function mountNasScratch(input) {
	return helperMount(input)
}

function joinedScratch({place, connector}) {
	const folder = place.path
	const call = async (verb, args = {}, timeout = 60_000) => {
		if (!connector?.call) throw new RpcError('PRECONDITION_FAILED', 'That computer can’t receive scratch files.')
		try {
			return await connector.call(place.computerId, verb, {folder, ...args}, timeout)
		} catch (error) {
			if (/Unknown action|doesn’t know|doesn't know/i.test(String(error?.message ?? error))) {
				throw new RpcError('PRECONDITION_FAILED', 'That computer needs a connector update before it can hold scratch files.')
			}
			throw error
		}
	}
	return {
		kind: 'joined',
		folder,
		async writeChunk(name, offset, data) {
			const buf = Buffer.from(data)
			let at = 0
			while (at < buf.length) {
				const slice = buf.subarray(at, at + SCRATCH_CHUNK)
				await call('scratch-write', {name: scratchName(name), offset: offset + at, data: slice.toString('base64')})
				at += slice.length
			}
		},
		async readChunk(name, offset, length) {
			const row = await call('scratch-read', {name: scratchName(name), offset, length})
			return Buffer.from(String(row?.data ?? ''), 'base64')
		},
		async stat(name) {
			const row = await call('scratch-stat', {name: scratchName(name)})
			return Number(row?.size) || 0
		},
		async putFile(name, localPath) {
			const file = scratchName(name)
			const fh = await open(localPath, 'r')
			try {
				const size = (await fh.stat()).size
				let offset = 0
				while (offset < size) {
					const buf = Buffer.alloc(Math.min(SCRATCH_CHUNK, size - offset))
					const {bytesRead} = await fh.read(buf, 0, buf.length, offset)
					if (!bytesRead) break
					await this.writeChunk(file, offset, buf.subarray(0, bytesRead))
					offset += bytesRead
				}
			} finally {
				await fh.close()
			}
		},
		async getFile(name, localPath) {
			const file = scratchName(name)
			const size = await this.stat(file)
			const link = await lstat(localPath).catch(() => null)
			const dest = link?.isSymbolicLink() ? await realpath(localPath) : localPath
			const part = `${dest}.part`
			const out = await open(part, 'w', 0o600)
			try {
				let offset = 0
				while (offset < size) {
					const chunk = await this.readChunk(file, offset, Math.min(SCRATCH_CHUNK, size - offset))
					if (!chunk.length) throw new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
					await out.write(chunk, 0, chunk.length, offset)
					offset += chunk.length
				}
				if (offset !== size) throw new RpcError('BAD_GATEWAY', 'The scratch copy stopped early.')
			} catch (error) {
				await out.close()
				await rm(part, {force: true})
				throw error
			}
			await out.close()
			await rename(part, dest)
		},
		async convert(src, dest, diskSizeGb) {
			await call('scratch-convert', {src: scratchName(src), dest: scratchName(dest), diskSizeGb: Number(diskSizeGb) || 0}, 6 * 60 * 60_000 + 5 * 60_000)
		},
		async scrub(name, sharePath) {
			await call('scratch-scrub', {name: scratchName(name), ...(sharePath ? {sharePath} : {})}, 60 * 60_000)
		},
		async remove(name) {
			await call('scratch-delete', {name: scratchName(name)}).catch(() => {})
		},
	}
}

export async function openScratchWork({place, password, dataDir, connector, mountNas, run}) {
	if (!place || place.kind === 'none') return null
	if (place.kind === 'server') {
		if (typeof place.path !== 'string' || !place.path.startsWith('/')) throw new RpcError('PRECONDITION_FAILED', 'Choose a folder on this server for scratch.')
		await mkdir(place.path, {recursive: true, mode: 0o700})
		return {kind: 'local', dir: place.path}
	}
	if (place.kind === 'nas') {
		const dir = await (mountNas ?? mountNasScratch)({place, password, dataDir, run})
		if (!dir) throw new RpcError('PRECONDITION_FAILED', 'This server can’t mount the NAS scratch place.')
		return {kind: 'local', dir}
	}
	if (place.kind === 'joined') {
		if (!place.computerId || typeof place.path !== 'string' || !place.path.startsWith('/')) {
			throw new RpcError('PRECONDITION_FAILED', 'Choose a joined computer and a folder on it for scratch.')
		}
		return joinedScratch({place, connector})
	}
	return null
}

export async function publishScratchFile({place, password, localPath, name, dataDir, putJoined, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server') return localPath
	const file = name || basename(localPath)
	if (place.kind === 'nas') {
		const auth = join(dataDir, 'resource-scratch-smb.auth')
		await writeFile(auth, `username=${place.username}\npassword=${password}\n`, {mode: 0o600})
		const remote = place.folder ? `${place.folder}/${file}` : file
		const args = [`//${place.host}/${place.share}`, '-A', auth, '-c', `put ${localPath} ${remote}`]
		if (run) await run('smbclient', args)
		else await exec('smbclient', args, {timeout: 60_000})
		return remote
	}
	if (place.kind === 'joined') {
		const work = joinedScratch({place, connector: {call: async (_id, verb, args) => {
			if (verb !== 'scratch-write') throw new Error(verb)
			await putJoined(place.computerId, join(place.path, args.name), Buffer.from(String(args.data ?? ''), 'base64'))
			return {ok: true}
		}}})
		await work.putFile(file, localPath)
		return join(place.path, file)
	}
	return localPath
}

export async function ensureScratchDir(place) {
	if (place?.kind === 'server' && place.path) await mkdir(place.path, {recursive: true, mode: 0o700})
}

export async function deleteScratchFile({place, password, name, dataDir, dropJoined, run}) {
	if (!place || place.kind === 'none' || place.kind === 'server' || !name) return
	if (place.kind === 'nas') {
		const auth = join(dataDir, 'resource-scratch-smb.auth')
		await writeFile(auth, `username=${place.username}\npassword=${password}\n`, {mode: 0o600})
		const remote = place.folder ? `${place.folder}/${name}` : name
		const args = [`//${place.host}/${place.share}`, '-A', auth, '-c', `del ${remote}`]
		if (run) await run('smbclient', args)
		else await exec('smbclient', args, {timeout: 60_000})
		return
	}
	if (place.kind === 'joined' && dropJoined) await dropJoined(place.computerId, join(place.path, name))
}

export async function copyAcross(from, to) {
	await mkdir(join(to, '..'), {recursive: true, mode: 0o700}).catch(() => {})
	await new Promise((resolve, reject) => {
		const input = createReadStream(from)
		const output = createWriteStream(to, {mode: 0o600})
		input.on('error', reject)
		output.on('error', reject)
		output.on('finish', resolve)
		input.pipe(output)
	})
}

export async function removeLocal(path) {
	await rm(path, {force: true}).catch(() => {})
}

export async function fileSize(path) {
	return (await stat(path)).size
}
