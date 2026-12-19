import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {Group, Row, bytes, haptic, useToast} from '../ui'
import {expectedFullRows, fullDiskKey, type ExpectedFullMap} from './expectedFull'
import type {SwarmDisk} from './gauges'

// Owner-only control on a joined computer. The disks are the always-on watch readings, so this
// stays available when Storage was left off. Accept a full disk so its full-disk alert stays
// quiet until the disk gets fuller than the accepted percent.
export function ExpectedFullDisks({machineId, disks}: {machineId: string; disks?: SwarmDisk[] | null}) {
	const toast = useToast()
	const qc = useQueryClient()
	const accepted = useQuery({
		queryKey: ['swarm.expectedFullDisks'],
		queryFn: () => query<ExpectedFullMap>('swarm.expectedFullDisks'),
		retry: false,
		staleTime: 15_000,
	})
	const [busy, setBusy] = useState<string | null>(null)
	const rows = expectedFullRows(disks, accepted.data, machineId)
	if (accepted.isError || rows.length === 0) return null

	async function save(mount: string, percent: number | null) {
		if (busy) return
		const key = `${mount}:${percent ?? 'clear'}`
		setBusy(key)
		haptic(6)
		try {
			const saved = await mutate<ExpectedFullMap>('swarm.setExpectedFullDisk', {machineId, mount, percent})
			const stored = percent == null ? null : saved?.[fullDiskKey(machineId, mount)]?.atPercent
			toast(percent == null ? `${mount} will alert normally again.` : `${mount} stays quiet until it is fuller than ${stored ?? percent}%.`)
			await Promise.all([qc.invalidateQueries({queryKey: ['swarm.expectedFullDisks']}), qc.invalidateQueries({queryKey: ['swarm.alerts']})])
		} catch (error) {
			toast(error instanceof Error ? error.message : 'Couldn’t save that disk.', true)
		} finally {
			setBusy(null)
		}
	}

	return (
		<Group title="Disks meant to be full" footer="An accepted disk stops its full-disk alert until it gets fuller than the accepted percent. Clear it to alert normally again.">
			{rows.map((row) => (
				<Row
					key={row.mount}
					icon="disk"
					color="var(--teal)"
					label={row.mount}
					sub={`${bytes(row.used)} of ${bytes(row.total)} · ${row.percent}% full${
						row.atPercent == null ? '' : row.accepted ? ` · accepted at ${row.atPercent}%` : ` · fuller than accepted at ${row.atPercent}%`
					}`}
					trailing={
						<span style={{display: 'flex', gap: 6, justifyContent: 'flex-end'}}>
							{!row.accepted && (
								<button type="button" className="btn small" disabled={busy != null} onClick={() => save(row.mount, row.percent)}>
									{row.atPercent == null ? 'Meant to be full' : `Accept ${row.percent}%`}
								</button>
							)}
							{row.atPercent != null && (
								<button type="button" className="btn small" disabled={busy != null} onClick={() => save(row.mount, null)}>
									Clear
								</button>
							)}
						</span>
					}
				/>
			))}
		</Group>
	)
}
