import {lazy, Suspense, useEffect, useState, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {useDesktop} from '../desktop/context'
import {openMachineTerminal} from '../desktop/openScreen'
import {useBootstrap, useMachineTabs, usePaceInterval, useUser} from '../data'
import {containerPaceId} from '../pollPace'
import {containerFleetId, SERVER_FLEET_ID} from '../fleet/list'
import {MachineActions} from '../fleet/machineActions'
import {MachineTabs} from '../fleet/MachineTabs'
import {MoveGuestSheet} from '../fleet/MoveGuestSheet'
import {PinButton, usePins} from '../fleet/PinButton'
import {Icon} from '../icons'
import {PollPaceControl} from '../PollPaceControl'
import {isOwner} from '../isOwner'
import {BackupsSection, containerBackupFooter, customizeOnDest, leftoverMoveStarted, PREVIOUS_OFFLINE, type BackupDestination, type BackupNotice} from '../machines/page/BackupsSection'
import {FilesSection} from '../machines/page/FilesSection'
import {AddressList, AgentHourly, HourlyCharts, type HourPoint} from '../machines/page/HourlyCharts'
import {ExtraDisks, LiveBand, LiveFacts} from '../machines/page/liveBand'
import {vmHostName} from '../machines/page/kindLabel'
import {MachinePage} from '../machines/page/MachinePage'
import {NetworkSection} from '../machines/page/NetworkSection'
import {useMachineAdmin} from '../machines/page/machineAdmin'
import {OptionsSection} from '../machines/page/OptionsSection'
import {SnapshotsSection} from '../machines/page/SnapshotsSection'
import {autostartHint} from '../machines/page/sections'
import {featuresFor, type FeatureId, type MachineCaps, type MachinePowerState, type PowerActionId} from '../machines/page/features'
import {useOpenedSection} from '../machines/page/openScroll'
import {NixosConfigPanel} from '../nixos/NixosConfigPanel'
import {usePhoneStack} from '../machines/page/PhoneStack'
import {useSectionPlace} from '../machines/page/sectionPlace'
import {ConnectorLogs, coresLabel, loadLabel, ServicesSummaryRow, SummaryEnd} from '../machines/page/SummaryEnd'
import {containerAgent, linuxConnectorOs} from '../swarm/guestLink'
import {AgentServices} from '../swarm/AgentServices'
import {agentMay, ConnectorControls, useSwarm, type Agent} from '../swarm/Swarm'
import type {SwarmMetrics} from '../swarm/gauges'
import {Group, PortalRoot, Row, SheetHeader, StatusPill, haptic, useConfirm, useToast} from '../ui'
import {nameProblemOf, SwitchRow, TextField} from './CreateContainerSheet'
import {bytes, containerPill, osColor, osLabel, useContainerAction, type Backup, type Container, type Stats} from './containerModel'
import {showEmbeddedContainerTerminal} from './startupTerminal'

const ComputerBackups = lazy(() => import('../backups').then((m) => ({default: m.ComputerBackups})))
const TerminalTabs = lazy(() => import('../TerminalTabs').then((m) => ({default: m.TerminalTabs})))

function EmbeddedConsole({name, hostId, onFull}: {name: string; hostId?: string; onFull: () => void}) {
	const agentId = hostId && hostId !== SERVER_FLEET_ID ? hostId : undefined
	const [el, setEl] = useState<HTMLDivElement | null>(null)
	const [on, setOn] = useState(true)
	return (
		<div style={{display: 'grid', gap: 8, minWidth: 0}}>
			<div
				ref={setEl}
				className="ct-console"
				style={{position: 'relative', height: 340, borderRadius: 16, overflow: 'hidden', transform: 'translateZ(0)', background: '#000'}}
				aria-label={`${name} Terminal`}
			>
				{el && on && (
					<PortalRoot.Provider value={el}>
						<Suspense fallback={null}>
							<TerminalTabs embedded container={{name, mode: 'console', ...(agentId ? {agentId} : {})}} input={'\r'} onClose={() => setOn(false)} />
						</Suspense>
					</PortalRoot.Provider>
				)}
				{!on && (
					<button type="button" className="btn small" style={{position: 'absolute', inset: 0, margin: 'auto', width: 'fit-content', height: 'fit-content'}} onClick={() => setOn(true)}>
						<Icon name="terminal" size={15} /> Show Terminal
					</button>
				)}
			</div>
			<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
				<button type="button" className="btn small" onClick={onFull}>
					<Icon name="fullscreen" size={15} /> Full screen
				</button>
			</div>
		</div>
	)
}

function limitBytes(text: string | null): number | null {
	const m = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|KiB|MiB|GiB)?$/i.exec((text ?? '').trim())
	if (!m) return null
	const n = Number(m[1])
	if (!Number.isFinite(n) || n <= 0) return null
	const unit = (m[2] ?? 'B').toLowerCase()
	const mul: Record<string, number> = {b: 1, kb: 1000, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3}
	const size = mul[unit]
	return size ? n * size : null
}

function useContainerLive(c: Container, agent: Agent | undefined) {
	const running = c.status === 'running'
	const linked = !!(agent?.online && agent.metrics)
	const paceId = containerPaceId(c.name, c.hostId)
	const interval = usePaceInterval(paceId, 'container', 5_000)
	const stats = useQuery({queryKey: ['containers.stats', paceId], queryFn: () => query<Stats>('containers.stats', paceId ? {id: paceId} : undefined), refetchInterval: interval, enabled: running && !linked && !!paceId})
	const s = stats.data?.[paceId]
	const memTotal = limitBytes(c.memory)
	const memUsed = c.memoryUsedGiB != null ? c.memoryUsedGiB * 1024 ** 3 : null
	const cpu = s?.cpu.length ? s.cpu.at(-1) : null
	const incus: SwarmMetrics | null = !linked && running && (typeof cpu === 'number' || (memUsed != null && memTotal != null)) ? {cpu: typeof cpu === 'number' ? cpu : null, cores: c.cpus ?? undefined, mem: memUsed != null && memTotal != null ? {used: memUsed, total: memTotal} : null} : null
	const metrics = linked ? agent?.metrics : incus
	const lastRx = s?.rxKBs.at(-1)
	const lastTx = s?.txKBs.at(-1)
	const started = c.startedAt ? Date.parse(c.startedAt) : Number.NaN
	const lastSeen = agent?.lastSeen ?? null
	const uptime = linked && agent?.metrics?.uptime != null ? agent.metrics.uptime : running && Number.isFinite(started) ? Math.max(0, (Date.now() - started) / 1000) : null
	const rx = linked ? agent?.metrics?.net?.rx : running && typeof lastRx === 'number' ? lastRx * 1024 : null
	const tx = linked ? agent?.metrics?.net?.tx : running && typeof lastTx === 'number' ? lastTx * 1024 : null
	const lanOn = c.lanIdentity === true || c.networkMode === 'bridged'
	const lanLocal = `${c.name}.local`
	const lanAddresses = lanOn ? [...c.addresses.filter((a) => a.family === 'IPv4').map((a) => a.address), lanLocal] : c.addresses.map((a) => a.address)
	return {
		gauges: <LiveBand metrics={metrics} temp={linked && typeof agent?.metrics?.temp === 'number' ? agent.metrics.temp : null} posture={agent?.info?.posture ?? null} machineName={c.name} showStats={running && !!metrics} />,
		facts: <LiveFacts online={running} uptime={uptime} lastSeen={lastSeen} rx={rx} tx={tx} address={<AddressList addresses={lanAddresses} />} />,
	}
}

function containerAddressValue(c: Container) {
	const lanOn = c.lanIdentity === true || c.networkMode === 'bridged'
	const ips = (lanOn ? c.addresses.filter((a) => a.family === 'IPv4') : c.addresses).map((a) => a.address)
	if (lanOn) return [...ips, `${c.name}.local`].join(', ')
	return ips.join(', ') || (c.status === 'running' ? 'Waiting for an address…' : '—')
}

function IncusCharts({name, hostId, paceId, running}: {name: string; hostId?: string; paceId: string; running: boolean}) {
	const id = paceId || containerPaceId(name, hostId)
	const interval = usePaceInterval(id, 'container', 5_000)
	const stats = useQuery({queryKey: ['containers.stats', id], queryFn: () => query<Stats>('containers.stats', id ? {id} : undefined), refetchInterval: interval, enabled: running && !!id})
	const s = stats.data?.[id]
	const n = s?.cpu.length ?? 0
	const points: HourPoint[] = (s?.cpu ?? []).map((cpu, i) => ({
		t: s?.t?.[i] ?? Date.now() - (n - 1 - i) * 4000,
		cpu,
		mem: s?.memPct?.[i] ?? null,
		netRx: typeof s?.rxKBs[i] === 'number' ? s.rxKBs[i] * 1024 : null,
		netTx: typeof s?.txKBs[i] === 'number' ? s.txKBs[i] * 1024 : null,
		disk: s?.diskPct?.[i] ?? null,
	}))
	if (!running && points.length === 0) return null
	return <HourlyCharts points={points} />
}

function Resources({c, busy, run}: {c: Container; busy: boolean; run: (path: string, done?: string, extra?: Record<string, unknown>) => void}) {
	const [edit, setEdit] = useState(false)
	const diskNow = /^(\d+)GiB$/.exec(c.disk ?? '')?.[1] ?? ''
	const memNow = /^(\d+)MiB$/.exec(c.memory ?? '')?.[1] ?? ''
	const [f, setF] = useState({cpus: String(c.cpus ?? 1), share: String(c.cpuAllowance ?? ''), priority: String(c.cpuPriority ?? 5), memory: memNow, swap: c.swap, disk: diskNow})
	if (!edit)
		return (
			<Group title="Resources">
				<Row icon="cpu" label="CPUs" value={[c.cpus ?? 'Any', c.cpuAllowance ? `capped at ${c.cpuAllowance}%` : null].filter(Boolean).join(', ')} />
				<Row icon="memory" label="Memory" value={[c.memoryUsedGiB !== null ? `${c.memoryUsedGiB} GB used` : null, c.memory ? `of ${c.memory.replace('MiB', ' MB')}` : null, c.swap ? null : 'no swap'].filter(Boolean).join(' ') || '—'} />
				<Row icon="disk" label="Disk" value={c.disk?.replace('GiB', ' GB') ?? '—'} />
				<Row icon="network" label="Address" value={containerAddressValue(c)} />
				<Row icon="pencil" label="Change resources" onClick={() => setEdit(true)} />
			</Group>
		)
	return (
		<Group title="Resources" footer="CPU and memory change straight away, even while it runs. A disk can grow but not shrink.">
			<div style={{padding: '4px 12px 12px'}}>
				<TextField id="r-cpu" label="CPUs" value={f.cpus} onChange={(v) => setF({...f, cpus: v})} numeric />
				<TextField id="r-share" label="CPU cap (%)" value={f.share} onChange={(v) => setF({...f, share: v})} numeric placeholder="No cap" hint="The most of its CPUs it may use, like 50 for half." />
				<TextField id="r-prio" label="CPU priority (0–10)" value={f.priority} onChange={(v) => setF({...f, priority: v})} numeric hint="When the server is busy, higher numbers get CPU first." />
				<TextField id="r-mem" label="Memory (MB)" value={f.memory} onChange={(v) => setF({...f, memory: v})} numeric />
				<SwitchRow label="Allow swap" on={f.swap} onChange={(swap) => setF({...f, swap})} />
				<TextField id="r-disk" label="Disk (GB)" value={f.disk} onChange={(v) => setF({...f, disk: v})} numeric />
				<div style={{display: 'flex', gap: 8, marginTop: 8}}>
					<button type="button" className="btn small" onClick={() => setEdit(false)}>
						Cancel
					</button>
					<button
						type="button"
						className="btn small"
						disabled={busy}
						onClick={() => {
							run('containers.setResources', 'Resources changed', {
								cpus: Number(f.cpus),
								cpuAllowance: f.share ? Number(f.share) : c.cpuAllowance ? null : undefined,
								cpuPriority: Number(f.priority),
								...(f.memory ? {memoryMiB: Number(f.memory)} : {}),
								swap: f.swap,
								...(f.disk && f.disk !== diskNow ? {diskGiB: Number(f.disk)} : {}),
							})
							setEdit(false)
						}}
					>
						<Icon name="check" size={14} /> Save
					</button>
				</div>
			</div>
		</Group>
	)
}

type BackupPlaceStatus = {notice: BackupNotice; destOffline: boolean; hostGone?: boolean; previousOffline?: boolean; destinations: BackupDestination[]; customize: boolean; dest: string; destName?: string; previous: string | null}

function Backups({c, busy: jobBusy, all, folderBackups}: {c: Container; busy: boolean; all: Container[]; folderBackups?: ReactNode}) {
	const hostId = c.hostId && c.hostId !== SERVER_FLEET_ID ? c.hostId : undefined
	const host = hostId || 'server'
	const list = useQuery({queryKey: ['containers.backups', c.hostId, c.name], queryFn: () => query<Backup[]>('containers.backups', {name: c.name, ...(hostId ? {hostId} : {})}), refetchInterval: c.job === 'backing up' ? 3000 : 15_000})
	const status = useQuery({queryKey: ['containers.backupStatus', c.hostId, c.name], queryFn: () => query<BackupPlaceStatus>('containers.backupStatus', {name: c.name, ...(hostId ? {hostId} : {})}), refetchInterval: 15_000})
	const action = useContainerAction()
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const destOffline = status.data?.destOffline === true
	const hostGone = status.data?.hostGone === true
	const busy = jobBusy || destOffline
	const refreshPlace = () => {
		void qc.invalidateQueries({queryKey: ['containers.backupStatus', c.hostId, c.name]})
		void qc.invalidateQueries({queryKey: ['containers.backups', c.hostId, c.name]})
	}
	const [restoreAs, setRestoreAs] = useState<string | null>(null)
	const [as, setAs] = useState('')
	const taken = all.map((x) => x.name)
	return (
		<BackupsSection
			rows={(list.data ?? []).map((b) => ({id: b.file, date: new Date(b.createdAt).toLocaleString(), size: bytes(b.size)}))}
			footer={containerBackupFooter({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, hostId, destinations: status.data?.destinations})}
			loading={list.isLoading}
			disabled={jobBusy}
			pending={action.isPending}
			rowLocked={busy}
			running={c.job === 'backing up' ? 'Backing up…' : undefined}
			folderBackups={folderBackups}
			customize={status.data?.customize === true}
			dest={status.data?.dest}
			destName={status.data?.destName}
			destinations={status.data?.destinations}
			host={host}
			notice={status.data?.notice}
			destOffline={destOffline}
			hostGone={status.data?.hostGone === true}
			previousOffline={status.data?.previousOffline === true}
			placePending={action.isPending || !status.data}
			onCustomize={(customize) => action.mutate({path: 'containers.setBackupPlace', input: {name: c.name, ...(hostId ? {hostId} : {}), customize, dest: customize ? customizeOnDest(status.data?.dest || host, status.data?.destinations, host) : host}}, {onSuccess: refreshPlace})}
			onDest={(dest) => action.mutate({path: 'containers.setBackupPlace', input: {name: c.name, ...(hostId ? {hostId} : {}), customize: true, dest}}, {onSuccess: refreshPlace})}
			onPlace={(place, dest) => {
				if (place === 'other' && !dest) return
				action.mutate({path: 'containers.setBackupPlace', input: {name: c.name, ...(hostId ? {hostId} : {}), customize: place !== 'host', dest: dest || (place === 'system' ? 'system' : host)}}, {onSuccess: refreshPlace})
			}}
			onMove={() =>
				action.mutate(
					{path: 'containers.movePreviousBackups', input: {name: c.name, ...(hostId ? {hostId} : {})}},
					{
						onSuccess: (result) => {
							if (leftoverMoveStarted(result)) toast('Moving previous backups')
							else toast(PREVIOUS_OFFLINE, true)
							refreshPlace()
						},
					},
				)
			}
			onBackup={() => action.mutate({path: 'containers.backup', input: {name: c.name, ...(hostId ? {hostId} : {})}, done: `Backing up ${c.name}`})}
			onRestore={(id) => {
				if (hostGone) return
				setRestoreAs(id)
				setAs(`${c.name}-restored`)
			}}
			onDelete={(id) => void confirm({title: 'Delete this backup?', body: 'This can’t be undone.', confirm: 'Delete', danger: true, icon: 'alert'}).then((ok) => ok && action.mutate({path: 'containers.deleteBackup', input: {file: id, ...(hostId ? {hostId} : {})}, done: 'Backup deleted'}))}
			below={(row) =>
				hostGone ? null : restoreAs === row.id ? (
					<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px 12px', alignItems: 'end'}}>
						<div style={{flex: '1 1 120px', minWidth: 0}}>
							<TextField id="bk-as" label="Restore as a new container named" value={as} onChange={(v) => setAs(v.toLowerCase())} hint={nameProblemOf(as, taken)} />
						</div>
						<button type="button" className="btn small" disabled={!!nameProblemOf(as, taken) || busy} onClick={() => action.mutate({path: 'containers.restoreBackup', input: {file: row.id, as, ...(hostId ? {hostId} : {})}, done: `Restoring as ${as}`}, {onSuccess: () => setRestoreAs(null)})}>
							Restore
						</button>
					</div>
				) : null
			}
		/>
	)
}

export function ContainerDetail({c, all, onBack, onOpen, page = false, headerBack = true, onPhoneTerminal, onPhoneConsole, openTab, openNonce}: {c: Container; all: Container[]; onBack: () => void; onOpen: (name: string) => void; page?: boolean; headerBack?: boolean; onPhoneTerminal?: (agent: {id: string; name: string}, input?: string) => void; onPhoneConsole?: () => void; openTab?: 'backups'; openNonce?: number}) {
	const action = useContainerAction()
	const admin = useMachineAdmin(containerFleetId(c))
	const pins = usePins()
	const confirm = useConfirm()
	const toast = useToast()
	const owner = isOwner(useUser().data)
	const swarm = useSwarm()
	const boot = useBootstrap()
	const agent = containerAgent(swarm.data ?? [], c.name, c.hostId)
	const hostName = vmHostName(
		c.hostId,
		boot.server?.device,
		(swarm.data ?? []).filter((row) => !row.guestOf && !row.containerOf).map((row) => ({id: row.id, name: row.name})),
	)
	const linux = linuxConnectorOs(c.os)
	const [term, setTerm] = useState<null | 'console'>(null)
	const savedOrder = useMachineTabs().data?.order
	const [picked, setPicked] = useState<FeatureId | null>(openTab === 'backups' ? 'backups' : null)
	useEffect(() => {
		if (openTab === 'backups') setPicked('backups')
	}, [openTab, openNonce, c.name, c.hostId])
	const [pw, setPw] = useState('')
	const [port, setPort] = useState({host: '', inner: '', protocol: 'tcp' as 'tcp' | 'udp'})
	const [copy, setCopy] = useState<null | 'clone' | 'template'>(null)
	const [moving, setMoving] = useState(false)
	const [copyName, setCopyName] = useState('')
	const [installing, setInstalling] = useState(false)
	const [agentTerm, setAgentTerm] = useState<string | null>(null)
	const shell = useDesktop()
	const openLoginConsole = () => {
		setAgentTerm(null)
		if (onPhoneConsole) onPhoneConsole()
		else setTerm('console')
	}
	const openAgentShell = (input?: string) => {
		if (!agent) return
		setTerm(null)
		openMachineTerminal(shell, {kind: 'computer', id: agent.id, name: c.name, input}, () => {
			if (onPhoneTerminal) onPhoneTerminal({id: agent.id, name: c.name}, input)
			else setAgentTerm(input ?? '')
		})
	}
	const [services, setServices] = useState(false)
	const place = useSectionPlace()
	const phone = usePhoneStack()
	const openServices = () => {
		if (!agent) return
		place('services', <AgentServices id={agent.id} name={c.name} onClose={() => phone?.pop()} chrome="bare" />, () => setServices(true))
	}
	const live = useContainerLive(c, agent)
	const pill = containerPill(c)
	const busy = action.isPending || pill.kind === 'busy' || installing || c.job === 'installing connector'
	const hostInput = c.hostId && c.hostId !== SERVER_FLEET_ID ? {hostId: c.hostId} : {}
	const pin = {kind: 'machine' as const, id: containerFleetId(c), computer: c.hostId && c.hostId !== SERVER_FLEET_ID ? c.hostId : SERVER_FLEET_ID}
	const dropPin = () => pins.remove(pin)
	const remoteHost = !!(c.hostId && c.hostId !== SERVER_FLEET_ID)
	const hostLabel = remoteHost ? (swarm.data ?? []).find((a) => a.id === c.hostId)?.name || 'that computer' : 'this server'
	const run = (path: string, done?: string, extra: Record<string, unknown> = {}) => action.mutate({path, input: {name: c.name, ...hostInput, ...extra}, done})
	const taken = all.map((x) => x.name)
	const canInstall = owner && c.status === 'running' && !agent && linux && swarm.isFetched
	useEffect(() => {
		if (agent) setInstalling(false)
		else if (installing && c.job !== 'installing connector' && c.error && /connector/i.test(c.error)) setInstalling(false)
	}, [agent, c.error, c.job, installing])
	useEffect(() => {
		if (c.error) setTerm(null)
	}, [c.error])
	const runInstall = () => {
		haptic(6)
		setInstalling(true)
		void mutate<{status: string; message?: string}>('containers.installConnector', {name: c.name, ...hostInput})
			.then((out) => {
				if (out.status === 'unsupported') {
					toast(out.message ?? 'This operating system can’t run the connector.', true)
					setInstalling(false)
				}
			})
			.catch((e) => {
				toast(e instanceof Error ? e.message : 'Install failed', true)
				setInstalling(false)
			})
	}

	const terminal = term ? (
		<Suspense fallback={null}>
			<TerminalTabs container={{name: c.name, mode: 'console', ...(c.hostId && c.hostId !== SERVER_FLEET_ID ? {agentId: c.hostId} : {})}} overSheet input={'\r'} onClose={() => setTerm(null)} />
		</Suspense>
	) : null

	const stop = () =>
		action.mutate(
			{path: 'containers.stop', input: {name: c.name, ...hostInput}, done: `${c.name} is shut down`},
			{
				onError: async (e) => {
					if (!/STOP_TIMED_OUT/.test(e.message)) return
					if (await confirm({title: `Force stop ${c.name}?`, body: 'It didn’t shut down within a minute. Force stop turns it off straight away, like pulling the plug: unsaved work inside it is lost.', confirm: 'Force stop', danger: true, icon: 'alert'}))
						run('containers.forceStop', `${c.name} is off`)
				},
			},
		)

	const placeholder = !!c.pending || c.job === 'creating'
	const containerCaps: MachineCaps = {
		files: true,
		apps: false,
		storage: false,
		network: true,
		devices: false,
		clips: false,
		snapshots: true,
		backups: true,
		vms: false,
		containers: false,
		kubernetes: false,
		config: !!c.nixos,
		manage: !!agent,
		hardware: false,
		cloudinit: false,
		monitor: false,
		history: false,
	}
	const powerState: MachinePowerState = busy || placeholder || c.job ? 'busy' : c.status === 'running' ? 'running' : c.status === 'frozen' ? 'paused' : 'stopped'
	const containerKey = `${c.hostId ?? ''}/${c.name}`
	const featureSection = useOpenedSection(containerKey, featuresFor('container', containerCaps, savedOrder), picked)
	const tab = featureSection === 'backups' ? 'backup' : featureSection
	const setTab = (id: string) => setPicked(id === 'backup' ? 'backups' : (id as FeatureId))
	const onContainerPower = (id: PowerActionId) => {
		if (id === 'start' || id === 'resume') run('containers.start', c.status === 'frozen' ? `${c.name} is running` : `${c.name} is starting`)
		else if (id === 'pause') run('containers.pause', `${c.name} is paused`)
		else if (id === 'restart') run('containers.restart', `${c.name} is restarting`)
		else if (id === 'shutdown') stop()
		else if (id === 'stop') void confirm({title: `Force stop ${c.name}?`, body: 'Turns it off straight away, like pulling the plug: unsaved work inside it is lost.', confirm: 'Force stop', danger: true, icon: 'alert'}).then((ok) => ok && run('containers.forceStop', `${c.name} is off`))
	}
	const frame = (
		<div className="ct-col" style={{display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
			<MoveGuestSheet open={moving} onClose={() => setMoving(false)} kind="container" name={c.name} currentHostId={c.hostId || SERVER_FLEET_ID} />
			{terminal}
			{!page && (
			<SheetHeader
				icon={
					<span className="vm-os" style={{width: 64, height: 64, borderRadius: 19, background: osColor(c.os), color: '#fff'}}>
						<Icon name="category" size={32} />
					</span>
				}
				title={c.name}
				subtitle={
					<span style={{display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap'}}>
						<StatusPill {...pill} />
						<span className="muted">Container · {osLabel(c) || (c.from ? `from ${c.from}` : 'Linux')}</span>
						{c.protected && <Icon name="shield" size={14} />}
					</span>
				}
				onClose={onBack}
			/>
			)}
			{c.error && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{c.error}
				</div>
			)}
			{placeholder ? (
				c.status === 'error' ? (
					<button className="btn block" onClick={() => action.mutate({path: 'containers.delete', input: {name: c.name, ...hostInput}}, {onSuccess: () => (dropPin(), onBack())})}>
						<Icon name="close" size={18} /> Dismiss
					</button>
				) : (
					<>
						<div className="glass" style={{padding: 16, display: 'grid', gap: 8, minWidth: 0}}>
							<span style={{display: 'inline-flex', gap: 8, alignItems: 'center'}}>
								<span className="spinner" /> <b>{c.progress || 'Starting…'}</b>
							</span>
							<span className="quiet">
								{c.startedAt ? `Started ${Math.max(0, Math.round((Date.now() - Date.parse(c.startedAt)) / 60_000))} min ago. ` : ''}The first container of a system downloads it (about 100 MB), then it starts by itself. You can leave this page.
							</span>
						</div>
						{showEmbeddedContainerTerminal(c) && (
							<EmbeddedConsole name={c.name} hostId={c.hostId} onFull={() => openLoginConsole()} />
						)}
					</>
				)
			) : (
				<>
					{!page && canInstall && (
						<div className="primary-row">
							<button type="button" className="btn primary" disabled={busy} onClick={() => runInstall()}>
								{busy ? <span className="spinner" /> : <Icon name="plus" size={20} />} Install connector
							</button>
						</div>
					)}
					{!page && owner && c.status === 'running' && !agent && !linux && swarm.isFetched && (
						<p className="quiet">This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
					)}
					{!page && agent && (
						<MachineActions
							terminal={!!agent.online && agentMay(agent, 'terminal')}
							desktop={false}
							onTerminal={() => openAgentShell()}
							onDesktop={() => {}}
							pin={<PinButton pin={pin} name={c.name} />}
						/>
					)}
					{showEmbeddedContainerTerminal(c) ? (
						<EmbeddedConsole name={c.name} hostId={c.hostId} onFull={() => openLoginConsole()} />
					) : page ? null : c.status === 'running' && !(agent?.online && agentMay(agent, 'terminal')) ? (
						<div className="primary-row">
							<button type="button" className="btn primary" onClick={() => openLoginConsole()}>
								<Icon name="terminal" size={20} /> Terminal
							</button>
						</div>
					) : c.status !== 'running' ? (
						<div className="glass" style={{padding: 16, minWidth: 0}}>
							<span className="quiet">Start {c.name} to open Terminal.</span>
						</div>
					) : null}
					{agentTerm !== null && agent && (
						<Suspense fallback={null}>
							<TerminalTabs agent={{id: agent.id, name: c.name}} overSheet input={agentTerm || undefined} onClose={() => setAgentTerm(null)} />
						</Suspense>
					)}
					<MachineTabs
						list={false}
						label={`${c.name} sections`}
						tab={tab}
						onTab={setTab}
						tabs={[
							{id: 'summary', label: 'Summary', body: services && agent ? (
								<AgentServices id={agent.id} name={c.name} onClose={() => setServices(false)} chrome="page" />
							) : (
							<div className="ct-col" style={{display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
					<PollPaceControl kind="container" id={containerPaceId(c.name, c.hostId)} hostId={c.hostId || 'server'} />
					{agent?.online ? <AgentHourly agentId={agent.id} paceId={containerPaceId(c.name, c.hostId)} /> : <IncusCharts name={c.name} hostId={c.hostId} paceId={containerPaceId(c.name, c.hostId)} running={c.status === 'running'} />}
					{agent?.online && agent.metrics?.disks ? <ExtraDisks disks={agent.metrics.disks} /> : null}
					<Resources key={`${c.cpus}-${c.memory}-${c.disk}-${c.cpuAllowance}-${c.cpuPriority}-${c.swap}`} c={c} busy={busy} run={run} />
					<SummaryEnd
						cpu={coresLabel(agent?.metrics?.cores ?? c.cpus)}
						load={loadLabel(agent?.metrics?.load)}
						virtualization="Incus"
						machines={<b>–</b>}
						services={<ServicesSummaryRow agent={agent} onOpen={openServices} />}
						logs={<ConnectorLogs agent={agent} />}
					/>
							</div>
							)},
							{id: 'network', label: 'Network', body: c.lanIdentity === true || c.networkMode === 'bridged' ? (
								<Group title="Address">
									<Row icon="network" label="Address" value={containerAddressValue(c)} />
								</Group>
							) : (
					<NetworkSection
						footer={remoteHost ? `Opens a port on ${hostLabel}, the computer that hosts this container, and passes it through. Only the ports listed here are reachable from outside that computer.` : 'Opens a port on this server to your home network and passes it to the container. Only the ports listed here are reachable from outside the server.'}
						rows={c.ports.map((p) => ({
							id: `${p.protocol}-${p.hostPort}`,
							outside: String(p.hostPort),
							inside: p.containerPort == null ? '?' : String(p.containerPort),
							protocol: p.protocol,
							closeDisabled: busy,
							closeLabel: `Close port ${p.hostPort}`,
							onClose: () => run('containers.removePort', `Closed port ${p.hostPort}`, {protocol: p.protocol, hostPort: p.hostPort}),
						}))}
						add={{
							outside: port.host,
							inside: port.inner,
							protocol: port.protocol,
							onOutside: (host) => setPort({...port, host}),
							onInside: (inner) => setPort({...port, inner}),
							onProtocol: (protocol) => setPort({...port, protocol}),
							openDisabled: busy || !port.host || !port.inner,
							onOpen: () => action.mutate({path: 'containers.addPort', input: {name: c.name, ...(c.hostId && c.hostId !== SERVER_FLEET_ID ? {hostId: c.hostId} : {}), protocol: port.protocol, hostPort: Number(port.host), containerPort: Number(port.inner)}, done: `Port ${port.host} is open`}, {onSuccess: () => setPort({host: '', inner: '', protocol: port.protocol})}),
						}}
					/>

							)},
							{id: 'snapshots', label: 'Snapshots', body: (
					<SnapshotsSection
						rows={c.snapshots.map((s) => ({name: s.name, date: s.createdAt ? new Date(s.createdAt).toLocaleString() : ''}))}
						canChange={!busy}
						footnote={null}
						pending={action.isPending}
						cleanName={(value) => value.replace(/[^A-Za-z0-9._-]/g, '')}
						nameValid={(value) => value.length > 0}
						onTake={({name: snapshot}) =>
							new Promise<void>((resolve, reject) => {
								action.mutate({path: 'containers.snapshot', input: {name: c.name, snapshot, ...hostInput}, done: `Snapshot ${snapshot} taken`}, {onSuccess: () => resolve(), onError: () => reject(new Error('snapshot failed'))})
							})
						}
						onRestore={(snapshot) => void confirm({title: `Go back to ${snapshot}?`, body: `${c.name} returns to how it was when this snapshot was taken. Changes since then are lost.`, confirm: 'Restore', danger: true, icon: 'restart'}).then((ok) => ok && run('containers.restoreSnapshot', `${c.name} is back at ${snapshot}`, {snapshot}))}
						onDelete={(snapshot) => void confirm({title: `Delete snapshot ${snapshot}?`, body: 'This can’t be undone.', confirm: 'Delete', danger: true, icon: 'alert'}).then((ok) => ok && run('containers.deleteSnapshot', 'Snapshot deleted', {snapshot}))}
					/>
							)},
							{id: 'backup', label: 'Backup', body: (
					<Backups
						c={c}
						busy={busy}
						all={all}
						folderBackups={
							agent && agentMay(agent, 'backup') ? (
								<Suspense fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />}>
									<ComputerBackups id={agent.id} name={c.name} onClose={() => setTab('backup')} chrome="bare" />
								</Suspense>
							) : undefined
						}
					/>
							)},
							{id: 'files', label: 'Files', body: (
					<FilesSection
						name={c.name}
						stopped={c.status !== 'running'}
						windowId={`container:${containerFleetId(c)}`}
						scope={agent && agent.online && agentMay(agent, 'files') ? {kind: 'computer', id: agent.id, name: c.name} : {kind: 'container', name: c.name, hostId: c.hostId && c.hostId !== SERVER_FLEET_ID ? c.hostId : 'server'}}
					/>
							)},
							...(c.nixos
								? [
										{
											id: 'config',
											label: 'Config',
											body: (
												<NixosConfigPanel
													id={c.name}
													kind="lxc"
													busy={busy}
													running={c.status === 'running'}
													onApply={() =>
														action.mutate({
															path: 'containers.applyNixosConfig',
															input: {name: c.name, ...hostInput},
															done: 'Restarting so the container picks up the configuration',
														})
													}
													readConfig={() => query<{config: string; present: boolean}>('containers.nixosConfig', {name: c.name, ...hostInput})}
													saveConfig={(config) => mutate('containers.setNixosConfig', {name: c.name, ...hostInput, config})}
												/>
											),
										},
									]
								: []),
							...(agent
								? [{id: 'manage', label: 'Manage', body: <ConnectorControls a={agent} power={false} onTerminal={(input) => openAgentShell(input)} />}]
								: []),
							{id: 'options', label: 'Options', body: (
					<OptionsSection
						notes={{
							value: c.notes,
							tags: c.tags.join(', '),
							placeholder: 'What it’s for, how to reach it…',
							tagsHint: 'Short words, separated by commas. The Machines search finds them.',
							disabled: busy,
							onSave: (notes, tags) =>
								run('containers.setOptions', 'Saved', {
									notes,
									tags: (tags ?? '')
										.split(',')
										.map((t) => t.trim())
										.filter(Boolean),
								}),
						}}
						place={admin.place}
						linkSpeed={admin.linkSpeed}
						autostart={{
							on: c.autostart,
							order: String(c.bootOrder),
							delay: String(c.bootDelay),
							hint: autostartHint('container') ?? '',
							delayLabel: 'Delay (s)',
							orderMax: 100,
							delayMax: 600,
							disabled: busy,
							onToggle: (autostart) => run('containers.setOptions', autostart ? `${c.name} starts with the server` : `${c.name} stays off after a restart`, {autostart}),
							onSaveOrder: (order, delay) => run('containers.setOptions', 'Saved', {bootOrder: Number(order || 0), bootDelay: Number(delay || 0)}),
						}}
						signing={{
							password: pw,
							running: c.status === 'running',
							busy,
							onPassword: setPw,
							onSet: () => action.mutate({path: 'containers.setRootPassword', input: {name: c.name, password: pw, ...hostInput}, done: 'Root password set'}, {onSuccess: () => setPw('')}),
						}}
						protection={{
							on: c.protected,
							note: 'While on, this container can’t be deleted, here or with Incus.',
							disabled: busy,
							onToggle: (on) => run('containers.setOptions', on ? `${c.name} is protected` : `${c.name} can be deleted again`, {protected: on}),
						}}
						copies={{
							onClone: () => (setCopy('clone'), setCopyName(`${c.name}-2`)),
							onMove: () => setMoving(true),
							onTemplate: () => (setCopy('template'), setCopyName(c.name)),
							cloneSub: 'A new container that starts as an exact copy',
							moveSub: 'Run this container on another computer',
							templateSub: 'Appears under Your templates when you make a new container.',
							cloneDisabled: busy,
							moveDisabled: busy,
							templateDisabled: busy,
							form: copy ? (
								<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px 12px', alignItems: 'end'}}>
									<div style={{flex: '1 1 120px', minWidth: 0}}>
										<TextField id="cp-name" label={copy === 'clone' ? 'Name of the copy' : 'Template name'} value={copyName} onChange={(v) => setCopyName(v.toLowerCase())} hint={copy === 'clone' ? nameProblemOf(copyName, taken) : nameProblemOf(copyName, [])} />
									</div>
									<button
										type="button"
										className="btn small"
										disabled={action.isPending || !!(copy === 'clone' ? nameProblemOf(copyName, taken) : nameProblemOf(copyName, []))}
										onClick={() =>
											action.mutate(
												copy === 'clone'
													? {path: 'containers.clone', input: {name: c.name, as: copyName, ...hostInput}, done: `Cloning ${c.name} as ${copyName}`}
													: {path: 'containers.saveTemplate', input: {name: c.name, template: copyName, ...hostInput}, done: `Saving ${c.name} as the template ${copyName}`},
												{onSuccess: () => (copy === 'clone' && onOpen(copyName), setCopy(null))},
											)
										}
									>
										{copy === 'clone' ? 'Clone' : 'Save'}
									</button>
								</div>
							) : undefined,
						}}
						deleteMachine={{
							label: `Delete ${c.name}`,
							disabled: action.isPending || c.protected || !!c.job,
							onDelete: () =>
								void confirm({title: `Delete ${c.name}?`, body: 'The container, its files and its snapshots are deleted. Backups stay. This can’t be undone.', confirm: 'Delete container', danger: true, icon: 'alert'}).then(
									(ok) => ok && action.mutate({path: 'containers.delete', input: {name: c.name, ...hostInput}, done: `${c.name} deleted`}, {onSuccess: () => (dropPin(), onBack())}),
								),
						}}
					/>
							)},
						]}
					/>
				</>
			)}
		</div>
	)
	if (page) {
		return (
			<MachinePage
				kind="container"
				name={c.name}
				pageKey={containerKey}
				lookId={containerFleetId(c)}
				hostName={hostName}
				status={pill}
				caps={containerCaps}
				powerState={powerState}
				section={featureSection}
				onSection={(id) => setTab(id === 'backups' ? 'backup' : id)}
				onPower={onContainerPower}
				terminal={{enabled: c.status === 'running', onOpen: () => (agent?.online && agentMay(agent, 'terminal') ? openAgentShell() : openLoginConsole())}}
				pin={<PinButton pin={pin} name={c.name} />}
				install={
					canInstall ? (
						<div className="primary-row">
							<button type="button" className="btn primary" disabled={busy} onClick={() => runInstall()}>
								{busy ? <span className="spinner" /> : <Icon name="plus" size={20} />} Install connector
							</button>
						</div>
					) : owner && c.status === 'running' && !agent && !linux && swarm.isFetched ? (
						<p className="quiet">This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
					) : undefined
				}
				stats={live.gauges}
				facts={live.facts}
				onBack={headerBack ? onBack : undefined}
			>
				{frame}
			</MachinePage>
		)
	}
	return frame
}

