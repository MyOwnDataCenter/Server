import type {ReactNode} from 'react'

import {SheetGroup} from '../../fleet/sheetGroup'
import {Row} from '../../ui'

export function HostStatus({cpu, load, virtualization, machines}: {cpu: string; load?: ReactNode; virtualization: string; machines?: ReactNode}) {
	return (
		<SheetGroup title="Status">
			<Row icon="cpu" color="var(--accent)" label="CPU" sub={cpu} />
			<Row icon="activity" color="var(--accent)" label="Load average" trailing={load} />
			<Row icon="machine" color="#8e8e93" label="Virtualization" sub={virtualization} />
			<Row icon="machine" color="var(--accent)" label="Machines" trailing={machines} />
		</SheetGroup>
	)
}
