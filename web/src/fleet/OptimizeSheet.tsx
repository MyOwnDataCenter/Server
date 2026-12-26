import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query, type Machine, type MachineCapabilities} from '../api'
import type {Container} from '../containers/containerModel'
import type {Agent} from '../swarm/Swarm'
import type {SwarmMetrics} from '../swarm/gauges'
import {Group, Row, Sheet, SheetHeader, haptic} from '../ui'
import {MoveGuestSheet} from './MoveGuestSheet'
import {OPTIMIZE_GOALS, planPlacement, type OptimizeGoal, type Plan, type PlanLoad, type PlanMove} from './optimize'
import {inventoryOf, type InvPoint} from './optimizeInventory'

type HistoryPoint = {t?: number; at?: number; cpu: number | null; memPct: number | null; diskPct: number | null}

const points = (xs: readonly HistoryPoint[] | undefined): InvPoint[] => (xs ?? []).map((p) => ({at: p.at ?? p.t ?? 0, cpu: p.cpu, memPct: p.memPct, diskPct: p.diskPct}))

const pct = (x: number | null) => (x == null ? '–' : `${Math.round(x * 100)}%`)

function change(label: string, before: number | null, after: number | null) {
	if (before == null && after == null) return null
	return `${label} ${pct(before)} → ${pct(after)}`
}

export function loadLines(before: PlanLoad, after: PlanLoad): string[] {
	const lines = [change('Memory', before.mem, after.mem), change('CPU', before.cpu, after.cpu), change('Disk', before.disk, after.disk)].filter((x): x is string => !!x)
	return lines.length ? lines : ['–']
}

/** Where a suggested move stands now: still to do, under way, or done. */
export function moveStatus(m: PlanMove, machines: readonly Machine[], containers: readonly Container[]): 'todo' | 'moving' | 'moved' {
	if (m.kind === 'vm') {
		const vm = machines.find((x) => x.id === m.id)
		if ((vm?.hostId || 'server') === m.to) return 'moved'
		return vm?.pending ? 'moving' : 'todo'
	}
	if (containers.some((c) => c.name === m.id && (c.hostId || 'server') === m.to)) return 'moved'
	const c = containers.find((x) => x.name === m.id && (x.hostId || 'server') === m.from)
	return c?.job || c?.pending ? 'moving' : 'todo'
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
	const hostIds = agents.filter((a) => !a.guestOf && !a.containerOf).map((a) => a.id)
	const history = useQuery({
		queryKey: ['optimize.history', hostIds.join(',')],
		enabled: open,
		staleTime: 60_000,
		retry: false,
		queryFn: async () => {
			const out: Record<string, InvPoint[]> = {}
			const system = await query<{points: HistoryPoint[]}>('system.history', {range: '24h'}).catch(() => null)
			if (system) out.server = points(system.points)
			const each = await Promise.all(hostIds.map((id) => query<{points: HistoryPoint[]}>('swarm.history', {id, range: '24h'}).catch(() => null)))
			hostIds.forEach((id, i) => {
				const got = each[i]
				if (got) out[id] = points(got.points)
			})
			return out
		},
	})
	const caps = useQuery({queryKey: ['machines.capabilities', 'server'], enabled: open, staleTime: 300_000, retry: false, queryFn: () => query<MachineCapabilities>('machines.capabilities')})
	const ready = !history.isPending && !caps.isPending

	const suggest = (goal: OptimizeGoal) => {
		haptic(6)
		const {hosts, guests} = inventoryOf({
			server: {name: serverName, arch: caps.data?.hostArchitecture ?? null, metrics: serverMetrics},
			agents,
			machines,
			containers,
			history: history.data,
		})
		const next = planPlacement(goal, hosts, guests)
		if (!history.data) next.notes.push('The last 24 hours couldn’t be read, so this uses what each computer shows right now.')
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
						<Group className="wrap-sub" title="Suggested moves">
							{plan.moves.length ? (
								plan.moves.map((m) => {
									const status = moveStatus(m, machines, containers)
									return (
										<Row
											key={`${m.kind}:${m.id}`}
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
									<Row icon="info" label="No moves to suggest" sub="Good to know, below, says why." />
								) : (
									<Row icon="check" label="Nothing to move" sub="Everything is in a good place for this goal." />
								)
							)}
						</Group>
						{plan.hosts.length > 0 && (
							<Group className="wrap-sub" title="Estimated after these moves" footer="From the last 24 hours. The real numbers come from each computer after the move.">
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
									<Row key={`freed:${name}`} icon="power" label={`${name} is left free`} sub="Nothing runs on it after these moves, so it can sleep or switch off." />
								))}
							</Group>
						)}
						{plan.notes.length > 0 && (
							<Group className="wrap-sub" title="Good to know">
								{plan.notes.map((n) => (
									<div key={n} className="row static" style={{minHeight: 56}}>
										<span className="main">
											<span>{n}</span>
										</span>
									</div>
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
					<MoveGuestSheet open onClose={() => setMoving(null)} kind="vm" id={moving.id} name={moving.name} currentHostId={moving.from} suggestedHostId={moving.to} />
				) : (
					<MoveGuestSheet open onClose={() => setMoving(null)} kind="container" name={moving.name} currentHostId={moving.from} suggestedHostId={moving.to} />
				))}
		</>
	)
}
