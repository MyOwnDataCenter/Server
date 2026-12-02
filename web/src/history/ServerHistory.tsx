// This server's own history, on its machine page: processor, memory, network and disk,
// live or over the last hour, day or week. The gauges above it stay the reading for now.
import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {query} from '../api'
import {Icon} from '../icons'
import {Segmented} from '../ui'
import {TimeChart, type Series} from './TimeChart'
import './history.css'

type Point = {t: number; cpu: number | null; mem: number | null; load: number | null; net: Record<string, [number, number]>; disk: Record<string, [number, number]>}
type History = {range: Range; stepMs: number; points: Point[]}
type Range = 'live' | '1h' | '24h' | '7d'

const RANGES: {id: Range; label: string}[] = [
	{id: 'live', label: 'Live'},
	{id: '1h', label: 'Last hour'},
	{id: '24h', label: 'Last day'},
	{id: '7d', label: 'Last week'},
]

export function rate(bytesPerSecond: number): string {
	const v = Math.max(0, bytesPerSecond)
	if (v < 1024) return `${Math.round(v)} B/s`
	if (v < 1024 ** 2) return `${(v / 1024).toFixed(v < 10 * 1024 ? 1 : 0)} KB/s`
	if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(v < 10 * 1024 ** 2 ? 1 : 0)} MB/s`
	return `${(v / 1024 ** 3).toFixed(1)} GB/s`
}
const pct = (v: number) => `${Math.round(v)}%`

/** The busiest device in the newest point, so the chooser starts on the interface or drive that matters. */
export function busiest(points: Point[], key: 'net' | 'disk'): string | null {
	const names = [...new Set(points.flatMap((p) => Object.keys(p[key])))]
	if (!names.length) return null
	const total = (n: string) => points.reduce((sum, p) => sum + (p[key][n]?.[0] ?? 0) + (p[key][n]?.[1] ?? 0), 0)
	return names.sort((a, b) => total(b) - total(a))[0]
}

function Chooser({names, value, onChange, label}: {names: string[]; value: string | null; onChange: (v: string) => void; label: string}) {
	if (names.length < 2) return value ? <span className="hist-dev mono">{value}</span> : null
	return (
		<label className="hist-select">
			<span className="sr-only">{label}</span>
			<select value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
				{names.map((n) => (
					<option key={n} value={n}>
						{n}
					</option>
				))}
			</select>
		</label>
	)
}

const RANGE_KEY = 'omarchy-server:history-range'
const savedRange = (): Range => {
	try {
		const v = localStorage.getItem(RANGE_KEY)
		return RANGES.some((r) => r.id === v) ? (v as Range) : '1h'
	} catch {
		return '1h'
	}
}
/** How often each view asks for new points: every second when live. */
export const REFRESH_MS: Record<Range, number> = {live: 1_000, '1h': 10_000, '24h': 60_000, '7d': 60_000}

export function ServerHistory({name}: {name: string}) {
	const [range, setRangeState] = useState<Range>(savedRange)
	const setRange = (r: Range) => {
		setRangeState(r)
		try {
			localStorage.setItem(RANGE_KEY, r)
		} catch {
			/* private mode: remembered for this visit only */
		}
	}
	const [iface, setIface] = useState<string | null>(null)
	const [drive, setDrive] = useState<string | null>(null)
	const hist = useQuery({queryKey: ['system.history', range], queryFn: () => query<History>('system.history', {range}), refetchInterval: REFRESH_MS[range], refetchIntervalInBackground: false})

	const points = hist.data?.points ?? []
	const times = points.map((p) => p.t)
	const nets = [...new Set(points.flatMap((p) => Object.keys(p.net)))]
	const drives = [...new Set(points.flatMap((p) => Object.keys(p.disk)))]
	const netName = iface && nets.includes(iface) ? iface : busiest(points, 'net')
	const driveName = drive && drives.includes(drive) ? drive : busiest(points, 'disk')

	const cpuSeries: Series[] = [{label: 'CPU', color: 'var(--blue)', values: points.map((p) => p.cpu), area: true}]
	const memSeries: Series[] = [{label: 'Memory', color: 'var(--mauve)', values: points.map((p) => p.mem), area: true}]
	const netSeries: Series[] = [
		{label: 'In', color: 'var(--teal)', values: points.map((p) => (netName ? (p.net[netName]?.[0] ?? null) : null)), area: true},
		{label: 'Out', color: 'var(--peach)', values: points.map((p) => (netName ? (p.net[netName]?.[1] ?? null) : null))},
	]
	const diskSeries: Series[] = [
		{label: 'Read', color: 'var(--green)', values: points.map((p) => (driveName ? (p.disk[driveName]?.[0] ?? null) : null)), area: true},
		{label: 'Write', color: 'var(--yellow)', values: points.map((p) => (driveName ? (p.disk[driveName]?.[1] ?? null) : null))},
	]

	return (
		<section className="hist" aria-label={`History of ${name}`}>
			<div className="hist-head">
				<p className="hist-note">
					{range === 'live' ? (
						<span className="hist-live" role="status">
							<i aria-hidden="true" />
							Live · every second
						</span>
					) : (
						`What ${name} itself has been doing.`
					)}
				</p>
				<Segmented value={range} options={RANGES} onChange={setRange} label="Time range" />
			</div>
			<div className="hist-grid">
				<article className="hist-card glass">
					<header>
						<h3>Processor</h3>
					</header>
					<TimeChart label="CPU use" times={times} series={cpuSeries} max={100} format={pct} />
				</article>
				<article className="hist-card glass">
					<header>
						<h3>Memory</h3>
					</header>
					<TimeChart label="Memory use" times={times} series={memSeries} max={100} format={pct} />
				</article>
				<article className="hist-card glass">
					<header>
						<h3>Network traffic</h3>
						<Chooser names={nets} value={netName} onChange={setIface} label="Interface" />
					</header>
					<TimeChart label={`Network traffic on ${netName ?? 'no interface'}`} times={times} series={netSeries} base={1024} format={rate} />
				</article>
				<article className="hist-card glass">
					<header>
						<h3>Disk activity</h3>
						<Chooser names={drives} value={driveName} onChange={setDrive} label="Drive" />
					</header>
					<TimeChart label={`Disk activity on ${driveName ?? 'no drive'}`} times={times} series={diskSeries} base={1024} format={rate} />
				</article>
			</div>
			{hist.isError && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					The graphs couldn’t load. They come back on their own once the server answers.
				</div>
			)}
		</section>
	)
}
