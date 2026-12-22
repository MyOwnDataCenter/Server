import {execFile} from 'node:child_process'
import {listHostUsb} from './usb.mjs'
import {relayFile, readChunk, writeChunk} from './appMove.mjs'
import {constants} from 'node:fs'
import {access, lstat, readdir, realpath, rm, rmdir, stat, statfs} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import YAML from 'yaml'

const exec = promisify(execFile)

function cleanPath(value) {
	return String(value ?? '').replace(/\/+$/, '')
}

function typed(destinations, id) {
	const value = destinations?.[id]
	return typeof value === 'string' ? value.trim() : ''
}

function numberOrNull(value) {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function hex4(value) {
	return typeof value === 'string' && /^[0-9a-f]{4}$/i.test(value) ? value : ''
}

export function usbFields(row) {
	const vendorId = hex4(row?.vendorId)
	const productId = hex4(row?.productId)
	if (!vendorId || !productId) return {}
	const serial = typeof row?.serial === 'string' && row.serial && !row.serial.includes('\0') && !row.serial.includes('\n') ? row.serial : ''
	return {vendorId, productId, ...(serial ? {serial} : {})}
}

export function deviceReport(id, deviceId, listed) {
	const found = (listed ?? []).find((device) => device?.id && device.id === deviceId)
	return {id, present: !!found, ...usbFields(found)}
}

function placeReady(place) {
	return !!place && place.exists === true && place.directory === true && place.refused !== true && typeof place.resolved === 'string' && place.resolved.startsWith('/')
}

export function storagePlan({choice, items = [], destinations = {}, places = {}, sizes = {}, devices = {}, reads = {}} = {}) {
	if (choice === 'start') return {ready: true, rows: [], attachments: []}
	const rows = []
	const attachments = []
	let ready = choice === 'copy' || choice === 'relocate'
	if (!ready) return {ready: false, rows, attachments}
	for (const item of items) {
		if (choice === 'copy' && (item?.kind !== 'folder' || item.copyable === false)) {
			ready = false
			rows.push({id: item?.id, ready: false, bytes: null, freeBytes: null, reason: 'Copy the files is only for folders.'})
			continue
		}
		const dest = typed(destinations, item?.id)
		const bytes = choice === 'copy' && item?.kind === 'folder' ? numberOrNull(sizes?.[item.id]) : null
		if (!dest) {
			ready = false
			rows.push({id: item?.id, ready: false, bytes, freeBytes: null, reason: ''})
			continue
		}
		if (item?.kind === 'usb') {
			const present = devices?.[item.id]?.present === true
			if (!present) ready = false
			rows.push({id: item.id, ready: present, bytes: null, freeBytes: null, reason: present ? '' : 'That device isn’t on the new computer yet.'})
			if (present) attachments.push({id: item.id, device: dest, ...usbFields(devices?.[item.id])})
			continue
		}
		const place = places?.[item.id]
		const freeBytes = numberOrNull(place?.freeBytes)
		const ok = placeReady(place)
		let rowReady = ok
		let reason = ''
		if (!place || place.exists !== true) reason = 'That folder isn’t on the new computer yet.'
		else if (place.directory !== true) reason = 'That path isn’t a folder.'
		else if (place.refused === true) reason = 'That folder isn’t one an app can use.'
		else if (!ok) reason = 'That folder isn’t on the new computer yet.'
		if (choice === 'copy') {
			if (reads?.[item.id] === false) {
				rowReady = false
				reason = reason || 'The old folder can’t be read.'
			}
			if (ok && place?.writable === false) {
				rowReady = false
				reason = reason ? `${reason} You can’t save files in that folder.` : 'You can’t save files in that folder.'
			}
			if (bytes == null) {
				rowReady = false
				reason = reason || 'The size of the old folder isn’t known yet.'
			} else if (ok && (freeBytes == null || freeBytes < bytes)) {
				rowReady = false
				reason = reason || 'The new folder needs more free space.'
			}
		}
		if (!rowReady) ready = false
		rows.push({id: item.id, ready: rowReady, bytes, freeBytes, reason})
		if (rowReady) attachments.push({id: item.id, path: place.resolved})
	}
	return {ready, rows, attachments}
}

function lentId(lent, value) {
	const path = cleanPath(value)
	if (!path) return ''
	for (const item of lent ?? []) {
		if (item?.kind === 'usb') continue
		if (cleanPath(item?.path) === path) return item.id
	}
	return ''
}

function cleanBase(value) {
	const base = cleanPath(value)
	return base && base !== '/' ? base : ''
}

function coversPath(base, path) {
	return !!base && !!path && (path === base || path.startsWith(`${base}/`))
}

export function keptRecordPaths({folders, libraries, oldDir, newDir, choice, lent, attachments} = {}) {
	const old = cleanPath(oldDir)
	const next = cleanPath(newDir)
	const attached = new Map((attachments ?? []).filter((item) => typeof item?.path === 'string' && item.path.startsWith('/')).map((item) => [item.id, item.path]))
	const owners = new Set(choice === 'start' ? detachedVariables(folders, libraries, lent) : [])
	const mapValues = (record, keyName) => {
		const out = {}
		for (const [key, value] of Object.entries(record ?? {})) {
			if (typeof value !== 'string') continue
			const path = cleanPath(value)
			if (old && (path === old || path.startsWith(`${old}/`))) {
				out[key] = `${next}${path.slice(old.length)}`
				continue
			}
			const id = lentId(lent, path)
			const ownerName = keyName === 'libraries' ? key : `FOLDER_${String(key).toUpperCase()}`
			if (owners.has(ownerName)) {
				if (keyName === 'libraries') out[key] = 'off'
				continue
			}
			if (!choice || !id) {
				out[key] = value
				continue
			}
			const dest = attached.get(id)
			if (dest) out[key] = dest
		}
		return out
	}
	return {folders: mapValues(folders, 'folders'), libraries: mapValues(libraries, 'libraries')}
}

export function rewriteMovedEnv(text, {choice, lent, attachments} = {}) {
	const attached = new Map((attachments ?? []).filter((item) => item?.path).map((item) => [item.id, item.path]))
	const drop = new Set(choice === 'start' ? lentEnvNames(envRecord(text), lent) : [])
	const lines = []
	for (const line of String(text ?? '').split('\n')) {
		const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
		if (!match) {
			lines.push(line)
			continue
		}
		if (drop.has(match[1])) continue
		const value = match[2].trim().replace(/^['"]|['"]$/g, '')
		const id = lentId(lent, value)
		if (!id) {
			lines.push(line)
			continue
		}
		if (choice === 'start') continue
		const dest = attached.get(id)
		if (!dest) continue
		lines.push(`${match[1]}=${dest}`)
	}
	const body = lines.join('\n')
	return body.endsWith('\n') || body === '' ? body : `${body}\n`
}

function lentSource(src, paths, variables) {
	if (typeof src !== 'string' || !src) return false
	const clean = cleanPath(src.trim())
	if (paths.has(clean)) return true
	for (const name of variables) {
		if (clean === `\${${name}}` || clean.startsWith(`\${${name}}/`) || clean === `$${name}` || clean.startsWith(`$${name}/`)) return true
	}
	return false
}

export function composeWithoutLent(text, {paths = [], variables = []} = {}) {
	let doc
	try {
		doc = YAML.parse(String(text ?? '')) ?? {}
	} catch {
		return String(text ?? '')
	}
	if (!doc || typeof doc !== 'object' || !doc.services) return String(text ?? '')
	const pathSet = new Set(paths.map((path) => cleanPath(path)).filter(Boolean))
	const names = new Set(variables.filter(Boolean))
	for (const svc of Object.values(doc.services)) {
		if (!Array.isArray(svc?.volumes)) continue
		svc.volumes = svc.volumes.filter((volume) => {
			if (typeof volume === 'string') return !lentSource(volume.split(':')[0], pathSet, names)
			if (volume && typeof volume === 'object') return !lentSource(volume.source, pathSet, names)
			return true
		})
	}
	return YAML.stringify(doc)
}

export function storageQueries(choice, items = [], destinations = {}) {
	const source = []
	const destPlaces = []
	const destDevices = []
	if (choice === 'copy' || choice === 'relocate') {
		for (const item of items) {
			const dest = typed(destinations, item?.id)
			if (choice === 'copy') {
				if (item?.kind !== 'folder' || item.copyable === false) continue
				if (item.path) source.push({id: item.id, path: item.path})
				if (dest) destPlaces.push({id: item.id, path: dest})
				continue
			}
			if (item?.kind === 'usb') {
				if (dest) destDevices.push({id: item.id, device: dest})
			} else if (dest) destPlaces.push({id: item.id, path: dest})
		}
	}
	return {source, destPlaces, destDevices}
}

function storageBody(raw) {
	if (raw && typeof raw === 'object') return raw
	try {
		const parsed = JSON.parse(String(raw ?? ''))
		return parsed && typeof parsed === 'object' ? parsed : {places: [], sizes: [], devices: []}
	} catch {
		return {places: [], sizes: [], devices: []}
	}
}

function readStorageBody(body) {
	const places = {}
	const sizes = {}
	const devices = {}
	const reads = {}
	if (!body || typeof body !== 'object' || Array.isArray(body)) return {places, sizes, devices, reads}
	for (const row of Array.isArray(body.places) ? body.places : []) if (row?.id) places[row.id] = row
	for (const row of Array.isArray(body.sizes) ? body.sizes : []) {
		if (!row?.id) continue
		sizes[row.id] = row.bytes
		if (row.readable === true || row.readable === false) reads[row.id] = row.readable
	}
	for (const row of Array.isArray(body.devices) ? body.devices : []) if (row?.id) devices[row.id] = row
	return {places, sizes, devices, reads}
}

export async function localStorageBody(query, refused) {
	const places = []
	for (const item of query?.destPlaces ?? []) places.push({id: item.id, ...(await probePlace(item.path, refused))})
	const sizes = []
	for (const item of query?.source ?? []) {
		const read = await folderRead(item.path)
		sizes.push({id: item.id, bytes: read.bytes, readable: read.readable})
	}
	const devices = []
	if ((query?.destDevices ?? []).length) {
		const listed = await listHostUsb().catch(() => [])
		for (const item of query.destDevices) devices.push(deviceReport(item.id, item.device, listed))
	}
	return {places, sizes, devices}
}

export async function askRecordedStorage(hostId, query, {local, call} = {}) {
	const empty = {places: [], sizes: [], devices: []}
	if (!query?.source?.length && !query?.destPlaces?.length && !query?.destDevices?.length) return empty
	if (hostId === 'server') return typeof local === 'function' ? local(query) : empty
	if (typeof call !== 'function') return empty
	try {
		const raw = await call(hostId, 'app-storage-check', {
			...(query.destPlaces?.length ? {places: query.destPlaces} : {}),
			...(query.source?.length ? {sizes: query.source} : {}),
			...(query.destDevices?.length ? {devices: query.destDevices} : {}),
		}, 60_000)
		return storageBody(raw)
	} catch {
		return empty
	}
}

export async function reportCheckedStorage({choice, items = [], destinations = {}, ask} = {}) {
	if (choice === 'start') return storagePlan({choice, items, destinations})
	const typed = destinations && typeof destinations === 'object' && !Array.isArray(destinations) ? destinations : {}
	const query = storageQueries(choice, items, typed)
	const source = readStorageBody(typeof ask === 'function' ? await ask('source', {source: query.source, destPlaces: [], destDevices: []}) : null)
	const dest = readStorageBody(typeof ask === 'function' ? await ask('dest', {source: [], destPlaces: query.destPlaces, destDevices: query.destDevices}) : null)
	return storagePlan({choice, items, destinations: typed, places: dest.places, sizes: source.sizes, devices: dest.devices, reads: source.reads})
}

async function there(path) {
	try {
		await access(path)
		return true
	} catch {
		return false
	}
}

export async function probePlace(path, refused) {
	const clean = cleanPath(path)
	const empty = {exists: false, directory: false, refused: false, resolved: '', freeBytes: null}
	if (!clean.startsWith('/') || clean.includes('\0')) return {...empty, refused: true}
	const deny = typeof refused === 'function' ? refused : () => false
	if (deny(clean)) return {...empty, refused: true}
	let probe = clean
	while (!(await there(probe))) {
		const parent = probe.slice(0, probe.lastIndexOf('/')) || '/'
		if (parent === probe) break
		probe = parent
	}
	let resolvedProbe = probe
	try {
		resolvedProbe = await realpath(probe)
	} catch {
		resolvedProbe = probe
	}
	const target = probe === clean ? resolvedProbe : resolvedProbe + clean.slice(probe.length)
	if (deny(target)) return {...empty, refused: true, resolved: target}
	let info
	try {
		info = await stat(clean)
	} catch {
		return empty
	}
	if (!info.isDirectory()) return {exists: true, directory: false, refused: false, resolved: target, freeBytes: null}
	let resolved = target
	try {
		resolved = await realpath(clean)
	} catch {
		resolved = target
	}
	if (deny(resolved)) return {...empty, refused: true, resolved}
	let freeBytes = null
	try {
		const space = await statfs(clean)
		freeBytes = Number(space.bavail) * Number(space.bsize)
	} catch {
		freeBytes = null
	}
	let writable = false
	try {
		await access(resolved, constants.W_OK | constants.X_OK)
		writable = true
	} catch {
		writable = false
	}
	return {exists: true, directory: true, refused: false, resolved, freeBytes, writable}
}

export async function packFolderArchive(src, file) {
	const from = cleanPath(src)
	if (!from.startsWith('/') || from.includes('\0')) throw new Error('That folder can’t be copied')
	await exec('tar', ['-C', from, '-czf', file, '.'])
}

export async function archiveMembers(file) {
	const listed = await exec('tar', ['-tzf', file])
	return String(listed.stdout ?? '').split('\n').map((name) => name.trim()).filter(Boolean)
}

export async function unpackFolderArchive(file, dest) {
	const to = cleanPath(dest)
	if (!to.startsWith('/') || to.includes('\0')) throw new Error('That folder can’t be copied')
	const listed = await exec('tar', ['-tzf', file])
	for (const name of String(listed.stdout ?? '').split('\n')) {
		if (!name) continue
		if (name.startsWith('/') || name.startsWith('\\') || name.split('/').includes('..')) throw new Error('That archive isn’t safe')
	}
	const details = await exec('tar', ['--full-time', '-tvzf', file])
	for (const line of String(details.stdout ?? '').split('\n')) {
		if (!line.startsWith('l')) continue
		const match = line.match(/^(\S+)\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+([\s\S]+)$/)
		if (!match) throw new Error('That archive isn’t safe')
		const arrow = match[2].lastIndexOf(' -> ')
		const target = arrow === -1 ? '' : match[2].slice(arrow + 4)
		if (!target || target.startsWith('/') || target.startsWith('\\') || target.split('/').includes('..')) throw new Error('That archive isn’t safe')
	}
	await exec('tar', ['-C', to, '-xzf', file])
}

function folderCopyName(name) {
	const text = String(name ?? '').trim().replace(/^\.\//, '')
	if (!text || text === '.' || text.startsWith('/') || text.startsWith('\\') || text.split('/').includes('..')) return ''
	return text
}

function asBody(raw) {
	if (raw && typeof raw === 'object') return raw
	if (typeof raw !== 'string' || !raw.trim()) return {}
	try {
		const parsed = JSON.parse(raw)
		return parsed && typeof parsed === 'object' ? parsed : {}
	} catch {
		return {}
	}
}

function listedFiles(body) {
	return (Array.isArray(body?.files) ? body.files : []).map(folderCopyName).filter(Boolean)
}

export async function clearCopiedFolders(destHost, copied, call) {
	for (const item of copied ?? []) {
		const files = (item?.files ?? []).map(folderCopyName).filter(Boolean)
		if (!files.length || typeof item?.path !== 'string' || !item.path.startsWith('/')) continue
		if (destHost === 'server') {
			const root = cleanPath(item.path)
			for (const rel of files.sort((a, b) => b.length - a.length)) {
				const full = join(root, rel)
				if (full === root || !full.startsWith(`${root}/`)) continue
				const info = await lstat(full).catch(() => null)
				if (!info) continue
				if (info.isDirectory()) await rmdir(full).catch(() => {})
				else await rm(full, {force: true}).catch(() => {})
			}
			continue
		}
		if (destHost && typeof call === 'function') await call(destHost, 'app-folder-clear', {path: item.path, files}).catch(() => {})
	}
}

export async function copyLentFolders({choice, lent = [], attachments = [], sourceHost, destHost, call, onBytes, copied = []} = {}) {
	if (choice !== 'copy') return copied
	for (const attachment of attachments) {
		const destPath = cleanPath(attachment?.path)
		if (!destPath.startsWith('/')) continue
		const item = (lent ?? []).find((row) => row?.id === attachment.id && row?.kind === 'folder' && row?.copyable !== false)
		const srcPath = cleanPath(item?.path)
		if (!srcPath.startsWith('/')) continue
		let archive = null
		let remoteFile = null
		try {
			let size
			let read
			if (sourceHost === 'server') {
				archive = join(tmpdir(), `modc-folder-${process.pid}-${Date.now()}.tar.gz`)
				await packFolderArchive(srcPath, archive)
				size = (await stat(archive)).size
				read = (offset, length) => readChunk(archive, offset, length)
			} else {
				if (typeof call !== 'function' || !sourceHost) throw new Error('That computer can’t copy a folder yet.')
				const packed = asBody(await call(sourceHost, 'app-folder-pack', {path: srcPath}))
				remoteFile = packed.file
				size = Number(packed.size)
				read = async (offset, length) => {
					const chunk = asBody(await call(sourceHost, 'app-export-chunk', {file: remoteFile, offset, length}))
					return {data: String(chunk.data ?? ''), bytes: Number(chunk.bytes) || 0}
				}
			}
			let files = []
			let remembered = false
			const remember = () => {
				if (remembered || !files.length) return
				copied.push({path: destPath, files: [...files]})
				remembered = true
			}
			if (destHost === 'server') {
				if (!archive) {
					archive = join(tmpdir(), `modc-folder-${process.pid}-${Date.now()}.tar.gz`)
					await relayFile({size, read, write: (offset, data) => writeChunk(archive, offset, data), onBytes})
				}
				files = (await archiveMembers(archive)).map(folderCopyName).filter(Boolean)
				remember()
				await unpackFolderArchive(archive, destPath)
			} else {
				if (typeof call !== 'function' || !destHost) throw new Error('That computer can’t copy a folder yet.')
				const began = asBody(await call(destHost, 'app-folder-begin', {path: destPath}))
				await relayFile({
					size,
					read,
					write: (offset, data) => call(destHost, 'app-import-chunk', {file: began.file, offset, data}),
					onBytes,
				})
				if (archive) files = (await archiveMembers(archive)).map(folderCopyName).filter(Boolean)
				remember()
				const unpacked = asBody(await call(destHost, 'app-folder-unpack', {file: began.file, path: destPath}))
				if (!files.length) {
					files = listedFiles(unpacked)
					remember()
				}
			}
		} finally {
			if (archive) await rm(archive, {force: true}).catch(() => {})
			if (remoteFile && sourceHost && sourceHost !== 'server' && typeof call === 'function') await call(sourceHost, 'app-export-delete', {file: remoteFile}).catch(() => {})
		}
	}
	return copied
}

export async function copyFolderInto(src, dest) {
	const from = cleanPath(src)
	const to = cleanPath(dest)
	if (!from.startsWith('/') || !to.startsWith('/') || from === to || from.includes('\0') || to.includes('\0')) throw new Error('That folder can’t be copied')
	const archive = join(tmpdir(), `modc-folder-${process.pid}-${Date.now()}.tar`)
	try {
		await exec('tar', ['-C', from, '-cf', archive, '.'])
		await exec('tar', ['-C', to, '-xf', archive])
	} finally {
		await rm(archive, {force: true}).catch(() => {})
	}
}

function accessDenied(error) {
	return error?.code === 'EACCES' || error?.code === 'EPERM'
}

export async function folderRead(path) {
	let total = 0
	let readable = true
	const walk = async (dir) => {
		let names
		try {
			names = await readdir(dir, {withFileTypes: true})
		} catch (error) {
			if (accessDenied(error)) readable = false
			return
		}
		for (const name of names) {
			const child = join(dir, name.name)
			if (name.isSymbolicLink()) continue
			if (name.isDirectory()) await walk(child)
			else if (name.isFile()) {
				try {
					await access(child, constants.R_OK)
					total += (await stat(child)).size
				} catch (error) {
					if (accessDenied(error)) readable = false
				}
			}
		}
	}
	let info
	try {
		info = await lstat(path)
	} catch {
		return {bytes: null, readable: false}
	}
	if (info.isSymbolicLink() || !info.isDirectory()) return {bytes: null, readable: false}
	try {
		await access(path, constants.R_OK | constants.X_OK)
	} catch {
		return {bytes: null, readable: false}
	}
	await walk(path)
	return {bytes: total, readable}
}

export function lentEnvNames(env, lent) {
	const entries = []
	for (const [key, value] of Object.entries(env ?? {})) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') continue
		const base = cleanBase(value)
		if (base) entries.push([key, base])
	}
	const names = []
	for (const item of lent ?? []) {
		if (item?.kind === 'usb') continue
		const path = cleanPath(item?.path)
		if (!path) continue
		let best = ''
		let bestLen = -1
		for (const [key, base] of entries) {
			if (!coversPath(base, path) || base.length <= bestLen) continue
			best = key
			bestLen = base.length
		}
		if (best) names.push(best)
	}
	return [...new Set(names)]
}

function detachedVariables(folders, libraries, lent) {
	const env = {}
	for (const [key, value] of Object.entries(libraries ?? {})) if (typeof value === 'string') env[key] = value
	for (const [key, value] of Object.entries(folders ?? {})) if (typeof value === 'string') env[`FOLDER_${String(key).toUpperCase()}`] = value
	return lentEnvNames(env, lent)
}

function envRecord(text) {
	const out = {}
	for (const line of String(text ?? '').split('\n')) {
		const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
		if (!match) continue
		out[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '')
	}
	return out
}

function startNames({folders, libraries, envText, lent, variables}) {
	const listed = (Array.isArray(variables) ? variables : []).filter((name) => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
	return [...new Set([...detachedVariables(folders, libraries, lent), ...lentEnvNames(envRecord(envText), lent), ...listed])]
}

export function applyMovedApp({folders, libraries, folderIds, envText, composeText, oldDir, newDir, moveStorage} = {}) {
	const plan = moveStorage ?? {}
	const kept = keptRecordPaths({
		folders,
		libraries,
		oldDir,
		newDir,
		choice: plan.choice,
		lent: plan.lent,
		attachments: plan.attachments,
	})
	const detach = plan.choice === 'start'
	const names = detach ? startNames({folders, libraries, envText, lent: plan.lent, variables: plan.variables}) : []
	if (detach) {
		for (const name of names) {
			if (name.startsWith('FOLDER_')) continue
			kept.libraries[name] = 'off'
		}
	}
	return {
		folders: kept.folders,
		libraries: kept.libraries,
		folderIds: (Array.isArray(folderIds) ? folderIds : []).filter((id) => typeof kept.folders?.[id] === 'string'),
		envText: plan.choice ? rewriteMovedEnv(envText ?? '', plan) : String(envText ?? ''),
		composeText: detach ? composeWithoutLent(composeText ?? '', {paths: (plan.lent ?? []).map((item) => item?.path).filter(Boolean), variables: names}) : String(composeText ?? ''),
	}
}
