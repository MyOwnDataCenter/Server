import {useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent} from 'react'
import {createPortal} from 'react-dom'
import {dockedMenuBox} from './consoleHelpers'
import {Icon, type IconName} from './icons'

export type QuietChoice = {value: string; label: string}
export type QuietAction = {id: string; label: string; pressed?: boolean; onPick: () => void}

export function QuietMenu({
	label,
	icon,
	value,
	options,
	onChange,
	actions,
}: {
	label: string
	icon?: IconName
	value?: string
	options?: QuietChoice[]
	onChange?: (value: string) => void
	actions?: QuietAction[]
}) {
	const [open, setOpen] = useState(false)
	const rootRef = useRef<HTMLDivElement>(null)
	const btnRef = useRef<HTMLButtonElement>(null)
	const listRef = useRef<HTMLUListElement>(null)
	const [box, setBox] = useState<{top: number; left: number; maxHeight: number} | null>(null)
	useLayoutEffect(() => {
		if (!open) {
			setBox(null)
			return
		}
		const place = () => {
			const wide = typeof matchMedia !== 'undefined' && matchMedia('(orientation: landscape) and (pointer: coarse)').matches
			const btn = btnRef.current
			if (!wide || !btn) {
				setBox(null)
				return
			}
			const r = btn.getBoundingClientRect()
			const measured = listRef.current?.getBoundingClientRect().height ?? 0
			const height = measured > 0 ? measured : Math.min(320, window.innerHeight - 16)
			const next = dockedMenuBox(r.top, r.right, height, window.innerHeight)
			setBox((prev) => (prev && prev.top === next.top && prev.left === next.left && prev.maxHeight === next.maxHeight ? prev : next))
		}
		place()
		window.addEventListener('resize', place)
		window.addEventListener('scroll', place, true)
		return () => {
			window.removeEventListener('resize', place)
			window.removeEventListener('scroll', place, true)
		}
	}, [open])
	useLayoutEffect(() => {
		if (!open || !box) return
		const list = listRef.current
		const btn = btnRef.current
		if (!list || !btn) return
		const measured = list.getBoundingClientRect().height
		if (measured <= 0) return
		const r = btn.getBoundingClientRect()
		const next = dockedMenuBox(r.top, r.right, measured, window.innerHeight)
		setBox((prev) => (prev && prev.top === next.top && prev.left === next.left && prev.maxHeight === next.maxHeight ? prev : next))
	}, [open, box])
	useEffect(() => {
		if (!open) return
		const onDown = (e: PointerEvent) => {
			const node = e.target as Node
			if (rootRef.current?.contains(node) || listRef.current?.contains(node)) return
			setOpen(false)
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return
			e.preventDefault()
			e.stopPropagation()
			setOpen(false)
		}
		window.addEventListener('pointerdown', onDown, true)
		window.addEventListener('keydown', onKey, true)
		return () => {
			window.removeEventListener('pointerdown', onDown, true)
			window.removeEventListener('keydown', onKey, true)
		}
	}, [open])
	const current = options?.find((option) => option.value === value)?.label
	const quiet = (e: ReactPointerEvent) => {
		e.preventDefault()
	}
	const hideTyping = () => window.dispatchEvent(new Event('omarchy:hide-typing'))
	const list = (
				<ul
					ref={listRef}
					className={`quiet-menu-list${box ? ' docked' : ''}`}
					role="listbox"
					aria-label={label}
					onPointerDownCapture={quiet}
					style={box ? {top: box.top, left: box.left, maxHeight: box.maxHeight} : undefined}
				>
					{options?.map((option) => (
						<li key={option.value} role="none">
							<button
								type="button"
								role="option"
								aria-selected={option.value === value}
								tabIndex={-1}
								onClick={() => {
									hideTyping()
									onChange?.(option.value)
									setOpen(false)
								}}
							>
								{option.label}
							</button>
						</li>
					))}
					{actions?.map((action) => (
						<li key={action.id} role="none">
							<button
								type="button"
								aria-pressed={action.pressed}
								tabIndex={-1}
								onClick={() => {
									hideTyping()
									action.onPick()
									setOpen(false)
								}}
							>
								{action.label}
							</button>
						</li>
					))}
				</ul>
	)
	return (
		<div className={`quiet-menu${open ? ' open' : ''}`} ref={rootRef} onPointerDownCapture={quiet}>
			<button ref={btnRef} type="button" className="quiet-menu-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={current ? `${label}, ${current}` : label} title={current || label} tabIndex={-1} onClick={() => { hideTyping(); setOpen((shown) => !shown) }}>
				{icon ? <Icon name={icon} size={20} /> : <span>{current || label}</span>}
			</button>
			{open && (box ? createPortal(list, document.body) : list)}
		</div>
	)
}
