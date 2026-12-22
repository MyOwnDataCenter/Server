import {useEffect, useRef, useState} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from './api'
import {useUser} from './data'
import {LOOK_COLORS, LOOK_GLYPHS} from './fleet/looks'
import {Icon, type IconName} from './icons'
import {isOwner} from './isOwner'
import {haptic, useToast} from './ui'

export const ICON_SIZES = [32, 64, 180, 192, 512] as const
const STANDARD = 'modc2'
const BODY_MAX = 940_000

export function useBrandingIcon(enabled = true) {
	return useQuery({queryKey: ['branding.icon'], queryFn: () => query<{version: string | null}>('branding.icon'), staleTime: 5 * 60_000, enabled, retry: false})
}

export function applyIconVersion(version: string | null | undefined) {
	const v = version || STANDARD
	for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
		const url = new URL(link.href, location.href)
		if (url.searchParams.get('v') === v) continue
		url.searchParams.set('v', v)
		link.href = url.pathname + url.search
	}
}

export function useBrandingLinks(signedIn: boolean) {
	const icon = useBrandingIcon(signedIn)
	const version = icon.data?.version
	useEffect(() => {
		if (icon.isSuccess) applyIconVersion(version)
	}, [icon.isSuccess, version])
}

type Source = {kind: 'picture'; image: HTMLImageElement} | {kind: 'glyph'; svg: HTMLImageElement; color: string}

function loadImage(src: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image()
		img.onload = () => resolve(img)
		img.onerror = () => reject(new Error('That file isn’t a picture this browser can open.'))
		img.src = src
	})
}

async function glyphImage(host: HTMLElement): Promise<HTMLImageElement> {
	const svg = host.querySelector('svg')
	if (!svg) throw new Error('That icon can’t be drawn.')
	const copy = svg.cloneNode(true) as SVGSVGElement
	copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
	copy.setAttribute('width', '256')
	copy.setAttribute('height', '256')
	copy.setAttribute('color', '#ffffff')
	const markup = new XMLSerializer().serializeToString(copy).replace(/currentColor/g, '#ffffff')
	return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`)
}

function draw(source: Source, size: number): string {
	const canvas = document.createElement('canvas')
	canvas.width = canvas.height = size
	const ctx = canvas.getContext('2d')
	if (!ctx) throw new Error('This browser can’t draw the icon.')
	ctx.imageSmoothingQuality = 'high'
	const radius = size <= 64 ? size * 0.22 : 0
	ctx.beginPath()
	ctx.roundRect(0, 0, size, size, radius)
	ctx.clip()
	if (source.kind === 'picture') {
		const {image} = source
		const side = Math.min(image.naturalWidth, image.naturalHeight)
		ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, size, size)
	} else {
		ctx.fillStyle = source.color
		ctx.fillRect(0, 0, size, size)
		const g = size <= 64 ? size * 0.62 : size * 0.5
		ctx.drawImage(source.svg, (size - g) / 2, (size - g) / 2, g, g)
	}
	return canvas.toDataURL('image/png')
}

function drawAll(source: Source): Record<number, string> {
	const sizes = Object.fromEntries(ICON_SIZES.map((s) => [s, draw(source, s)]))
	const total = Object.values(sizes).reduce((n, d) => n + d.length, 0)
	if (total > BODY_MAX) throw new Error('That picture is too detailed for an icon. Try a simpler one.')
	return sizes
}

export function BrowserIconSection() {
	const owner = isOwner(useUser().data)
	const icon = useBrandingIcon()
	const qc = useQueryClient()
	const toast = useToast()
	const fileRef = useRef<HTMLInputElement>(null)
	const glyphRef = useRef<HTMLSpanElement>(null)
	const [picking, setPicking] = useState(false)
	const [glyph, setGlyph] = useState<IconName>('server')
	const [color, setColor] = useState(LOOK_COLORS[2])
	const version = icon.data?.version ?? null

	const save = useMutation({
		mutationFn: async (input: {sizes: Record<number, string>} | {reset: true}) => mutate<{version: string | null}>('branding.setIcon', input, {timeoutMs: 60_000}),
		onSuccess: (data) => {
			qc.setQueryData(['branding.icon'], data)
			applyIconVersion(data.version)
			toast(data.version ? 'Icon saved' : 'Standard icon back')
			setPicking(false)
		},
		onError: (e: Error) => toast(e.message, true),
	})

	const fromPicture = async (file: File | undefined) => {
		if (!file) return
		const url = URL.createObjectURL(file)
		try {
			const image = await loadImage(url)
			save.mutate({sizes: drawAll({kind: 'picture', image})})
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			URL.revokeObjectURL(url)
		}
	}
	const fromGlyph = async () => {
		try {
			if (!glyphRef.current) return
			const svg = await glyphImage(glyphRef.current)
			save.mutate({sizes: drawAll({kind: 'glyph', svg, color})})
		} catch (e) {
			toast((e as Error).message, true)
		}
	}

	return (
		<div className="glass group brand-icon">
			<div className="row static" style={{minHeight: 64}}>
				<img className="brand-icon-now" src={`/favicon-64.png?v=${version ?? STANDARD}`} alt="" width={40} height={40} />
				<span className="main">
					<b style={{fontWeight: 550}}>Browser icon</b>
					<span>{version ? 'Your own icon, on the tab and on home screens.' : 'The standard icon.'}</span>
				</span>
			</div>
			{owner ? (
				<div className="brand-icon-body">
					<div className="look-row">
						<button type="button" className="btn small" disabled={save.isPending} onClick={() => fileRef.current?.click()}>
							<Icon name="image" size={16} /> Use a picture
						</button>
						<button type="button" className="btn small" aria-expanded={picking} disabled={save.isPending} onClick={() => (haptic(6), setPicking((p) => !p))}>
							<Icon name="category" size={16} /> Choose an icon
						</button>
						{version ? (
							<button type="button" className="btn small" disabled={save.isPending} onClick={() => save.mutate({reset: true})}>
								<Icon name="reset" size={16} /> Standard icon
							</button>
						) : null}
						<input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => (void fromPicture(e.target.files?.[0]), (e.target.value = ''))} />
					</div>
					{picking ? (
						<>
							<div className="look-glyphs" role="radiogroup" aria-label="Icon">
								{LOOK_GLYPHS.map((g) => (
									<button key={g} type="button" role="radio" aria-checked={glyph === g} aria-label={g} className={glyph === g ? 'look-glyph is-on' : 'look-glyph'} onClick={() => setGlyph(g)}>
										<Icon name={g} size={20} />
									</button>
								))}
							</div>
							<div className="look-colors" role="radiogroup" aria-label="Colour">
								{LOOK_COLORS.map((c) => (
									<button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className={color === c ? 'look-color is-on' : 'look-color'} style={{background: c}} onClick={() => setColor(c)} />
								))}
							</div>
							<div className="look-row" style={{justifyContent: 'space-between'}}>
								<span className="brand-icon-preview" style={{background: color}}>
									<span ref={glyphRef} style={{display: 'grid', placeItems: 'center', color: '#fff'}}>
										<Icon name={glyph} size={26} />
									</span>
								</span>
								<button type="button" className="btn primary small" disabled={save.isPending} onClick={() => void fromGlyph()}>
									{save.isPending ? 'Saving…' : 'Use this icon'}
								</button>
							</div>
						</>
					) : null}
					<p className="footer-note" style={{margin: 0}}>For everyone who opens this server. A phone that already added it to its home screen may keep the old icon until it’s added again.</p>
				</div>
			) : null}
		</div>
	)
}
