import type {ReactNode} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from '../../api'
import {useDisk} from '../../data'
import {MachineSeen} from '../../fleet/MachineSeen'
import {LiveStats} from '../../fleet/StatRegion'
import type {PostureSummary} from '../../fleet/statView'
import type {TempProbe} from '../../fleet/temperatures'
import {extraDisks, type SwarmDisk, type SwarmMetrics} from '../../swarm/gauges'
import {Row, bytes} from '../../ui'

export function NetworkRate({rx, tx}: {rx?: number | null; tx?: number | null}) {
	const down = typeof rx === 'number' && Number.isFinite(rx)
	const up = typeof tx === 'number' && Number.isFinite(tx)
	if (!down && !up) return null
	const parts = [down ? `↓ ${bytes(rx)}/s` : null, up ? `↑ ${bytes(tx)}/s` : null].filter(Boolean)
	return <Row icon="network" color="var(--blue)" label="Network" value={parts.join(' · ')} />
}

export function LiveBand({
	metrics,
	temp = null,
	sensors = null,
	diskSizeGb = null,
	posture = null,
	machineName,
	online = true,
	showStats = online,
}: {
	metrics?: SwarmMetrics | null
	temp?: number | null
	sensors?: readonly TempProbe[] | null
	diskSizeGb?: number | null
	posture?: PostureSummary
	machineName?: string
	online?: boolean
	showStats?: boolean
}) {
	if (!showStats || !metrics) return null
	return <LiveStats metrics={metrics} temp={temp} sensors={sensors} diskSizeGb={diskSizeGb} posture={posture} machineName={machineName} />
}

export function LiveFacts({
	online = true,
	offline,
	uptime,
	lastSeen,
	rx,
	tx,
	address,
}: {
	online?: boolean
	offline?: boolean
	uptime?: number | null
	lastSeen?: number | null
	rx?: number | null
	tx?: number | null
	address?: ReactNode
}) {
	return (
		<div className="glass group machine-facts">
			<MachineSeen online={online} offline={offline} uptime={online ? uptime : null} lastSeen={lastSeen} />
			<NetworkRate rx={rx} tx={tx} />
			{address}
		</div>
	)
}

export function ExtraDisks({disks}: {disks?: SwarmDisk[] | null}) {
	const extra = extraDisks(disks ?? [])
	if (!extra.length) return null
	return (
		<div className="glass group machine-extra">
			{extra.map((d) => (
				<Row key={d.mount} icon="disk" color="var(--teal)" label={d.mount} sub={`${bytes(d.used)} of ${bytes(d.total)}`} trailing={<b>{d.total > 0 ? Math.round((100 * d.used) / d.total) : 0}%</b>} />
			))}
		</div>
	)
}

export function HostExtraDisks() {
	const disk = useDisk()
	const rows = (disk.data?.drives ?? []).filter((d) => d.size > 0).map((d) => ({mount: d.folder || d.name, total: d.size, used: d.used}))
	return <ExtraDisks disks={rows} />
}

export function AgentExtraDisks({id}: {id: string}) {
	const swarm = useQuery({
		queryKey: ['swarm.list'],
		queryFn: () => query<Array<{id: string; metrics: {disks?: SwarmDisk[]} | null}>>('swarm.list'),
	})
	return <ExtraDisks disks={swarm.data?.find((a) => a.id === id)?.metrics?.disks} />
}
