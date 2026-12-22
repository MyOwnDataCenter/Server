import {execFile} from 'node:child_process'
import {open} from 'node:fs/promises'
import {promisify} from 'node:util'
import YAML from 'yaml'
import {retryLink} from './transferRules.mjs'

const exec = promisify(execFile)

export const MOVE_CHUNK = 256 * 1024
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}$/

export function appMoveId(value) {
	const id = String(value ?? '')
	if (!APP_ID.test(id) || id.includes('..')) return null
	return id
}

export function composeFacts(text) {
	let doc = {}
	try {
		doc = YAML.parse(String(text ?? '')) ?? {}
	} catch {
		doc = {}
	}
	const named = []
	const binds = []
	for (const svc of Object.values(doc.services ?? {})) {
		for (const volume of svc?.volumes ?? []) {
			let src = null
			if (typeof volume === 'string') src = volume.split(':')[0]
			else if (volume && typeof volume === 'object' && volume.type !== 'tmpfs') src = volume.source
			if (!src || typeof src !== 'string') continue
			if (src.startsWith('/') || src.startsWith('.') || src.startsWith('~') || src.startsWith('$') || src.includes('${')) binds.push(src)
			else if (VOLUME.test(src)) named.push(src)
		}
	}
	return {named: [...new Set(named)], binds}
}

export function outsideBinds(binds, appDir) {
	const root = String(appDir ?? '').replace(/\/+$/, '')
	return [...new Set(binds.filter((src) => {
		if (!src || src.includes('${') || src.startsWith('.') || src.startsWith('$')) return false
		const abs = src.startsWith('/') ? src.replace(/\/+$/, '') : ''
		if (!abs) return false
		return abs !== root && !abs.startsWith(`${root}/`)
	}))]
}

export function envForArchive(composeText, env, appDir) {
	const root = String(appDir ?? '').replace(/\/+$/, '')
	const keys = new Set([...String(composeText).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]))
	const out = {}
	for (const key of keys) {
		if (key === 'APP_DATA_DIR' || key === 'APP_DATA_ROOT') continue
		const value = env?.[key]
		if (typeof value !== 'string' || value.length > 2000 || value.includes('\n') || value.includes('\0')) continue
		if (root && (value === root || value.startsWith(`${root}/`))) out[key] = `__APP__${value.slice(root.length)}`
		else if (!value.startsWith('/')) out[key] = value
	}
	return out
}

export function loopbackPort(text) {
	const match = String(text ?? '').match(/127\.0\.0\.1:(\d+):/)
	const port = Number(match?.[1])
	return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

export function unsafeArchiveMember(name, appId) {
	const norm = String(name ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
	if (!norm || norm.startsWith('/') || norm.includes('\\') || norm.split('/').includes('..')) return true
	if (norm === 'record.json' || norm === 'env.json') return false
	if (norm === appId || norm.startsWith(`${appId}/`)) return false
	if (norm === 'volumes') return false
	if (norm.startsWith('volumes/')) return !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,64}\.tar$/.test(norm.slice('volumes/'.length))
	return true
}

export async function assertArchiveSafe(file, appId, run = exec) {
	const {stdout} = await run('tar', ['-tzf', file], {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024})
	for (const line of String(stdout).split('\n')) {
		if (line && unsafeArchiveMember(line, appId)) throw new Error('That archive isn’t safe')
	}
}

export async function packArchive({file, appDirParent, appId, stage, run = exec}) {
	const args = ['-czf', file, '-C', appDirParent, appId]
	const extra = []
	for (const name of ['record.json', 'env.json', 'volumes']) extra.push(name)
	args.push('-C', stage, ...extra)
	await run('tar', args, {maxBuffer: 1024 * 1024})
}

export function tarReadDenied(error) {
	const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`
	return /permission denied/i.test(String(text))
}

export async function packOwnedArchive({file, appDirParent, appId, stage, run = exec, unshare, onDenied}) {
	try {
		await packArchive({file, appDirParent, appId, stage, run})
		return false
	} catch (error) {
		if (!unshare || !tarReadDenied(error)) throw error
		if (onDenied) await onDenied()
		await packArchive({
			file,
			appDirParent,
			appId,
			stage,
			run: (cmd, args, opts) => unshare(cmd, ['--numeric-owner', ...args], opts),
		})
		return true
	}
}

export async function archiveOwnerMode(file, run = exec) {
	try {
		const {stdout} = await run('tar', ['-xOf', file, 'record.json'], {encoding: 'utf8', maxBuffer: 1024 * 1024})
		const record = JSON.parse(String(stdout ?? ''))
		return record?.archiveOwners === 'podman-namespace' ? 'podman-namespace' : ''
	} catch {
		return ''
	}
}

export async function unpackArchive({file, destParent, appId, run = exec}) {
	await assertArchiveSafe(file, appId, run)
	await run('tar', ['-xzf', file, '-C', destParent], {maxBuffer: 1024 * 1024})
}

export async function readChunk(file, offset, length) {
	const fh = await open(file, 'r')
	try {
		const buf = Buffer.alloc(length)
		const {bytesRead} = await fh.read(buf, 0, length, offset)
		return {data: buf.subarray(0, bytesRead).toString('base64'), bytes: bytesRead}
	} finally {
		await fh.close()
	}
}

export async function writeChunk(file, offset, data) {
	const buf = Buffer.from(String(data ?? ''), 'base64')
	const fh = await open(file, 'a+')
	try {
		await fh.write(buf, 0, buf.length, offset)
	} finally {
		await fh.close()
	}
}

export async function relayFile({size, read, write, onBytes, now, sleep}) {
	const total = Number(size) || 0
	if (total < 1) throw new Error('That copy has no files')
	const again = (run) => retryLink(run, {...(now ? {now} : {}), ...(sleep ? {sleep} : {})})
	let offset = 0
	let reported = 0
	if (onBytes) await onBytes(0, total)
	while (offset < total) {
		const length = Math.min(MOVE_CHUNK, total - offset)
		const chunk = await again(() => read(offset, length))
		if (!chunk?.bytes) throw new Error('The copy stopped early')
		await again(() => write(offset, chunk.data))
		offset += chunk.bytes
		if (onBytes && (offset === total || offset - reported >= 1024 * 1024)) {
			reported = offset
			await onBytes(offset, total)
		}
	}
}
