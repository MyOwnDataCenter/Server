import type {ReactNode} from 'react'

import {Icon, type IconName} from '../icons'
import {haptic} from '../ui'
import type {MachineDetails} from './api'
import {pointsInLastHour} from './statsWindow'

export function Rows({children}: {children: ReactNode}) {
	return <div className="mx-rows">{children}</div>
}
export function Row({icon, label, value, onClick, open, children, note}: {icon?: IconName; label: string; value: ReactNode; onClick?: () => void; open?: boolean; children?: ReactNode; note?: ReactNode}) {
	return (
		<div className={`mx-row${open ? ' open' : ''}`}>
			<button type="button" className="mx-row-head" onClick={onClick} disabled={!onClick} aria-expanded={onClick ? !!open : undefined}>
				{icon && <Icon name={icon} size={17} />}
				<span className="mx-k">{label}</span>
				<span className="mx-v">{value}</span>
				{onClick && <Icon name="chevron" size={15} className="mx-chev" />}
			</button>
			{note && !open && <div className="mx-note">{note}</div>}
			{open && <div className="mx-edit">{children}</div>}
		</div>
	)
}
export function Field({label, hint, children}: {label: string; hint?: ReactNode; children: ReactNode}) {
	return (
		<label className="mx-field">
			<span>{label}</span>
			<span className="field">{children}</span>
			{hint && <small>{hint}</small>}
		</label>
	)
}
export function Toggle({label, note, on, onChange, disabled}: {label: string; note?: ReactNode; on: boolean; onChange: (v: boolean) => void; disabled?: boolean}) {
	return (
		<div className="mx-toggle">
			<span>
				<b>{label}</b>
				{note && <small>{note}</small>}
			</span>
			<button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch${on ? ' on' : ''}`} disabled={disabled} onClick={() => (haptic(5), onChange(!on))} />
		</div>
	)
}
export function Actions({onCancel, onSave, saving, disabled, label = 'Save', danger}: {onCancel: () => void; onSave: () => void; saving?: boolean; disabled?: boolean; label?: string; danger?: boolean}) {
	return (
		<div className="mx-actions">
			<button type="button" className="btn small" onClick={onCancel}>
				Cancel
			</button>
			<button type="button" className={`btn small ${danger ? 'danger solid' : 'primary'}`} onClick={onSave} disabled={disabled || saving}>
				{saving ? <><span className="spinner" /><span className="sr-only">{label}</span></> : label}
			</button>
		</div>
	)
}
export function PendingBanner({d}: {d: Pick<MachineDetails, 'name'> & {pending?: boolean; shutdownWait?: boolean}}) {
	if (!d.pending) return null
	return (
		<div className="mx-pending">
			<Icon name="info" size={16} />
			{/* While Shut down waits, only Stop and Keep it on are offered: there's no restart to point to. */}
			{d.shutdownWait ? `Some changes apply the next time ${d.name} starts.` : `Some changes apply the next time ${d.name} starts. Restart it from here to apply them now.`}
		</div>
	)
}
// A waiting Shut down, and when it ends: "turned off at 3:42 PM", or never.
export function shutdownWaitText(name: string, by: number | null | undefined): string {
	if (by == null) return `Waiting for ${name} to shut down. It keeps running until it does or you stop it.`
	const at = new Date(by).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})
	return `Waiting for ${name} to shut down. If it hasn’t, it’s turned off at ${at}.`
}
export function ShutdownWaitBanner({d}: {d: Pick<MachineDetails, 'name' | 'shutdownWait' | 'shutdownBy'>}) {
	if (!d.shutdownWait) return null
	return (
		<div className="mx-pending" role="status">
			<Icon name="power" size={16} />
			{shutdownWaitText(d.name, d.shutdownBy)}
		</div>
	)
}
export const stopped = (d: MachineDetails) => d.state === 'stopped' || d.state === 'hibernated' || d.state === 'error'

const chartValue = (point: {t: number}, key: string) => {
	const n = Number((point as Record<string, unknown>)[key])
	return Number.isFinite(n) ? n : 0
}

export function Chart({title, points: rawPoints, series, max, format, spanMs, spanLabel, empty = 'Collecting… (every 10 seconds while it runs)'}: {title: string; points: {t: number}[]; series: {key: string; label: string; color: string}[]; max?: number; format: (n: number) => string; spanMs?: number; spanLabel?: string; empty?: string}) {
	const points = spanMs == null ? pointsInLastHour(rawPoints) : rawPoints.filter((p) => p.t >= Date.now() - spanMs)
	const W = 320
	const H = 90
	const top = Math.max(max ?? 0, ...points.flatMap((p) => series.map((s) => chartValue(p, s.key))), 1)
	const t0 = points[0]?.t ?? 0
	const t1 = points.at(-1)?.t ?? 1
	const x = (t: number) => (t1 === t0 ? W : ((t - t0) / (t1 - t0)) * W)
	const y = (v: number) => H - (v / top) * (H - 6) - 3
	return (
		<div className="mx-chart">
			<div className="mx-chart-head">
				<b>{title}</b>
				<span>
					{series.map((s) => (
						<em key={String(s.key)} style={{color: s.color}}>
							{s.label} {points.length ? format(chartValue(points.at(-1)!, s.key)) : '–'}
						</em>
					))}
				</span>
			</div>
			{points.length > 1 ? (
				<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${title}, last hour`}>
					{[0.25, 0.5, 0.75].map((f) => (
						<line key={f} x1="0" x2={W} y1={H * f} y2={H * f} className="grid" />
					))}
					{series.map((s) => {
						const line = points.map((p) => `${x(p.t).toFixed(1)},${y(chartValue(p, s.key)).toFixed(1)}`).join(' ')
						return (
							<g key={String(s.key)}>
								<polygon points={`0,${H} ${line} ${W},${H}`} fill={s.color} opacity="0.14" />
								<polyline points={line} fill="none" stroke={s.color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
							</g>
						)
					})}
				</svg>
			) : (
				<div className="mx-chart-empty">{empty}</div>
			)}
			<div className="mx-chart-foot">
				<span>{spanLabel ?? '1 hour'}</span>
				<span>max {format(top)}</span>
			</div>
		</div>
	)
}
