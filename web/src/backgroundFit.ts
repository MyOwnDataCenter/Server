
export const BACKGROUND_FITS = ['fit', 'stretch', 'letterbox', 'tile', 'center'] as const
export type BackgroundFit = (typeof BACKGROUND_FITS)[number]

export const BACKGROUND_FIT_LABEL: Record<BackgroundFit, string> = {
	fit: 'Fit',
	stretch: 'Stretch',
	letterbox: 'Letterbox',
	tile: 'Tiled',
	center: 'Center',
}

export function backgroundFitOf(value: unknown): BackgroundFit {
	return (BACKGROUND_FITS as readonly string[]).includes(value as string) ? (value as BackgroundFit) : 'fit'
}

export function backgroundFitClass(value: unknown): string {
	const fit = backgroundFitOf(value)
	return fit === 'fit' ? '' : `bg-${fit}`
}

export function tileBackgroundSize(image: {width: number; height: number}, screen: {width: number; height: number}): string {
	const iw = image.width
	const ih = image.height
	const sw = screen.width
	const sh = screen.height
	if (!(iw > 0) || !(ih > 0) || !(sw > 0) || !(sh > 0)) return 'auto'
	if (iw <= sw && ih <= sh) return 'auto'
	const scale = Math.min(sw / 2 / iw, sh / 2 / ih)
	const w = Math.max(1, Math.round(iw * scale))
	const h = Math.max(1, Math.round(ih * scale))
	return `${w}px ${h}px`
}

export type WallLayer = {url: string; size?: {width: number; height: number}}

export function nextWallLayers(layers: readonly WallLayer[], url: string, size?: {width: number; height: number}): WallLayer[] {
	return [...layers.filter((layer) => layer.url !== url).slice(-1), {url, size}]
}

export function settledWallLayers(layers: WallLayer[]): WallLayer[] {
	return layers.length > 1 ? layers.slice(-1) : layers
}

export function wallLayerBackgroundSize(fitClass: string, size: {width: number; height: number} | undefined, screen: {width: number; height: number}): string | undefined {
	if (fitClass !== 'bg-tile' || !size) return undefined
	return tileBackgroundSize(size, screen)
}
