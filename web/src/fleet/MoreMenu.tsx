import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'

import {Icon, type IconName} from '../icons'
import {haptic, usePortalRoot} from '../ui'

export const MORE_ICONS: Record<string, IconName> = {
	'new-folder': 'folder-plus',
	trash: 'trash',
	cut: 'cut',
	move: 'move',
	rename: 'pencil',
	download: 'download',
	'download-zip': 'download',
	favorite: 'star',
	share: 'folder-share',
	restore: 'restore',
	delete: 'trash',
}

export type MoreItem = {id: string; label: string}

export function MoreMenu({name, items, onPick}: {name: string; items: MoreItem[]; onPick: (id: string) => void}) {
	const [open, setOpen] = useState(false)
	const btn = useRef<HTMLButtonElement>(null)
	if (items.length === 0) return null
	return (
		<>
			<button
				ref={btn}
				type="button"
				className="ftree-go"
				aria-label={`More for ${name}`}
				aria-haspopup="menu"
				aria-expanded={open}
				title="More"
				onPointerDown={(e) => e.stopPropagation()}
				onClick={(e) => {
					e.stopPropagation()
					haptic(5)
					if (items.length) setOpen((v) => !v)
				}}
			>
				<Icon name="dots" size={16} />
			</button>
			{open && items.length > 0 && (
				<MoreFly
					button={btn}
					name={name}
					items={items}
					onClose={() => setOpen(false)}
					onPick={(id) => {
						setOpen(false)
						onPick(id)
					}}
				/>
			)}
		</>
	)
}

function MoreFly({
	button,
	name,
	items,
	onClose,
	onPick,
}: {
	button: {current: HTMLButtonElement | null}
	name: string
	items: MoreItem[]
	onClose: () => void
	onPick: (id: string) => void
}) {
	const root = usePortalRoot()
	const ref = useRef<HTMLDivElement>(null)
	const closeRef = useRef(onClose)
	const [pos, setPos] = useState<{top: number; left: number} | null>(null)
	closeRef.current = onClose
	useLayoutEffect(() => {
		const el = ref.current
		const anchor = button.current?.getBoundingClientRect()
		if (!el || !anchor) return
		const width = el.offsetWidth
		const height = el.offsetHeight
		let left = anchor.right - width
		left = Math.max(8, Math.min(left, window.innerWidth - width - 8))
		let top = anchor.bottom + 6
		if (top + height > window.innerHeight - 8) top = Math.max(8, anchor.top - height - 6)
		setPos({top, left})
	}, [button, items.length])
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') closeRef.current()
		}
		const onPointer = (event: PointerEvent) => {
			const target = event.target
			if (target instanceof Element && (ref.current?.contains(target) || button.current?.contains(target))) return
			closeRef.current()
		}
		document.addEventListener('keydown', onKey)
		document.addEventListener('pointerdown', onPointer)
		return () => {
			document.removeEventListener('keydown', onKey)
			document.removeEventListener('pointerdown', onPointer)
		}
	}, [button])
	return createPortal(
		<div ref={ref} className="paste-fly" role="menu" aria-label={`More for ${name}`} style={{top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? 'visible' : 'hidden'}}>
			{items.map((item) => (
				<button key={item.id} type="button" role="menuitem" onClick={() => onPick(item.id)}>
					{item.label}
				</button>
			))}
		</div>,
		root,
	)
}
