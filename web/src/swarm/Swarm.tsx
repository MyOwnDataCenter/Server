// Local swarm: other Linux computers that joined this server with the connector (connector/agent.py).
// Watch them, open a terminal or their desktop, and manage them (Omarchy plugins and themes, updates,
// restart), each only as far as that computer allowed when it joined.
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {lazy, Suspense, useEffect, useMemo, useState, type CSSProperties, type ReactNode} from 'react'

import {mutate, query, type Machine, type UserApp} from '../api'
import {useMachineTabs, usePaceInterval, useUser} from '../data'
import {PollPaceControl} from '../PollPaceControl'
import {isOwner} from '../isOwner'
import {ClipBook} from '../clips/ClipBook'
import {computerHere} from '../clips/view'
import {hostedVms} from '../fleet/hostedVms'
import {VmSection} from '../fleet/GuestSection'
import {queryProblem, useBrowserOnline} from '../connection'
import {errorText} from '../queryNotice'
import {Icon, type IconName} from '../icons'
import {osLook} from '../osLook'
import {type SwarmBattery} from './gauges'
import {isContainerAgent, isGuestAgent, linuxConnectorOs} from './guestLink'
import {connectorInstallCommand, connectorInstallCommandWindows} from './installCommand'
import {defaultPairHost} from './pairHost'
import {NetworkAdd} from './NetworkAdd'
import {openRemoveComputer} from './removeHost'
import {copyText} from '../clipboard'
import {ConnectorTask} from './ConnectorTask'
import {connectorTaskUrl} from '../containers/setupTask'
import {newlyJoined} from './join'
import {loadPluginNames} from './pluginNames'
import {reachLabel} from '../fleet/machineManagerLogic'
import {LiveStats} from '../fleet/StatRegion'
import {type MachineTab} from '../fleet/MachineTabs'
import {SheetGroup} from '../fleet/sheetGroup'
import {PinButton} from '../fleet/PinButton'
import {LookPicker, type Look} from '../fleet/looks'
import {MachineApps} from '../fleet/MachineApps'
import {openStore} from '../fleet/openStore'
import {ThemePicker} from '../theme/ThemePicker'
import {themeAction} from '../theme/themeAction'
import {storageRowSub} from './storageHint'
import {wakeOffer} from './wake'
import {StoragePage} from '../screens/Storage'
import {FilesSection} from '../machines/page/FilesSection'
import {useMachineAdmin} from '../machines/page/machineAdmin'
import {OptionsSection} from '../machines/page/OptionsSection'
import {HostStatus} from '../machines/page/HostStatus'
import {LogsCard} from '../machines/page/LogsCard'
import {ComputerLogs} from '../screens/machineHost'
import {MachinePage} from '../machines/page/MachinePage'
import {Readings} from '../machines/page/Readings'
import {featuresFor, type FeatureId, type MachineCaps, type PowerActionId} from '../machines/page/features'
import {useOpenedSection} from '../machines/page/openScroll'
import {AddressList, AgentHourly} from '../machines/page/HourlyCharts'
import {ProcessesRow} from '../fleet/Processes'
import {ExtraDisks, LiveBand, LiveFacts} from '../machines/page/liveBand'
import {ExpectedFullDisks} from './ExpectedFullDisks'
import {usePhoneStack} from '../machines/page/PhoneStack'
import {useSectionPlace} from '../machines/page/sectionPlace'
import {useDesktop} from '../desktop/context'
import {MachineScreen} from '../desktop/MachineScreen'
import {joinedComputerScreen, openMachineTerminal, openRemoteDesktop} from '../desktop/openScreen'
import {AgentServices} from './AgentServices'
import {ComputerBackups} from '../backups'
import {RADIO_SELECTOR, rovingKeyDown, rovingTabIndex} from '../roving'
import {Field, Row, Sheet, SheetHeader, StatChip, StatusPill, Switch, duration, haptic, useConfirm, useToast} from '../ui'

const TerminalTabs = lazy(() => import('../TerminalTabs').then((m) => ({default: m.TerminalTabs})))
const HostContainers = lazy(() => import('../containers/Containers').then((m) => ({default: m.HostContainers})))

type Abilities = {terminal: boolean; desktop: boolean; manage: boolean; storage: boolean; backup: boolean; services: boolean; files: boolean; vms: boolean; containers: boolean}
export type Ability = keyof Abilities
export type Agent = {
	id: string
	name: string
	online: boolean
	lastSeen: number | null
	enrolledAt: number
	allowed: Abilities
	on: Abilities
	/** Set when this connector was installed on a virtual machine. Empty for a physical computer. */
	guestOf?: string
	/** Set when this connector was installed inside a system container (LXC name). */
	containerOf?: string
	/** Computer that hosts that container. Empty when the pairing predates host identity. */
	containerHost?: string
	updateAvailable?: boolean
	helperUpdateAvailable?: boolean
	/** Installed checksum versus the copy this server would install, for each file this computer may run. */
	connectorUpdate?: {
		current: boolean
		summary: string
		files: {name: string; label: string; installed: string; available: string; current: boolean}[]
	}
	info: {
		hostname?: string
		os?: string
		osId?: string
		kernel?: string
		arch?: string
		user?: string
		version?: string
		agentSha?: string
		helperSha?: string
		macs?: string[]
		posture?: {rebootRequired: boolean; rebootReason?: string; securityUpdates?: number | null; listeningPorts?: {port: number; proto: string; addr: string}[]; failedUnits?: number} | null
		pkg?: string
		updateCommand?: string
		/** How the connector is kept running there: from boot, from sign-in, or only while signed in. */
		startsAt?: 'boot' | 'sign-in' | 'session' | ''
		omarchy?: boolean
		plugins?: string[]
		themes?: string[]
		theme?: string
		desktop?: {kind: string; ok: boolean; why: string}
	} | null
	libvirt?: boolean
	macs?: string[]
	metrics: {
		cpu: number | null
		cores?: number
		load?: number[]
		mem?: {total: number; used: number}
		swap?: {total: number; used: number}
		disks?: {mount: string; total: number; used: number}[]
		gpus?: {id: string; index: number; name: string; used: number | null; power?: number | null}[]
		batteries?: SwarmBattery[]
		net?: {rx: number | null; tx: number | null} | null
		temp?: number | null
		uptime?: number
		updates?: number | null
		/** Processor package watts. Absent when that computer's helper cannot read them. */
		packageWatts?: number | null
	} | null
}
type Pairing = {token: string; ca: string; expiresAt: number; abilities: Abilities; source: string; port: number; addresses: {address: string; tailscale: boolean}[]}
type SwarmAlert = {id: string; agentId: string; name: string; kind: string; severity: 'info' | 'warning' | 'critical'; message: string}
// What a Windows computer's or a Mac's connector can do (connector/agent.py WINDOWS_ABILITIES,
// MAC_ABILITIES). The rest needs Linux; the connector on the other computer drops what it can't do.
export const WINDOWS_ABILITIES: Ability[] = ['terminal', 'files', 'manage', 'desktop']
const EVERYWHERE: Ability[] = ['terminal', 'files', 'manage']
// Desktop is also a Mac (ffmpeg) and Windows (TightVNC), so it is not marked Linux-only.
const NOT_MAC: Ability[] = ['desktop']

export const ABILITY: Record<Ability, {label: string; icon: IconName; what: string}> = {
	terminal: {label: 'Terminal', icon: 'terminal', what: 'A shell on it, as the person who installed the connector'},
	desktop: {label: 'Desktop', icon: 'devices', what: 'See and use its screen (Hyprland, Sway, an X11 desktop, a Mac, or Windows through TightVNC). If the program showing it stops, the next one starts.'},
	manage: {label: 'Manage', icon: 'settings', what: 'Omarchy plugins (verified only) and themes, updates, restart, and wake up'},
	storage: {label: 'Storage', icon: 'disk', what: 'See its drives, format extra disks, and manage pools on that computer'},
	backup: {label: 'Backups', icon: 'history', what: 'Back up folders you choose to this server, on a schedule (open this computer and choose Backups). It can add backups, never delete them.'},
	services: {label: 'Services', icon: 'server', what: 'Inspect logs and start, stop, or restart user systemd services and containers'},
	files: {label: 'Files', icon: 'folder', what: 'Read and write the home folder of the person who installed the connector. The connector’s own keys stay off limits.'},
	vms: {label: 'Virtual machines', icon: 'machine', what: 'Create and run virtual machines on this computer'},
	containers: {label: 'System containers', icon: 'server', what: 'Create and run system containers (Incus) on this computer'},
}
export const agentMay = (a: Agent, k: Ability) => !!(a.allowed[k] && a.on[k])
const may = agentMay
const look = (a: Agent) => osLook(a.info?.omarchy ? 'omarchy' : (a.info?.osId ?? ''))
const ago = (t: number | null) => (!t ? 'never' : Date.now() - t < 60_000 ? 'just now' : `${duration((Date.now() - t) / 1000)} ago`)

export const useSwarm = () => {
	const refetchInterval = usePaceInterval('list', 'swarm', 3_000)
	return useQuery({queryKey: ['swarm.list'], queryFn: () => query<Agent[]>('swarm.list'), refetchInterval})
}

export function useSwarmAction() {
	const qc = useQueryClient()
	const toast = useToast()
	return useMutation({
		mutationFn: (a: {path: string; input: unknown; done?: string}) => mutate(a.path, a.input).then(() => a.done),
		onSuccess: (done) => (done && toast(done), qc.invalidateQueries({queryKey: ['swarm.list']})),
		onError: (e) => toast((e as Error).message, true),
	})
}

// The section in Machines (phone) and the Local swarm view in the desktop's Machines window.
export function LocalSwarm({
	heading = true,
	hideList = false,
	onlyId,
	selectedId: selectedProp,
	onSelect,
	adding: addingProp,
	onAdding,
	bare,
	vms = [],
	onCreateVm,
	onOpenVm,
	onOpenApp,
	layout = 'page',
}: {
	heading?: boolean
	/** The phone fleet list owns the rows. Sheets still open for the selected computer. */
	hideList?: boolean
	onlyId?: string
	selectedId?: string | null
	onSelect?: (id: string | null) => void
	adding?: boolean
	onAdding?: (open: boolean) => void
	/** Desktop Machines window: the page sits in the split, not over the screen. */
	bare?: boolean
	vms?: Machine[]
	onCreateVm?: (host: {id: string; name: string}) => void
	onOpenVm?: (id: string) => void
	onOpenApp?: (app: UserApp) => void
	/** Compact Machines: the computer page uses the virtual-machine frame. */
	layout?: 'page' | 'nav'
} = {}) {
	const swarm = useSwarm()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(swarm, browserOnline)
	const list = (swarm.data ?? []).filter((a) => !isGuestAgent(a) && !isContainerAgent(a) && (!onlyId || a.id === onlyId))
	const [innerSel, setInnerSel] = useState<string | null>(null)
	const [innerAdd, setInnerAdd] = useState(false)
	const selectedId = selectedProp !== undefined ? selectedProp : innerSel
	const setSelectedId = (id: string | null) => {
		onSelect?.(id)
		if (selectedProp === undefined) setInnerSel(id)
	}
	const adding = addingProp !== undefined ? addingProp : innerAdd
	const setAdding = (open: boolean) => {
		onAdding?.(open)
		if (addingProp === undefined) setInnerAdd(open)
	}
	const selected = (swarm.data ?? []).find((a) => a.id === selectedId && !isGuestAgent(a) && !isContainerAgent(a)) ?? null
	const online = list.filter((a) => a.online).length
	const outdated = list.filter((a) => a.online && may(a, 'manage') && a.updateAvailable)
	const alertPace = usePaceInterval('list', 'alerts', 10_000)
	const alertsQuery = useQuery({queryKey: ['swarm.alerts'], queryFn: () => query<SwarmAlert[]>('swarm.alerts'), refetchInterval: alertPace, enabled: list.length > 0})
	const alerts = (alertsQuery.data ?? []).filter((al) => (al.severity === 'warning' || al.severity === 'critical') && list.some((a) => a.id === al.agentId))
	const act = useSwarmAction()
	const sheets = (
		<>
			{selected && (
				<ComputerMachinePage
					key={selected.id}
					a={selected}
					bare={bare}
					layout={layout}
					vms={hostedVms(vms, selected.id)}
					onCreateVm={onCreateVm ? () => onCreateVm({id: selected.id, name: selected.name}) : undefined}
					onOpenVm={onOpenVm}
					onOpenApp={onOpenApp}
					onClose={() => setSelectedId(null)}
				/>
			)}
			{adding && <AddComputer before={(swarm.data ?? []).map((a) => a.id)} onClose={() => setAdding(false)} onJoined={(id) => (setAdding(false), setSelectedId(id))} />}
		</>
	)
	if (hideList) return sheets
	return (
		<section className="swarm">
			{heading && (
				<div className="section-head">
					<h2>Local swarm</h2>
					<div style={{display: 'flex', gap: 8, alignItems: 'center'}}>
						{outdated.length > 0 && (
							<button className="btn small" disabled={act.isPending} onClick={() => (haptic(6), act.mutate({path: 'swarm.updateAllConnectors', input: {}, done: `Updating ${outdated.length} connector${outdated.length === 1 ? '' : 's'}…`}))}>
								<Icon name="update" size={15} /> Update connectors ({outdated.length})
							</button>
						)}
						<button className="btn small" onClick={() => (haptic(6), setAdding(true))}>
							<Icon name="plus" size={16} stroke={2.4} /> Add a computer
						</button>
					</div>
				</div>
			)}
			{!heading && (
				<div style={{display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12}}>
					<span className="muted" style={{flex: 1}}>
						{list.length ? `${online} of ${list.length} online` : 'Other Linux computers joined to this server'}
					</span>
					{outdated.length > 0 && (
						<button className="btn small" disabled={act.isPending} onClick={() => act.mutate({path: 'swarm.updateAllConnectors', input: {}, done: `Updating ${outdated.length} connector${outdated.length === 1 ? '' : 's'}…`})}>
							<Icon name="update" size={15} /> Update connectors ({outdated.length})
						</button>
					)}
					<button className="btn small primary" onClick={() => setAdding(true)}>
						<Icon name="plus" size={15} /> Add a computer
					</button>
				</div>
			)}
			{problem && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{problem}
				</div>
			)}
			{alerts.length > 0 && (
				<div className="glass" role="status" style={{padding: '10px 14px', marginBottom: 12, display: 'grid', gap: 6}}>
					{alerts.slice(0, 4).map((al) => (
						<button key={al.id} type="button" onClick={() => setSelectedId(al.agentId)} style={{display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 0, padding: 0, color: 'inherit', font: 'inherit', fontSize: 13, textAlign: 'left', cursor: 'pointer'}}>
							<Icon name="alert" size={16} style={{color: al.severity === 'critical' ? 'var(--red)' : 'var(--yellow)', flex: 'none'}} />
							<span style={{color: al.severity === 'critical' ? 'var(--red-text)' : 'var(--yellow-text)'}}>{al.message}</span>
						</button>
					))}
				</div>
			)}
			{list.map((a) => (
				<AgentCard key={a.id} a={a} onClick={() => (haptic(6), setSelectedId(a.id))} />
			))}
			{!problem && swarm.isSuccess && list.length === 0 && (
				<div className="glass empty">
					<span className="big">
						<Icon name="devices" size={30} />
					</span>
					<b>No computers yet</b>
					<span>Join your other computers (Linux, a Mac, or Windows) to watch them, open a terminal or their desktop, and manage them from here.</span>
					<button className="btn primary small" onClick={() => setAdding(true)}>
						Add a computer
					</button>
				</div>
			)}
			{sheets}
		</section>
	)
}

export function AgentCard({a, onClick, footer, extra, className}: {a: Agent; onClick: () => void; footer?: ReactNode; extra?: ReactNode; className?: string}) {
	const os = look(a)
	const m = a.metrics
	return (
		<div className={`glass vm-card${className ? ` ${className}` : ''}`}>
			<span className="top">
				<span className="vm-os" style={{background: os.bg, filter: a.online ? undefined : 'grayscale(.7) brightness(.85)'}}>
					<Icon name={os.icon} size={26} />
				</span>
				<span className="main" style={{flex: 1, minWidth: 0}}>
					<b style={{display: 'block', fontSize: 16.5, fontWeight: 650}}>{a.name}</b>
					<span style={{display: 'block', fontSize: 13, color: 'var(--muted)', marginTop: 4}}>
						{a.info?.os ?? 'Linux'}
						{a.online ? '' : ` · seen ${ago(a.lastSeen)}`}
					</span>
				</span>
				<StatusPill kind={a.online ? 'running' : 'stopped'} label={a.online ? 'Online' : 'Offline'} />
				<button type="button" className="btn small" onClick={onClick}>
					Open
				</button>
			</span>
			{a.online && m && (
				<div className="specs">
					<LiveStats metrics={m} temp={typeof m.temp === 'number' ? m.temp : null} posture={a.info?.posture} machineName={a.name} />
					{!!m.updates && (
						<StatChip icon="update" label="Updates">
							{m.updates} update{m.updates === 1 ? '' : 's'}
						</StatChip>
					)}
				</div>
			)}
			{footer}
			{extra}
		</div>
	)
}

export function ConnectorControls({a, onTerminal, power = true}: {a: Agent; onTerminal: (input?: string) => void; power?: boolean}) {
	const act = useSwarmAction()
	const confirm = useConfirm()
	const [plugins, setPlugins] = useState(false)
	const [reauth, setReauth] = useState(false)
	const [osUpdate, setOsUpdate] = useState(0)
	const [connectorFiles, setConnectorFiles] = useState(0)
	const manage = agentMay(a, 'manage') && a.online
	const m = a.metrics
	return (
		<>
			{agentMay(a, 'manage') && (
				<SheetGroup title="Manage">
					{a.online && (
						<>
							<Row
								icon="update"
								color="var(--accent)"
								label="Update connector"
								sub={a.connectorUpdate?.summary || 'Downloads the connector again and reconnects.'}
								onClick={manage ? () => setConnectorFiles((n) => n + 1) : undefined}
								disabled={!a.online}
							/>
							{connectorFiles > 0 ? (
								<div style={{padding: '4px 12px 12px'}}>
									<ConnectorTask
										key={connectorFiles}
										name={a.name}
										url={connectorTaskUrl(a.id, 'connector')}
										intro={`${a.name} downloads the connector from this server and replaces every file. When it asks, type your password here. It goes only to that command, and it is not saved.`}
										action="Update"
										runningLabel="Updating"
										autoStart
									/>
								</div>
							) : null}
						</>
					)}
					{a.info?.updateCommand && (
						<>
							<Row
								icon="update"
								color="#2fbf71"
								label="Update"
								sub={
									a.info?.osId === 'windows'
										? m?.updates
											? `${m.updates} waiting · opens a terminal with ${a.info.updateCommand}`
											: `Opens a terminal with ${a.info.updateCommand} ready (you press Enter)`
										: m?.updates
											? `${m.updates} waiting. Runs on ${a.name}. If it asks for a password, type it here.`
											: `Runs on ${a.name}. If it asks for a password, type it here.`
								}
								onClick={!a.online ? undefined : a.info?.osId === 'windows' ? (agentMay(a, 'terminal') ? () => onTerminal(a.info!.updateCommand!) : undefined) : () => setOsUpdate((n) => n + 1)}
								disabled={!a.online}
							/>
							{osUpdate > 0 && a.info?.osId !== 'windows' ? (
								<div style={{padding: '4px 12px 12px'}}>
									<ConnectorTask
										key={osUpdate}
										name={a.name}
										url={connectorTaskUrl(a.id, 'update')}
										intro={`${a.name} runs its update. When it asks, type your password here. It goes only to that command, and it is not saved.`}
										action="Update"
										runningLabel="Updating"
										autoStart
									/>
								</div>
							) : null}
						</>
					)}
					{a.info?.omarchy && (
						<>
							<Row
								icon="palette"
								color="#a855f7"
								label="Theme"
								trailing={
									<ThemePicker
										themes={a.info?.themes ?? []}
										theme={a.info?.theme ?? ''}
										disabled={!manage || act.isPending}
										onPick={(theme) => {
											const call = themeAction({kind: 'computer', id: a.id, theme})
											if ('path' in call) act.mutate({path: call.path, input: call.input, done: `Setting ${theme} on ${a.name}…`})
										}}
									/>
								}
							/>
							<Row icon="puzzle" color="var(--accent)" label="Omarchy plugins" sub={`${a.info.plugins?.length ?? 0} installed`} onClick={manage ? () => setPlugins(true) : undefined} />
						</>
					)}
					{power && (
						<>
							<Row
								icon="power"
								color="#f59e0b"
								label="Suspend"
								onClick={
									manage
										? async () => {
												if (await confirm({title: `Suspend ${a.name}?`, body: 'It goes to sleep right away. Wake it with Wake-on-LAN or its power button.', confirm: 'Suspend', icon: 'power'}))
													act.mutate({path: 'swarm.action', input: {id: a.id, name: 'suspend'}, done: `Suspending ${a.name}…`})
											}
										: undefined
								}
							/>
							<Row
								icon="power"
								color="#ef5350"
								label="Restart"
								onClick={
									manage
										? async () => {
												if (await confirm({title: `Restart ${a.name}?`, body: 'Anything open on it closes. It joins again by itself once it’s back up.', confirm: 'Restart', icon: 'power'}))
													act.mutate({path: 'swarm.action', input: {id: a.id, name: 'reboot'}, done: `Restarting ${a.name}…`})
											}
										: undefined
								}
							/>
							<Row
								icon="power"
								color="#dc2626"
								label="Shut down"
								onClick={
									manage
										? async () => {
												if (await confirm({title: `Shut down ${a.name}?`, body: 'Anything open on it closes and the computer powers off.', confirm: 'Shut down', icon: 'power'}))
													act.mutate({path: 'swarm.action', input: {id: a.id, name: 'shutdown'}, done: `Shutting down ${a.name}…`})
											}
										: undefined
								}
							/>
						</>
					)}
				</SheetGroup>
			)}
			<SheetGroup title="Allowed here">
				<Row icon="sparkle" color="#2fbf71" label="Watch" sub="Always on: CPU, memory, disks, GPU, battery, temperature, updates" />
				{(Object.keys(ABILITY) as Ability[]).map((k) => (
					<Row
						key={k}
						icon={ABILITY[k].icon}
						label={ABILITY[k].label}
						sub={a.allowed[k] ? ABILITY[k].what : 'Not allowed when it joined. Use Change permissions to allow it without removing this computer.'}
						trailing={<Switch on={agentMay(a, k)} disabled={!a.allowed[k] || act.isPending} label={ABILITY[k].label} onChange={(v) => act.mutate({path: 'swarm.setAbilities', input: {id: a.id, [k]: v}})} />}
					/>
				))}
				<Row icon="key" color="var(--accent)" label="Change permissions" sub="Update what this server may do here without losing its name or backups" onClick={() => setReauth(true)} />
			</SheetGroup>
			{plugins && <AgentPlugins a={a} onClose={() => setPlugins(false)} />}
			{reauth && <ReauthorizeComputer a={a} onTerminal={onTerminal} onClose={() => setReauth(false)} />}
		</>
	)
}

export function ComputerMachinePage({
	a,
	onClose,
	vms = [],
	onCreateVm,
	onOpenVm,
	onOpenContainer,
	onOpenApp,
	onBack,
	selectedId,
	onPhoneTerminal,
	onPhoneDesktop,
}: {
	a: Agent
	onClose: () => void
	bare?: boolean
	layout?: 'page' | 'nav'
	vms?: Machine[]
	onCreateVm?: () => void
	onOpenVm?: (id: string) => void
	onOpenContainer?: (id: string) => void
	onOpenApp?: (app: UserApp) => void
	onBack?: () => void
	selectedId?: string | null
	onPhoneTerminal?: (input?: string) => void
	onPhoneDesktop?: () => void
}) {
	const act = useSwarmAction()
	const confirm = useConfirm()
	const user = useUser()
	const owner = isOwner(user.data)
	const admin = useMachineAdmin(a.id)
	const [name, setName] = useState(a.name)
	const [services, setServices] = useState(false)
	const [logsOpen, setLogsOpen] = useState(false)
	const place = useSectionPlace()
	const phone = usePhoneStack()
	const [term, setTerm] = useState<{input?: string} | null>(null)
	const [screenOn, setScreenOn] = useState(false)

	const savedOrder = useMachineTabs().data?.order
	const [picked, setPicked] = useState<FeatureId | null>(null)
	const caps: MachineCaps = {
		files: may(a, 'files'),
		apps: a.online,
		storage: true,
		network: false,
		devices: false,
		clips: true,
		snapshots: false,
		backups: true,
		vms: (!!may(a, 'vms') && !!a.libvirt) || vms.length > 0,
		containers: may(a, 'containers'),
		kubernetes: false,
		config: false,
		manage: true,
		hardware: false,
		cloudinit: false,
		monitor: false,
		history: false,
	}
	const visible = featuresFor('computer', caps, savedOrder)
	const current = useOpenedSection(a.id, visible, picked)
	const m = a.metrics
	const vmHost = useQuery({
		queryKey: ['swarm.vms.status', a.id, 'summary'],
		queryFn: () => query<{libvirt?: boolean; kvm?: boolean; libvirtVersion?: string | null; qemuVersion?: string | null}>('swarm.vms.status', {id: a.id}),
		enabled: a.online && may(a, 'vms'),
		staleTime: 60_000,
	})
	const virtualization = vmHost.data?.libvirt
		? `${vmHost.data.kvm ? 'KVM' : 'Software only (slow)'} · libvirt ${vmHost.data.libvirtVersion ?? '?'} · QEMU ${vmHost.data.qemuVersion ?? '?'}`
		: a.libvirt
			? 'libvirt'
			: 'Not available'
	const desk = a.info?.desktop
	const shell = useDesktop()
	const offline = !a.online
	const wake = wakeOffer(a)
	const onTerminal = (input?: string) => {
		setScreenOn(false)
		openMachineTerminal(shell, {kind: 'computer', id: a.id, name: a.name, input}, () => {
			if (onPhoneTerminal) onPhoneTerminal(input)
			else setTerm({input})
		})
	}
	const onDesktop = () => {
		setTerm(null)
		openRemoteDesktop(shell, {kind: 'computer', id: a.id, name: a.name}, () => {
			if (onPhoneDesktop) onPhoneDesktop()
			else setScreenOn(true)
		})
	}
	const openServices = () => {
		place('services', <AgentServices id={a.id} name={a.name} onClose={() => phone?.pop()} chrome="bare" />, () => setServices(true))
	}
	if (selectedId && selectedId !== a.id) return null
	const phoneTerminal = term ? (
		<Suspense fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />}>
			<TerminalTabs agent={{id: a.id, name: a.name}} input={term.input} overSheet onClose={() => setTerm(null)} />
		</Suspense>
	) : null
	const phoneDesktop = screenOn ? (
		<MachineScreen machine={joinedComputerScreen(a.id, a.name)} overSheet onClose={() => setScreenOn(false)} fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />} />
	) : null
	const tabs: MachineTab[] = [
		...(may(a, 'files')
			? [
					{
						id: 'files',
						label: 'Files',
						body: <FilesSection name={a.name} stopped={!a.online} scope={{kind: 'computer', id: a.id, name: a.name}} windowId={`machine:${a.id}`} />,
					},
				]
			: []),
		{
			id: 'clips',
			label: 'Clip book',
			body: <ClipBook here={computerHere({id: a.id, name: a.name, online: a.online, allowed: a.allowed, on: a.on})} readings={owner && a.online} />,
		},
		...(a.online
			? [
					{
						id: 'apps',
						label: 'Apps',
						body: <Row icon="store" color="var(--accent)" label="App Store" sub="Installs on this computer" onClick={() => (haptic(6), onClose(), openStore({id: a.id, kind: 'computer', name: a.name, replaceHistory: true}))} />,
					},
				]
			: []),
		...(a.allowed.services
			? [
					{
						id: 'services',
						label: 'Services',
						body: (
							<Row
								icon="server"
								color="#6366f1"
								label="Services"
								sub={offline ? undefined : may(a, 'services') ? 'User services, failed system units, and containers' : 'Switched off. Turn Services on under Manage.'}
								onClick={a.online && may(a, 'services') ? () => (haptic(8), openServices()) : undefined}
								disabled={offline || !may(a, 'services')}
							/>
						),
					},
				]
			: []),
		{
			id: 'storage',
			label: 'Storage',
			// Disk alerts come from the always-on watch, and joining leaves Storage off. The owner
			// accepts a full disk from those readings. Drive management stays behind the Storage ability.
			body: (
				<>
					{owner && a.online && <ExpectedFullDisks machineId={a.id} disks={m?.disks} />}
					{a.online && may(a, 'storage') ? (
						<>
							<ExtraDisks disks={m?.disks} />
							<StoragePage target={{agentId: a.id, name: a.name}} />
						</>
					) : (
						<p className="prose" style={{fontSize: 14.5}}>
							{offline ? 'Offline.' : storageRowSub(a.allowed.storage, a.on.storage)}
						</p>
					)}
				</>
			),
		},
		...((may(a, 'vms') && a.libvirt) || vms.length
			? [
					{
						id: 'vms',
						label: 'Virtual machines',
						body: <VmSection name={a.name} vms={vms} onOpen={onOpenVm} onCreate={onCreateVm && may(a, 'vms') && a.libvirt ? onCreateVm : undefined} />,
					},
				]
			: []),
		...(may(a, 'containers')
			? [
					{
						id: 'containers',
						label: 'LXC containers',
						body: (
							<Suspense fallback={<div className="skeleton" style={{height: 80, borderRadius: 16}} />}>
								<HostContainers hostId={a.id} hostName={a.name} canCreate={may(a, 'containers') && a.online} onOpen={onOpenContainer} />
							</Suspense>
						),
					},
				]
			: []),
		{
			id: 'backups',
			label: 'Backups',
			body: <ComputerBackups id={a.id} name={a.name} onClose={() => setPicked('backups')} chrome="bare" />,
		},
		{
			id: 'manage',
			label: 'Manage',
			body: (
				<>
					<OptionsSection place={admin.place} linkSpeed={admin.linkSpeed} />
					<ConnectorControls a={a} onTerminal={onTerminal} power={false} />
					<SheetGroup title="About">
						<div className="row static" style={{minHeight: 56, gap: 10}}>
							<input
								aria-label="Name"
								value={name}
								maxLength={48}
								onChange={(e) => setName(e.target.value)}
								style={{flex: 1, background: 'transparent', border: 0, color: 'inherit', font: 'inherit', fontWeight: 600, padding: '0 6px'}}
							/>
							<button className="btn small" disabled={!name.trim() || name.trim() === a.name} onClick={() => act.mutate({path: 'swarm.rename', input: {id: a.id, name: name.trim()}, done: 'Renamed'})}>
								Rename
							</button>
						</div>
						{a.info && (
							<>
								<Row icon="server" color="#8e8e93" label={a.info.os ?? 'Linux'} sub={`${a.info.kernel ?? ''} · ${a.info.arch ?? ''}`} />
								<Row icon="user" color="#8e8e93" label={`Runs as ${a.info.user ?? '?'}`} sub={`on ${a.info.hostname ?? '?'} · connector ${a.info.version ?? '?'}`} />
							</>
						)}
						<Row icon="history" color="#8e8e93" label="Joined" sub={new Date(a.enrolledAt).toLocaleString()} />
						{a.info?.startsAt ? <Row icon="power" color="#8e8e93" label="Connector runs" sub={STARTS_AT[a.info.startsAt]} /> : null}
					</SheetGroup>
					<button className="btn danger" style={{width: '100%', marginTop: 20}} onClick={() => (haptic(6), openRemoveComputer(a))}>
						<Icon name="trash" size={18} /> Remove from swarm
					</button>
				</>
			),
		},
	]
	const power = (action: 'suspend' | 'reboot' | 'shutdown', title: string, body: string, confirmLabel: string, done: string) => async () => {
		if (act.isPending) return
		if (await confirm({title, body, confirm: confirmLabel, icon: 'power'})) act.mutate({path: 'swarm.action', input: {id: a.id, name: action}, done})
	}
	const onPower = (id: PowerActionId) => {
		if (id === 'suspend') void power('suspend', `Suspend ${a.name}?`, 'It goes to sleep right away. Wake it with Wake-on-LAN or its power button.', 'Suspend', `Suspending ${a.name}…`)()
		else if (id === 'restart') void power('reboot', `Restart ${a.name}?`, 'Anything open on it closes. It joins again by itself once it’s back up.', 'Restart', `Restarting ${a.name}…`)()
		else if (id === 'shutdown') void power('shutdown', `Shut down ${a.name}?`, 'Anything open on it closes and the computer powers off.', 'Shut down', `Shutting down ${a.name}…`)()
	}
	const hostOnly = (id: string) => tabs.find((item) => item.id === id)?.body
	const reach = reachLabel('computer', a.online)
	return (
		<>
		{phoneTerminal}
		{phoneDesktop}
		<MachinePage
			kind="computer"
			name={a.name}
			pageKey={a.id}
			lookId={a.id}
			status={reach}
			caps={caps}
			powerState={!a.online ? 'stopped' : act.isPending ? 'busy' : 'running'}
			powerCaps={{...caps, manage: may(a, 'manage')}}
			section={current}
			onSection={setPicked}
			onPower={onPower}
			terminal={{enabled: !offline && may(a, 'terminal'), onOpen: () => onTerminal()}}
			desktop={{enabled: !offline && may(a, 'desktop') && desk?.ok !== false, onOpen: onDesktop}}
			pin={<PinButton pin={{kind: 'machine', id: a.id, computer: ''}} name={a.name} />}
			install={
				<>
					<KeepRunningHelp a={a} />
					<DesktopHelp a={a} onTerminal={onTerminal} />
				</>
			}
			stats={
				<>
					<LiveBand metrics={a.online ? m : null} temp={typeof m?.temp === 'number' ? m.temp : null} posture={a.info?.posture} machineName={a.name} online={a.online} />
					{a.online && a.allowed?.manage && (
						<div className="glass group" style={{marginTop: 12}}>
							<ProcessesRow target={{api: 'swarm', id: a.id, name: a.name}} disabled={!may(a, 'manage')} sub={may(a, 'manage') ? undefined : 'Switched off. Turn Manage on under Manage.'} />
						</div>
					)}
				</>
			}
			facts={<LiveFacts online={a.online} uptime={m?.uptime} lastSeen={a.lastSeen} rx={m?.net?.rx} tx={m?.net?.tx} address={a.info?.hostname ? <AddressList addresses={[a.info.hostname]} /> : null} />}
			onBack={onBack}
		>
			{current === 'summary' ? (
				services ? (
					<AgentServices id={a.id} name={a.name} onClose={() => setServices(false)} chrome="page" />
				) : (
				<>
					<PollPaceControl kind="computer" id={a.id} />
					<Readings status={null} charts={a.online ? <AgentHourly agentId={a.id} /> : undefined} />
					{wake?.enabled && (
						<button
							type="button"
							className="btn primary"
							style={{width: '100%'}}
							disabled={act.isPending}
							onClick={async () => {
								if (await confirm({title: `Wake up ${a.name}?`, body: 'This sends a wake packet on the local network from this server and every computer that is on. The computer needs Wake-on-LAN switched on, and it has to be on one of those networks.', confirm: 'Wake up', icon: 'power'}))
									act.mutate({path: 'swarm.wake', input: {id: a.id}, done: `Waking ${a.name}…`})
							}}
						>
							<Icon name="power" size={18} /> Wake up
						</button>
					)}
					{wake && !wake.enabled && wake.why ? <p className="quiet">{wake.why}</p> : null}
					<HostStatus
						cpu={m?.cores ? `${m.cores} ${m.cores === 1 ? 'core' : 'cores'}` : '–'}
						load={m?.load?.length ? <b>{m.load.map((x) => x.toFixed(2)).join(', ')}</b> : undefined}
						virtualization={virtualization}
						machines={<b>{`${vms.filter((vm) => vm.state === 'running').length} of ${vms.length} online`}</b>}
					/>
					{hostOnly('services') && <div className="glass group machine-summary-card">{hostOnly('services')}</div>}
					{owner && (
						<LogsCard open={logsOpen} onToggle={() => setLogsOpen((open) => !open)}>
							{!a.online ? (
								<p className="quiet">Offline.</p>
							) : !may(a, 'manage') ? (
								<p className="quiet">Switched off. Turn Manage on under Manage.</p>
							) : (
								<ComputerLogs id={a.id} enabled={logsOpen} />
							)}
						</LogsCard>
					)}
				</>
				)
			) : current === 'apps' ? (
				<>
					{a.online && (
						<button type="button" className="btn small" title="Installs on this computer" onClick={() => (haptic(6), onClose(), openStore({id: a.id, kind: 'computer', name: a.name, replaceHistory: true}))}>
							<Icon name="store" size={14} /> App Store
						</button>
					)}
					<MachineApps computerId={a.id} name={a.name} onOpenApp={onOpenApp} />
				</>
			) : current === 'manage' ? (
				tabs.find((item) => item.id === 'manage')?.body
			) : (
				tabs.find((item) => item.id === current)?.body
			)}
		</MachinePage>
		</>
	)
}


type Plugin = {id: string; name: string; description?: string; author?: string}
export function AgentPlugins({a, onClose}: {a: Agent; onClose: () => void}) {
	const [q, setQ] = useState('')
	const act = useSwarmAction()
	const confirm = useConfirm()
	const installed = new Set(a.info?.plugins ?? [])
	// The same verified list as the App Store (plugins.omarchy.org, verified, pinned).
	const page = useQuery({
		queryKey: ['omarchy.plugins', q, '', 'stars', 60],
		queryFn: () => query<{plugins: Plugin[]}>('omarchy.plugins', {q, category: '', sort: 'stars', limit: 60}),
		placeholderData: (prev) => prev,
	})
	const list = page.data?.plugins ?? []
	// The Installed rows read their names from the whole list, not from what the search shows.
	const names = useQuery({
		queryKey: ['omarchy.plugins', 'names'],
		queryFn: () => loadPluginNames((offset) => query<{total: number; plugins: Plugin[]}>('omarchy.plugins', {q: '', category: '', sort: 'stars', limit: 60, offset}), 60),
		staleTime: 5 * 60_000,
	})
	return (
		<Sheet open onClose={onClose} label={`Plugins on ${a.name}`} tall>
			<SheetHeader icon={<Icon name="puzzle" size={30} />} title="Omarchy plugins" subtitle={`On ${a.name}`} onClose={onClose} />
			<p className="muted" style={{fontSize: 13, margin: '0 4px 10px'}}>
				Only plugins the Omarchy plugin registry verified, installed at the exact version it checked. They run inside that computer’s Omarchy desktop with its user’s permissions.
			</p>
			{installed.size > 0 && (
				<SheetGroup title="Installed">
					{[...installed].map((id) => (
						<Row
							key={id}
							icon="puzzle"
							label={names.data?.get(id) ?? list.find((p) => p.id === id)?.name ?? id}
							trailing={
								<button
									className="btn small"
									disabled={act.isPending}
									onClick={async () => {
										if (await confirm({title: `Remove ${id}?`, body: `It’s turned off and removed from ${a.name}.`, confirm: 'Remove', danger: true, icon: 'trash'}))
											act.mutate({path: 'swarm.action', input: {id: a.id, name: 'plugin-remove', pluginId: id}, done: `Removed from ${a.name}`})
									}}
								>
									Remove
								</button>
							}
						/>
					))}
				</SheetGroup>
			)}
			<div className="field" style={{marginTop: 18}}>
				<input placeholder="Search verified plugins" value={q} onChange={(e) => setQ(e.target.value)} />
			</div>
			<div className="glass group" style={{'--inset': '62px'} as CSSProperties}>
				{page.isLoading && <Row icon="puzzle" label="Loading…" />}
				{page.error && <Row icon="alert" label="Couldn’t load the plugin list" sub={errorText(page.error)} />}
				{list
					.filter((p) => !installed.has(p.id))
					.map((p) => (
						<Row
							key={p.id}
							icon="puzzle"
							label={p.name}
							sub={p.description}
							trailing={
								<button
									className="btn small primary"
									disabled={act.isPending}
									onClick={async () => {
										if (await confirm({title: `Install ${p.name} on ${a.name}?`, body: `By ${p.author || 'its author'}. Installed at the version the registry verified (an automated check, not a full security review).`, confirm: 'Install', icon: 'puzzle'}))
											act.mutate({path: 'swarm.action', input: {id: a.id, name: 'plugin-install', pluginId: p.id}, done: `${p.name} installed on ${a.name}`})
									}}
								>
									{act.isPending && act.variables?.input && (act.variables.input as {pluginId?: string}).pluginId === p.id ? <><span className="spinner" /><span className="sr-only">Install</span></> : 'Install'}
								</button>
							}
						/>
					))}
			</div>
		</Sheet>
	)
}

// ---- Add a computer: what it may do → the command → step by step → it appears. ----------------
export function AddComputer({before, onClose, onJoined, guest}: {before: string[]; onClose: () => void; onJoined: (id: string) => void; guest?: {id: string; name: string; osId?: string}}) {
	const [beforeIds] = useState(before)
	// Storage can format disks there, so it's a choice you make. A guest watches, and can open files,
	// a terminal, and a desktop. Backups stay off: a guest does not back up through this yet.
	const [allow, setAllow] = useState<Abilities>(
		guest
			? {terminal: true, desktop: true, manage: true, storage: false, backup: false, services: false, files: true, vms: false, containers: false}
			: {terminal: true, desktop: true, manage: true, storage: false, backup: true, services: false, files: false, vms: false, containers: false},
	)
	const [pairing, setPairing] = useState<Pairing | null>(null)
	// One computer (a one-time command shown here), or many: computers open this server's /add page.
	const [way, setWay] = useState<'one' | 'network'>('one')
	// One set of permissions for any computer: the same one-time code works from Linux, a Mac or
	// Windows, and each connector keeps only what it can do there. Only the command differs.
	const [os, setOs] = useState<'unix' | 'windows'>(() => (/Windows/.test(navigator.userAgent) ? 'windows' : 'unix'))
	const windows = guest ? false : os === 'windows'
	const guestLinux = !guest || linuxConnectorOs(guest.osId ?? '')
	const shown = (Object.keys(ABILITY) as Ability[]).filter((k) => !guest || (k !== 'vms' && k !== 'containers'))
	const asked = allow
	const [host, setHost] = useState('')
	// Its name and icon here, for when it joins. Empty keeps the computer's own name.
	const [joinName, setJoinName] = useState('')
	const [joinLook, setJoinLook] = useState<Look>({})
	const [copied, setCopied] = useState('')
	const [now, setNow] = useState(Date.now())
	const toast = useToast()
	const swarm = useSwarm()
	const pair = useMutation({
		mutationFn: () => {
			const chosen = joinLook.glyph || joinLook.color || joinLook.picture ? {look: {glyph: joinLook.glyph, color: joinLook.color, picture: joinLook.picture}} : {}
			return mutate<Pairing>('swarm.pair', guest ? {...allow, vms: false, containers: false, machineId: guest.id} : {...asked, ...(joinName.trim() ? {name: joinName.trim()} : {}), ...chosen})
		},
		onSuccess: (p) => {
			setPairing(p)
			setHost(defaultPairHost(location.hostname, p.addresses))
		},
		onError: (e) => toast((e as Error).message, true),
	})
	useEffect(() => {
		if (!pairing) return
		const t = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(t)
	}, [pairing])
	// The new computer, once it shows up. beforeIds is frozen at open so a live swarm.list cannot hide it.
	const joined = guest ? (swarm.data ?? []).find((a) => a.guestOf === guest.id && !beforeIds.includes(a.id)) : newlyJoined(swarm.data ?? [], beforeIds)
	const left = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0
	const list = (Object.keys(asked) as Ability[]).filter((k) => asked[k]).join(',')
	const install = useMemo(() => {
		if (!pairing) return null
		const server = `https://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${pairing.port}`
		return (windows ? connectorInstallCommandWindows : connectorInstallCommand)({source: pairing.source, server, ca: pairing.ca, token: pairing.token, allow: list})
	}, [pairing, host, list, windows])
	const command = install?.command ?? ''
	const uninstall = install?.uninstall ?? ''
	const copy = async (text: string, what: string) => {
		if (await copyText(text)) {
			setCopied(what)
			haptic(8)
			setTimeout(() => setCopied(''), 2000)
		} else {
			toast('Couldn’t copy. Select the text and copy it yourself.', true)
		}
	}
	const hosts = pairing ? [...new Set([location.hostname, ...pairing.addresses.map((x) => x.address)].filter((h) => h && h !== 'localhost' && h !== '127.0.0.1'))] : []

	return (
		<Sheet open onClose={onClose} label={guest ? 'Install connector' : 'Add a computer'} tall>
			<SheetHeader
				icon={<Icon name="devices" size={30} />}
				title={guest ? 'Install connector' : 'Add a computer'}
				subtitle={guest ? `Linux with systemd or Alpine OpenRC, inside ${guest.name}. Not Windows or Home Assistant.` : 'Linux (systemd or Alpine OpenRC), a Mac, or Windows 10 or later.'}
				onClose={onClose}
			/>
			{guest && !guestLinux ? (
				<p className="muted" style={{fontSize: 14, margin: '0 4px 12px'}}>
					This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.
				</p>
			) : !pairing ? (
				<>
					<p className="muted" style={{fontSize: 14, margin: '0 4px 12px'}}>
						Choose what this server may do on the new computer. The connector there enforces it too. Later you can switch any of these off and on again from the computer’s page, and Change permissions there can allow more without removing it.
					</p>
					<div className="glass group wrap-sub" style={{'--inset': '62px'} as CSSProperties}>
						<Row icon="sparkle" color="#2fbf71" label="Watch" sub="Always: CPU, memory, disks, temperature, updates waiting" />
						{shown.map((k) => (
							<Row key={k} icon={ABILITY[k].icon} label={ABILITY[k].label} sub={guest || EVERYWHERE.includes(k) || NOT_MAC.includes(k) ? ABILITY[k].what : `${ABILITY[k].what} · Linux`} trailing={<Switch on={allow[k]} label={ABILITY[k].label} onChange={(v) => setAllow({...allow, [k]: v})} />} />
						))}
					</div>
					{!guest && (
						<div className="chips" role="radiogroup" aria-label="How computers join" style={{margin: '16px 4px 0'}} onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR, 'horizontal')}>
							{(
								[
									['one', 'One computer'],
									['network', 'Join from the network'],
								] as const
							).map(([w, label], index) => (
								<button key={w} type="button" role="radio" aria-checked={way === w} tabIndex={rovingTabIndex(way === w, index, true)} className={`chip${way === w ? ' on' : ''}`} onClick={() => (haptic(5), setWay(w))}>
									{label}
								</button>
							))}
						</div>
					)}
					{way === 'network' && !guest ? (
						<div style={{marginTop: 14}}>
							<NetworkAdd allow={asked} agents={swarm.data ?? []} onOpenComputer={onJoined} />
						</div>
					) : (
						<>
							{!guest && (
								<div style={{marginTop: 16}}>
									<Field id="join-name" label="Name" placeholder="The computer’s own name" value={joinName} maxLength={60} onChange={(e) => setJoinName(e.target.value)} />
									<LookPicker value={joinLook} onChange={setJoinLook} icon="machine" bg="linear-gradient(140deg,#3a3a3c,#1c1c1e)" />
								</div>
							)}
							<button className="btn primary" style={{width: '100%', marginTop: guest ? 18 : 0}} disabled={pair.isPending} onClick={() => pair.mutate()}>
								{pair.isPending ? <span className="spinner" /> : <Icon name="key" size={18} />} Make the install command
							</button>
						</>
					)}
				</>
			) : joined ? (
				<div className="glass empty">
					<span className="big" style={{color: 'var(--ok, #2fbf71)'}}>
						<Icon name="check" size={30} />
					</span>
					<b>{joined.name} joined</b>
					<span>{guest ? 'Files, a terminal, and a desktop can open on this virtual machine now.' : 'It’s in your local swarm now.'}</span>
					<button className="btn primary small" onClick={() => onJoined(joined.id)}>
						{guest ? 'Done' : 'Open it'}
					</button>
				</div>
			) : (
				<>
					{!guest && (
						<div className="chips" role="radiogroup" aria-label="The other computer runs" style={{margin: '0 4px 12px'}} onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR, 'horizontal')}>
							{(['unix', 'windows'] as const).map((o, index) => (
								<button key={o} type="button" role="radio" aria-checked={os === o} tabIndex={rovingTabIndex(os === o, index, true)} className={`chip${os === o ? ' on' : ''}`} onClick={() => (haptic(5), setOs(o))}>
									{o === 'unix' ? 'Linux or Mac' : 'Windows'}
								</button>
							))}
						</div>
					)}
					<ol className="swarm-steps">
						<li>
							<b>{windows ? (guest ? 'On this virtual machine, open PowerShell' : 'On the Windows computer, open PowerShell') : guest ? 'On this virtual machine, open a terminal' : 'On the other computer, open a terminal (on a Mac: Terminal)'}</b>
							<span>{windows ? (guest ? 'Signed in as the person who uses it; no Administrator needed. The guest has to reach this server on the network.' : 'Signed in as the person who uses it; no Administrator needed. It needs Python 3.8 or later (winget install Python.Python.3.12) and to reach this server on your network (or your tailnet).') : guest ? 'Signed in as the person who uses it, not root. The guest has to reach this server on the network.' : 'Signed in as the person who uses it, not root. It finds the Linux distribution (or macOS) itself and needs to reach this server on your network (or your tailnet).'}</span>
						</li>
						{hosts.length > 1 && (
							<li>
								<b>Pick the address it reaches this server on</b>
								<span>Its home-network address, or the Tailscale one from another network. A computer can’t join through your Cloud Connect address.</span>
								<span className="chips" style={{marginTop: 8}}>
									{hosts.map((h) => (
										<button key={h} className={`chip${h === host ? ' on' : ''}`} aria-pressed={h === host} onClick={() => setHost(h)}>
											{h}
											{pairing.addresses.find((x) => x.address === h)?.tailscale ? ' · Tailscale' : ''}
										</button>
									))}
								</span>
							</li>
						)}
						<li>
							<b>Paste this and press Enter</b>
							<p className="muted" style={{fontSize: 13, margin: '8px 0 10px', lineHeight: 1.45}}>
								It checks this server’s fingerprint before it pairs. The one-time code lasts about 15 minutes and works once. It can only do what you granted above. Fetching the installer may skip the TLS check; the installer then verifies the fingerprint before it trusts anything else.
							</p>
							<code className="swarm-cmd mono">{left ? command : 'This command has expired.'}</code>
							{left ? (
								<span style={{display: 'flex', alignItems: 'center', gap: 10, marginTop: 8}}>
									<button className="btn small primary" onClick={() => copy(command, 'cmd')}>
										<Icon name={copied === 'cmd' ? 'check' : 'copy'} size={15} /> {copied === 'cmd' ? 'Copied' : 'Copy'}
									</button>
									<span className="muted" style={{fontSize: 12.5}}>
										Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
									</span>
								</span>
							) : (
								<button className="btn small" style={{marginTop: 8}} onClick={() => (setPairing(null), pair.mutate())}>
									Make a new one
								</button>
							)}
						</li>
						<li>
							<b>Enter your password when it asks</b>
							<span>Only so it can install what it needs (Python, git, and screen sharing if Desktop is on) and keep running while you’re signed out. The connector itself runs as you, never as root.</span>
						</li>
						<li>
							<b>Wait here</b>
							<span style={{display: 'flex', alignItems: 'center', gap: 8}}>
								<span className="spinner" /> It appears as soon as it joins.
							</span>
						</li>
					</ol>
					<details className="muted" style={{fontSize: 13, margin: '16px 4px 0'}}>
						<summary>How it stays safe</summary>
						<p>
							The connector dials out to this server; the other computer opens no ports. It checks this server’s certificate against the fingerprint in the command before it sends anything, and the one-time code is
							useless after it’s used or after 15 minutes. It can only do what you allowed above, and there’s no “run any command” from here: the terminal is a shell you type into, and Manage is a short fixed
							list.
						</p>
						<p>
							To remove it from a computer later:
							<code className="swarm-cmd mono">{uninstall}</code>
						</p>
					</details>
				</>
			)}
		</Sheet>
	)
}

// Why Desktop can't be used on a computer, with the fix one tap away: allow it (the computer runs a
// command that updates its permissions), or install its screen sharing in its own terminal.
const INSTALL: Record<string, string> = {pacman: 'sudo pacman -S --needed', apt: 'sudo apt install -y', dnf: 'sudo dnf install -y', zypper: 'sudo zypper install -y'}
const SCREEN_PACKAGE: Record<string, Partial<Record<string, string>>> = {
	wlroots: {pacman: 'wayvnc', apt: 'wayvnc', dnf: 'wayvnc', zypper: 'wayvnc'},
	x11: {pacman: 'x11vnc', apt: 'x11vnc', dnf: 'x11vnc', zypper: 'x11vnc'},
	software: {pacman: 'ffmpeg', apt: 'ffmpeg', dnf: 'ffmpeg', zypper: 'ffmpeg'},
	portal: {
		pacman: 'gst-plugin-pipewire',
		apt: 'gstreamer1.0-tools gstreamer1.0-pipewire',
		dnf: 'gstreamer1-plugin-pipewire',
		zypper: 'gstreamer-plugin-pipewire',
	},
}
function desktopInstall(kind: string, pkg: string | undefined): string | undefined {
	if (kind === 'macos' && pkg === 'brew') return 'brew install ffmpeg'
	const name = SCREEN_PACKAGE[kind]?.[pkg ?? '']
	const cmd = pkg ? INSTALL[pkg] : undefined
	return name && cmd ? `${cmd} ${name}` : undefined
}
export function desktopFix(a: Agent): {why: string; install?: string; switchedOff?: boolean} | null {
	if (!a.online) return null
	if (!a.allowed.desktop) return {why: `Seeing ${a.name}’s screen wasn’t allowed when it joined.`}
	// Allowed, but switched off later (Manage → Desktop): the button was greyed out with no reason.
	if (a.on?.desktop === false) return {why: `Desktop is switched off for ${a.name}.`, switchedOff: true}
	const d = a.info?.desktop
	if (!d || d.ok) return null
	const missing = /isn’t installed/.test(d.why ?? '')
	return {why: d.why ?? 'Its screen can’t be shared right now.', install: missing ? desktopInstall(d.kind, a.info?.pkg) : undefined}
}
export const STARTS_AT: Record<'boot' | 'sign-in' | 'session', string> = {
	boot: 'From startup, also while signed out or locked',
	'sign-in': 'From sign-in, also while locked',
	session: 'Only while someone is signed in',
}

// A Linux computer whose connector is a user service without linger stops when you sign out of it and
// waits for the next sign-in. One command keeps it on from startup.
function KeepRunningHelp({a}: {a: Agent}) {
	const toast = useToast()
	const [copied, setCopied] = useState(false)
	if (!a.online || a.info?.startsAt !== 'session') return null
	const cmd = `sudo loginctl enable-linger ${a.info?.user || '$USER'}`
	return (
		<div className="desk-help keep-help" role="status">
			<Icon name="power" size={18} />
			<span>
				{a.name}’s connector stops when you sign out of it, and doesn’t start after a restart until someone signs in. To keep it running from startup, run this on {a.name}:
				<code className="swarm-cmd mono">{cmd}</code>
			</span>
			<button type="button" className="btn small" onClick={async () => ((await copyText(cmd)) ? (setCopied(true), haptic(8), setTimeout(() => setCopied(false), 2000)) : toast('Couldn’t copy. Select the text and copy it yourself.', true))}>
				<Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copied' : 'Copy'}
			</button>
		</div>
	)
}

// The uninstall command for that computer: the same installer, with --uninstall (or -Uninstall).
export function uninstallFor(a: Pick<Agent, 'info'>, server: {ca: string; source: string; port: number; addresses: {address: string; tailscale: boolean}[]}, here = location.hostname): {windows: boolean; command: string} {
	const windows = /windows/i.test(a.info?.os ?? '') || a.info?.osId === 'windows'
	const host = defaultPairHost(here, server.addresses)
	const origin = `https://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${server.port}`
	const make = windows ? connectorInstallCommandWindows : connectorInstallCommand
	return {windows, command: make({source: server.source, server: origin, ca: server.ca, token: '', allow: ''}).uninstall}
}

export type RemovePreview = {
	vms: {id: string; name: string; protected: boolean}[]
	containers: {name: string; protected: boolean}[] | null
	containersKnown: boolean
}

function previewHasProtected(preview: RemovePreview | undefined) {
	if (!preview) return false
	if (preview.vms.some((vm) => vm.protected)) return true
	return preview.containersKnown && (preview.containers ?? []).some((row) => row.protected)
}

// Checkboxes for Remove from swarm. Also-remove starts on; including-protected starts off
// and appears only when also-remove is on and a guest is protected, or container Protection
// could not be checked.
export function RemoveComputerChoices({
	preview,
	removeGuests,
	includeProtected,
	onRemoveGuests,
	onIncludeProtected,
}: {
	preview: RemovePreview | undefined
	removeGuests: boolean
	includeProtected: boolean
	onRemoveGuests: (on: boolean) => void
	onIncludeProtected: (on: boolean) => void
}) {
	const hasProtected = previewHasProtected(preview)
	const protectionUnknown = preview?.containersKnown === false
	const showProtected = removeGuests && (hasProtected || protectionUnknown)
	return (
		<div style={{display: 'grid', gap: 10, margin: '0 4px 14px'}}>
			<label style={{display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14}}>
				<input type="checkbox" checked={removeGuests} onChange={(event) => onRemoveGuests(event.target.checked)} />
				<span>also remove virtual machines and containers</span>
			</label>
			{showProtected && hasProtected ? <p className="muted" style={{fontSize: 14, margin: 0}}>This computer has protected virtual machines or containers.</p> : null}
			{showProtected && protectionUnknown ? (
				<p className="muted" style={{fontSize: 14, margin: 0}}>
					Protection could not be checked. including protected must be on before this computer’s containers are forgotten.
				</p>
			) : null}
			{showProtected ? (
				<label style={{display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14}}>
					<input type="checkbox" checked={includeProtected} onChange={(event) => onIncludeProtected(event.target.checked)} />
					<span>including protected</span>
				</label>
			) : null}
		</div>
	)
}

// Remove a joined computer: it's cut off here at once; then the command that deletes the connector
// (its files, background service and helpers) from that computer.
export function RemoveComputer({a, onClose, onRemoved, embedded}: {a: Agent; onClose: () => void; onRemoved?: () => void; embedded?: boolean}) {
	const qc = useQueryClient()
	const toast = useToast()
	const [done, setDone] = useState(false)
	const [copied, setCopied] = useState(false)
	const [removeGuests, setRemoveGuests] = useState(true)
	const [includeProtected, setIncludeProtected] = useState(false)
	const info = useQuery({queryKey: ['swarm.serverInfo'], queryFn: () => query<{ca: string; source: string; port: number; addresses: {address: string; tailscale: boolean}[]}>('swarm.serverInfo'), staleTime: 60_000})
	const preview = useQuery({queryKey: ['swarm.removePreview', a.id], queryFn: () => query<RemovePreview>('swarm.removePreview', {id: a.id}), enabled: !done})
	const remove = useMutation({
		mutationFn: () => mutate('swarm.remove', {id: a.id, removeGuests, includeProtected: removeGuests ? includeProtected : false}),
		onSuccess: () => (setDone(true), haptic(10), qc.invalidateQueries({queryKey: ['swarm.list']})),
		onError: (e) => toast((e as Error).message, true),
	})
	const un = info.data ? uninstallFor(a, info.data) : null
	const close = () => (done ? (onClose(), onRemoved?.()) : onClose())
	const body = !done ? (
		<>
			<p className="muted" style={{fontSize: 14, margin: '0 4px 14px'}}>
				{a.online
					? 'It’s cut off from this server straight away, and its connector stops and forgets this server. Next you get the command that deletes the connector from that computer.'
					: 'It’s cut off from this server. It’s offline, so if it comes back it’s refused. Next you get the command that deletes the connector from that computer.'}
			</p>
			<RemoveComputerChoices
				preview={preview.data ?? (preview.isError ? {vms: [], containers: null, containersKnown: false} : undefined)}
				removeGuests={removeGuests}
				includeProtected={includeProtected}
				onRemoveGuests={(on) => {
					setRemoveGuests(on)
					if (!on) setIncludeProtected(false)
				}}
				onIncludeProtected={setIncludeProtected}
			/>
			{preview.isError ? <p className="muted" style={{fontSize: 14, margin: '0 4px 14px'}}>Couldn’t check this computer’s virtual machines and containers: {(preview.error as Error).message}</p> : null}
			<button className="btn danger" style={{width: '100%'}} disabled={remove.isPending} onClick={() => remove.mutate()}>
				{remove.isPending ? <span className="spinner" /> : <Icon name="trash" size={18} />} Remove
			</button>
			<button className="btn" style={{width: '100%', marginTop: 10}} onClick={onClose}>
				Cancel
			</button>
		</>
	) : (
		<ol className="swarm-steps">
			<li>
				<b>{un?.windows ? `On ${a.name}, open PowerShell` : `On ${a.name}, open a terminal`}</b>
				<span>{un?.windows ? 'Signed in as the person who uses it.' : 'Signed in as the person who uses it, not root. It asks for your password to remove the helpers.'}</span>
			</li>
			<li>
				<b>Paste this and press Enter</b>
				{un ? (
					<>
						<code className="swarm-cmd mono">{un.command}</code>
						<span style={{display: 'flex', alignItems: 'center', gap: 10, marginTop: 8}}>
							<button className="btn small primary" onClick={async () => ((await copyText(un.command)) ? (setCopied(true), haptic(8), setTimeout(() => setCopied(false), 2000)) : toast('Couldn’t copy. Select the text and copy it yourself.', true))}>
								<Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copied' : 'Copy'}
							</button>
						</span>
					</>
				) : info.isError ? (
					<span className="muted">Couldn’t get the command: {(info.error as Error).message}. Add a computer shows the uninstall command too, under How it stays safe.</span>
				) : (
					<span className="muted">
						<span className="spinner" /> Getting the command…
					</span>
				)}
			</li>
			<li>
				<b>That’s all</b>
				<span>{un?.windows ? 'It removes the connector, its background task and its Start menu items. TightVNC stays; remove it in Settings → Apps if you don’t use it.' : 'It removes the connector, its background service, and its helpers.'}</span>
			</li>
		</ol>
	)
	if (embedded) {
		return (
			<div style={{padding: '4px 0 8px'}}>
				{body}
				{done ? (
					<button className="btn" style={{width: '100%', marginTop: 10}} onClick={close}>
						Close
					</button>
				) : null}
			</div>
		)
	}
	return (
		<Sheet open onClose={close} label={`Remove ${a.name}`}>
			<SheetHeader icon={<Icon name="trash" size={28} />} title={done ? `${a.name} removed` : `Remove ${a.name}?`} subtitle={done ? 'It’s cut off from this server.' : undefined} onClose={close} />
			{body}
		</Sheet>
	)
}

function DesktopHelp({a, onTerminal}: {a: Agent; onTerminal: (input?: string) => void}) {
	const [reauth, setReauth] = useState(false)
	const [share, setShare] = useState(0)
	const act = useSwarmAction()
	const fix = desktopFix(a)
	if (!fix) return null
	return (
		<>
			<div className="desk-help" role="status">
				<Icon name="window" size={18} />
				<span>{fix.why}</span>
				{!a.allowed.desktop ? (
					<button type="button" className="btn small" onClick={() => (haptic(6), setReauth(true))}>
						Allow the desktop
					</button>
				) : fix.switchedOff ? (
					<button type="button" className="btn small" disabled={act.isPending} onClick={() => (haptic(6), act.mutate({path: 'swarm.setAbilities', input: {id: a.id, desktop: true}, done: 'Desktop is on'}))}>
						Turn it on
					</button>
				) : fix.install ? (
					<button type="button" className="btn small" title={fix.install} onClick={() => (haptic(6), setShare((n) => n + 1))}>
						Install screen sharing
					</button>
				) : null}
			</div>
			{share > 0 && fix.install ? (
				<ConnectorTask
					key={share}
					card
					name={a.name}
					url={connectorTaskUrl(a.id, 'screen-share')}
					intro={`${a.name} installs screen sharing. When it asks, type your password here. It goes only to that command, and it is not saved.`}
					action="Install screen sharing"
					runningLabel="Installing"
					icon="window"
					autoStart
				/>
			) : null}
			{reauth && <ReauthorizeComputer a={a} onTerminal={onTerminal} onClose={() => setReauth(false)} />}
		</>
	)
}

function ReauthorizeComputer({a, onClose, onTerminal}: {a: Agent; onClose: () => void; onTerminal?: (input?: string) => void}) {
	const [allow, setAllow] = useState<Abilities>({...a.allowed})
	const [before] = useState(() => JSON.stringify(a.allowed))
	const list = (Object.keys(allow) as Ability[]).filter((k) => allow[k]).join(',')
	const [pairing, setPairing] = useState<Pairing | null>(null)
	const [host, setHost] = useState('')
	const [copied, setCopied] = useState(false)
	const [now, setNow] = useState(Date.now())
	const toast = useToast()
	const swarm = useSwarm()
	const liveAgent = swarm.data?.find((x) => x.id === a.id) ?? a
	// Its connector is online with a terminal: run the update there instead of asking for a copy and paste.
	// The terminal is already a shell as that user, so this reaches no further than the user could by typing.
	const windows = a.info?.osId === 'windows'
	const direct = liveAgent.online && !windows
	const [ran, setRan] = useState(false)
	const reauth = useMutation({
		mutationFn: () => mutate<Pairing>('swarm.reauthorize', {id: a.id, ...allow}),
		onSuccess: (p) => {
			setPairing(p)
			const h = defaultPairHost(location.hostname, p.addresses)
			setHost(h)
			if (direct) {
				setRan(true)
				return
			}
			if (windows && onTerminal && agentMay(liveAgent, 'terminal')) {
				const server = `https://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${p.port}`
				const cmd = connectorInstallCommandWindows({source: p.source, server, ca: p.ca, token: p.token, allow: list}).command
				setRan(true)
				onTerminal(`${cmd}\r`)
			}
		},
		onError: (e) => toast((e as Error).message, true),
	})
	useEffect(() => {
		if (!pairing) return
		const t = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(t)
	}, [pairing])
	const left = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0
	const command = useMemo(() => {
		if (!pairing) return ''
		const server = `https://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${pairing.port}`
		// A Windows computer updates from PowerShell; Linux and a Mac from their terminal.
		const make = a.info?.osId === 'windows' ? connectorInstallCommandWindows : connectorInstallCommand
		return make({source: pairing.source, server, ca: pairing.ca, token: pairing.token, allow: list}).command
	}, [pairing, host, list, a.info?.osId])
	const hosts = pairing ? [...new Set([location.hostname, ...pairing.addresses.map((x) => x.address)].filter((h) => h && h !== 'localhost' && h !== '127.0.0.1'))] : []
	const updated = Boolean(pairing && JSON.stringify(liveAgent.allowed) !== before)
	const copy = async (text: string) => {
		if (await copyText(text)) {
			setCopied(true)
			haptic(8)
			setTimeout(() => setCopied(false), 2000)
		} else {
			toast('Couldn’t copy. Select the text and copy it yourself.', true)
		}
	}
	return (
		<Sheet open onClose={onClose} label={`Change permissions for ${a.name}`} tall>
			<SheetHeader icon={<Icon name="key" size={30} />} title={`Change permissions`} subtitle={`For ${a.name} · keeps its name and backups`} onClose={onClose} />
			{!pairing ? (
				<>
					<p className="muted" style={{fontSize: 14, margin: '0 4px 12px'}}>
						{direct
							? `Choose the abilities this server may use on ${a.name}. Its connector runs the update here. If it asks for a password, type it on this page.`
							: `Choose the abilities this server may use on ${a.name}. Running the command on that computer updates its permissions in place and rotates its key.`}
					</p>
					<div className="glass group wrap-sub" style={{'--inset': '62px'} as CSSProperties}>
						{(Object.keys(ABILITY) as Ability[]).map((k) => (
							<Row key={k} icon={ABILITY[k].icon} label={ABILITY[k].label} sub={ABILITY[k].what} trailing={<Switch on={allow[k]} label={ABILITY[k].label} onChange={(v) => setAllow({...allow, [k]: v})} />} />
						))}
					</div>
					<button className="btn primary" style={{width: '100%', marginTop: 18}} disabled={reauth.isPending} onClick={() => reauth.mutate()}>
						{reauth.isPending ? <span className="spinner" /> : <Icon name="key" size={18} />} {direct ? `Update ${a.name} now` : 'Make the update command'}
					</button>
				</>
			) : updated ? (
				<div className="glass empty">
					<span className="big" style={{color: 'var(--ok, #2fbf71)'}}>
						<Icon name="check" size={30} />
					</span>
					<b>Permissions updated</b>
					<span>{a.name} kept its name and backups.</span>
					<button className="btn primary small" onClick={onClose}>
						Done
					</button>
				</div>
			) : ran && direct ? (
				<>
					<ConnectorTask
						card
						name={a.name}
						url={connectorTaskUrl(a.id, 'permissions')}
						intro={`${a.name} updates its permissions. When it asks, type your password here. It goes only to that command, and it is not saved. It reconnects when the change is in.`}
						action="Update permissions"
						runningLabel="Updating"
						icon="key"
						autoStart
						ignoreClose={/went offline/i}
					/>
					<button className="btn small" onClick={() => setRan(false)}>
						Show the command instead
					</button>
				</>
			) : ran ? (
				<div className="glass empty">
					<span className="spinner" />
					<b>Updating {a.name}</b>
					<span>Its connector is running the update in the terminal on {a.name}. If it asks for a password, type it there. It reconnects by itself, and this changes to Permissions updated.</span>
					<button className="btn small" onClick={() => setRan(false)}>
						Show the command instead
					</button>
				</div>
			) : (
				<ol className="swarm-steps">
					<li>
						<b>On {a.name}, open a terminal</b>
						<span>Run this as {a.info?.user || 'the user who installed the connector'}. Its connector updates its permissions and reconnects.</span>
					</li>
					{hosts.length > 1 && (
						<li>
							<b>Pick the address it reaches this server on</b>
							<span>Its home-network address, or the Tailscale one from another network. A computer can’t join through your Cloud Connect address.</span>
							<span className="chips" style={{marginTop: 8}}>
								{hosts.map((h) => (
									<button key={h} className={`chip${h === host ? ' on' : ''}`} aria-pressed={h === host} onClick={() => setHost(h)}>
										{h}
										{pairing.addresses.find((x) => x.address === h)?.tailscale ? ' · Tailscale' : ''}
									</button>
								))}
							</span>
						</li>
					)}
					<li>
						<b>Paste this and press Enter</b>
						<code className="swarm-cmd mono">{left ? command : 'This command has expired.'}</code>
						{left ? (
							<span style={{display: 'flex', alignItems: 'center', gap: 10, marginTop: 8}}>
								<button className="btn small primary" onClick={() => copy(command)}>
									<Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copied' : 'Copy'}
								</button>
								<span className="muted" style={{fontSize: 12.5}}>
									Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
								</span>
							</span>
						) : (
							<button className="btn small" style={{marginTop: 8}} onClick={() => (setPairing(null), reauth.mutate())}>
								Make a new one
							</button>
						)}
					</li>
				</ol>
			)}
		</Sheet>
	)
}
