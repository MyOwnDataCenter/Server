import {lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode} from 'react'

import {SERVER_DESKTOP, type UserApp} from '../api'
import {queryProblem, useBrowserOnline} from '../connection'
import {useDesktop} from '../desktop/context'
import {MachineScreen} from '../desktop/MachineScreen'
import {agentIdFromScreen, joinedComputerScreen, openMachineTerminal, openRemoteDesktop} from '../desktop/openScreen'
import {useBootstrap, useMachines, useUser} from '../data'
import {isOwner} from '../isOwner'
import {ComputerMachinePage} from '../machines/page/ComputerMachinePage'
import {DesktopShell, type DrillId} from '../machines/page/DesktopShell'
import {PhoneStack} from '../machines/page/PhoneStack'
import {VmMachinePage} from '../machines/page/VmMachinePage'
import {hostedVms} from '../fleet/hostedVms'
import {computerFleetInput, containerFleetId, containerFleetInput, fleetList, guestFleetInput, SERVER_FLEET_ID} from '../fleet/list'
import type {ManagerFilter} from '../fleet/machineManagerLogic'
import {machinesInSet} from '../fleet/machineLimit'
import {OPEN_FLEET, takePendingFleet, type FleetOpen} from '../fleet/openMember'
import {handOffToOverlay} from '../overlayHistory'
import {historyHoldsMemberStack, memberStackFromHistory, memberStackState, openMember as stackMember, popMember, type MemberFrame, type MemberKind} from '../navStack'

import {ServerSheet} from '../fleet/ServerSheet'
import {containerState, ContainerDetail, useContainers, useContainerStatus} from '../containers/Containers'
import {containerAgent, guestAgent, isContainerAgent, isGuestAgent} from '../swarm/guestLink'

import {LocalSwarm, useSwarm} from '../swarm/Swarm'

import {applyPrefsUpdate} from '../photoPrefs'
import {dismissTutorial, type TutorialId} from '../tutorials'
import {Icon} from '../icons'
import {haptic, type Prefs} from '../ui'
import {MachineManager} from '../fleet/MachineManager'
import {TransferJobs} from '../transfers/TransferJobs'


const LIST_WIDTH_KEY = 'omarchy-server:machines-list-width'
/** Name field plus All, Physical, Unhealthy, and Offline on one line. */
const LIST_WIDTH_MIN = 360
/** Starts at that floor. A wider choice is remembered. */
const LIST_WIDTH_DEFAULT = 360
const LIST_WIDTH_MAX = 640
const LIST_BAR_PX = 10
const DETAIL_MIN = 160

function clampListWidth(n: number, max = LIST_WIDTH_MAX) {
	const cap = Math.max(LIST_WIDTH_MIN, max)
	if (!Number.isFinite(n)) return Math.min(LIST_WIDTH_DEFAULT, cap)
	return Math.round(Math.min(Math.max(n, LIST_WIDTH_MIN), cap))
}

function readListWidth(): number {
	try {
		const raw = localStorage.getItem(LIST_WIDTH_KEY)
		if (raw == null || raw === '') return LIST_WIDTH_DEFAULT
		return clampListWidth(Number(raw))
	} catch {
		return LIST_WIDTH_DEFAULT
	}
}

function writeListWidth(n: number) {
	try {
		localStorage.setItem(LIST_WIDTH_KEY, String(n))
	} catch {
		/* private mode: the width lasts for this visit */
	}
}

function MachinesSplit({list, detail, preferred, onPreferred}: {list: ReactNode; detail: ReactNode; preferred: number; onPreferred: (n: number, persist: boolean) => void}) {
	const ref = useRef<HTMLDivElement>(null)
	const [limit, setLimit] = useState(LIST_WIDTH_MAX)
	useEffect(() => {
		const el = ref.current
		if (!el) return
		const measure = () => {
			const room = el.getBoundingClientRect().width - LIST_BAR_PX - DETAIL_MIN
			setLimit(Math.max(LIST_WIDTH_MIN, Math.min(LIST_WIDTH_MAX, room)))
		}
		measure()
		const ro = new ResizeObserver(measure)
		ro.observe(el)
		return () => ro.disconnect()
	}, [])
	const width = clampListWidth(preferred, limit)
	const dragging = useRef(false)
	const widthFrom = (clientX: number) => {
		const split = ref.current
		if (!split) return width
		return clampListWidth(clientX - split.getBoundingClientRect().left, limit)
	}
	return (
		<div ref={ref} className="machines-split is-resizable" style={{gridTemplateColumns: `${width}px ${LIST_BAR_PX}px minmax(0, 1fr)`}}>
			<div className="machines-list">{list}</div>
			<div
				className="machines-split-bar"
				role="separator"
				aria-orientation="vertical"
				aria-valuenow={width}
				aria-valuemin={LIST_WIDTH_MIN}
				aria-valuemax={Math.round(limit)}
				aria-label="Machine list width"
				tabIndex={0}
				onPointerDown={(e) => {
					if (e.button !== 0) return
					e.preventDefault()
					dragging.current = true
					e.currentTarget.setPointerCapture(e.pointerId)
				}}
				onPointerMove={(e) => {
					if (!dragging.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return
					onPreferred(widthFrom(e.clientX), false)
				}}
				onPointerUp={(e) => {
					if (!dragging.current) return
					dragging.current = false
					onPreferred(widthFrom(e.clientX), true)
				}}
				onKeyDown={(e) => {
					const step = e.shiftKey ? 48 : 16
					let next: number | null = null
					if (e.key === 'ArrowLeft') next = width - step
					else if (e.key === 'ArrowRight') next = width + step
					else if (e.key === 'Home') next = LIST_WIDTH_MIN
					else if (e.key === 'End') next = limit
					if (next == null) return
					e.preventDefault()
					onPreferred(clampListWidth(next, limit), true)
				}}
			/>
			<div className="machines-detail">{detail}</div>
		</div>
	)
}

const CreateMachine = lazy(() => import('../CreateMachine').then((m) => ({default: m.CreateMachine})))

export function Machines({onOpenApp, onTerminal, windowId, prefs, setPrefs, flat = false, onlyIds = null}: {onOpenApp?: (app: UserApp) => void; onTerminal?: () => void; windowId?: string; prefs?: Prefs; setPrefs?: (next: Prefs) => void; flat?: boolean; onlyIds?: readonly string[] | null} = {}) {
	const desk = useDesktop()
	const boot = useBootstrap()
	const machines = useMachines()
	const swarm = useSwarm()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(machines, browserOnline)
	const swarmProblem = queryProblem(swarm, browserOnline)
	const owner = isOwner(useUser().data)
	// A desktop window keeps its own stack. The phone history belongs to the phone.
	const [stack, setStack] = useState<readonly MemberFrame[]>(() => (desk ? [] : (memberStackFromHistory(history.state) ?? [])))
	const stackRef = useRef(stack)
	stackRef.current = stack
	const top = stack[stack.length - 1] ?? null
	const selectedId = top?.kind === 'guest' ? top.id : null
	const computerId = top?.kind === 'computer' ? top.id : null
	const containerId = top?.kind === 'container' ? top.id : null
	const serverOpen = top?.kind === 'server'
	const [consoleId, setConsoleId] = useState<string | null>(null)
	const [createHost, setCreateHost] = useState<{id: string; name: string} | null>(null)
	const [adding, setAdding] = useState(false)
	const [listPreferred, setListPreferred] = useState(readListWidth)
	const [queryText, setQueryText] = useState('')
	const [filter, setFilter] = useState<ManagerFilter>('all')
	const list = machines.data ?? []
	const containerStatus = useContainerStatus(true)
	const containersQ = useContainers(containerStatus.data?.available === true)
	const containerRows = containersQ.data ?? []
	const serverName = boot.server?.device || 'This server'
	const agents = swarm.data ?? []
	const computer = agents.find((a) => a.id === computerId && !isGuestAgent(a) && !isContainerAgent(a)) ?? null
	const members = useMemo(
		() =>
			fleetList({
				server: {name: serverName},
				computers: agents
					.filter((a) => !isGuestAgent(a) && !isContainerAgent(a))
					.map((a) => computerFleetInput({id: a.id, name: a.name, online: a.online, allowed: a.allowed, on: a.on, libvirt: a.libvirt === true})),
				guests: list.map((m) => {
					const agent = guestAgent(agents, m.id)
					return guestFleetInput({id: m.id, name: m.name, state: m.state, hostId: m.hostId, connector: !!agent, backup: !!(agent?.allowed.backup && agent.on.backup)})
				}),
				containers: containerRows.map((c) =>
					containerFleetInput({
						id: containerFleetId(c),
						name: c.name,
						state: containerState(c),
						hostId: c.hostId,
						hostName: c.hostId && c.hostId !== SERVER_FLEET_ID ? agents.find((a) => a.id === c.hostId)?.name : undefined,
						connector: !!containerAgent(agents, c.name, c.hostId),
					}),
				),
			}),
		[serverName, agents, list, containerRows],
	)
	const visible = machinesInSet(members, onlyIds)
	const selected = list.find((m) => m.id === selectedId) ?? null
	const selectedContainer = containerRows.find((c) => containerFleetId(c) === containerId) ?? null
	const consoleAgentId = consoleId ? agentIdFromScreen(consoleId) : null
	const consoleAgent = consoleAgentId ? agents.find((a) => a.id === consoleAgentId) : undefined
	const consoleMachine = consoleId === 'desktop' ? SERVER_DESKTOP : consoleAgent ? joinedComputerScreen(consoleAgent.id, consoleAgent.name) : (list.find((m) => m.id === consoleId) ?? null)
	const online = visible.filter((m) => m.online).length
	const commitStack = (next: readonly MemberFrame[]) => {
		stackRef.current = next
		setStack(next)
	}
	const showMember = (kind: MemberKind, id: string, mode: 'push' | 'replace') => {
		const next = stackMember(stackRef.current, {kind, id}, mode)
		if (next === stackRef.current) return
		commitStack(next)
		// The phone back button pops this entry. A desktop split keeps its own stack.
		if (!desk) {
			const hash = location.hash.startsWith('#/machines') ? location.hash : '#/machines'
			history.pushState(memberStackState(next), '', hash)
		}
	}
	const leaveMember = () => {
		const current = stackRef.current
		if (!desk && historyHoldsMemberStack(history.state, current)) {
			history.back()
			return
		}
		commitStack(popMember(current))
	}
	// Close the page in the app and leave its history entry. The App Store, terminal,
	// or desktop replaces that entry. Rewriting it to the parent first duplicates the parent.
	const dropMember = () => {
		commitStack(popMember(stackRef.current))
	}
	useEffect(() => {
		const apply = (member: FleetOpen | null | undefined) => {
			if (!member) return
			showMember(member.kind, member.id, 'replace')
		}
		apply(takePendingFleet())
		const onOpen = (e: Event) => {
			takePendingFleet()
			apply((e as CustomEvent<FleetOpen>).detail)
		}
		const onPop = () => {
			if (desk) return
			commitStack(memberStackFromHistory(history.state) ?? [])
		}
		window.addEventListener(OPEN_FLEET, onOpen)
		window.addEventListener('popstate', onPop)
		return () => {
			window.removeEventListener(OPEN_FLEET, onOpen)
			window.removeEventListener('popstate', onPop)
		}
	}, [desk])
	const onListWidth = (n: number, persist: boolean) => {
		setListPreferred(n)
		if (persist) writeListWidth(n)
	}
	const openDesktop = () => {
		haptic(8)
		// The list's own Desktop button has no page to close. Replacing that entry would skip the list.
		if (!desk && stackRef.current.length > 0) {
			dropMember()
			handOffToOverlay()
		}
		openRemoteDesktop(desk, {kind: 'server'}, setConsoleId)
	}
	// The machine page is a sheet on the phone and a pane in the Machines window on the desktop.
	// Leave it open and the terminal paints behind it. Close it, then open the terminal.
	const openServerTerminal = () => {
		const closing = stackRef.current.length > 0
		if (closing) dropMember()
		if (!desk && closing && onTerminal) handOffToOverlay()
		openMachineTerminal(desk, {kind: 'server'}, () => onTerminal?.())
		if (desk && windowId) desk.close(windowId)
	}
	const wide = desk != null
	const memberName = (kind: 'server' | 'computer' | 'guest' | 'container', id: string) => {
		if (kind === 'server') return serverName
		if (kind === 'computer') return agents.find((a) => a.id === id)?.name ?? 'Computer'
		if (kind === 'container') return containerRows.find((c) => containerFleetId(c) === id)?.name ?? 'Container'
		return list.find((m) => m.id === id)?.name ?? 'Machine'
	}
	const selectedKey = serverOpen
		? `server:${SERVER_FLEET_ID}`
		: computerId
			? `computer:${computerId}`
			: selectedContainer
				? `container:${containerFleetId(selectedContainer)}`
				: selected
					? `guest:${selected.id}`
					: null
	const openFeature = (id: DrillId) => {
		if (!desk) return
		if (id === 'files' || id === 'apps' || id === 'clips') {
			desk.open(id)
			return
		}
		if (id !== 'services') return
		if (computer) desk.open('section', {section: 'services', agent: {id: computer.id, name: computer.name}, name: `Services · ${computer.name}`})
		else if (serverOpen) desk.open('section', {section: 'services', host: true, name: `Services · ${serverName}`})
		else if (selected) {
			const guest = guestAgent(agents, selected.id)
			if (guest) desk.open('section', {section: 'services', agent: {id: guest.id, name: selected.name}, name: `Services · ${selected.name}`})
		} else if (selectedContainer) {
			const linked = containerAgent(agents, selectedContainer.name, selectedContainer.hostId)
			if (linked) desk.open('section', {section: 'services', agent: {id: linked.id, name: selectedContainer.name}, name: `Services · ${selectedContainer.name}`})
		}
	}
	const openGuestConsole = (id: string) => {
		haptic(8)
		const name = list.find((m) => m.id === id)?.name ?? 'Machine'
		openRemoteDesktop(desk, {kind: 'guest', id, name}, setConsoleId)
	}
	const openMachine = (shell: 'phone' | 'desktop') => {
		if (shell === 'phone') {
			return (
				<>
					{selected && !consoleMachine && (
						<PhoneStack onBack={leaveMember} label={selected.name}>
							<VmMachinePage machine={selected} onClose={dropMember} onDeleted={leaveMember} onConsole={() => setConsoleId(selected.id)} onOpenApp={onOpenApp} />
						</PhoneStack>
					)}
					{selectedContainer && (
						<PhoneStack onBack={leaveMember} label={selectedContainer.name}>
							<ContainerDetail page headerBack={false} c={selectedContainer} all={containerRows} onBack={leaveMember} onOpen={(name) => showMember('container', name, 'push')} />
						</PhoneStack>
					)}
					{computer && (
						<PhoneStack onBack={leaveMember} label={computer.name}>
							<ComputerMachinePage
								a={computer}
								selectedId={computerId}
								bare={false}
								vms={hostedVms(list, computer.id)}
								onCreateVm={() => setCreateHost({id: computer.id, name: computer.name})}
								onOpenVm={(id) => showMember('guest', id, 'push')}
								onOpenApp={onOpenApp}
								onClose={dropMember}
							/>
						</PhoneStack>
					)}
					<LocalSwarm
						bare={false}
						hideList
						selectedId={null}
						onSelect={(id) => (id ? showMember('computer', id, 'replace') : leaveMember())}
						adding={adding}
						onAdding={setAdding}
						vms={list}
						onCreateVm={setCreateHost}
						onOpenVm={(id) => showMember('guest', id, 'replace')}
						onOpenApp={onOpenApp}
					/>
					{serverOpen && (
						<PhoneStack onBack={leaveMember} label={serverName}>
							<ServerSheet
								bare={false}
								name={serverName}
								owner={owner}
								vms={hostedVms(list, SERVER_FLEET_ID)}
								onClose={dropMember}
								onDesktop={openDesktop}
								onTerminal={openServerTerminal}
								onOpenVm={(id) => showMember('guest', id, 'push')}
								onCreateVm={() => setCreateHost({id: SERVER_FLEET_ID, name: serverName})}
								onOpenApp={onOpenApp}
							/>
						</PhoneStack>
					)}
				</>
			)
		}
		// end phone pages
		return null
	}
	const onManage = (kind: 'server' | 'computer' | 'guest' | 'container', id: string) => {
		if (desk && !flat) {
			desk.open('machine', {machine: {kind, id}, name: memberName(kind, id)})
			return
		}
		showMember(kind, id, 'replace')
	}
	const manager = (lines: boolean, toolbar?: ReactNode) => (
		<>
			<TransferJobs kinds={['guest']} presentation="shelf" />
			<MachineManager
				owner={owner}
				serverTerminal={!!onTerminal}
				online={online}
				total={visible.length}
				loading={machines.isLoading}
				problem={problem}
				swarmProblem={swarmProblem}
				members={visible}
				machines={list}
				containers={containerRows}
				agents={agents}
				lines={lines}
				toolbar={toolbar}
				selectedKey={selectedKey}
				queryValue={wide ? queryText : undefined}
				onQueryText={wide ? setQueryText : undefined}
				filterValue={wide ? filter : undefined}
				onFilter={wide ? setFilter : undefined}
				onManage={onManage}
				onServerTerminal={openServerTerminal}
				onServerDesktop={openDesktop}
				onGuestDesktop={openGuestConsole}
				onAddComputer={() => setAdding(true)}
				onCreateVm={() => setCreateHost({id: SERVER_FLEET_ID, name: serverName})}
				dismissedTutorials={prefs?.dismissedTutorials}
				onDismissTutorial={(id: TutorialId) => {
					if (!setPrefs) return
					applyPrefsUpdate(setPrefs, (latest) => ({...latest, dismissedTutorials: dismissTutorial(latest.dismissedTutorials, id)}))
				}}
				/>
		</>
	)
	const flatButton = wide && !flat ? (
		<button type="button" className="btn" onClick={() => (haptic(6), desk.open('machines', {flat: true}))}>
			<Icon name="open" size={18} /> Flat
		</button>
	) : null
	return (
		<div className={wide ? 'machines-frame' : 'stagger'}>
			<div className="machines-body">
				{flat ? (
					<MachinesSplit
						preferred={listPreferred}
						onPreferred={onListWidth}
						list={manager(true)}
						detail={
							<>
								{computer ? (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<ComputerMachinePage
											a={computer}
											selectedId={computerId}
											layout="nav"
											bare
											vms={hostedVms(list, computer.id)}
											onCreateVm={() => setCreateHost({id: computer.id, name: computer.name})}
											onOpenVm={(id) => showMember('guest', id, 'push')}
											onOpenApp={onOpenApp}
											onClose={dropMember}
										/>
									</DesktopShell>
								) : selected ? (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<VmMachinePage
											key={selected.id}
											bare
											machine={selected}
											onClose={dropMember}
											onDeleted={leaveMember}
											onConsole={() => setConsoleId(selected.id)}
											onOpenApp={onOpenApp}
										/>
									</DesktopShell>
								) : selectedContainer ? (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<ContainerDetail
											page
											headerBack={false}
											key={containerFleetId(selectedContainer)}
											c={selectedContainer}
											all={containerRows}
											onBack={leaveMember}
											onOpen={(name) => showMember('container', name, 'push')}
										/>
									</DesktopShell>
								) : (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<ServerSheet
											layout="nav"
											bare
											name={serverName}
											owner={owner}
											vms={hostedVms(list, SERVER_FLEET_ID)}
											onClose={dropMember}
											onDesktop={openDesktop}
											onTerminal={openServerTerminal}
											onOpenVm={(id) => showMember('guest', id, 'push')}
											onCreateVm={() => setCreateHost({id: SERVER_FLEET_ID, name: serverName})}
											onOpenApp={onOpenApp}
										/>
									</DesktopShell>
								)}
								{adding && !computerId && (
									<LocalSwarm hideList bare adding={adding} onAdding={setAdding} selectedId={null} vms={list} onCreateVm={setCreateHost} onOpenVm={(id) => showMember('guest', id, 'replace')} />
								)}
							</>
						}
					/>
					/* end flat pages */
				) : (
					<>
						{manager(false, flatButton)}
						{wide ? (
							<LocalSwarm
								bare
								hideList
								selectedId={null}
								onSelect={(id) => (id ? desk.open('machine', {machine: {kind: 'computer', id}, name: memberName('computer', id)}) : undefined)}
								adding={adding}
								onAdding={setAdding}
								vms={list}
								onCreateVm={setCreateHost}
								onOpenVm={(id) => desk.open('machine', {machine: {kind: 'guest', id}, name: memberName('guest', id)})}
								onOpenApp={onOpenApp}
							/>
						) : (
							openMachine('phone')
						)}
					</>
				)}
			</div>
			{createHost && (
				<Suspense
					fallback={
						<main className="screen center">
							<span className="spinner" role="status" aria-label="Loading" />
						</main>
					}
				>
					<CreateMachine open host={createHost} onClose={() => setCreateHost(null)} />
				</Suspense>
			)}
			{consoleMachine && (
				<MachineScreen
					machine={consoleMachine}
					onClose={() => setConsoleId(null)}
					fallback={
						<main className="screen center">
							<span className="spinner" role="status" aria-label="Loading" />
						</main>
					}
				/>
			)}
		</div>
	)
}


