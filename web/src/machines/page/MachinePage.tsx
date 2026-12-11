// One column for this server, a joined computer, a virtual machine, and a system container.
// The same file fills a phone panel and a desktop window: it is the width of its container, not the viewport.
// Order is header, the terminal row, install connector, gauges, power, up time and address, the tab strip, then the section.
import {useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode} from 'react'

import {useMachineTabs} from '../../data'
import {hasIcon, Icon} from '../../icons'
import {showBackButton} from '../../navStack'
import {rovingKeyDown, rovingTabIndex, TAB_SELECTOR} from '../../roving'
import {haptic, InWindow} from '../../ui'
import {FEATURES, featuresFor, POWER, powerFor, type FeatureId, type MachineCaps, type MachineKind, type MachinePowerState, type PowerActionId} from './features'
import {machineKindLabel} from './kindLabel'
import {keepPageAtTop} from './openScroll'

/** The scrolling page this section lives in. A window, a phone sheet, and the desktop detail pane all scroll. */
function scrollPort(el: HTMLElement): HTMLElement | null {
	let node = el.parentElement
	while (node) {
		const overflow = getComputedStyle(node).overflowY
		if (overflow === 'auto' || overflow === 'scroll') return node
		node = node.parentElement
	}
	return null
}

const STATUS_COLOR: Record<string, string> = {
	running: 'var(--green)',
	stopped: 'var(--muted)',
	busy: 'var(--blue)',
	update: 'var(--yellow)',
	error: 'var(--red)',
}

export type MachinePageProps = {
	kind: MachineKind
	name: string
	/** Joined computer that hosts this virtual machine. Other kinds ignore it. */
	hostName?: string
	status: {kind: string; label: string}
	caps: MachineCaps
	powerState: MachinePowerState
	section: FeatureId
	onSection: (id: FeatureId) => void
	onPower: (id: PowerActionId) => void
	/** Power uses this when the tab list must stay up while the power cap is off. Defaults to `caps`. */
	powerCaps?: MachineCaps
	terminal?: {enabled: boolean; onOpen: () => void}
	desktop?: {enabled: boolean; onOpen: () => void}
	pin?: ReactNode
	/** Install connector, directly under Terminal, Desktop, and Pin. */
	install?: ReactNode
	/** Gauges. Under install, above power. */
	stats?: ReactNode
	/** Up time, the network rate, and the address. Under power, above the tabs. */
	facts?: ReactNode
	onBack?: () => void
	backLabel?: string
	/** Distinguishes two machines that share a kind and a name. */
	pageKey?: string
	children: ReactNode
}

/** Shared machine page. A missing `desktop` prop leaves the Desktop button out. A container passes nothing. */
export function MachinePage({kind, name, hostName, status, caps, powerState, section, onSection, onPower, powerCaps, terminal, desktop, pin, install, stats, facts, onBack, backLabel, pageKey, children}: MachinePageProps) {
	const saved = useMachineTabs().data?.order
	const inWindow = useContext(InWindow)
	const back = showBackButton(inWindow ? 'window' : 'phone') ? onBack : undefined
	const tabs = featuresFor(kind, caps, saved)
	const selected = tabs.includes(section) ? section : (tabs[0] ?? 'summary')
	const power = powerFor(kind, powerState, powerCaps ?? caps)
	const tabRefs = useRef(new Map<string, HTMLButtonElement>())
	const rootRef = useRef<HTMLDivElement>(null)
	const sectionRef = useRef<HTMLDivElement>(null)
	const sectionBodyRef = useRef<HTMLDivElement>(null)
	const floorKey = useRef('')
	const openKey = useRef('')
	const [sectionFloor, setSectionFloor] = useState(0)
	useLayoutEffect(() => {
		const id = `${kind}\0${pageKey ?? name}`
		const opening = openKey.current !== id
		openKey.current = id
		// Scroll the tab strip only. Scrolling the sheet would leave it off the top, and a pull-down close starts only at the top.
		tabRefs.current.get(selected)?.scrollIntoView({inline: 'nearest', block: 'nearest', container: 'nearest'} as ScrollIntoViewOptions)
		keepPageAtTop(opening, rootRef.current ? scrollPort(rootRef.current) : null)
	}, [kind, name, pageKey, selected])
	// A shorter tab keeps the height already taken by a taller one, up to the scrolling page.
	useLayoutEffect(() => {
		const section = sectionRef.current
		const body = sectionBodyRef.current
		if (!section || !body) return
		const id = `${kind}\0${pageKey ?? name}`
		const measure = () => {
			const port = scrollPort(section)
			const cap = port?.clientHeight ?? 0
			const content = body.offsetHeight
			const limited = cap > content ? content : cap > 0 ? cap : content
			setSectionFloor((prev) => {
				const sameMachine = floorKey.current === id
				floorKey.current = id
				const next = Math.max(sameMachine ? prev : 0, limited)
				return next === prev ? prev : next
			})
		}
		measure()
		const observer = new ResizeObserver(measure)
		observer.observe(body)
		return () => observer.disconnect()
	}, [kind, name, pageKey])
	return (
		<div ref={rootRef} className="machine-page" style={{display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0}}>
			<header className="page-head" style={{margin: '6px 0 14px', minWidth: 0}}>
				{back && (
					<button type="button" className="round-btn" aria-label={backLabel ?? 'Back'} onClick={() => (haptic(6), back())}>
						<Icon name="back" size={18} />
					</button>
				)}
				<div className="machine-page-name">
					<h1 className="title">{name}</h1>
					<span className="machine-page-kind">{machineKindLabel(kind, hostName)}</span>
				</div>
				<span className={`pill${status.kind === 'busy' ? ' busy' : ''}`} style={{'--c': STATUS_COLOR[status.kind] ?? 'var(--muted)'} as CSSProperties}>
					<i />
					{status.label}
				</span>
			</header>
			{(terminal || desktop || pin) && (
				<div className="primary-row">
					{terminal && (
						<button type="button" className="btn primary" disabled={!terminal.enabled} onClick={() => (haptic(8), terminal.onOpen())}>
							<Icon name="terminal" size={20} /> Terminal
						</button>
					)}
					{desktop && (
						<button type="button" className="btn" disabled={!desktop.enabled} onClick={() => (haptic(8), desktop.onOpen())}>
							<Icon name="devices" size={20} /> Desktop
						</button>
					)}
					{pin}
				</div>
			)}
			{install ? <div className="machine-page-install">{install}</div> : null}
			{stats ? <div className="machine-page-stats">{stats}</div> : null}
			{power.length > 0 && (
				<div className="machine-page-power" aria-label="Power">
					{power.map((id) => (
						<button key={id} type="button" className="action" onClick={() => (haptic(8), onPower(id))}>
							{hasIcon(POWER[id].icon) && <Icon name={POWER[id].icon} size={22} style={{color: POWER[id].color}} />}
							{POWER[id].label}
						</button>
					))}
				</div>
			)}
			{facts ? <div className="machine-page-facts">{facts}</div> : null}
			<div
				className="segmented glass"
				role="tablist"
				aria-label="Sections"
				style={{width: 'max-content', maxWidth: '100%', minWidth: 0, marginBottom: 14, gridAutoColumns: 'max-content', overflowX: 'auto', scrollbarWidth: 'none'}}
				onKeyDown={(e) => rovingKeyDown(e, TAB_SELECTOR, 'horizontal')}
			>
				{tabs.map((id, index) => (
					<button
						key={id}
						type="button"
						role="tab"
						ref={(node) => {
							if (node) tabRefs.current.set(id, node)
							else tabRefs.current.delete(id)
						}}
						aria-selected={id === selected}
						tabIndex={rovingTabIndex(id === selected, index, true)}
						style={{whiteSpace: 'nowrap', paddingInline: 12}}
						onClick={() => (haptic(5), onSection(id))}
					>
						{hasIcon(FEATURES[id].icon) && <Icon name={FEATURES[id].icon} size={15} style={{color: FEATURES[id].color}} />}
						{FEATURES[id].label}
					</button>
				))}
			</div>
			<div
				className="machine-page-section"
				role="tabpanel"
				ref={sectionRef}
				style={{'--section-floor': `${sectionFloor}px`} as CSSProperties}
			>
				<div className="machine-page-section-body" ref={sectionBodyRef}>
					{children}
				</div>
			</div>
		</div>
	)
}
