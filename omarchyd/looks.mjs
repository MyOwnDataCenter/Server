import {createHash} from 'node:crypto'
import {mkdir, readFile, rm} from 'node:fs/promises'
import {join} from 'node:path'

import {writeAtomic} from './atomic.mjs'

export const KINDS = new Set(['server', 'computer', 'guest', 'container'])
export const ICON_SIZES = [32, 64, 180, 192, 512]
const GLYPH = /^[a-z][a-z0-9-]{0,39}$/
const COLOR = /^#[0-9a-fA-F]{6}$/
const PICTURE_MAX = 96 * 1024
const ICON_MAX = 700 * 1024
const PNG = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/

export function pngFrom(dataUrl, max) {
	const m = PNG.exec(String(dataUrl ?? ''))
	if (!m) return null
	const bytes = Buffer.from(m[1], 'base64')
	if (bytes.length > max || bytes.length < 8) return null
	if (!bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null
	return bytes
}

export function cleanLook(input) {
	const look = {}
	const name = typeof input?.name === 'string' ? input.name.replace(/\s+/g, ' ').trim() : ''
	if (name.length > 60) throw new Error('Use a name of 60 characters or fewer.')
	if (name) look.name = name
	if (input?.glyph != null && input.glyph !== '') {
		if (!GLYPH.test(String(input.glyph))) throw new Error('That icon isn’t one of the choices.')
		look.glyph = String(input.glyph)
	}
	if (input?.color != null && input.color !== '') {
		if (!COLOR.test(String(input.color))) throw new Error('Choose a colour like #3ddc4a.')
		look.color = String(input.color).toLowerCase()
	}
	if (input?.picture != null && input.picture !== '') {
		if (!pngFrom(input.picture, PICTURE_MAX)) throw new Error('The picture has to be a PNG under 96 KB.')
		look.picture = String(input.picture)
	}
	return look
}

export function createLooks({dataDir}) {
	const file = join(dataDir, 'looks.json')
	const brandDir = join(dataDir, 'branding')
	let state = {machines: {}, icon: null}
	let damaged = false
	const ready = (async () => {
		try {
			const raw = JSON.parse(await readFile(file, 'utf8'))
			if (raw && typeof raw === 'object') state = {machines: raw.machines && typeof raw.machines === 'object' ? raw.machines : {}, icon: typeof raw.icon === 'string' ? raw.icon : null}
		} catch (error) {
			if (error.code !== 'ENOENT') damaged = true
		}
	})()
	const save = async () => {
		if (damaged) throw new Error('looks.json is damaged and was left unchanged.')
		await mkdir(dataDir, {recursive: true})
		await writeAtomic(file, JSON.stringify(state))
	}
	const key = (kind, id) => `${kind}:${id}`

	return {
		ready,
		async list() {
			await ready
			return {...state.machines}
		},
		async set(kind, id, input) {
			await ready
			if (!KINDS.has(kind) || !id || String(id).length > 200) throw new Error('Nothing to change')
			const look = cleanLook(input)
			const k = key(kind, String(id))
			if (Object.keys(look).length) state.machines[k] = look
			else delete state.machines[k]
			await save()
			return state.machines[k] ?? {}
		},
		async forget(kind, id) {
			await ready
			const k = key(kind, String(id))
			if (!(k in state.machines)) return
			delete state.machines[k]
			await save()
		},
		async icon() {
			await ready
			return state.icon
		},
		async iconFile(size) {
			await ready
			if (!state.icon || !ICON_SIZES.includes(Number(size))) return null
			return readFile(join(brandDir, `icon-${Number(size)}.png`)).catch(() => null)
		},
		async setIcon(sizes) {
			await ready
			if (sizes == null) {
				await rm(brandDir, {recursive: true, force: true})
				state.icon = null
				await save()
				return null
			}
			const files = []
			for (const size of ICON_SIZES) {
				const bytes = pngFrom(sizes?.[size], ICON_MAX)
				if (!bytes) throw new Error(`The ${size}×${size} icon has to be a PNG under 700 KB.`)
				files.push([size, bytes])
			}
			await mkdir(brandDir, {recursive: true, mode: 0o700})
			for (const [size, bytes] of files) await writeAtomic(join(brandDir, `icon-${size}.png`), bytes)
			state.icon = createHash('sha256').update(files.map(([, b]) => b.toString('base64')).join('')).digest('hex').slice(0, 12)
			await save()
			return state.icon
		},
	}
}
