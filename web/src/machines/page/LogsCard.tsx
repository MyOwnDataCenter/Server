import type {ReactNode} from 'react'

import {haptic, Row} from '../../ui'

export function LogsCard({open, onToggle, children}: {open: boolean; onToggle: () => void; children?: ReactNode}) {
	return (
		<div className="glass group machine-logs">
			<Row icon="logs" label="Logs" expanded={open} onClick={() => (haptic(6), onToggle())} />
			{open ? <div className="machine-logs-body">{children}</div> : null}
		</div>
	)
}
