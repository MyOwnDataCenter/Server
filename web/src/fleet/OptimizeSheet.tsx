import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query, type Machine, type MachineCapabilities} from '../api'
import {useContainerStatus, type Container} from '../containers/containerModel'
import type {Agent} from '../swarm/Swarm'
import {isContainerAgent, isGuestAgent} from '../swarm/guestLink'
import type {SwarmMetrics} from '../swarm/gauges'
import {Group, Row, Sheet, SheetHeader, haptic} from '../ui'
import {MoveGuestSheet} from './MoveGuestSheet'
import {OPTIMIZE_GOALS, planPlacement, type OptimizeGoal, type Plan, type PlanMove} from './optimize'
import {inventoryOf, type InvPoint} from './optimizeInventory'
import {loadLines, moveKey, moveStatus} from './optimizeView'

type HistoryPoint = {t?: number; at?: number; cpu: number | null; memPct: number | null; diskPct: number | null}

const points = (xs: readonly HistoryPoint[] | undefined): InvPoint[] => (xs ?? []).map((p) => ({at: p.at ?? p.t ?? 0, cpu: p.cpu, memPct: p.memPct, diskPct: p.diskPct}))

const HISTORY_WAIT = 8000

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms)
	})
	return Promise.race([p.catch(() => null), late]).finally(() => clearTimeout(timer))
}

export function OptimizeSheet({
	open,
	onClose,
	serverName,
	serverMetrics,
	machines,
	containers,
	agents,
}: {
	open: boolean
	onClose: () => void
	serverName: string
	serverMetrics: SwarmMetrics
	machines: readonly Machine[]
	containers: readonly Container[]
	agents: readonly Agent[]
}) {
	const [plan, setPlan] = useState<Plan | null>(null)
	const [moving, setMoving] = useState<PlanMove | null>(null)
	// Moves started from here: shown as moving, and left out when suggesting again, until the list shows them done.
	const [started, setStarted] = useState<ReadonlySet<string>>(new Set())
	// Only computers that could take something, or have something to give: the planner ignores the rest.
	const hostIds = agents.filter((a) => !isGuestAgent(a) && !isContainerAgent(a) && a.online && (a.allowed?.vms || a.allowed?.containers)).map((a) => a.id)
	const history = useQuery({
		queryKey: ['optimize.history', hostIds.join(',')],
		enabled: open,
		staleTime: 60_000,
		retry: false,
		queryFn: async () => {
			const out: Record<string, InvPoint[]> = {}
			const [system, ...each] = await Promise.all([
				within(query<{points: HistoryPoint[]}>('system.history', {range: '24h'}), HISTORY_WAIT),
				...hostIds.map((id) => within(query<{points: HistoryPoint[]}>('swarm.history', {id, range: '24h'}), HISTORY_WAIT)),
			])
			if (system) out.server = points(system.points)
			hostIds.forEach((id, i) => {
				const got = each[i]
				if (got) out[id] = points(got.points)
			})
			return out
		},
	})
	const caps = useQuery({queryKey: ['machines.capabilities', 'server'], enabled: open, staleTime: 300_000, retry: false, queryFn: () => query<MachineCapabilities>('machines.capabilities')})
	const containerStatus = useContainerStatus(open)
	const ready = !history.isPending && !caps.isPending && !containerStatus.isPending

	const suggest = (goal: OptimizeGoal) => {
		haptic(6)
		const {hosts, guests} = inventoryOf({
			server: {
				name: serverName,
				arch: caps.data?.hostArchitecture ?? null,
				metrics: serverMetrics,
				vms: caps.data ? caps.data.libvirtAvailable : null,
				containers: containerStatus.data ? containerStatus.data.available : null,
			},
			agents,
			machines,
			containers,
			history: history.data,
		})
		const going = new Set([...started].map((k) => k.split(':').slice(1).join(':')))
		const next = planPlacement(
			goal,
			hosts,
			guests.map((g) => (going.has(`${g.hostId}:${g.id}`) ? {...g, busy: true} : g)),
		)
		const missing = !history.data?.server || hostIds.some((id) => !history.data?.[id])
		if (missing) next.notes.push('Some of the last 24 hours couldn’t be read, so this uses what those computers show right now.')
		setPlan(next)
	}

	const close = () => {
		setPlan(null)
		setMoving(null)
		onClose()
	}

	const goal = plan ? OPTIMIZE_GOALS.find((g) => g.id === plan.goal) : null
	return (
		<>
			<Sheet open={open} onClose={close} label="Optimize where things run" tall parked={!!moving}>
				<SheetHeader title="Optimize where things run" subtitle={goal ? goal.label : 'Choose what matters most this time.'} onClose={close} />
				{!plan ? (
					<Group className="wrap-sub" title="Goal" footer="It only suggests. Nothing moves until you tap Move, and Move checks the space and devices again first.">
						{OPTIMIZE_GOALS.map((g) => (
							<Row
								key={g.id}
								icon={g.id === 'balance' ? 'gauge' : g.id === 'room' ? 'disk' : g.id === 'fewer' ? 'power' : 'shield'}
								label={g.label}
								sub={g.detail}
								disabled={!ready}
								onClick={() => suggest(g.id)}
								trailing={ready ? undefined : <span className="spinner" aria-label="Reading the last 24 hours" />}
							/>
						))}
					</Group>
				) : (
					<>
						<Group className="wrap-sub" title="Suggested moves" footer={plan.notes.length ? plan.notes.join(' ') : undefined}>
							{plan.moves.length ? (
								plan.moves.map((m) => {
									const status = moveStatus(m, machines, containers, started.has(moveKey(m)))
									return (
										<Row
											key={moveKey(m)}
											icon="move"
											label={`${m.name}: ${m.fromName} → ${m.toName}`}
											sub={m.reason}
											trailing={
												status === 'moved' ? (
													<span className="trail">Moved</span>
												) : status === 'moving' ? (
													<span className="trail">Moving…</span>
												) : (
													<button
														type="button"
														className="btn small primary"
														onClick={() => {
															haptic(6)
															setMoving(m)
														}}
													>
														Move
													</button>
												)
											}
										/>
									)
								})
							) : (
								plan.blocked ? (
									<Row icon="info" label="No moves to suggest" sub="The note below says why." />
								) : (
									<Row icon="check" label="Nothing to move" sub="Everything is in a good place for this goal." />
								)
							)}
						</Group>
						{plan.hosts.length > 0 && (
							<Group className="wrap-sub" title="Estimated after these moves" footer="Memory and CPU, from the last 24 hours. Move checks each computer’s disk space itself.">
								{plan.hosts.map((h) => (
									<Row
										key={h.id}
										icon={h.id === 'server' ? 'server' : 'devices'}
										label={h.name}
										sub={loadLines(h.before, h.after).map((line, i) => (
											<span key={line} style={{display: 'block', marginTop: i ? 1 : 0}}>
												{line}
											</span>
										))}
									/>
								))}
								{plan.freed.map((name) => (
									<Row key={`freed:${name}`} icon="power" label={`${name} has no VMs or containers left`} sub="If nothing else needs it, it can sleep or switch off." />
								))}
							</Group>
						)}
						<div style={{display: 'flex', gap: 10, flexWrap: 'wrap', margin: '18px 0 6px'}}>
							<button type="button" className="btn" onClick={() => setPlan(null)}>
								Choose another goal
							</button>
							<button type="button" className="btn" onClick={() => suggest(plan.goal)}>
								Suggest again
							</button>
						</div>
					</>
				)}
			</Sheet>
			{moving &&
				(moving.kind === 'vm' ? (
					<MoveGuestSheet open onClose={() => setMoving(null)} onStarted={() => setStarted((s) => new Set(s).add(moveKey(moving)))} kind="vm" id={moving.id} name={moving.name} currentHostId={moving.from} suggestedHostId={moving.to} />
				) : (
					<MoveGuestSheet open onClose={() => setMoving(null)} onStarted={() => setStarted((s) => new Set(s).add(moveKey(moving)))} kind="container" name={moving.name} currentHostId={moving.from} suggestedHostId={moving.to} />
				))}
		</>
	)
}
