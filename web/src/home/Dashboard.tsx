import {useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode} from 'react'

import {useStatView} from '../fleet/StatRegion'
import {Icon} from '../icons'
import {haptic, Sheet, SheetHeader, Switch} from '../ui'
import {DASHBOARD_SECTIONS, isDashboardSection, moveDashboardSection, moveDashboardSectionTo, placeDashboardSection, sectionOrder, type DashboardSectionId} from './sections'
import {DASHBOARD_WIDGETS, dashboardShown, toggleDashboardWidget, type DashboardWidgetId} from './widgets'
import {WidgetsEditor, WidgetsSection} from './HomeWidgets'

export function Dashboard({
	now,
	overTime,
	activity,
	places,
	pins,
	readings,
	children,
}: {
	now?: ReactNode
	overTime?: ReactNode
	activity?: ReactNode
	places?: ReactNode
	pins?: ReactNode
	readings?: Partial<Record<DashboardWidgetId, string | null>>
	children?: ReactNode
}) {
	const {dashboardWidgets, setDashboardWidgets, dashboardSections, setDashboardSections, homeWidgets} = useStatView()
	const [open, setOpen] = useState(false)
	const [widgetsOpen, setWidgetsOpen] = useState(false)
	const allOff = DASHBOARD_WIDGETS.every((w) => !dashboardShown(w.id, dashboardWidgets ?? null))
	const metersOff = allOff || (now == null && overTime == null && activity == null && places == null)
	const order = sectionOrder(dashboardSections)
	const firstMeter = order.find((id) => id !== 'pins' && id !== 'widgets')
	const sectionBody = (id: DashboardSectionId) => {
		const section = DASHBOARD_SECTIONS.find((item) => item.id === id)
		const body = id === 'now' ? now : id === 'over-time' ? overTime : id === 'activity' ? activity : id === 'places' ? places : null
		if (!section || body == null) return null
		return (
			<section key={id}>
				<div className="section-head">
					<h2>{section.name}</h2>
				</div>
				{body}
			</section>
		)
	}
	return (
		<div className="home-dashboard">
			<div className="section-head" style={{justifyContent: 'flex-end', marginTop: 0}}>
				<button type="button" className="icon-btn" aria-label="Choose what Home shows" onClick={() => setOpen(true)}>
					<Icon name="pencil" size={16} />
				</button>
			</div>
			{order.map((id) => {
				if (id === 'widgets') return <WidgetsSection key="widgets" />
				if (metersOff && id !== 'pins') {
					if (id !== firstMeter) return null
					return (
						<div key="blank">
							<div className="glass empty">
								<b>Nothing shown</b>
							</div>
							{children}
						</div>
					)
				}
				if (id === 'pins') return (
					<section key="pins" aria-label="Pins">{pins}</section>
				)
				return sectionBody(id)
			})}
			{widgetsOpen ? <WidgetsEditor onClose={() => setWidgetsOpen(false)} /> : null}
			{open && (
				<Sheet open onClose={() => setOpen(false)} label="Dashboard">
					<SheetHeader title="Dashboard" onClose={() => setOpen(false)} />
					<div className="glass group" style={{marginBottom: 12, '--inset': '58px'} as CSSProperties}>
						<button type="button" className="row" onClick={() => (haptic(6), setOpen(false), setWidgetsOpen(true))}>
							<span className="row-ico">
								<Icon name="sun" size={18} />
							</span>
							<span className="main">
								<b>Widgets</b>
								<span>{homeWidgets.length ? `${homeWidgets.length} on Home` : 'Weather, notes, clocks and links'}</span>
							</span>
							<Icon name="chevron" size={18} className="chev" />
						</button>
					</div>
					<SectionOrder saved={dashboardSections ?? null} onChange={setDashboardSections} />
					<div className="glass group" style={{marginTop: 12, '--inset': '16px'} as CSSProperties}>
						{DASHBOARD_WIDGETS.map((w) => {
							const reading = readings?.[w.id]
							return (
								<div className="row static" key={w.id}>
									<span className="main">
										<b>{w.name}</b>
										{reading ? <span>{reading}</span> : null}
									</span>
									<Switch on={dashboardShown(w.id, dashboardWidgets ?? null)} label={w.name} onChange={(on) => setDashboardWidgets(toggleDashboardWidget(dashboardWidgets ?? null, w.id, on))} />
								</div>
							)
						})}
					</div>
				</Sheet>
			)}
		</div>
	)
}

function SectionOrder({saved, onChange}: {saved: readonly string[] | null; onChange: (next: DashboardSectionId[] | null) => void}) {
	const order = sectionOrder(saved)
	const listRef = useRef<HTMLOListElement>(null)
	const dragging = useRef<DashboardSectionId | null>(null)
	const pointer = useRef<number | null>(null)
	const overId = useRef<DashboardSectionId | null>(null)
	const flip = useRef(false)
	const [dragId, setDragId] = useState<DashboardSectionId | null>(null)
	const [over, setOver] = useState<DashboardSectionId | null>(null)
	const [note, setNote] = useState('')
	const say = (message: string) => {
		flip.current = !flip.current
		setNote(flip.current ? message : `${message}\u200b`)
	}
	const nameOf = (id: DashboardSectionId) => DASHBOARD_SECTIONS.find((section) => section.id === id)?.name ?? id
	const announce = (id: DashboardSectionId, next: DashboardSectionId[] | null) => {
		const list = sectionOrder(next)
		say(`${nameOf(id)}, position ${list.indexOf(id) + 1} of ${list.length}`)
		haptic(6)
	}
	const shift = (id: DashboardSectionId, by: -1 | 1) => {
		const before = sectionOrder(saved)
		const i = before.indexOf(id)
		if (i < 0) return false
		if ((by < 0 && i === 0) || (by > 0 && i === before.length - 1)) {
			say(`${nameOf(id)} is already ${by < 0 ? 'first' : 'last'}`)
			return false
		}
		const next = moveDashboardSection(saved, id, by)
		onChange(next)
		announce(id, next)
		return true
	}
	const jump = (id: DashboardSectionId, index: number) => {
		const before = sectionOrder(saved)
		const i = before.indexOf(id)
		const to = Math.max(0, Math.min(before.length - 1, index))
		if (i < 0) return
		if (i === to) {
			say(`${nameOf(id)} is already ${to === 0 ? 'first' : 'last'}`)
			return
		}
		const next = moveDashboardSectionTo(saved, id, to)
		onChange(next)
		announce(id, next)
	}
	const sectionUnder = (clientY: number, skip: DashboardSectionId) => {
		const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-section]')
		if (!rows) return null
		for (const row of rows) {
			const id = row.dataset.section
			if (!id || id === skip || !isDashboardSection(id)) continue
			const box = row.getBoundingClientRect()
			if (clientY >= box.top && clientY <= box.bottom) return id
		}
		return null
	}
	const onPointerDown = (id: DashboardSectionId) => (e: PointerEvent<HTMLLIElement>) => {
		if (e.button !== 0) return
		const target = e.target as HTMLElement
		if (target.closest('button') && !target.closest('.dash-handle')) return
		pointer.current = e.pointerId
		dragging.current = id
		overId.current = null
		setDragId(id)
		setOver(null)
		e.currentTarget.setPointerCapture(e.pointerId)
	}
	const onPointerMove = (e: PointerEvent<HTMLLIElement>) => {
		if (dragging.current == null || e.pointerId !== pointer.current) return
		const hit = sectionUnder(e.clientY, dragging.current)
		if (hit === overId.current) return
		overId.current = hit
		setOver(hit)
	}
	const finish = (e: PointerEvent<HTMLLIElement>) => {
		if (dragging.current == null || e.pointerId !== pointer.current) return
		const id = dragging.current
		const target = overId.current
		dragging.current = null
		pointer.current = null
		overId.current = null
		setDragId(null)
		setOver(null)
		if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
		if (e.type === 'pointercancel' || !target) return
		const next = placeDashboardSection(saved, id, target)
		onChange(next)
		announce(id, next)
	}
	const keepFocus = (id: DashboardSectionId, by: -1 | 1, button: HTMLButtonElement) => {
		const at = sectionOrder(moveDashboardSection(saved, id, by)).indexOf(id)
		const atEnd = (by < 0 && at === 0) || (by > 0 && at === order.length - 1)
		if (!atEnd) return
		button.closest('[data-section]')?.querySelector<HTMLButtonElement>(by < 0 ? 'button[data-dir="down"]' : 'button[data-dir="up"]')?.focus()
	}
	const onKeyDown = (id: DashboardSectionId) => (e: KeyboardEvent<HTMLButtonElement>) => {
		if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'Home' && e.key !== 'End') return
		e.preventDefault()
		if (e.key === 'ArrowUp') shift(id, -1)
		else if (e.key === 'ArrowDown') shift(id, 1)
		else jump(id, e.key === 'Home' ? 0 : order.length - 1)
	}
	const onMoveClick = (id: DashboardSectionId, by: -1 | 1) => (e: MouseEvent<HTMLButtonElement>) => {
		if (!shift(id, by)) return
		keepFocus(id, by, e.currentTarget)
	}
	return (
		<>
			<p className="dash-kicker" id="dash-sections-label">
				Sections
			</p>
			<ol ref={listRef} className="glass group dash-order" aria-labelledby="dash-sections-label" style={{'--inset': '63px'} as CSSProperties}>
				{order.map((id, i) => {
					const section = DASHBOARD_SECTIONS.find((item) => item.id === id)
					if (!section) return null
					return (
						<li key={id} className="row static" data-section={id} aria-posinset={i + 1} aria-setsize={order.length} data-dragging={dragId === id ? 'true' : undefined} data-over={over === id ? 'true' : undefined} onPointerDown={onPointerDown(id)} onPointerMove={onPointerMove} onPointerUp={finish} onPointerCancel={finish}>
							<button type="button" className="icon-btn dash-handle" aria-label={`Reorder ${section.name}`} aria-describedby="dash-reorder-help" onKeyDown={onKeyDown(id)}>
								<Icon name="grip" size={16} />
							</button>
							<span className="main">
								<b>{section.name}</b>
							</span>
							<button type="button" className="icon-btn" data-dir="up" aria-label={`Move ${section.name} up`} disabled={i === 0} onClick={onMoveClick(id, -1)}>
								<Icon name="chevron-up" size={18} />
							</button>
							<button type="button" className="icon-btn" data-dir="down" aria-label={`Move ${section.name} down`} disabled={i === order.length - 1} onClick={onMoveClick(id, 1)}>
								<Icon name="chevron-down" size={18} />
							</button>
						</li>
					)
				})}
			</ol>
			<p id="dash-reorder-help" className="sr-only">
				Drag to move this section. Arrow up and arrow down move it too. Home and End move it to the start or the end.
			</p>
			<div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{note}
			</div>
		</>
	)
}
