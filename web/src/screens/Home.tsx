import {useMemo, useState, type CSSProperties} from 'react'
import {useQuery} from '@tanstack/react-query'

import {diskAll, query, type UserApp} from '../api'
import {batteryColor, batteryGaugeItem, combineBatteries} from '../battery'
import {queryProblem, useBrowserOnline} from '../connection'
import {useApps, useBattery, useBootstrap, useCpu, useCpuPower, useDisk, useGpus, useMachines, useMemory, useSystemNet, useTemp, useUser} from '../data'
import {computerSample, fleetRings, samplePercent, serverSample, type FleetRings, type GaugeKind} from '../fleet/aggregate'
import {containerState, useContainers, useContainerStatus} from '../containers/Containers'
import {useDesktop} from '../desktop/context'
import {computerFleetInput, containerFleetId, containerFleetInput, fleetList, guestFleetInput, SERVER_FLEET_ID, type FleetMember} from '../fleet/list'
import {machinesOpenHash} from '../fleet/machineLimit'
import {openFleetMember} from '../fleet/openMember'
import {usePins} from '../fleet/PinButton'
import {pinKey, visiblePins, type DashboardPin} from '../fleet/pins'
import {orderDialList, powerLine} from '../fleet/dayLine'
import {swapLine} from '../fleet/dayLine'
import {gpuGaugeItems, gpuReported} from '../gauges'
import {UpdateReadyNote} from '../fleet/UpdateReady'
import {Dashboard} from '../home/Dashboard'
import {PlaceMap} from '../home/PlaceMap'
import type {LinkSpeeds} from '../home/adminSave'
import type {SignInSession} from '../home/people'
import {loadPerformanceHistory} from '../home/performance'
import type {Place} from '../home/places'
import {
	addWatts,
	appsWidget,
	graphicsWatts,
	machinesCount,
	mapWidget,
	memoryCaption,
	networkListRank,
	networkWidget,
	peopleWidget,
	performanceLines,
	powerCaption,
	performanceWidget,
	requestsWidget,
	shownReading,
	transfersReading,
	wattsText,
	WIDGET_SECTIONS,
} from '../home/registry'
import {DASHBOARD_WIDGETS, dashboardShown, type DashboardWidgetId} from '../home/widgets'
import type {IconName} from '../icons'
import {isOwner} from '../isOwner'
import {containerAgent, guestAgent, isContainerAgent, isGuestAgent} from '../swarm/guestLink'
import {useSwarm} from '../swarm/Swarm'
import {useStatView} from '../fleet/StatRegion'
import {GaugeCluster, type GaugeModel} from '../fleet/serverGauges'
import type {TransferJob} from '../transfers/TransferJobs'
import type {PortSample} from '../home/network'
import {readingWhen} from '../spark'
import {LookIcon, lookKey, useLooks} from '../fleet/looks'
import {AppIcon, Ring, Row, Sheet, SheetHeader, Spark, type SparkHit, bytes, greeting, haptic, levelColor, pct, today} from '../ui'
import {NodeBanner} from '../nodes'

function percentSub(p: number, ready: boolean) {
	return ready ? `${Math.round(p)}%` : '–'
}

function ringId(k: string): DashboardWidgetId | null {
	if (k === 'CPU') return 'cpu'
	if (k === 'Memory') return 'memory'
	if (k === 'Storage') return 'storage'
	if (k === 'GPU' || k.startsWith('GPU ')) return 'gpu'
	if (k === 'Battery') return 'battery'
	return null
}

export function Gauges({onOpen, fleet, captions}: {onOpen?: (gauge: {title: string; kind: GaugeKind; gpuId?: string}) => void; fleet?: FleetRings | null; captions?: {CPU?: string | null; Memory?: string | null; Storage?: string | null; GPU?: string | null; Battery?: string | null}}) {
	const {dashboardWidgets} = useStatView()
	const cpu = useCpu()
	const mem = useMemory()
	const disk = useDisk()
	const gpus = useGpus()
	const battery = useBattery()
	const space = disk.data ? diskAll(disk.data) : null
	const diskTotal = space?.total ?? 0
	const items: GaugeModel[] = fleet
		? [
				{k: 'CPU', icon: 'cpu', p: fleet.cpu.percent, sub: captions?.CPU || percentSub(fleet.cpu.percent, fleet.cpu.ready), ready: fleet.cpu.ready},
				{k: 'Memory', icon: 'memory', p: fleet.memory.percent, sub: captions?.Memory || (fleet.memory.ready ? `${bytes(fleet.memory.used, 1, 1024)} of ${bytes(fleet.memory.total, 0, 1024)}` : '–'), ready: fleet.memory.ready},
				{k: 'Storage', icon: 'disk', p: fleet.storage.percent, sub: captions?.Storage || (fleet.storage.ready ? `${bytes(fleet.storage.used, 1)} of ${bytes(fleet.storage.total, 0)}` : '–'), ready: fleet.storage.ready},
				...(fleet.gpu ? [{k: 'GPU', icon: 'gpu' as const, p: fleet.gpu.percent, sub: captions?.GPU || percentSub(fleet.gpu.percent, fleet.gpu.ready), ready: fleet.gpu.ready}] : []),
				...(fleet.battery
					? [{k: 'Battery', icon: 'battery' as const, p: fleet.battery.lowest.percent, sub: captions?.Battery || percentSub(fleet.battery.lowest.percent, true), ready: true, color: batteryColor(fleet.battery.lowest.percent), battery: fleet.battery}]
					: []),
			]
		: [
				{
					k: 'CPU',
					icon: 'cpu' as const,
					p: cpu.data?.totalUsed ?? 0,
					sub: percentSub(cpu.data?.totalUsed ?? 0, !!cpu.data),
					ready: !!cpu.data,
				},
				{
					k: 'Memory',
					icon: 'memory' as const,
					p: mem.data ? pct(mem.data.totalUsed, mem.data.size) : 0,
					sub: mem.data ? `${bytes(mem.data.totalUsed, 1, 1024)} of ${bytes(mem.data.size, 0, 1024)}` : '–',
					ready: !!mem.data,
				},
				{
					k: 'Storage',
					icon: 'disk' as const,
					p: space && space.total > 0 ? (100 * space.used) / space.total : 0,
					sub: space ? `${bytes(space.used, 1)} of ${bytes(diskTotal, 0)}` : '–',
					ready: !!disk.data,
				},
				...gpuGaugeItems(gpus.data?.gpus ?? []).map((g) => ({...g, sub: percentSub(g.p, g.ready)})),
				...batteryGaugeItem(battery.data?.batteries ?? []).map((g) => ({...g, sub: percentSub(g.p, g.ready)})),
			]
	const shown = items.filter((item) => {
		const id = ringId(item.k)
		return !id || dashboardShown(id, dashboardWidgets ?? null)
	})
	return <GaugeCluster items={shown} interactive onOpen={onOpen} />
}

function machineIcon(member: FleetMember): IconName {
	if (member.kind === 'guest') return 'machine'
	if (member.kind === 'container') return 'category'
	if (member.kind === 'server') return 'server'
	return 'devices'
}

export function Home({onOpenApp, go}: {onOpenApp: (app: UserApp) => void; go: (tab: 'apps' | 'more' | 'store') => void; onTerminal?: () => void; onAssistant?: () => void}) {
	const {dashboardWidgets} = useStatView()
	const picks = dashboardWidgets ?? null
	const user = useUser()
	const apps = useApps()
	const boot = useBootstrap()
	const machines = useMachines()
	const swarm = useSwarm()
	const cpu = useCpu()
	const mem = useMemory()
	const disk = useDisk()
	const gpus = useGpus()
	const cpuPower = useCpuPower()
	const battery = useBattery()
	const net = useSystemNet()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(apps, browserOnline)
	const temp = useTemp()
	const desk = useDesktop()
	const {pins: savedPins} = usePins()
	const [gauge, setGauge] = useState<{title: string; kind: GaugeKind | 'Network'; gpuId?: string} | null>(null)
	const [scrub, setScrub] = useState<{id: string; value: number; t: number | null} | null>(null)
	const [mapOpen, setMapOpen] = useState(false)
	const computerAgents = (swarm.data ?? []).filter((a) => !isGuestAgent(a) && !isContainerAgent(a))
	const historyIds = computerAgents.map((agent) => agent.id)
	const history = useQuery({
		queryKey: ['home.day', historyIds],
		queryFn: () => loadPerformanceHistory(historyIds),
		refetchInterval: 60_000,
	})
	const jobs = useQuery({
		queryKey: ['transfers.list'],
		queryFn: () => query<TransferJob[]>('transfers.list'),
		refetchInterval: 2_000,
	})
	const signIns = useQuery({
		queryKey: ['home.signIns'],
		queryFn: () => query<SignInSession[] | null>('home.signIns'),
		enabled: dashboardShown('people', picks),
		refetchInterval: dashboardShown('people', picks) ? 60_000 : false,
	})
	const requestEvents = useQuery({
		queryKey: ['home.requests'],
		queryFn: () => query<{appId: string; appName: string; at: number}[] | null>('home.requests'),
		refetchInterval: 60_000,
	})
	const placesQ = useQuery({
		queryKey: ['home.places'],
		queryFn: () => query<Place[] | null>('home.places'),
		refetchInterval: 60_000,
	})
	const linkSpeeds = useQuery({
		queryKey: ['home.linkSpeeds'],
		queryFn: () => query<LinkSpeeds | null>('home.linkSpeeds'),
		enabled: isOwner(user.data),
		retry: false,
		refetchInterval: 60_000,
	})
	const containerStatus = useContainerStatus(true)
	const containersQ = useContainers(containerStatus.data?.available === true)
	const containerRows = containersQ.data ?? []
	const list = apps.data ?? []
	const problems = list.filter((a) => a.error || a.state === 'unknown')
	const serverName = boot.server?.device || 'This server'
	const samples = useMemo(
		() => [
			serverSample({
				name: serverName,
				cores: cpu.data?.threads ?? 0,
				cpu: cpu.data ? cpu.data.totalUsed : null,
				memUsed: mem.data?.totalUsed ?? null,
				memTotal: mem.data?.size ?? null,
				diskUsed: disk.data ? diskAll(disk.data).used : null,
				diskTotal: disk.data ? diskAll(disk.data).total : null,
				temp: temp.data?.temperature ?? null,
				gpus: (gpus.data?.gpus ?? []).map((g) => ({id: g.id, used: g.used})),
				battery: combineBatteries(battery.data?.batteries ?? [])?.percent ?? null,
			}),
			...(swarm.data ?? []).filter((a) => !isGuestAgent(a) && !isContainerAgent(a)).map(computerSample),
		],
		[serverName, cpu.data, mem.data, disk.data, temp.data, gpus.data, battery.data, swarm.data],
	)
	const multi = samples.filter((s) => s.online).length >= 2
	const rings = multi ? fleetRings(samples) : null
	const looks = useLooks()
	const members = useMemo(
		() =>
			fleetList({
				looks: looks.data,
				server: {name: serverName},
				computers: (swarm.data ?? [])
					.filter((a) => !isGuestAgent(a) && !isContainerAgent(a))
					.map((a) => computerFleetInput({id: a.id, name: a.name, online: a.online, allowed: a.allowed, on: a.on, libvirt: a.libvirt === true})),
				guests: (machines.data ?? []).map((m) => {
					const agent = guestAgent(swarm.data ?? [], m.id)
					return guestFleetInput({id: m.id, name: m.name, state: m.state, hostId: m.hostId, connector: !!agent, backup: !!(agent?.allowed.backup && agent.on.backup)})
				}),
				containers: containerRows.map((c) =>
					containerFleetInput({
						id: containerFleetId(c),
						name: c.name,
						state: containerState(c),
						hostId: c.hostId,
						hostName:
							c.hostId && c.hostId !== SERVER_FLEET_ID
								? (swarm.data ?? []).find((a) => a.id === c.hostId)?.name
								: undefined,
						connector: !!containerAgent(swarm.data ?? [], c.name, c.hostId),
					}),
				),
			}),
		[serverName, swarm.data, machines.data, containerRows, looks.data],
	)
	const containersListed = containerStatus.isSuccess && containerStatus.data?.available === true && containersQ.isSuccess
	const fleetReady = swarm.isSuccess && machines.isSuccess && containerStatus.isSuccess
	const shownPins = visiblePins(savedPins, fleetReady ? new Set(members.map((m) => m.id)) : null, containersListed)
	const machinePins = shownPins.filter((p) => p.kind === 'machine' || p.kind === 'vm')
	const appPins = shownPins.filter((p) => p.kind === 'app')
	const traced = useMemo(() => {
		const swarmPoints = new Map((history.data?.swarm ?? []).map((row) => [row.id, row.points]))
		const server = samples.find((sample) => sample.id === SERVER_FLEET_ID)
		const machines = [
			{
				id: SERVER_FLEET_ID,
				name: serverName,
				cores: server?.cores ?? cpu.data?.threads ?? 0,
				online: true,
				kind: 'server',
				memTotal: server?.memTotal ?? mem.data?.size ?? null,
				diskTotal: server?.diskTotal ?? (disk.data ? diskAll(disk.data).total : null),
				points: history.data?.system ?? [],
			},
			...computerAgents.map((agent) => {
				const sample = samples.find((row) => row.id === agent.id)
				return {
					id: agent.id,
					name: agent.name,
					cores: sample?.cores ?? agent.metrics?.cores ?? 0,
					online: agent.online,
					kind: 'computer' as const,
					memTotal: sample?.memTotal ?? agent.metrics?.mem?.total ?? null,
					diskTotal: sample?.diskTotal ?? null,
					points: swarmPoints.get(agent.id) ?? [],
				}
			}),
		]
		return {lines: performanceLines(machines), power: powerLine(machines)}
	}, [computerAgents, cpu.data, disk.data, history.data, mem.data, samples, serverName])
	const day = traced.lines
	const ports = useMemo(() => {
		const rows: PortSample[] = [
			{
				machineId: SERVER_FLEET_ID,
				name: serverName,
				rx: net.data?.rx ?? null,
				tx: net.data?.tx ?? null,
				adminMegabits: linkSpeeds.data?.[SERVER_FLEET_ID] ?? null,
				points: history.data?.system ?? [],
			},
		]
		for (const agent of computerAgents) {
			rows.push({
				machineId: agent.id,
				name: agent.name,
				rx: agent.metrics?.net?.rx ?? null,
				tx: agent.metrics?.net?.tx ?? null,
				adminMegabits: linkSpeeds.data?.[agent.id] ?? null,
				points: history.data?.swarm.find((row) => row.id === agent.id)?.points ?? [],
			})
		}
		return rows
	}, [computerAgents, history.data, linkSpeeds.data, net.data, serverName])
	const swap = swapLine([
		{name: serverName, swapUsed: mem.data?.swap?.used ?? 0, swapTotal: mem.data?.swap?.total ?? 0},
		...computerAgents.map((agent) => ({name: agent.name, swapUsed: agent.metrics?.swap?.used ?? 0, swapTotal: agent.metrics?.swap?.total ?? 0})),
	])
	const gpuPresent = !!(rings ? rings.gpu : gpuReported(gpus.data?.gpus ?? []))
	const batteryPresent = !!(rings ? rings.battery : (battery.data?.batteries ?? []).some((item) => item.percent != null))
	const captions = {
		CPU: rings?.cpu.busiest ?? null,
		Memory: memoryCaption(rings?.memory.busiest ?? null, swap),
		Storage: rings?.storage.busiest ?? null,
		GPU: rings?.gpu?.busiest ?? null,
		Battery: rings?.battery?.lowest.name ?? (batteryPresent ? serverName : null),
	}
	const cpuPerf = performanceWidget('cpu', captions.CPU, true)
	const memoryPerf = performanceWidget('memory', captions.Memory, true)
	const storagePerf = performanceWidget('storage', captions.Storage, true)
	const gpuPerf = performanceWidget('gpu', captions.GPU, gpuPresent)
	const batteryPerf = performanceWidget('battery', captions.Battery, batteryPresent)
	const networkRaw = networkWidget(ports)
	const networkBox = shownReading('network', picks, networkRaw)
	const computers = members.filter((member) => member.kind === 'server' || member.kind === 'computer')
	const machinesRaw = machinesCount(computers)
	const vmsRaw = machinesCount(members.filter((member) => member.kind === 'guest'))
	const containersRaw = machinesCount(members.filter((member) => member.kind === 'container'))
	const gpuWatts = graphicsWatts([gpus.data?.gpus, ...computerAgents.filter((agent) => agent.online).map((agent) => agent.metrics?.gpus)])
	const processorWatts = addWatts([cpuPower.data?.watts, ...computerAgents.filter((agent) => agent.online).map((agent) => agent.metrics?.packageWatts)])
	const watts = addWatts([gpuWatts, processorWatts])
	const powerNote = powerCaption(gpuWatts, processorWatts)
	const appsRaw = appsWidget(apps.data ?? null)
	const peopleRaw = peopleWidget(signIns.isSuccess ? signIns.data ?? null : null)
	const requestsRaw = requestsWidget(requestEvents.isSuccess ? requestEvents.data ?? null : null)
	const transfersRaw = transfersReading(jobs.data ?? null)
	const mapRaw = mapWidget(
		members.map((member) => member.id),
		placesQ.isSuccess ? (placesQ.data ?? null) : null,
	)
	const machinesBox = shownReading('machines', picks, machinesRaw)
	const vmsBox = shownReading('vms', picks, vmsRaw)
	const containersBox = shownReading('containers', picks, containersRaw)
	const powerText = watts == null ? null : wattsText(watts)
	const powerBox = shownReading('power', picks, powerText)
	const appsBox = shownReading('apps', picks, appsRaw)
	const peopleBox = shownReading('people', picks, peopleRaw)
	const requestsBox = shownReading('requests', picks, requestsRaw)
	const transfersBox = shownReading('transfers', picks, transfersRaw)
	const mapBox = shownReading('map', picks, mapRaw)
	const asPercent = (value: number | null | undefined) => (value == null || !Number.isFinite(value) ? null : `${Math.round(value)}%`)
	const withCaption = (value: string | null, caption: string | null | undefined) => (value ? (caption ? `${value} · ${caption}` : value) : null)
	const cpuNow = rings?.cpu.ready ? rings.cpu.percent : cpu.data ? cpu.data.totalUsed : null
	const memoryNow = rings?.memory.ready ? rings.memory.percent : mem.data ? pct(mem.data.totalUsed, mem.data.size) : null
	const diskSpace = disk.data ? diskAll(disk.data) : null
	const storageNow = rings?.storage.ready ? rings.storage.percent : diskSpace && diskSpace.total > 0 ? (100 * diskSpace.used) / diskSpace.total : null
	const gpuUsed = (gpus.data?.gpus ?? []).map((gpu) => gpu.used).filter((value): value is number => value != null)
	const gpuNow = rings?.gpu?.ready ? rings.gpu.percent : gpuUsed.length ? gpuUsed.reduce((sum, value) => sum + value, 0) / gpuUsed.length : null
	const batteryNow = rings?.battery ? rings.battery.lowest.percent : (combineBatteries(battery.data?.batteries ?? [])?.percent ?? null)
	const readings = {
		cpu: withCaption(asPercent(cpuNow), cpuPerf?.caption),
		memory: withCaption(asPercent(memoryNow), memoryPerf?.caption),
		storage: withCaption(asPercent(storageNow), storagePerf?.caption),
		network: networkRaw?.label ?? null,
		gpu: gpuPresent ? withCaption(asPercent(gpuNow), gpuPerf?.caption) : null,
		battery: batteryPresent ? withCaption(asPercent(batteryNow), batteryPerf?.caption) : null,
		power: powerText == null || powerNote == null ? null : `${powerText} W · ${powerNote}`,
		machines: machinesRaw,
		vms: vmsRaw,
		containers: containersRaw,
		apps: appsRaw ? (appsRaw.caption ? `${appsRaw.value} · ${appsRaw.caption}` : appsRaw.value) : null,
		people: peopleRaw ? String(peopleRaw.count) : null,
		requests: requestsRaw ? (requestsRaw.caption ? `${requestsRaw.value} · ${requestsRaw.caption}` : requestsRaw.value) : null,
		transfers: transfersRaw ? (transfersRaw.caption ? `${transfersRaw.value} · ${transfersRaw.caption}` : transfersRaw.value) : null,
		map: mapRaw ? [mapRaw.pins.map((pin) => `${pin.name || 'Place'} · ${pin.machineIds.length}`).join(', '), mapRaw.caption].filter(Boolean).join(' · ') || null : null,
	}
	const showHit = (id: string, hit: SparkHit | null) => setScrub(hit ? {id, value: hit.value, t: hit.t} : null)
	const dayCard = (label: string, series: number[], times: number[]) => {
		if (series.length < 2) return null
		const hit = scrub?.id === label ? scrub : null
		const last = series[series.length - 1] ?? 0
		const shown = hit ? hit.value : last
		const when = hit?.t != null ? readingWhen(hit.t) : 'Last day'
		return (
			<section className="glass stat" aria-label={hit ? `${label} ${when}` : `${label} last day`} key={label}>
				<div className="k">{label}</div>
				<div className="v">
					{Math.round(shown)}
					<small>%</small>
				</div>
				<div className="sub">{when}</div>
				<Spark series={series} times={times} color={levelColor(shown)} label={`${label} last day`} onScrub={(next) => showHit(label, next)} />
			</section>
		)
	}
	const dayCards = [
		shownReading('cpu', picks, cpuPerf) ? dayCard('CPU', day.cpu, day.cpuAt) : null,
		shownReading('memory', picks, memoryPerf) ? dayCard('Memory', day.memory, day.memoryAt) : null,
		shownReading('storage', picks, storagePerf) ? dayCard('Storage', day.storage, day.storageAt) : null,
		shownReading('gpu', picks, day.gpu.length >= 2 ? day : null) ? dayCard('GPU', day.gpu, day.gpuAt) : null,
	].filter((card) => card != null)
	const powerHit = scrub?.id === 'Power' ? scrub : null
	const powerSeries = traced.power
	const powerLast = powerSeries.length ? powerSeries[powerSeries.length - 1].watts : 0
	const netHit = scrub?.id === 'Network' ? scrub : null
	const netLast = networkBox?.line.length ? (networkBox.line[networkBox.line.length - 1] ?? 0) : 0
	const netShown = netHit ? netHit.value : netLast
	const netText = networkBox?.percent != null ? `${Math.round(netShown)}%` : `${Math.round(netShown)} B/s`
	const showRings = dashboardShown('cpu', picks) || dashboardShown('memory', picks) || dashboardShown('storage', picks) || shownReading('gpu', picks, gpuPerf) != null || shownReading('battery', picks, batteryPerf) != null
	const networkHistory = networkBox != null && networkBox.line.length >= 2
	const powerHistory = powerBox != null && powerSeries.length >= 2
	const now = showRings || networkBox || powerBox ? (
		<div className="stack">
			{showRings ? <Gauges fleet={rings} onOpen={setGauge} captions={captions} /> : null}
			{networkBox ? (
				<button type="button" className="glass stat" onClick={() => (haptic(6), setGauge({title: 'Network', kind: 'Network'}))} style={{width: '100%', textAlign: 'left', color: 'inherit'}}>
					<div className="k">Network</div>
					<div className="v">{networkBox.label}</div>
					{networkBox.caption ? <div className="sub">{networkBox.caption}</div> : null}
				</button>
			) : null}
			{powerBox ? (
				<section className="glass stat" aria-label="Power">
					<div className="k">Power</div>
					<div className="v">
						{powerBox}
						<small>W</small>
					</div>
					{powerNote ? <div className="sub">{powerNote}</div> : null}
				</section>
			) : null}
		</div>
	) : null
	const overTime = dayCards.length > 0 || networkHistory || powerHistory ? (
		<div className="stack">
			{dayCards}
			{networkHistory && networkBox ? (
				<section className="glass stat" aria-label={netHit?.t != null ? `Network ${readingWhen(netHit.t)}` : 'Network last day'}>
					<div className="k">Network</div>
					<div className="v">{netText}</div>
					<div className="sub">{netHit?.t != null ? readingWhen(netHit.t) : 'Last day'}</div>
					<Spark series={networkBox.line} times={networkBox.times} max={networkBox.percent != null ? 100 : Math.max(...networkBox.line, 1)} color="var(--teal)" label="Network last day" onScrub={(next) => showHit('Network', next)} />
				</section>
			) : null}
			{powerHistory ? (
				<section className="glass stat" aria-label={powerHit?.t != null ? `Power ${readingWhen(powerHit.t)}` : 'Power'}>
					<div className="k">Power</div>
					<div className="v">
						{wattsText(powerHit ? powerHit.value : powerLast)}
						<small>W</small>
					</div>
					<div className="sub">{powerHit?.t != null ? readingWhen(powerHit.t) : 'Last day'}</div>
					<Spark series={powerSeries.map((point) => point.watts)} times={powerSeries.map((point) => point.t)} max={Math.max(...powerSeries.map((point) => point.watts), 1)} color="var(--accent)" label="Power last day" onScrub={(next) => showHit('Power', next)} />
				</section>
			) : null}
		</div>
	) : null
	const openPage = (kind: 'machines' | 'files') => {
		haptic(6)
		if (desk) {
			desk.open(kind)
			return
		}
		location.hash = `#/${kind}`
	}
	const openMembers = (ids: readonly string[]) => {
		haptic(6)
		if (ids.length === 1) {
			const member = members.find((item) => item.id === ids[0])
			if (member) {
				if (desk) {
					desk.open('machine', {machine: {kind: member.kind, id: member.id}, name: member.name})
					return
				}
				openFleetMember({kind: member.kind, id: member.id})
				return
			}
		}
		if (ids.length > 1) {
			if (desk) {
				desk.open('machines', {machineIds: [...ids]})
				return
			}
			location.hash = machinesOpenHash(ids)
			return
		}
		openPage('machines')
	}
	const activityRows = DASHBOARD_WIDGETS.filter((widget) => WIDGET_SECTIONS[widget.id] === 'activity')
		.map((widget) => {
			if (widget.id === 'machines' && machinesBox) return <Row key="machines" icon="machine" label="Machines" value={machinesBox} onClick={() => openPage('machines')} />
			if (widget.id === 'vms' && vmsBox) return <Row key="vms" icon="machine" label="Virtual machines" value={vmsBox} onClick={() => openPage('machines')} />
			if (widget.id === 'containers' && containersBox) return <Row key="containers" icon="category" label="Containers" value={containersBox} onClick={() => openPage('machines')} />
			if (widget.id === 'apps' && appsBox) return <Row key="apps" icon="apps" label="Apps" value={appsBox.value} sub={appsBox.caption ?? undefined} onClick={() => (haptic(6), go('apps'))} />
			if (widget.id === 'people' && peopleBox) return <Row key="people" icon="users" label="People" value={String(peopleBox.count)} onClick={() => openMembers(peopleBox.machineIds)} />
			if (widget.id === 'requests' && requestsBox) return <Row key="requests" icon="activity" label="Requests" value={requestsBox.value} sub={requestsBox.caption ?? undefined} onClick={() => (haptic(6), go('apps'))} />
			if (widget.id === 'transfers' && transfersBox) return <Row key="transfers" icon="move" label="Transfers" value={transfersBox.value} sub={transfersBox.caption ?? undefined} onClick={() => openPage('files')} />
			return null
		})
		.filter((row) => row != null)
	const activity = activityRows.length ? <div className="glass group">{activityRows}</div> : null
	const placeCards =
		mapBox && WIDGET_SECTIONS.map === 'places' ? (
			<>
				<div className="glass group">
					<Row icon="pin" label="Map" onClick={() => (haptic(6), setMapOpen(true))} />
					{mapBox.pins.map((pin) => (
						<Row key={`${pin.name}:${pin.lat}:${pin.lon}`} icon="pin" label={pin.name || 'Place'} value={String(pin.machineIds.length)} onClick={() => openMembers(pin.machineIds)} />
					))}
					{mapBox.caption ? (
						<div className="row static">
							<span className="main">
								<span>{mapBox.caption}</span>
							</span>
						</div>
					) : null}
				</div>
				{mapOpen && <PlaceMap pins={mapBox.pins} onClose={() => setMapOpen(false)} onOpen={(ids) => (setMapOpen(false), openMembers(ids))} />}
			</>
		) : null

	const summary = apps.isLoading
		? 'Checking on your apps…'
		: problem && !apps.data
			? 'Can’t reach your server right now.'
			: problems.length
				? `${problems.length} app${problems.length > 1 ? 's need' : ' needs'} attention`
				: list.length
					? 'Everything is running smoothly.'
					: 'Your server is ready for its first app.'

	const openProblems = () => {
		haptic(6)
		if (problems.length === 1) onOpenApp(problems[0])
		else go('apps')
	}
	const openServerPage = () => {
		if (desk) {
			desk.open('machine', {machine: {kind: 'server', id: SERVER_FLEET_ID}, name: serverName})
			return
		}
		openFleetMember({kind: 'server', id: SERVER_FLEET_ID})
	}

	const openPin = (pin: DashboardPin) => {
		haptic(6)
		if (pin.kind === 'app') {
			const app = list.find((a) => a.id === pin.id)
			if (app) onOpenApp(app)
			return
		}
		const member = members.find((m) => m.id === pin.id && (pin.kind === 'vm' ? m.kind === 'guest' : m.kind !== 'guest'))
		if (!member) return
		if (desk) {
			desk.open('machine', {machine: {kind: member.kind, id: member.id}, name: member.name})
			return
		}
		openFleetMember({kind: member.kind, id: member.id})
	}

	const pins =
		machinePins.length === 0 && appPins.length === 0 ? (
			<div className="glass empty">
				<b>Nothing is pinned</b>
				<span>Pin a machine, a guest, or an app and it stays on this page.</span>
			</div>
		) : (
			<>
				{machinePins.length > 0 && (
					<section>
						<div className="section-head">
							<h2>Pinned machines</h2>
						</div>
						<div className="glass group" style={{'--inset': '62px'} as CSSProperties}>
							{machinePins.map((pin) => {
								const member = members.find((m) => m.id === pin.id)
								const host = member?.hostId ? (members.find((m) => m.id === member.hostId)?.name ?? serverName) : ''
								return (
									<button key={pinKey(pin)} type="button" className="row" onClick={() => openPin(pin)}>
										{member ? (
											<LookIcon
												look={looks.data?.[lookKey(member.kind, member.id)]}
												icon={machineIcon(member)}
												bg="linear-gradient(140deg,#3a3a3c,#1c1c1e)"
												size={19}
												className="row-ico"
											/>
										) : null}
										<span className="main">
											<b>{member?.name ?? pin.id}</b>
											<span>{pin.kind === 'vm' ? `Pinned virtual machine${host ? ` · ${host}` : ''}${member ? ` · ${member.online ? 'Online' : 'Offline'}` : ''}` : 'Pinned machine'}</span>
										</span>
										<span className="muted">Pinned</span>
									</button>
								)
							})}
						</div>
					</section>
				)}
				{appPins.length > 0 && (
					<section>
						<div className="section-head">
							<h2>Pinned applications</h2>
						</div>
						<div className="glass group" style={{'--inset': '74px'} as CSSProperties}>
							{appPins.map((pin) => {
								const app = list.find((a) => a.id === pin.id)
								const where = pin.computer === 'server' || pin.computer === '' ? serverName : (members.find((m) => m.id === pin.computer)?.name ?? pin.computer)
								return (
									<button key={pinKey(pin)} type="button" className="row" onClick={() => openPin(pin)}>
										<AppIcon src={app?.icon} name={app?.name ?? pin.id} size={46} />
										<span className="main">
											<b>{app?.name ?? pin.id}</b>
											<span>Pinned application · {where}</span>
										</span>
									</button>
								)
							})}
						</div>
					</section>
				)}
			</>
		)

	return (
		<div className="stagger">
			<NodeBanner />
			<header className="hero">
				<div className="eyebrow">{today()}</div>
				<h1>
					{greeting()}
					{user.data?.name ? `, ${user.data.name.split(' ')[0]}` : ''}
				</h1>
				<p>
					{problems.length && apps.data ? (
						<button type="button" className="home-attention" onClick={openProblems}>
							{summary}
						</button>
					) : (
						summary
					)}
				</p>
			</header>

			{isOwner(user.data) ? <UpdateReadyNote onOpen={openServerPage} /> : null}
			<div className="home-meters">
				<Dashboard now={now} overTime={overTime} activity={activity} places={placeCards} pins={pins} readings={readings} />
			</div>
			{gauge && (
				<Sheet open onClose={() => setGauge(null)} label={gauge.title} tall>
					<SheetHeader title={gauge.title} onClose={() => setGauge(null)} />
					<a
						className="row"
						href="#/machines"
						onClick={(event) => {
							event.preventDefault()
							setGauge(null)
							haptic(6)
							if (desk) {
								desk.open('machines')
								return
							}
							location.hash = '#/machines'
						}}
					>Machines</a>
					<div className="glass group gauge-machines" style={{marginTop: 12, '--inset': '62px'} as CSSProperties}>
						{orderDialList(
							members.map((member) => {
								const sample = samples.find((s) => s.id === member.id)
								const port = ports.find((item) => item.machineId === member.id)
								const reported = port?.reportedMegabits ?? port?.adminMegabits ?? null
								const megabits = typeof reported === 'number' && reported > 0 ? reported : null
								const rank = gauge.kind === 'Network' ? networkListRank({rx: port?.rx ?? null, tx: port?.tx ?? null, megabits}) : null
								const value = gauge.kind === 'Network' ? (rank?.value ?? null) : sample ? samplePercent(sample, gauge.kind, gauge.gpuId) : null
								return {id: member.id, name: member.name, value, group: rank?.group, member, megabits}
							}),
						).map(({member, value, megabits}) => {
							const asPercent = gauge.kind !== 'Network' || megabits != null
							const color = value == null ? 'var(--muted)' : gauge.kind === 'Battery' ? batteryColor(value) : asPercent ? levelColor(value) : 'var(--teal)'
							return (
								<Row
									key={member.id}
									icon={machineIcon(member)}
									label={member.name}
									sub={member.meta}
									trailing={
										asPercent ? (
											<Ring value={value ?? 0} size={52} color={color} label={`${gauge.title} on ${member.name}`}>
												<span className="pct">
													{value == null ? '–' : Math.round(value)}
													{value != null && <small>%</small>}
												</span>
											</Ring>
										) : (
											<span className="muted">{value == null ? '–' : `${bytes(value, 1)}/s`}</span>
										)
									}
									onClick={() => {
										setGauge(null)
										if (desk) {
											desk.open('machine', {machine: {kind: member.kind, id: member.id}, name: member.name})
											return
										}
										openFleetMember({kind: member.kind, id: member.id})
									}}
								/>
							)
						})}
					</div>
				</Sheet>
			)}
		</div>
	)
}
