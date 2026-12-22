export type ImageLike = {
	onload: ((ev: never) => unknown) | null
	onerror: ((ev: never) => unknown) | null
	src: string
	naturalWidth?: number
	naturalHeight?: number
}

export function loadWallpaper(
	url: string,
	{
		fallback,
		onLoad,
		createImage = () => new Image(),
	}: {
		fallback?: string
		onLoad: (loadedUrl: string, size?: {width: number; height: number}) => void
		createImage?: () => ImageLike
	},
): () => void {
	let cancelled = false
	let active: ImageLike | null = null

	const clearHandlers = (img: ImageLike | null) => {
		if (!img) return
		img.onload = null
		img.onerror = null
	}

	const show = (u: string, nextFallback?: string) => {
		if (cancelled) return
		clearHandlers(active)
		const img = createImage()
		active = img
		img.onload = () => {
			if (cancelled || active !== img) return
			const width = img.naturalWidth ?? 0
			const height = img.naturalHeight ?? 0
			onLoad(u, width > 0 && height > 0 ? {width, height} : undefined)
		}
		img.onerror = () => {
			if (cancelled || active !== img) return
			if (nextFallback) show(nextFallback)
		}
		img.src = u
	}

	show(url, fallback)

	return () => {
		cancelled = true
		clearHandlers(active)
		active = null
	}
}
