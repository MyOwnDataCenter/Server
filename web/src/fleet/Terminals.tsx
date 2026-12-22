// Orchestrator. The same screen is the phone page and the desktop window.
// One row opens at a time. For-Each opens the controls on every row the filter still shows.
import {lazy, Suspense, useEffect, useMemo, useRef, useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query, type Machine} from '../api'
import {queryProblem, useBrowserOnline} from '../connection'
import {useContainers, type Container} from '../containers/containerModel'
import {useBootstrap, useMachines, usePaceInterval, useUser} from '../data'
import {Icon, type IconName} from '../icons'
import {isOwner} from '../isOwner'
import {containerAgent, guestAgent, isContainerAgent, isGuestAgent, linuxConnectorOs} from '../swarm/guestLink'
import {swarmGaugeItems, type SwarmMetrics} from '../swarm/gauges'
import {agentMay, useSwarm, type Agent} from '../swarm/Swarm'
import {FilterBar} from '../FilterBar'
import {rovingKeyDown, rovingTabIndex, TAB_SELECTOR} from '../roving'
import {StatusPill, haptic} from '../ui'
import {SERVER_FLEET_ID, containerFleetId} from './list'
import {holdRemovedJoinedRows, ORCHESTRATOR_TABS, onOrchestratorTab, orderJoinedComputers, type OrchFacts, type OrchTab} from './orchestratorLogic'
import {OPEN_ORCHESTRATOR, takePendingOrchestratorTab} from './openOrchestrator'
import {OrchAction, type OrchSubject} from './orchestratorCards'
import {Ease, MOTION_MS, MotionSlot, useListMotion} from './MachineManager'
import {
	filterLabel,
	filterSlot,
	fleetStatus,
	healthPill,
	isOffline,
	isOnline,
	managerHealth,
	managerRows,
	nextFilter,
	reachLabel,
	worstAlert,
	type FilterSlot,
	type ManagerFilter,
	type ManagerHealth,
	type ManagerKind,
} from './machineManagerLogic'
import {useServerGaugeMetrics} from './serverGauges'
import {completeMachine, forEachCounts, forEachFinished, forEachShown, startForEach, supportsDirectTerminal, type ForEachPass} from './terminalsLogic'

const TerminalTabs = lazy(() => import('../TerminalTabs').then((m) => ({default: m.TerminalTabs})))

const FILTER_SLOTS: FilterSlot[] = ['all', 'kind', 'health', 'reach']

type Alert = {agentId: string; severity: 'info' | 'warning' | 'critical'}

type TermRow = {
	id: string
	kind: ManagerKind
	name: string
	offline: boolean
	online: boolean
	health: ManagerHealth
	agentId: string | null
	/** The container's own login, when its connector shell is not the one to open. */
	login?: {name: string; hostId?: string}
	state?: string
	progress?: number
	icon: IconName
	iconBg: string
	subject: OrchSubject
	lastSeen?: number | null
}

function snaps(metrics: SwarmMetrics | null | undefined) {
	return swarmGaugeItems(metrics).map((g) => ({name: g.k, percent: g.p, ready: g.ready}))
}

function look(kind: ManagerKind): {icon: IconName; iconBg: string} {
	if (kind === 'server') return {icon: 'server', iconBg: 'linear-gradient(140deg,#2b2b2b,#0b0b0b)'}
	if (kind === 'guest') return {icon: 'vm', iconBg: 'linear-gradient(140deg,#3a3a3c,#1c1c1e)'}
	if (kind === 'container') return {icon: 'category', iconBg: 'linear-gradient(140deg,#3a3a3c,#1c1c1e)'}
	return {icon: 'machine', iconBg: 'linear-gradient(140deg,#3a3a3c,#1c1c1e)'}
}

const ACTION_WORD: Record<OrchTab, string> = {
	terminals: 'terminal',
	connector: 'connector',
	os: 'OS update',
	backup: 'backup',
	snapshot: 'snapshot',
	move: 'move',
	joined: 'remove',
}

export function Terminals() {
	const boot = useBootstrap()
	const machines = useMachines()
	const swarm = useSwarm()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(machines, browserOnline)
	const swarmProblem = queryProblem(swarm, browserOnline)
	const serverShell = isOwner(useUser().data)
	const serverName = boot.server?.device || 'This server'
	const list = machines.data ?? []
	const agents = swarm.data ?? []
	const [tab, setTab] = useState<OrchTab>(() => takePendingOrchestratorTab() ?? 'terminals')
	const containers = useContainers(true)
	const containerList = containers.data ?? []
	const serverGauges = useServerGaugeMetrics()
	const alertPace = usePaceInterval('list', 'alerts', 10_000)
	const alertsQ = useQuery({
		queryKey: ['swarm.alerts'],
		queryFn: () => query<Alert[]>('swarm.alerts'),
		refetchInterval: alertPace,
		enabled: agents.length > 0,
	})
	const alerts = alertsQ.data ?? []
	const liveRows = useMemo(
		() => orchRows({tab, serverName, serverShell, serverMetrics: serverGauges.metrics, agents, machines: list, containers: containerList, alerts}),
		[tab, serverName, serverShell, serverGauges.metrics, agents, list, containerList, alerts],
	)

	const [queryText, setQueryText] = useState('')
	const [filter, setFilter] = useState<ManagerFilter>('all')
	const [openId, setOpenId] = useState<string | null>(null)
	const [menuOpen, setMenuOpen] = useState(false)
	const [pass, setPass] = useState<ForEachPass | null>(null)
	const [releasedJoined, setReleasedJoined] = useState<ReadonlySet<string>>(() => new Set())
	const lastJoined = useRef<TermRow[]>([])
	const menuRef = useRef<HTMLDivElement>(null)
	const menuItem = useRef<HTMLButtonElement>(null)
	const endBtn = useRef<HTMLButtonElement>(null)
	const endTimer = useRef(0)
	const passWas = useRef(false)
	const capable = useMemo(() => {
		if (tab !== 'joined') return liveRows
		return holdRemovedJoinedRows(liveRows, lastJoined.current, (id) => {
			if (releasedJoined.has(id)) return false
			if (pass) return pass.ids.includes(id) && !pass.done.includes(id)
			return openId === id
		})
	}, [tab, liveRows, pass, openId, releasedJoined])
	lastJoined.current = tab === 'joined' ? capable : []

	const filtered = managerRows(capable, filter, queryText)
	const shownIds = pass ? forEachShown(pass, capable.map((row) => row.id)) : filtered.map((row) => row.id)
	const shownKey = shownIds.join('\0')
	const slots = useListMotion(shownIds)
	const byId = new Map(capable.map((row) => [row.id, row]))
	const counts = pass ? forEachCounts(pass) : null
	const online = capable.filter((row) => row.online).length
	const status = fleetStatus({shown: filtered.length, total: capable.length, online, filter})

	useEffect(() => {
		const onOpen = () => {
			const next = takePendingOrchestratorTab()
			if (next) choose(next)
		}
		window.addEventListener(OPEN_ORCHESTRATOR, onOpen)
		return () => window.removeEventListener(OPEN_ORCHESTRATOR, onOpen)
	}, [tab])
	useEffect(() => {
		setOpenId(null)
	}, [queryText, filter])
	useEffect(() => {
		const ids = shownKey ? shownKey.split('\0') : []
		if (openId && !ids.includes(openId)) setOpenId(null)
	}, [shownKey, openId])
	useEffect(() => () => window.clearTimeout(endTimer.current), [])
	useEffect(() => {
		if (pass && !passWas.current) endBtn.current?.focus()
		passWas.current = !!pass
	}, [pass])
	useEffect(() => {
		if (!menuOpen) return
		menuItem.current?.focus()
		const onDoc = (e: PointerEvent) => {
			if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
		}
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				setMenuOpen(false)
				menuRef.current?.querySelector('button')?.focus()
			}
		}
		document.addEventListener('pointerdown', onDoc)
		document.addEventListener('keydown', onKey)
		return () => {
			document.removeEventListener('pointerdown', onDoc)
			document.removeEventListener('keydown', onKey)
		}
	}, [menuOpen])

	const choose = (next: OrchTab) => {
		if (next === tab) return
		haptic(6)
		window.clearTimeout(endTimer.current)
		setTab(next)
		setPass(null)
		setOpenId(null)
		setReleasedJoined(new Set())
		setMenuOpen(false)
	}
	const toggle = (id: string) => {
		haptic(8)
		setOpenId((cur) => (cur === id ? null : id))
	}
	const begin = () => {
		setMenuOpen(false)
		const ids = filtered.map((row) => row.id)
		if (!ids.length) return
		window.clearTimeout(endTimer.current)
		setPass(startForEach(ids))
	}
	const end = () => {
		window.clearTimeout(endTimer.current)
		setPass(null)
		setReleasedJoined(new Set())
	}
	const closeJoined = (id: string) => {
		if (pass) return
		setReleasedJoined((cur) => new Set(cur).add(id))
		setOpenId((cur) => (cur === id ? null : cur))
	}
	const complete = (id: string) => {
		if (!pass || pass.done.includes(id)) return
		haptic(6)
		const next = completeMachine(pass, id)
		setOpenId((cur) => (cur === id ? null : cur))
		setPass(next)
		if (!forEachFinished(next)) return
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
		window.clearTimeout(endTimer.current)
		endTimer.current = window.setTimeout(() => setPass(null), reduced ? 0 : MOTION_MS + 40)
	}

	return (
		<div className="mm tm">
			<div className="mm-top">
				<h1 className="title">Orchestrator</h1>
				<div className="mm-add" ref={menuRef}>
					{pass ? (
						<button ref={endBtn} type="button" className="btn small mm-add-btn" aria-label="End for-each mode" onClick={end}>
							<Icon name="close" size={18} />
						</button>
					) : (
						<>
							<button
								type="button"
								className="btn small mm-add-btn"
								aria-label="More"
								aria-haspopup="menu"
								aria-expanded={menuOpen}
								aria-controls="tm-menu"
								onClick={() => {
									haptic(6)
									setMenuOpen((v) => !v)
								}}
							>
								<Icon name="dots" size={18} />
							</button>
							{menuOpen && (
								<div id="tm-menu" className="mm-menu glass" role="menu" aria-label="More">
									<button ref={menuItem} type="button" role="menuitem" disabled={!filtered.length} onClick={begin}>
										For-Each
									</button>
								</div>
							)}
						</>
					)}
				</div>
			</div>
			<div className="orch-tabs segmented" role="tablist" aria-label="Orchestrator" onKeyDown={(e) => rovingKeyDown(e, TAB_SELECTOR, 'horizontal')}>
				{ORCHESTRATOR_TABS.map((item, index) => (
					<button key={item.id} type="button" role="tab" aria-selected={tab === item.id} tabIndex={rovingTabIndex(tab === item.id, index, true)} onClick={() => choose(item.id)}>
						{item.label}
					</button>
				))}
			</div>
			<p className="subtitle">
				{machines.isLoading ? (
					'Loading…'
				) : problem ? (
					'Can’t reach your server'
				) : (
					<>
						{status.shown && <span>{status.shown}</span>}
						{status.shown && <span className="mm-status-gap"> · </span>}
						<span>{status.online}</span>
					</>
				)}
			</p>
			<div className="mm-tools">
				{pass && counts ? (
					<p className="tm-pass" role="status">
						For-Each Mode: {counts.done} of {counts.total} machines complete
					</p>
				) : (
					<FilterBar
						query={queryText}
						onQuery={setQueryText}
						queryLabel="Find a machine"
						placeholder="Name"
						slotsLabel="Which machines"
						slots={FILTER_SLOTS.map((slot) => ({id: slot, label: filterLabel(filter, slot), pressed: filterSlot(filter) === slot}))}
						onSlot={(slot) => setFilter((cur) => nextFilter(cur, slot))}
					/>
				)}
			</div>
			{problem && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{problem}
				</div>
			)}
			{serverShell && swarmProblem && !problem && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{swarmProblem}
				</div>
			)}
			{(machines.isLoading || containers.isLoading) && <div className="skeleton" style={{height: 64, borderRadius: 16, marginTop: 12}} />}
			<div className="mm-list screen-list glass">
				{slots.map((slot) => {
					const row = byId.get(slot.id)
					if (!row) return null
					const open = slot.phase === 'stay' && (!!pass || openId === row.id)
					const done = !!pass?.done.includes(row.id)
					const reach = reachLabel(row.kind, row.online, row.state, row.progress)
					const health = healthPill(row.health)
					const word = ACTION_WORD[tab]
					const openLabel = tab === 'terminals'
						? (open ? `Close terminal on ${row.name}, ${reach.label}, ${health.label}` : `Open terminal on ${row.name}, ${reach.label}, ${health.label}`)
						: (open ? `Close ${word} on ${row.name}, ${reach.label}, ${health.label}` : `Open ${word} on ${row.name}, ${reach.label}, ${health.label}`)
					return (
						<MotionSlot key={slot.id} phase={slot.phase}>
							<article className={open ? 'mm-row is-open' : 'mm-row'}>
								<div className="tm-line">
									{pass && (
										<label className="tm-check">
											<input type="checkbox" checked={done} aria-label={`Mark ${row.name} complete`} onChange={() => complete(row.id)} />
										</label>
									)}
									<button
										type="button"
										className="mm-head"
										aria-expanded={open}
										aria-label={openLabel}
										onClick={() => {
											if (!pass) toggle(row.id)
										}}
									>
										<span className="vm-os mm-ico" style={{background: row.iconBg}}>
											<Icon name={row.icon} size={22} />
										</span>
										<span className="mm-name">{row.name}</span>
										<span className="mm-pills">
											<StatusPill {...reach} />
											<StatusPill {...health} />
										</span>
										<Icon name={open ? 'chevron-down' : 'chevron'} size={18} className="mm-chev" />
									</button>
								</div>
								<Ease open={open}>
									<div className="tm-card">
										{open && tab === 'terminals' && (
											<Suspense fallback={<div className="tm-wait"><span className="spinner" aria-label="Opening terminal" /></div>}>
												<TerminalTabs
													inline
													agent={!row.login && row.agentId ? {id: row.agentId, name: row.name} : undefined}
													container={row.login ? {name: row.login.name, mode: 'console', ...(row.login.hostId ? {agentId: row.login.hostId} : {})} : undefined}
													input={row.login ? '\r' : undefined}
													machine={row.name}
													onClose={() => setOpenId((cur) => (cur === row.id ? null : cur))}
												/>
											</Suspense>
										)}
										{open && tab !== 'terminals' && <OrchAction tab={tab} subject={row.subject} onClose={() => closeJoined(row.id)} />}
									</div>
								</Ease>
							</article>
						</MotionSlot>
					)
				})}
			</div>
			{!machines.isLoading && !containers.isLoading && !pass && shownIds.length === 0 && <p className="quiet mm-empty">No machines match.</p>}
		</div>
	)
}

function orchRows(input: {
	tab: OrchTab
	serverName: string
	serverShell: boolean
	serverMetrics: SwarmMetrics | null | undefined
	agents: readonly Agent[]
	machines: readonly Machine[]
	containers: readonly Container[]
	alerts: readonly Alert[]
}): TermRow[] {
	const names = input.containers.map((c) => c.name)
	const rows: TermRow[] = []
	const keep = (facts: OrchFacts, granted: boolean) => {
		if (input.tab === 'terminals' && !supportsDirectTerminal({kind: facts.kind, granted, serverShell: input.serverShell})) return false
		return onOrchestratorTab(input.tab, facts)
	}
	const serverFacts: OrchFacts = {kind: 'server', serverShell: input.serverShell, canBackup: input.serverShell}
	if (keep(serverFacts, true)) {
		rows.push({
			id: 'server',
			kind: 'server',
			name: input.serverName,
			offline: isOffline('server', true),
			online: isOnline('server', true),
			health: managerHealth({kind: 'server', online: true, connectorOnline: true, alert: null, gauges: snaps(input.serverMetrics)}),
			agentId: null,
			subject: {kind: 'server', name: input.serverName},
			...look('server'),
		})
	}
	for (const agent of input.agents.filter((a) => !isGuestAgent(a) && !isContainerAgent(a))) {
		const facts: OrchFacts = {
			kind: 'computer',
			terminal: agentMay(agent, 'terminal'),
			hasConnector: true,
			osUpdate: !!agent.info?.updateCommand,
			canBackup: agentMay(agent, 'backup'),
		}
		if (!keep(facts, !!facts.terminal)) continue
		const alert = worstAlert(input.alerts.filter((a) => a.agentId === agent.id).map((a) => a.severity))
		rows.push({
			id: agent.id,
			kind: 'computer',
			name: agent.name,
			offline: isOffline('computer', agent.online),
			online: isOnline('computer', agent.online),
			health: managerHealth({kind: 'computer', online: agent.online, connectorOnline: agent.online, alert, gauges: snaps(agent.metrics)}),
			agentId: agent.id,
			subject: {kind: 'computer', agent},
			lastSeen: agent.lastSeen,
			...look('computer'),
		})
	}
	for (const machine of input.machines) {
		const agent = guestAgent(input.agents, machine.id) ?? null
		const facts: OrchFacts = {
			kind: 'guest',
			terminal: !!agent && agentMay(agent, 'terminal'),
			hasConnector: !!agent,
			canInstallConnector: !agent && linuxConnectorOs(machine.osId),
			osUpdate: !!agent?.info?.updateCommand,
			canBackup: true,
			canSnapshot: true,
			canMove: true,
		}
		if (!keep(facts, !!facts.terminal)) continue
		const connectorOnline = !!agent?.online
		const alert = worstAlert(input.alerts.filter((a) => a.agentId === agent?.id).map((a) => a.severity))
		const running = machine.state === 'running'
		rows.push({
			id: machine.id,
			kind: 'guest',
			name: machine.name,
			offline: isOffline('guest', running, machine.state),
			online: isOnline('guest', running, machine.state),
			health: managerHealth({kind: 'guest', online: running, connectorOnline, alert, gauges: connectorOnline && agent ? snaps(agent.metrics) : []}),
			agentId: agent?.id ?? null,
			state: machine.state,
			progress: machine.installProgress,
			subject: {kind: 'guest', machine, agent},
			...look('guest'),
		})
	}
	for (const container of input.containers) {
		if (container.pending) continue
		const agent = containerAgent(input.agents, container.name, container.hostId) ?? null
		const running = container.status === 'running'
		const grant = !!agent && agentMay(agent, 'terminal')
		const facts: OrchFacts = {
			kind: 'container',
			terminal: running || grant,
			hasConnector: !!agent,
			canInstallConnector: !agent && linuxConnectorOs(container.os) && running,
			osUpdate: !!agent?.info?.updateCommand,
			canBackup: true,
			canSnapshot: true,
			canMove: true,
		}
		if (!keep(facts, !!facts.terminal)) continue
		const connectorOnline = !!agent?.online
		const connectorShell = connectorOnline && grant
		const alert = worstAlert(input.alerts.filter((a) => a.agentId === agent?.id).map((a) => a.severity))
		const hostId = container.hostId && container.hostId !== SERVER_FLEET_ID ? container.hostId : undefined
		rows.push({
			id: containerFleetId(container),
			kind: 'container',
			name: container.name,
			offline: isOffline('container', running, container.status),
			online: isOnline('container', running, container.status),
			health: managerHealth({kind: 'container', online: running, connectorOnline, alert, gauges: connectorOnline && agent ? snaps(agent.metrics) : []}),
			agentId: agent?.id ?? null,
			login: connectorShell || !running ? undefined : {name: container.name, hostId},
			state: container.status,
			subject: {kind: 'container', container, agent, names},
			...look('container'),
		})
	}
	if (input.tab === 'joined') return orderJoinedComputers(rows)
	return rows
}
