import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query, type Machine, type UserApp} from '../api'
import {useAction, useMachineTabs, useServerPosture, useSystemNet} from '../data'
import {Icon} from '../icons'
import {PinButton} from './PinButton'
import {useServerGaugeMetrics, useSystemHistory} from './serverGauges'
import {themeAction} from '../theme/themeAction'
import {ThemePicker} from '../theme/ThemePicker'
import {Row, haptic, useConfirm, useToast} from '../ui'
import {openStore} from './openStore'
import {MachineApps} from './MachineApps'
import {SERVER_FLEET_ID} from './list'
import {PollPaceControl} from '../PollPaceControl'
import {reachLabel} from './machineManagerLogic'
import {StoragePage} from '../screens/Storage'
import {useNode} from '../machines/api'
import {BackupsPage} from '../backups'
import {ServerLogs, ServerNetwork} from '../screens/machineHost'
import {AgentServices} from '../swarm/AgentServices'
import {LogsCard} from '../machines/page/LogsCard'
import {HostStatus} from '../machines/page/HostStatus'
import {UpdateReadyCard, useUpdateFocusAsk} from './UpdateReady'
import {usePhoneStack} from '../machines/page/PhoneStack'
import {useSectionPlace} from '../machines/page/sectionPlace'
import {ContainersPanel} from '../containers/Containers'
import {VmSection} from './GuestSection'
import {KubernetesSection} from '../kubernetes/KubernetesSection'
import {ClipBook} from '../clips/ClipBook'
import {serverHere} from '../clips/view'
import {serverPower} from '../power'
import {FilesSection} from '../machines/page/FilesSection'
import {MachinePage} from '../machines/page/MachinePage'
import {featuresFor, type FeatureId, type MachineCaps, type PowerActionId} from '../machines/page/features'
import {useOpenedSection} from '../machines/page/openScroll'
import {AddressList, HourlyCharts, type ChartRange} from '../machines/page/HourlyCharts'
import {ProcessesRow} from './Processes'
import {HostExtraDisks, LiveBand, LiveFacts} from '../machines/page/liveBand'

const SERVER_RANGES: readonly ChartRange[] = ['1h', '24h', '7d']

export function ServerSheet({
	name,
	owner,
	vms,
	onClose,
	onDesktop,
	onTerminal,
	onOpenVm,
	onOpenContainer,
	onCreateVm,
	onOpenApp,
	onBack,
}: {
	name: string
	owner: boolean
	vms: Machine[]
	onClose: () => void
	onDesktop: () => void
	onTerminal?: () => void
	onOpenVm: (id: string) => void
	onOpenContainer?: (id: string) => void
	onCreateVm: () => void
	onOpenApp?: (app: UserApp) => void
	onBack?: () => void
	/** Desktop Machines window: the page sits in the split, not over the screen. */
	bare?: boolean
	/** Kept so a desktop split and a phone sheet can share this page. Both open on the first tab. */
	layout?: 'page' | 'nav'
}) {
	const node = useNode()
	const gauges = useServerGaugeMetrics()
	const posture = useServerPosture()
	const net = useSystemNet()
	const ips = useQuery({queryKey: ['system.getIpAddresses'], queryFn: () => query<string[]>('system.getIpAddresses')})
	const [historyRange, setHistoryRange] = useState<ChartRange>('1h')
	const history = useSystemHistory(historyRange)
	const themes = useQuery({
		queryKey: ['omarchy.themes'],
		queryFn: () => query<{installed: {slug: string; name: string; current: boolean}[]}>('omarchy.themes'),
		enabled: owner,
	})
	const installed = themes.data?.installed ?? []
	const kubernetes = useQuery({
		queryKey: ['kubernetes.status'],
		queryFn: () => query<{available: boolean; reason?: string}>('kubernetes.status'),
		enabled: owner,
		staleTime: 30_000,
	})
	const action = useAction()
	const confirm = useConfirm()
	const toast = useToast()
	const currentTheme = installed.find((t) => t.current)?.name ?? ''
	const savedOrder = useMachineTabs().data?.order
	const [picked, setPicked] = useState<FeatureId | null>(null)
	const [logsOpen, setLogsOpen] = useState(false)
	const [services, setServices] = useState(false)
	// The update note on Home asks for System update, which is on Summary.
	useUpdateFocusAsk(() => (setPicked('summary'), setServices(false)), owner)
	const place = useSectionPlace()
	const phone = usePhoneStack()
	const openServices = () => {
		place('services', <AgentServices api="server" name={name} onClose={() => phone?.pop()} chrome="bare" />, () => setServices(true))
	}
	const online = !node.isError
	const caps: MachineCaps = {
		files: true,
		apps: true,
		storage: owner,
		network: owner,
		devices: false,
		clips: true,
		snapshots: false,
		backups: owner,
		vms: true,
		containers: owner,
		kubernetes: owner && !!kubernetes.data?.available,
		config: false,
		manage: owner,
		hardware: false,
		cloudinit: false,
		monitor: false,
		history: false,
	}
	const visible = featuresFor('server', caps, savedOrder)
	const current = useOpenedSection(SERVER_FLEET_ID, visible, picked)
	const onPower = (id: PowerActionId) => {
		if (id === 'restart') void serverPower('restart', confirm, toast)
		else if (id === 'shutdown') void serverPower('shutdown', confirm, toast)
	}
	const n = node.data
	const tabs = [
		{
			id: 'files',
			label: 'Files',
			body: <FilesSection name={name} stopped={false} scope={{kind: 'server'}} windowId="machine:server" />,
		},
		{
			id: 'clips',
			label: 'Clip book',
			body: <ClipBook here={serverHere(name)} readings />,
		},
		{
			id: 'apps',
			label: 'Apps',
			body: <Row icon="store" color="var(--accent)" label="App Store" sub={`Installs on ${name}`} onClick={() => (haptic(6), onClose(), openStore({id: SERVER_FLEET_ID, kind: 'server', name, replaceHistory: true}))} />,
		},
		...(owner
			? [
					{id: 'storage', label: 'Storage', body: <><HostExtraDisks /><StoragePage target="host" /></>},
					{id: 'backups', label: 'Backups', body: <BackupsPage />},
				]
			: []),
		{
			id: 'vms',
			label: 'Virtual machines',
			body: <VmSection name={name} vms={vms} onOpen={onOpenVm} onCreate={onCreateVm} />,
		},
		...(owner ? [{id: 'containers', label: 'LXC containers', body: <ContainersPanel serverName={name} onOpen={onOpenContainer} />}] : []),
		{id: 'kubernetes', label: 'Kubernetes', body: <KubernetesSection />},
		...(owner
			? [
					{id: 'network', label: 'Network', body: <ServerNetwork />},
					{id: 'logs', label: 'Logs', body: <ServerLogs />},
					{
						id: 'services',
						label: 'Services',
						body: (
							<Row
								icon="server"
								color="#6366f1"
								label="Services"
								sub="User services, failed system units, and containers"
								onClick={() => (haptic(8), openServices())}
							/>
						),
					},
					{
						id: 'manage',
						label: 'Manage',
						body: (
							<Row
								icon="palette"
								color="#a855f7"
								label="Theme"
								trailing={
									<ThemePicker
										themes={installed.map((t) => t.name)}
										theme={currentTheme}
										disabled={action.isPending || !installed.length}
										onPick={(picked) => {
											const slug = installed.find((t) => t.name === picked)?.slug
											if (!slug) return
											const call = themeAction({kind: 'server', slug})
											if ('path' in call) action.mutate({path: call.path, input: call.input, done: `Setting ${picked} on ${name}…`})
										}}
									/>
								}
							/>
						),
					},
				]
			: []),
	]
	const hostOnly = (id: string) => tabs.find((item) => item.id === id)?.body
	const reach = reachLabel('server', online)
	return (
		<MachinePage
			kind="server"
			name={name}
			pageKey={SERVER_FLEET_ID}
			lookId={SERVER_FLEET_ID}
			status={reach}
			caps={caps}
			powerState={online ? 'running' : 'stopped'}
			section={current}
			onSection={setPicked}
			onPower={onPower}
			terminal={{enabled: !!onTerminal, onOpen: () => onTerminal?.()}}
			desktop={owner ? {enabled: true, onOpen: onDesktop} : undefined}
			pin={<PinButton pin={{kind: 'machine', id: SERVER_FLEET_ID, computer: ''}} name={name} />}
			stats={
				<>
					<LiveBand metrics={gauges.metrics} temp={gauges.temp} sensors={gauges.sensors} posture={posture.data ?? null} machineName={name} online={online} />
					{owner && online && (
						<div className="glass group" style={{marginTop: 12}}>
							<ProcessesRow target={{api: 'server', name}} />
						</div>
					)}
				</>
			}
			facts={<LiveFacts online={online} uptime={gauges.uptime} rx={net.data?.rx} tx={net.data?.tx} address={<AddressList addresses={ips.data ?? []} />} />}
			onBack={onBack}
		>
			{current === 'summary' ? (
				services ? (
					<AgentServices api="server" name={name} onClose={() => setServices(false)} chrome="page" />
				) : (
				<>
					<PollPaceControl kind="server" id={SERVER_FLEET_ID} />
					{n?.performanceWarning && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{n.performanceWarning}
						</div>
					)}
					<HourlyCharts
						points={(history.data?.points ?? []).map((p) => ({t: p.t, cpu: p.cpu, mem: p.memPct, netRx: p.netRx, netTx: p.netTx, disk: p.diskPct}))}
						range={historyRange}
						ranges={SERVER_RANGES}
						onRange={setHistoryRange}
					/>
					{owner && <UpdateReadyCard />}
					<HostStatus
						cpu={n ? `${n.threads} × ${n.cpuModel}` : '–'}
						load={n ? <b>{n.loadAverage.map((x) => x.toFixed(2)).join(', ')}</b> : undefined}
						virtualization={n ? `${n.kvmAvailable ? 'KVM' : 'Software only (slow)'} · libvirt ${n.libvirtVersion ?? '?'} · QEMU ${n.qemuVersion ?? '?'}` : '–'}
						machines={n ? <b>{`${n.counts.running} of ${n.counts.total} online`}</b> : undefined}
					/>
					{hostOnly('services') && <div className="glass group machine-summary-card">{hostOnly('services')}</div>}
					{hostOnly('logs') && (
						<LogsCard open={logsOpen} onToggle={() => setLogsOpen((open) => !open)}>
							<ServerLogs />
						</LogsCard>
					)}
				</>
				)
			) : current === 'apps' ? (
				<>
					<button type="button" className="btn small" title={`Installs on ${name}`} onClick={() => (haptic(6), onClose(), openStore({id: SERVER_FLEET_ID, kind: 'server', name, replaceHistory: true}))}>
						<Icon name="store" size={14} /> App Store
					</button>
					<MachineApps computerId={SERVER_FLEET_ID} name={name} onOpenApp={onOpenApp} />
				</>
			) : (
				tabs.find((item) => item.id === current)?.body
			)}
		</MachinePage>
	)
}
