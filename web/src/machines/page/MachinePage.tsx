import {useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode} from 'react'

import {useMachineTabs} from '../../data'
import {hasIcon, Icon} from '../../icons'
import {showBackButton} from '../../navStack'
import {rovingKeyDown, rovingTabIndex, TAB_SELECTOR} from '../../roving'
import {haptic, InWindow} from '../../ui'
import {FEATURES, featuresFor, POWER, powerFor, type FeatureId, type MachineCaps, type MachineKind, type MachinePowerState, type PowerActionId} from './features'
import {machineKindLabel} from './kindLabel'
import {keepPageAtTop} from './openScroll'
import {LookEditor, LookIcon, lookKey, useLooks} from '../../fleet/looks'
import {isOwner} from '../../isOwner'
import {useUser} from '../../data'
import type {FleetKind} from '../../fleet/list'
import type {IconName} from '../../icons'

const LOOK_KIND: Record<MachineKind, FleetKind> = {server: 'server', computer: 'computer', vm: 'guest', container: 'container'}
const LOOK_ICON: Record<MachineKind, IconName> = {server: 'server', computer: 'machine', vm: 'vm', container: 'category'}
const LOOK_BG = 'linear-gradient(140deg,#3a3a3c,#1c1c1e)'

function HeadLook({kind, id, name}: {kind: MachineKind; id: string; name: string}) {
	const fleetKind = LOOK_KIND[kind]
	const look = useLooks().data?.[lookKey(fleetKind, id)]
	const owner = isOwner(useUser().data)
	const [editing, setEditing] = useState(false)
	const tile = <LookIcon look={look} icon={LOOK_ICON[kind]} bg={LOOK_BG} size={20} className="vm-os machine-page-look" />
	return (
		<>
			{owner ? (
				<button type="button" className="machine-page-look-btn" aria-label={`Name and icon for ${name}`} title="Name and icon" onClick={() => (haptic(6), setEditing(true))}>
					{tile}
					<span className="machine-page-look-pen" aria-hidden="true">
						<Icon name="pencil" size={10} />
					</span>
				</button>
			) : (
				tile
			)}
			{editing ? <LookEditor kind={fleetKind} id={id} name={name} icon={LOOK_ICON[kind]} bg={LOOK_BG} onClose={() => setEditing(false)} /> : null}
		</>
	)
}

function useShownName(kind: MachineKind, id: string | undefined, name: string) {
	const looks = useLooks().data
	return (id && looks?.[lookKey(LOOK_KIND[kind], id)]?.name) || name
}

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
	hostName?: string
	status: {kind: string; label: string}
	caps: MachineCaps
	powerState: MachinePowerState
	section: FeatureId
	onSection: (id: FeatureId) => void
	onPower: (id: PowerActionId) => void
	powerCaps?: MachineCaps
	terminal?: {enabled: boolean; onOpen: () => void}
	desktop?: {enabled: boolean; onOpen: () => void}
	pin?: ReactNode
	install?: ReactNode
	stats?: ReactNode
	facts?: ReactNode
	onBack?: () => void
	backLabel?: string
	pageKey?: string
	lookId?: string
	children: ReactNode
}

export function MachinePage({kind, name, hostName, status, caps, powerState, section, onSection, onPower, powerCaps, terminal, desktop, pin, install, stats, facts, onBack, backLabel, pageKey, lookId, children}: MachinePageProps) {
	const shownName = useShownName(kind, lookId, name)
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
		tabRefs.current.get(selected)?.scrollIntoView({inline: 'nearest', block: 'nearest', container: 'nearest'} as ScrollIntoViewOptions)
		keepPageAtTop(opening, rootRef.current ? scrollPort(rootRef.current) : null)
	}, [kind, name, pageKey, selected])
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
				{lookId ? <HeadLook kind={kind} id={lookId} name={name} /> : null}
				<div className="machine-page-name">
					<h1 className="title">{shownName}</h1>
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
