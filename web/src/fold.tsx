// A row that opens to show more under it, so long settings stay out of the way until wanted.
// Open or closed is remembered for this browser tab (by id).
import {useId, useState, type CSSProperties, type ReactNode} from 'react'

import {Icon, type IconName} from './icons'
import {safeSession} from './safeStorage'
import {haptic} from './ui'

const KEY = 'omarchy-server:fold:'

export function useFold(id: string): [boolean, () => void] {
	const [open, setOpen] = useState(() => safeSession.get(KEY + id) === '1')
	const toggle = () => {
		haptic(4)
		setOpen((o) => {
			if (o) safeSession.remove(KEY + id)
			else safeSession.set(KEY + id, '1')
			return !o
		})
	}
	return [open, toggle]
}

/** The row that opens and closes. Put it inside a group; show what it opens when open. */
export function FoldRow({open, onToggle, icon, color, label, value, sub, controls}: {open: boolean; onToggle: () => void; icon: IconName; color: string; label: string; value?: ReactNode; sub?: ReactNode; controls?: string}) {
	return (
		<button type="button" className="row fold-row" aria-expanded={open} aria-controls={controls} onClick={onToggle}>
			<span className="row-ico" style={{'--c': color} as CSSProperties}>
				<Icon name={icon} size={19} />
			</span>
			<span className="main">
				<b style={{fontWeight: 550}}>{label}</b>
				{sub ? <span>{sub}</span> : null}
			</span>
			{value !== undefined && value !== '' ? <span className="trail muted">{value}</span> : null}
			<span className="fold-chevron" aria-hidden="true">
				<Icon name={open ? 'chevron-up' : 'chevron-down'} size={18} />
			</span>
		</button>
	)
}

/** A card of its own that opens to show its settings under it. */
export function Fold({id, icon, color, label, value, sub, children}: {id: string; icon: IconName; color: string; label: string; value?: ReactNode; sub?: ReactNode; children: ReactNode}) {
	const [open, toggle] = useFold(id)
	const body = useId()
	return (
		<div className={`fold${open ? ' open' : ''}`}>
			<div className="glass group" style={{'--inset': '62px'} as CSSProperties}>
				<FoldRow open={open} onToggle={toggle} icon={icon} color={color} label={label} value={value} sub={sub} controls={body} />
			</div>
			{open && (
				<div className="fold-body" id={body}>
					{children}
				</div>
			)}
		</div>
	)
}
