import {useEffect, useRef, useState, type CSSProperties} from 'react'
import {useMutation, useQuery, useQueryClient, type QueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {Icon, hasIcon, type IconName} from '../icons'
import {Sheet, SheetHeader, useToast} from '../ui'
import type {FleetKind} from './list'

export type Look = {name?: string; glyph?: string; color?: string; picture?: string}
export type Looks = Record<string, Look>

export const lookKey = (kind: FleetKind, id: string) => `${kind}:${id}`

export const LOOK_GLYPHS: IconName[] = [
	'server', 'machine', 'vm', 'devices', 'phone', 'browser', 'terminal', 'developer',
	'cpu', 'gpu', 'disk', 'folder', 'network', 'wifi', 'shield', 'key',
	'home', 'media', 'video', 'music', 'photography', 'camera', 'gaming', 'ai',
	'automation', 'bolt', 'star', 'users', 'finance', 'bitcoin', 'puzzle', 'category',
	'ubuntu', 'debian', 'windows', 'macos',
]
export const LOOK_COLORS = ['#1c1c1e', '#3a3a3c', '#0a84ff', '#5e5ce6', '#bf5af2', '#ff375f', '#ff453a', '#ff9f0a', '#ffd60a', '#30d158', '#3ddc4a', '#64d2ff', '#8e8e93', '#a2845e']

export function useLooks() {
	return useQuery({queryKey: ['looks.list'], queryFn: () => query<Looks>('looks.list'), staleTime: 60_000})
}

export function useLook(kind: FleetKind, id: string): Look | undefined {
	return useLooks().data?.[lookKey(kind, id)]
}

export const lookName = (looks: Looks | undefined, kind: FleetKind, id: string, own: string) => looks?.[lookKey(kind, id)]?.name || own

export function LookIcon({look, icon, bg, size = 22, className, style}: {look?: Look; icon: IconName; bg: string; size?: number; className?: string; style?: CSSProperties}) {
	if (look?.picture) {
		return (
			<span className={className} style={{...style, background: '#000', overflow: 'hidden', padding: 0}}>
				<img src={look.picture} alt="" style={{width: '100%', height: '100%', objectFit: 'cover', display: 'block'}} />
			</span>
		)
	}
	const glyph = look?.glyph && hasIcon(look.glyph) ? look.glyph : icon
	return (
		<span className={className} style={{...style, background: look?.color ?? bg}}>
			<Icon name={glyph} size={size} />
		</span>
	)
}

export async function squarePng(file: Blob, size: number, maxBytes = 90 * 1024): Promise<string> {
	const url = URL.createObjectURL(file)
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image()
			el.onload = () => resolve(el)
			el.onerror = () => reject(new Error('That file isn’t a picture this browser can open.'))
			el.src = url
		})
		for (let s = size; s >= 32; s = Math.round(s * 0.75)) {
			const canvas = document.createElement('canvas')
			canvas.width = canvas.height = s
			const ctx = canvas.getContext('2d')
			if (!ctx) throw new Error('This browser can’t draw the picture.')
			const side = Math.min(img.naturalWidth, img.naturalHeight)
			ctx.imageSmoothingQuality = 'high'
			ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, s, s)
			const data = canvas.toDataURL('image/png')
			if (data.length * 0.75 <= maxBytes) return data
		}
		throw new Error('That picture is too detailed to use. Try a simpler one.')
	} finally {
		URL.revokeObjectURL(url)
	}
}

export function LookFields({draft, setDraft, icon}: {draft: Look; setDraft: (fn: (d: Look) => Look) => void; icon: IconName}) {
	const toast = useToast()
	const fileRef = useRef<HTMLInputElement>(null)
	const [reading, setReading] = useState(false)
	const pick = async (file: File | undefined) => {
		if (!file) return
		setReading(true)
		try {
			const picture = await squarePng(file, 160)
			setDraft((d) => ({...d, picture}))
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setReading(false)
		}
	}
	return (
		<>
			<div className="look-label">Icon</div>
			<div className="look-glyphs" role="radiogroup" aria-label="Icon">
				{LOOK_GLYPHS.map((g) => {
					const on = !draft.picture && (draft.glyph ?? icon) === g
					return (
						<button key={g} type="button" role="radio" aria-checked={on} aria-label={g} className={on ? 'look-glyph is-on' : 'look-glyph'} onClick={() => setDraft((d) => ({...d, glyph: g, picture: undefined}))}>
							<Icon name={g} size={20} />
						</button>
					)
				})}
			</div>
			<div className="look-label">Colour</div>
			<div className="look-colors" role="radiogroup" aria-label="Colour">
				{LOOK_COLORS.map((c) => {
					const on = !draft.picture && draft.color === c
					return <button key={c} type="button" role="radio" aria-checked={on} aria-label={c} className={on ? 'look-color is-on' : 'look-color'} style={{background: c}} onClick={() => setDraft((d) => ({...d, color: c, picture: undefined}))} />
				})}
			</div>
			<div className="look-label">Picture</div>
			<div className="look-row">
				<button type="button" className="btn small" disabled={reading} onClick={() => fileRef.current?.click()}>
					<Icon name="image" size={16} /> {draft.picture ? 'Choose another picture' : 'Use a picture'}
				</button>
				{draft.picture ? (
					<button type="button" className="btn small" onClick={() => setDraft((d) => ({...d, picture: undefined}))}>
						Remove picture
					</button>
				) : null}
				<input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => (void pick(e.target.files?.[0]), (e.target.value = ''))} />
			</div>
		</>
	)
}

export function LookPicker({value, onChange, icon, bg, flat}: {value: Look; onChange: (look: Look) => void; icon: IconName; bg: string; flat?: boolean}) {
	const [open, setOpen] = useState(false)
	const chosen = !!(value.glyph || value.color || value.picture)
	return (
		<div className={flat ? 'look-picker is-flat' : 'glass group look-picker'}>
			<button type="button" className="row" aria-expanded={open} onClick={() => setOpen((o) => !o)} style={{minHeight: 56}}>
				<LookIcon look={value} icon={icon} bg={bg} size={19} className="row-ico" />
				<span className="main">
					<b style={{fontWeight: 550}}>Icon</b>
					<span>{chosen ? 'Your own icon' : 'Standard icon'}</span>
				</span>
				<Icon name={open ? 'chevron-down' : 'chevron'} size={18} className="chev" />
			</button>
			{open ? (
				<div className="look-edit">
					<LookFields draft={value} setDraft={(fn) => onChange(fn(value))} icon={icon} />
				</div>
			) : null}
		</div>
	)
}

export async function saveChosenLook(kind: FleetKind, id: string, look: Look, qc?: QueryClient) {
	if (!(look.glyph || look.color || look.picture)) return
	await mutate('looks.set', {kind, id, glyph: look.glyph ?? '', color: look.color ?? '', picture: look.picture ?? ''}).catch(() => {})
	await qc?.invalidateQueries({queryKey: ['looks.list']})
}

export function LookEditor({kind, id, name, icon, bg, onClose}: {kind: FleetKind; id: string; name: string; icon: IconName; bg: string; onClose: () => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const looks = useLooks()
	const current = looks.data?.[lookKey(kind, id)]
	const [draft, setDraft] = useState<Look>(() => ({...current, name: current?.name ?? (kind === 'computer' ? name : '')}))
	const seeded = useRef(!!looks.data)
	useEffect(() => {
		if (seeded.current || !looks.data) return
		seeded.current = true
		setDraft({...current, name: current?.name ?? (kind === 'computer' ? name : '')})
	}, [looks.data, current, kind, name])

	const save = useMutation({
		mutationFn: async () => {
			const typed = (draft.name ?? '').replace(/\s+/g, ' ').trim()
			if (kind === 'computer' && typed && typed !== name) await mutate('swarm.rename', {id, name: typed})
			const look = {glyph: draft.glyph ?? '', color: draft.color ?? '', picture: draft.picture ?? '', name: kind === 'computer' ? '' : typed === name ? '' : typed}
			return mutate<Look>('looks.set', {kind, id, ...look})
		},
		onSuccess: () => {
			void qc.invalidateQueries({queryKey: ['looks.list']})
			if (kind === 'computer') void qc.invalidateQueries({queryKey: ['swarm.list']})
			toast('Saved')
			onClose()
		},
		onError: (e: Error) => toast(e.message, true),
	})

	const shown = draft.name?.trim() || name
	return (
		<Sheet open onClose={onClose} label={`Name and icon for ${name}`} tall>
			<SheetHeader
				icon={<LookIcon look={draft} icon={icon} bg={bg} size={22} className="vm-os mm-ico" />}
				title={shown}
				subtitle={kind === 'computer' ? 'How it shows on this server: its name and icon.' : 'How it shows here. Its own name on the computer stays the same.'}
				onClose={onClose}
			/>
			<div className="look-edit">
				<div className="field">
					<label htmlFor={`look-name-${kind}-${id}`}>Name</label>
					<input id={`look-name-${kind}-${id}`} value={draft.name ?? ''} maxLength={60} placeholder={name} onChange={(e) => setDraft((d) => ({...d, name: e.target.value}))} />
				</div>
				<LookFields draft={draft} setDraft={setDraft} icon={icon} />
				<div className="look-row look-actions">
					<button type="button" className="btn" disabled={save.isPending} onClick={() => setDraft({name: kind === 'computer' ? name : ''})}>
						<Icon name="reset" size={16} /> Standard look
					</button>
					<button type="button" className="btn primary" disabled={save.isPending} onClick={() => save.mutate()}>
						{save.isPending ? 'Saving…' : 'Save'}
					</button>
				</div>
			</div>
		</Sheet>
	)
}
