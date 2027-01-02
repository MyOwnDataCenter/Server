import {lazy, Suspense, useEffect, useState, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, type Machine, type PortForward, type UserApp} from '../../api'
import {useDesktop} from '../../desktop/context'
import {openMachineTerminal, openRemoteDesktop} from '../../desktop/openScreen'
import {useBootstrap, useMachineTabs, useMachines} from '../../data'
import {PollPaceControl} from '../../PollPaceControl'
import {GuestClips} from '../../clips/GuestClips'
import {GuestLive} from '../../fleet/GuestLive'
import {SERVER_FLEET_ID} from '../../fleet/list'
import {MoveGuestSheet} from '../../fleet/MoveGuestSheet'
import {PinButton} from '../../fleet/PinButton'
import {openStore} from '../../fleet/openStore'
import {Icon} from '../../icons'
import {shutdownTimeoutOf, useBackups, useMachineAction, useMachineDetails, when, type MachineDetails} from '../api'
import {backupListView} from '../backupList'
import {stopped} from '../panelKit'
import {PORT_MAX, PORT_MIN, forwardAddMessage, forwardRemoveMessage, nextFreePort, takenPorts} from '../portForwardingState'
import {BootOrder} from '../OptionsPanel'
import {CloudInitPanel, HardwarePanel, HistoryPanel, MonitorPanel, PendingBanner, SummaryPanel, usePowerActions} from '../panels'
import {BackupsSection, customizeOnDest, leftoverMoveStarted, PREVIOUS_OFFLINE, vmBackupDeleteBody, vmBackupFooter, type BackupDestination, type BackupNotice} from './BackupsSection'
import {FilesSection} from './FilesSection'
import {NetworkSection} from './NetworkSection'
import {useMachineAdmin} from './machineAdmin'
import {OptionsSection} from './OptionsSection'
import {PushToNetwork} from './PushToNetwork'
import {autostartHint, snapshotFootnote} from './sections'
import {SnapshotsSection} from './SnapshotsSection'
import {DevicesPanel} from '../../usb'
import {NixosConfigPanel} from '../../nixos/NixosConfigPanel'
import {AgentServices} from '../../swarm/AgentServices'
import {guestAgent} from '../../swarm/guestLink'
import {agentMay, useSwarm} from '../../swarm/Swarm'
import {Group, Row, bytes, haptic, machineStatus, useConfirm, useToast} from '../../ui'
import {AddressList} from './HourlyCharts'
import {featuresFor, type FeatureId, type MachineCaps, type MachinePowerState, type PowerActionId} from './features'
import {useOpenedSection} from './openScroll'
import {vmHostName} from './kindLabel'
import {MachinePage} from './MachinePage'
import {usePhoneStack} from './PhoneStack'
import {useSectionPlace} from './sectionPlace'
import {ConnectorLogs, coresLabel, loadLabel, ServicesSummaryRow, SummaryEnd, useGuestVirtualization, useHostedMachineLabel} from './SummaryEnd'

const TerminalTabs = lazy(() => import('../../TerminalTabs').then((m) => ({default: m.TerminalTabs})))

function vmPowerState(state: string): MachinePowerState {
	if (state === 'running') return 'running'
	if (state === 'suspended') return 'paused'
	if (state === 'hibernated') return 'hibernated'
	if (state === 'stopped' || state === 'error') return 'stopped'
	return 'busy'
}

export function VmMachinePage({machine: m, onClose, onDeleted, onConsole, onTerminal, onBack, onOpenApp, openTab, openNonce}: {machine: Machine; onClose: () => void; onDeleted?: () => void; onConsole: () => void; onTerminal?: (agent: {id: string; name: string}, input?: string) => void; onBack?: () => void; onOpenApp?: (app: UserApp) => void; bare?: boolean; openTab?: 'backups'; openNonce?: number}) {
	const status = machineStatus(m.state, m.installProgress)
	const details = useMachineDetails(m.id)
	const d = details.data
	const power = usePowerActions({id: m.id, name: m.name, state: m.state, protected: m.protected, shutdownTimeout: m.shutdownTimeout})!
	const machineAction = useMachineAction()
	const swarm = useSwarm()
	const boot = useBootstrap()
	const agent = guestAgent(swarm.data ?? [], m.id)
	const hostName = vmHostName(
		m.hostId,
		boot.server?.device,
		(swarm.data ?? []).filter((row) => !row.guestOf && !row.containerOf).map((row) => ({id: row.id, name: row.name})),
	)
	const live = m.state === 'running' && !!agent?.online
	const virtualization = useGuestVirtualization(agent)
	const hosted = useHostedMachineLabel(m.id)
	const [services, setServices] = useState(false)
	const place = useSectionPlace()
	const phone = usePhoneStack()
	const openServices = () => {
		if (!agent) return
		place('services', <AgentServices id={agent.id} name={m.name} onClose={() => phone?.pop()} chrome="bare" />, () => setServices(true))
	}
	const [moving, setMoving] = useState(false)
	const savedOrder = useMachineTabs().data?.order
	const [picked, setPicked] = useState<FeatureId | null>(openTab === 'backups' ? 'backups' : null)
	useEffect(() => {
		if (openTab === 'backups') setPicked('backups')
	}, [openTab, openNonce, m.id])
	const [guestTerm, setGuestTerm] = useState<{id: string; name: string; input?: string} | null>(null)
	const shell = useDesktop()
	const openScreen = () => {
		setGuestTerm(null)
		openRemoteDesktop(shell, {kind: 'guest', id: m.id, name: m.name, monitors: m.monitors}, onConsole)
	}
	const openTerm = (id: string, name: string, input?: string) =>
		openMachineTerminal(shell, {kind: 'guest', id, name, input}, () => {
			if (onTerminal) onTerminal({id, name}, input)
			else setGuestTerm({id, name, input})
		})
	const busy = status.kind === 'busy' || power.pending
	const caps: MachineCaps = {
		files: !!(agent && agentMay(agent, 'files')),
		apps: live,
		storage: !!(agent?.online && agentMay(agent, 'storage')),
		network: true,
		devices: true,
		clips: true,
		snapshots: true,
		backups: true,
		vms: false,
		containers: false,
		kubernetes: false,
		config: !!m.nixos,
		manage: !!agent,
		hardware: true,
		cloudinit: !!d?.cloudInit,
		monitor: true,
		history: true,
	}
	const shown = useOpenedSection(m.id, featuresFor('vm', caps, savedOrder), picked)
	const onPower = (id: PowerActionId) => {
		if (id === 'start') power.start()
		else if (id === 'resume') power.resume()
		else if (id === 'shutdown') void power.shutdown()
		else if (id === 'restart') void power.reboot()
		else if (id === 'pause') power.pause()
		else if (id === 'stop') void power.stop()
		else if (id === 'hibernate') void power.hibernate()
		else if (id === 'keepOn') power.keepOn()
	}
	const phoneTerminal = guestTerm ? (
		<Suspense fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />}>
			<TerminalTabs agent={{id: guestTerm.id, name: guestTerm.name}} input={guestTerm.input} overSheet onClose={() => setGuestTerm(null)} />
		</Suspense>
	) : null
	const panel = (id: FeatureId) => {
		if (!d) {
			if (id === 'summary') return <div className="skeleton" style={{height: 160, borderRadius: 20}} />
			return <div className="skeleton" style={{height: 160, borderRadius: 20}} />
		}
		if (id === 'summary') return <SummaryPanel d={d} />
		if (id === 'hardware') return <HardwarePanel d={d} />
		if (id === 'cloudinit') return <CloudInitPanel d={d} />
		if (id === 'options')
			return (
				<VmOptions
					d={d}
					hostId={m.hostId}
					cloneDisabled={busy || !power.canStart || m.state === 'error'}
					moveDisabled={busy}
					deleteDisabled={busy}
					onClone={() => void power.clone()}
					onMove={() => setMoving(true)}
					onDelete={() => void power.remove(onDeleted ?? onClose)}
				/>
			)
		if (id === 'network') return <VmNetwork machine={m} details={d} />
		if (id === 'devices') return <DevicesPanel guest={{kind: 'machine', id: m.id, name: m.name, hostId: m.hostId}} />
		if (id === 'clips') return <GuestClips machine={m} />
		if (id === 'snapshots') return <VmSnapshots d={d} />
		if (id === 'history') return <HistoryPanel d={d} />
		if (id === 'monitor') return <MonitorPanel d={d} />
		if (id === 'backups') return <VmBackups d={d} hostId={m.hostId} />
		if (id === 'config')
			return (
				<NixosConfigPanel
					id={m.id}
					kind="vm"
					busy={busy || machineAction.isPending}
					running={m.state === 'running'}
					onApply={() =>
						machineAction.mutate({
							path: 'machines.applyNixosConfig',
							input: {id: m.id},
							done: 'Restarting so the guest picks up the configuration',
						})
					}
					readConfig={() => query<{config: string; present: boolean}>('machines.nixosConfig', {id: m.id})}
					saveConfig={(config) => mutate('machines.setNixosConfig', {id: m.id, config})}
				/>
			)
		return null
	}
	return (
		<>
		{phoneTerminal}
		<GuestLive
			inlineLead
			machine={m}
			address={m.networkMode === 'bridged' ? <AddressList addresses={[...(d?.guestIps ?? []), `${lanHostName(m.name, d?.cloudInit?.hostname)}.local`]} /> : d && d.guestIps.length > 0 ? <AddressList addresses={d.guestIps} /> : <AddressList note={`${typeof location !== 'undefined' ? location.hostname : 'This server'} (shared with the server; forward ports to reach it)`} />}
			onOpenDesktop={openScreen}
			onOpenApp={onOpenApp}
			onOpenTerminal={(next, input) => openTerm(next.id, next.name, input)}
			onOpenStore={() => (onClose(), openStore({id: m.id, kind: 'guest', name: m.name, replaceHistory: true}))}
			tabs={(sections) => (
				<MachinePage
					kind="vm"
					name={m.name}
					pageKey={m.id}
					lookId={m.id}
					hostName={hostName}
					status={status}
					caps={caps}
					powerState={power.pending ? 'busy' : m.state === 'stopping' && m.shutdownWait ? 'stopping' : busy ? 'busy' : vmPowerState(m.state)}
					section={shown}
					onSection={setPicked}
					onPower={onPower}
					terminal={{
						enabled: !!(live && agent && agentMay(agent, 'terminal')),
						onOpen: () => agent && openTerm(agent.id, m.name),
					}}
					desktop={{enabled: m.state === 'running', onOpen: openScreen}}
					pin={<PinButton pin={{kind: 'vm', id: m.id, computer: SERVER_FLEET_ID}} name={m.name} />}
					install={sections.lead}
					stats={sections.live}
					facts={sections.facts}
					onBack={onBack}
				>
					<MoveGuestSheet open={moving} onClose={() => setMoving(false)} kind="vm" id={m.id} name={m.name} currentHostId={m.hostId || 'server'} />
					{m.errorMessage && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{/^\[[\w-]+\]$/.test(m.errorMessage) ? m.errorMessage.slice(1, -1).replace(/-/g, ' ') : m.errorMessage}
						</div>
					)}
					{shown === 'summary' &&
						(services && agent ? (
							<AgentServices id={agent.id} name={m.name} onClose={() => setServices(false)} chrome="page" />
						) : (
							<>
								<PollPaceControl kind="vm" id={m.id} hostId={m.hostId || 'server'} />
								{panel('summary')}
								<SummaryEnd
									cpu={coresLabel(agent?.metrics?.cores ?? (d ? d.hardware.sockets * d.hardware.cores : null))}
									load={loadLabel(agent?.metrics?.load)}
									virtualization={virtualization}
									machines={hosted}
									services={<ServicesSummaryRow agent={agent} onOpen={openServices} />}
									logs={<ConnectorLogs agent={agent} />}
								/>
							</>
						))}
					{shown === 'files' && (
							<FilesSection
								name={m.name}
								stopped={m.state !== 'running'}
								scope={live && agent ? {kind: 'computer', id: agent.id, name: m.name} : undefined}
								windowId={`guest:${m.id}`}
							/>
						)}
						{shown === 'apps' && sections.apps}
						{shown === 'storage' && sections.storage}
						{shown === 'backups' && (d ? <VmBackups d={d} hostId={m.hostId} folderBackups={sections.folderBackups} /> : sections.folderBackups)}
						{shown === 'manage' && sections.manage}
						{shown !== 'summary' && shown !== 'files' && shown !== 'apps' && shown !== 'storage' && shown !== 'backups' && shown !== 'manage' && panel(shown)}
				</MachinePage>
			)}
		/>
		</>
	)
}

const PORT_PRESETS = [
	{label: 'SSH', guestPort: 22, hostPort: 42222},
	{label: 'Web (80)', guestPort: 80, hostPort: 48080},
	{label: 'Web (443)', guestPort: 443, hostPort: 48443},
	{label: 'Remote desktop', guestPort: 3389, hostPort: 43389},
]

function lanHostName(name: string, hostname?: string) {
	const raw = (hostname || name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
	return raw || name.toLowerCase()
}

function VmNetwork({machine: m, details: d}: {machine: Machine; details?: MachineDetails}) {
	const action = useMachineAction()
	const allMachines = useMachines().data ?? []
	const forwards = m.portForwards ?? []
	const [hostPort, setHostPort] = useState('')
	const [guestPort, setGuestPort] = useState('')
	const [protocol, setProtocol] = useState<PortForward['protocol']>('tcp')
	const taken = takenPorts(allMachines, m)
	const freePort = (wanted: number) => nextFreePort(wanted, taken, 'tcp')
	const host = typeof location !== 'undefined' ? location.hostname : 'your-backend'
	const h = Number(hostPort)
	const g = Number(guestPort)
	const inRange = Number.isInteger(h) && h >= PORT_MIN && h <= PORT_MAX
	const portTaken = inRange && taken.has(`${protocol}:${h}`)
	const valid = inRange && Number.isInteger(g) && g >= 1 && g <= 65_535 && !portTaken
	const isLive = m.state === 'running' || m.state === 'suspended'
	if (m.networkMode === 'bridged') {
		const ipv4 = (d?.guestIps ?? []).find((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip))
		const local = `${lanHostName(m.name, d?.cloudInit?.hostname)}.local`
		return (
			<Group title="Address">
				<Row icon="network" label="Address" value={[ipv4, local].filter(Boolean).join(' · ') || local} />
			</Group>
		)
	}
	const save = (next: PortForward[], done: string, onSuccess?: () => void) => {
		haptic(8)
		action.mutate({path: 'machines.updateSettings', input: {id: m.id, portForwards: next}, done}, onSuccess ? {onSuccess} : undefined)
	}
	const notice = hostPort && !inRange ? 'The server port must be between 40000 and 49999.' : portTaken ? `Port ${h} is already forwarded.` : undefined
	return (
		<NetworkSection
			before={<PendingBanner d={m} />}
			footer={`${m.name} is on the server's private network. Forward a port to reach a service inside it from your other devices, or give it its own address in Hardware.`}
			rows={forwards.map((f) => ({
				id: f.id,
				outside: String(f.hostPort),
				inside: String(f.guestPort),
				protocol: f.protocol,
				detail: `${host}:${f.hostPort}`,
				pending: f.protocol === 'tcp' && !!f.pending,
				openHref: f.protocol === 'tcp' && !f.pending ? `http://${host}:${f.hostPort}` : undefined,
				closeDisabled: action.isPending,
				closeLabel: `Remove forward ${f.hostPort}`,
				closeText: 'Remove',
				onClose: () => save(forwards.filter((x) => x.id !== f.id), forwardRemoveMessage(m.name, f.hostPort, isLive)),
			}))}
			add={{
				outside: hostPort,
				inside: guestPort,
				protocol,
				onOutside: setHostPort,
				onInside: setGuestPort,
				onProtocol: setProtocol,
				openDisabled: !valid || action.isPending,
				notice,
				presets: PORT_PRESETS.filter((p) => !forwards.some((f) => f.guestPort === p.guestPort)).map((p) => ({
					label: p.label,
					onPick: () => {
						setGuestPort(String(p.guestPort))
						setHostPort(String(freePort(p.hostPort)))
						setProtocol('tcp')
					},
				})),
				onOpen: () => {
					const id = `fwd-${Date.now().toString(36)}`
					save([...forwards, {id, protocol, hostPort: h, guestPort: g}], forwardAddMessage(m.name, host, h, isLive), () => {
						setHostPort('')
						setGuestPort('')
					})
				},
			}}
		/>
	)
}

function VmOptions({
	d,
	hostId,
	cloneDisabled,
	moveDisabled,
	deleteDisabled,
	onClone,
	onMove,
	onDelete,
}: {
	d: MachineDetails
	hostId?: string | null
	cloneDisabled: boolean
	moveDisabled: boolean
	deleteDisabled: boolean
	onClone: () => void
	onMove: () => void
	onDelete: () => void
}) {
	const action = useMachineAction()
	const admin = useMachineAdmin(d.id)
	const [bootRev, setBootRev] = useState(0)
	const o = d.options
	const hint = autostartHint('vm')
	const set = (input: Record<string, unknown>, done: string) => action.mutate({path: 'machines.updateOptions', input: {id: d.id, ...input}, done})
	return (
		<>
			<PendingBanner d={d} />
			<OptionsSection
				notes={{
					name: d.name,
					value: o.notes,
					placeholder: 'No notes yet. Write down what this machine is for, logins, or anything else worth remembering.',
					disabled: action.isPending,
					onRename: (name) => set({name}, 'Renamed'),
					onSave: (notes) => set({notes}, 'Notes saved'),
				}}
				place={admin.place}
				linkSpeed={admin.linkSpeed}
				autostart={
					hint
						? {
								on: o.onBoot,
								order: String(o.startupOrder ?? ''),
								delay: String(o.startupDelay ?? 0),
								hint,
								orderHint: 'Lower starts first; empty for any.',
								orderMax: 999,
								delayMax: 600,
								delayLabel: 'Delay after (seconds)',
								disabled: action.isPending,
								onToggle: (on) => set({onBoot: on}, `Start at boot ${on ? 'on' : 'off'}`),
								onSaveOrder: (order, delay) => set({startupOrder: order === '' ? null : Number(order), startupDelay: Number(delay) || 0}, 'Start order saved'),
								extra: (
									<div style={{padding: '0 12px 12px'}}>
										<span>Boot order</span>
										<BootOrder key={bootRev} d={d} onDone={() => setBootRev((n) => n + 1)} />
									</div>
								),
							}
						: undefined
				}
				shutdown={{value: shutdownTimeoutOf(o.shutdownTimeout), disabled: action.isPending, onChange: (seconds) => set({shutdownTimeout: seconds}, seconds === 0 ? 'Shut down keeps waiting' : `Turned off if it’s still on ${seconds === 600 ? 10 : 3} minutes after Shut down`)}}
				protection={{on: o.protection, note: 'Prevents deleting this machine until it’s turned off.', disabled: action.isPending, onToggle: (on) => set({protection: on}, `Protection ${on ? 'on' : 'off'}`)}}
				copies={{onClone, onMove, cloneDisabled, moveDisabled}}
				network={<PushToNetwork machine={{id: d.id, name: d.name, state: d.state, hostId}} />}
				deleteMachine={{label: `Delete ${d.name}`, disabled: deleteDisabled, onDelete}}
			/>
		</>
	)
}

function VmSnapshots({d}: {d: MachineDetails}) {
	const action = useMachineAction()
	const confirm = useConfirm()
	const canChange = stopped(d) && d.state !== 'error'
	const restore = async (name: string) => {
		if (await confirm({title: `Go back to “${name}”?`, body: `${d.name}’s disks return to how they were then. Everything written since is lost. This can’t be undone.`, confirm: 'Restore', danger: true, icon: 'history'}))
			action.mutate({path: 'machines.revertSnapshot', input: {id: d.id, name}, done: `Back to ${name}`})
	}
	const remove = async (name: string) => {
		if (await confirm({title: `Delete snapshot “${name}”?`, body: 'The machine stays as it is now; you just can’t go back to this point any more.', confirm: 'Delete', danger: true, icon: 'trash'}))
			action.mutate({path: 'machines.deleteSnapshot', input: {id: d.id, name}, done: 'Snapshot deleted'})
	}
	return (
		<SnapshotsSection
			rows={[...d.snapshots].reverse().map((s) => ({name: s.name, date: when(s.createdAt), description: s.description}))}
			canChange={canChange}
			footnote={snapshotFootnote('vm')}
			blocked={`Shut down ${d.name} to take, restore or delete snapshots.`}
			empty="No snapshots yet. Take one before an upgrade or a risky change."
			withDescription
			currentMarker
			pending={action.isPending}
			nameValid={(name) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(name)}
			nameHint="Letters, numbers, - _ ."
			onTake={({name, description}) =>
				new Promise<void>((resolve, reject) => {
					action.mutate({path: 'machines.snapshot', input: {id: d.id, name, description}, done: `Snapshot ${name} taken`}, {onSuccess: () => resolve(), onError: () => reject(new Error('snapshot failed'))})
				})
			}
			onRestore={(name) => void restore(name)}
			onDelete={(name) => void remove(name)}
		/>
	)
}

type BackupPlaceStatus = {notice: BackupNotice; destOffline: boolean; hostGone?: boolean; previousOffline?: boolean; destinations: BackupDestination[]; customize: boolean; dest: string; destName?: string; previous: string | null}

function VmBackups({d, hostId, folderBackups}: {d: MachineDetails; hostId?: string | null; folderBackups?: ReactNode}) {
	const action = useMachineAction()
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const backups = useBackups(d.id)
	const backupRows = backupListView(backups)
	const status = useQuery({queryKey: ['machines.backupStatus', d.id], queryFn: () => query<BackupPlaceStatus>('machines.backupStatus', {id: d.id}), refetchInterval: 15_000})
	const destOffline = status.data?.destOffline === true
	const hostGone = status.data?.hostGone === true
	const refreshPlace = () => {
		void qc.invalidateQueries({queryKey: ['machines.backupStatus', d.id]})
		void qc.invalidateQueries({queryKey: ['machines.backups', d.id]})
	}
	const running = d.tasks.find((t) => t.type === 'backup' && t.status === 'running')
	const restore = async (id: string, name: string) => {
		if (await confirm({title: 'Restore as a new machine?', body: `A new machine is made from this backup of ${name}. ${d.name} itself isn’t changed.`, confirm: 'Restore', icon: 'restore'}))
			action.mutate({path: 'machines.restoreBackup', input: {backupId: id}, done: 'Restoring as a new machine'})
	}
	const remove = async (id: string) => {
		if (await confirm({title: 'Delete this backup?', body: vmBackupDeleteBody({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, destinations: status.data?.destinations}), confirm: 'Delete backup', danger: true, icon: 'trash'}))
			action.mutate({path: 'machines.deleteBackup', input: {backupId: id}, done: 'Backup deleted'})
	}
	return (
		<BackupsSection
			rows={(backups.data ?? []).map((b) => ({id: b.id, date: when(b.createdAt), size: bytes(b.sizeBytes), notes: b.notes, live: b.live}))}
			footer={vmBackupFooter({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, destinations: status.data?.destinations})}
			askNotes
			notesHint={d.state === 'running' ? 'A running machine is backed up live: QEMU copies a consistent point in time while it keeps running.' : 'The disks are copied and compressed.'}
			disabled={!!running || action.isPending || d.state === 'error'}
			pending={action.isPending}
			running={running ? `Backing up… started ${when(running.startedAt)}` : undefined}
			loading={backupRows.loading}
			error={backupRows.error}
			empty={`No backups of ${d.name} yet.`}
			folderBackups={folderBackups}
			customize={status.data?.customize === true}
			dest={status.data?.dest}
			destName={status.data?.destName}
			destinations={status.data?.destinations}
			host={hostId || 'server'}
			notice={status.data?.notice}
			destOffline={destOffline}
			hostGone={status.data?.hostGone === true}
			previousOffline={status.data?.previousOffline === true}
			placePending={action.isPending || !status.data}
			onCustomize={(customize) => action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize, dest: customize ? customizeOnDest(status.data?.dest, status.data?.destinations) : 'server'}}, {onSuccess: refreshPlace})}
			onDest={(dest) => action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize: true, dest}}, {onSuccess: refreshPlace})}
			onPlace={(place, dest) => {
				if (place === 'other' && !dest) return
				action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize: place !== 'host', dest: dest || (place === 'system' ? 'system' : hostId || 'server')}}, {onSuccess: refreshPlace})
			}}
			onMove={() =>
				action.mutate(
					{path: 'machines.movePreviousBackups', input: {id: d.id}},
					{
						onSuccess: (result) => {
							if (leftoverMoveStarted(result)) toast('Moving previous backups')
							else toast(PREVIOUS_OFFLINE, true)
							refreshPlace()
						},
					},
				)
			}
			onBackup={(notes) =>
				new Promise<void>((resolve, reject) => {
					action.mutate({path: 'machines.backup', input: {id: d.id, notes}, done: 'Backup started'}, {onSuccess: () => resolve(), onError: () => reject(new Error('backup failed'))})
				})
			}
			onRestore={(id) => {
				if (hostGone) return
				const row = (backups.data ?? []).find((b) => b.id === id)
				if (row) void restore(row.id, row.name)
			}}
			onDelete={(id) => void remove(id)}
		/>
	)
}
