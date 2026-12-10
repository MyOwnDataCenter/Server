// Hourly CPU, memory, network, and disk. A series with no real samples is left out.
import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from '../../api'
import {usePaceInterval} from '../../data'
import {useStatView} from '../../fleet/StatRegion'
import {tempDegrees} from '../../fleet/temperatures'
import {rate} from '../api'
import {Chart} from '../panelKit'
import {Row} from '../../ui'

export type HourPoint = {
	t: number
	cpu?: number | null
	mem?: number | null
	netRx?: number | null
	netTx?: number | null
	disk?: number | null
	temp?: number | null
}

const HOUR = 3600_000

function finite(n: unknown): n is number {
	return typeof n === 'number' && Number.isFinite(n)
}

function plot(points: readonly HourPoint[], keys: Array<keyof HourPoint>): Array<{t: number} & Record<string, number>> {
	const rows: Array<{t: number} & Record<string, number>> = []
	for (const p of points) {
		const row: {t: number} & Record<string, number> = {t: p.t}
		let ok = true
		for (const key of keys) {
			const v = p[key]
			if (!finite(v)) {
				ok = false
				break
			}
			row[key] = v
		}
		if (ok) rows.push(row)
	}
	return rows
}

function hasTwo(points: readonly HourPoint[], key: keyof HourPoint) {
	return points.filter((p) => finite(p[key])).length >= 2
}

/** One row per address. The label stays on the left and the address on the right. `note` is the reading when the machine has no address of its own. */
export function AddressList({addresses = [], note}: {addresses?: readonly string[]; note?: string}) {
	const list = addresses.map((s) => s.trim()).filter((s) => s && s !== '–' && s !== '-' && s !== '—')
	if (!list.length) {
		if (!note) return null
		return <Row icon="networking" color="var(--blue)" label="Address" value={note} />
	}
	return (
		<>
			{list.map((address) => (
				<Row key={address} icon="networking" color="var(--blue)" label="Address" value={address} />
			))}
		</>
	)
}

export type ChartRange = '1h' | '24h' | '7d'
const SPANS: Record<ChartRange, {ms: number; label: string}> = {
	'1h': {ms: HOUR, label: '1 hour'},
	'24h': {ms: 24 * HOUR, label: '24 hours'},
	'7d': {ms: 7 * 24 * HOUR, label: '7 days'},
}
const EMPTY: Record<ChartRange, string> = {
	'1h': 'Collecting… (every 10 seconds while it runs)',
	'24h': 'Collecting… (about once a minute)',
	'7d': 'Collecting… (about every five minutes)',
}

/** `ranges` are the choices offered. A week is offered only where one is kept: this server. */
export function HourlyCharts<R extends ChartRange = '1h' | '24h'>({
	points,
	range = '1h' as R,
	ranges = ['1h', '24h'] as readonly ChartRange[] as readonly R[],
	onRange,
	tempUnit,
}: {
	points: readonly HourPoint[]
	range?: R
	ranges?: readonly R[]
	onRange?: (range: R) => void
	tempUnit?: 'c' | 'f'
}) {
	const spanMs = SPANS[range].ms
	const spanLabel = SPANS[range].label
	const warming = points.length < 2
	const cpu = plot(points, ['cpu'])
	const mem = plot(points, ['mem'])
	const bothNet = hasTwo(points, 'netRx') && hasTwo(points, 'netTx') ? plot(points, ['netRx', 'netTx']) : []
	const netRx = plot(points, ['netRx'])
	const netTx = plot(points, ['netTx'])
	const disk = plot(points, ['disk'])
	const temp = plot(points, ['temp'])
	const pct = (n: number) => `${Math.round(n)}%`
	const degrees = tempUnit === 'f' ? '°F' : '°C'
	const axis = {spanMs, spanLabel, empty: EMPTY[range]}
	return (
		<div className="mx-charts" style={{display: 'grid', gap: 12}}>
			{onRange && (
				<div style={{display: 'flex', justifyContent: 'flex-end'}}>
					<span className="chips">
						{ranges.map((r) => (
							<button key={r} type="button" className={`chip${range === r ? ' on' : ''}`} onClick={() => onRange(r)}>
								{r}
							</button>
						))}
					</span>
				</div>
			)}
			{(cpu.length >= 2 || warming) && <Chart title="CPU" points={cpu} series={[{key: 'cpu', label: 'CPU', color: 'var(--blue)'}]} max={100} format={pct} {...axis} />}
			{(mem.length >= 2 || warming) && <Chart title="Memory" points={mem} series={[{key: 'mem', label: 'Used', color: 'var(--green)'}]} max={100} format={pct} {...axis} />}
			{(bothNet.length >= 2 || (warming && netRx.length < 2 && netTx.length < 2)) && (
				<Chart
					title="Network"
					points={bothNet}
					series={[
						{key: 'netRx', label: 'In', color: 'var(--teal)'},
						{key: 'netTx', label: 'Out', color: 'var(--mauve, #c084fc)'},
					]}
					format={rate}
					{...axis}
				/>
			)}
			{bothNet.length < 2 && netRx.length >= 2 && <Chart title="Network" points={netRx} series={[{key: 'netRx', label: 'In', color: 'var(--teal)'}]} format={rate} {...axis} />}
			{bothNet.length < 2 && netTx.length >= 2 && <Chart title="Network" points={netTx} series={[{key: 'netTx', label: 'Out', color: 'var(--mauve, #c084fc)'}]} format={rate} {...axis} />}
			{(disk.length >= 2 || warming) && <Chart title="Disk" points={disk} series={[{key: 'disk', label: 'Used', color: 'var(--peach, #fb923c)'}]} max={100} format={pct} {...axis} />}
			{temp.length >= 2 && <Chart title="Temperature" points={temp} series={[{key: 'temp', label: 'Temp', color: 'var(--red)'}]} format={(n) => `${Math.round(n)}${degrees}`} {...axis} />}
		</div>
	)
}

type HistoryPoint = {at: number; cpu: number | null; memPct: number | null; diskPct: number | null; temp: number | null; netRx: number | null; netTx: number | null}

/** A connector's saved hour or day. Temperature follows the account's unit. */
export function AgentHourly({agentId, paceId}: {agentId: string; paceId?: string}) {
	const {tempUnit} = useStatView()
	const [range, setRange] = useState<'1h' | '24h'>('1h')
	const refetchInterval = usePaceInterval(paceId ?? agentId, 'charts', 10_000)
	const hist = useQuery({
		queryKey: ['swarm.history', agentId, range],
		queryFn: () => query<{id: string; range: '1h' | '24h'; points: HistoryPoint[]}>('swarm.history', {id: agentId, range}),
		refetchInterval,
	})
	const points: HourPoint[] = (hist.data?.points ?? []).map((p) => ({
		t: p.at,
		cpu: p.cpu,
		mem: p.memPct,
		disk: p.diskPct,
		netRx: p.netRx,
		netTx: p.netTx,
		temp: typeof p.temp === 'number' ? tempDegrees(p.temp, tempUnit) : p.temp,
	}))
	return <HourlyCharts points={points} range={range} onRange={setRange} tempUnit={tempUnit} />
}
