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
import {OPEN_FLEET, takePendingFleet, type FleetOpen} from '../fleet/openMember'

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

export function Machines({onOpenApp, onTerminal, windowId, prefs, setPrefs, flat = false}: {onOpenApp?: (app: UserApp) => void; onTerminal?: () => void; windowId?: string; prefs?: Prefs; setPrefs?: (next: Prefs) => void; flat?: boolean} = {}) {
	const desk = useDesktop()
	const boot = useBootstrap()
	const machines = useMachines()
	const swarm = useSwarm()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(machines, browserOnline)
	const swarmProblem = queryProblem(swarm, browserOnline)
	const owner = isOwner(useUser().data)
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [computerId, setComputerId] = useState<string | null>(null)
	const [containerId, setContainerId] = useState<string | null>(null)
	const [serverOpen, setServerOpen] = useState(false)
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
	const selected = list.find((m) => m.id === selectedId) ?? null
	const selectedContainer = containerRows.find((c) => containerFleetId(c) === containerId) ?? null
	const consoleAgentId = consoleId ? agentIdFromScreen(consoleId) : null
	const consoleAgent = consoleAgentId ? agents.find((a) => a.id === consoleAgentId) : undefined
	const consoleMachine = consoleId === 'desktop' ? SERVER_DESKTOP : consoleAgent ? joinedComputerScreen(consoleAgent.id, consoleAgent.name) : (list.find((m) => m.id === consoleId) ?? null)
	const online = members.filter((m) => m.online).length
	useEffect(() => {
		const apply = (member: FleetOpen | null | undefined) => {
			if (!member) return
			setSelectedId(member.kind === 'guest' ? member.id : null)
			setComputerId(member.kind === 'computer' ? member.id : null)
			setContainerId(member.kind === 'container' ? member.id : null)
			setServerOpen(member.kind === 'server')
		}
		apply(takePendingFleet())
		const onOpen = (e: Event) => {
			takePendingFleet()
			apply((e as CustomEvent<FleetOpen>).detail)
		}
		window.addEventListener(OPEN_FLEET, onOpen)
		return () => window.removeEventListener(OPEN_FLEET, onOpen)
	}, [])
	const openMember = (kind: 'server' | 'computer' | 'guest' | 'container', id: string) => {
		setSelectedId(kind === 'guest' ? id : null)
		setComputerId(kind === 'computer' ? id : null)
		setContainerId(kind === 'container' ? id : null)
		setServerOpen(kind === 'server')
	}
	const onListWidth = (n: number, persist: boolean) => {
		setListPreferred(n)
		if (persist) writeListWidth(n)
	}
	const openDesktop = () => {
		haptic(8)
		if (!desk) setServerOpen(false)
		openRemoteDesktop(desk, {kind: 'server'}, setConsoleId)
	}
	// The machine page is a sheet on the phone and a pane in the Machines window on the desktop.
	// Leave it open and the terminal paints behind it. Close it, then open the terminal.
	const openServerTerminal = () => {
		setServerOpen(false)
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
						<PhoneStack onBack={() => setSelectedId(null)} label={selected.name}>
							<VmMachinePage machine={selected} onClose={() => setSelectedId(null)} onConsole={() => setConsoleId(selected.id)} onOpenApp={onOpenApp} />
						</PhoneStack>
					)}
					{selectedContainer && (
						<PhoneStack onBack={() => setContainerId(null)} label={selectedContainer.name}>
							<ContainerDetail page headerBack={false} c={selectedContainer} all={containerRows} onBack={() => setContainerId(null)} onOpen={(name) => setContainerId(name)} />
						</PhoneStack>
					)}
					{computer && (
						<PhoneStack onBack={() => setComputerId(null)} label={computer.name}>
							<ComputerMachinePage
								a={computer}
								selectedId={computerId}
								bare={false}
								vms={hostedVms(list, computer.id)}
								onCreateVm={() => setCreateHost({id: computer.id, name: computer.name})}
								onOpenVm={(id) => openMember('guest', id)}
								onOpenApp={onOpenApp}
								onClose={() => setComputerId(null)}
							/>
						</PhoneStack>
					)}
					<LocalSwarm
						bare={false}
						hideList
						selectedId={null}
						onSelect={(id) => (id ? openMember('computer', id) : setComputerId(null))}
						adding={adding}
						onAdding={setAdding}
						vms={list}
						onCreateVm={setCreateHost}
						onOpenVm={(id) => openMember('guest', id)}
						onOpenApp={onOpenApp}
					/>
					{serverOpen && (
						<PhoneStack onBack={() => setServerOpen(false)} label={serverName}>
							<ServerSheet
								bare={false}
								name={serverName}
								owner={owner}
								vms={hostedVms(list, SERVER_FLEET_ID)}
								onClose={() => setServerOpen(false)}
								onDesktop={openDesktop}
								onTerminal={openServerTerminal}
								onOpenVm={(id) => openMember('guest', id)}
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
		openMember(kind, id)
	}
	const manager = (lines: boolean, toolbar?: ReactNode) => (
		<>
			<TransferJobs kinds={['guest']} presentation="shelf" />
			<MachineManager
				owner={owner}
				serverTerminal={!!onTerminal}
				online={online}
				total={members.length}
				loading={machines.isLoading}
				problem={problem}
				swarmProblem={swarmProblem}
				members={members}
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
											onOpenVm={(id) => openMember('guest', id)}
											onOpenApp={onOpenApp}
											onClose={() => setComputerId(null)}
											onBack={() => setComputerId(null)}
										/>
									</DesktopShell>
								) : selected ? (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<VmMachinePage
											key={selected.id}
											bare
											machine={selected}
											onClose={() => setSelectedId(null)}
											onBack={() => {
												const hostId = selected.hostId || SERVER_FLEET_ID
												if (hostId === SERVER_FLEET_ID) openMember('server', SERVER_FLEET_ID)
												else openMember('computer', hostId)
											}}
											onConsole={() => setConsoleId(selected.id)}
											onOpenApp={onOpenApp}
										/>
									</DesktopShell>
								) : selectedContainer ? (
									<DesktopShell mode="flat" onOpen={openFeature}>
										<ContainerDetail
											page
											key={containerFleetId(selectedContainer)}
											c={selectedContainer}
											all={containerRows}
											onBack={() => (selectedContainer.hostId && selectedContainer.hostId !== SERVER_FLEET_ID ? openMember('computer', selectedContainer.hostId) : openMember('server', SERVER_FLEET_ID))}
											onOpen={(name) => setContainerId(name)}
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
											onClose={() => setServerOpen(false)}
											onDesktop={openDesktop}
											onTerminal={openServerTerminal}
											onOpenVm={(id) => openMember('guest', id)}
											onCreateVm={() => setCreateHost({id: SERVER_FLEET_ID, name: serverName})}
											onOpenApp={onOpenApp}
										/>
									</DesktopShell>
								)}
								{adding && !computerId && (
									<LocalSwarm hideList bare adding={adding} onAdding={setAdding} selectedId={null} vms={list} onCreateVm={setCreateHost} onOpenVm={(id) => openMember('guest', id)} />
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


