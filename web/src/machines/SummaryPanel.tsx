import type {ReactNode} from 'react'

import {Icon} from '../icons'
import {machineStatus} from '../ui'
import {mib, rate, useStats, when, type MachineDetails} from './api'
import {Readings} from './page/Readings'
import {Chart, PendingBanner, ShutdownWaitBanner} from './panelKit'
import {cpuStatusText, memoryStatusText} from './statsWindow'

export function SummaryPanel({d, live}: {d: MachineDetails; live?: ReactNode}) {
	const stats = useStats(d.id, d.state === 'running')
	const pts = stats.data?.points ?? []
	const last = stats.data?.last ?? pts.at(-1)
	const disk0 = d.hardware.disks.find((x) => x.device === 'disk')
	return (
		<div className="mx-panel">
			<ShutdownWaitBanner d={d} />
			<PendingBanner d={d} />
			{d.errorMessage && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{d.errorMessage}
				</div>
			)}
			<Readings
				status={
					<div className="mx-summary">
						<div className="mx-card">
							<h4>Status</h4>
							<dl>
								<dt>Status</dt>
								<dd className={`st-${d.state}`}>{machineStatus(d.state, d.installProgress).label}</dd>
								<dt>ID</dt>
								<dd>{d.vmid}</dd>
								<dt>CPU usage</dt>
								<dd>{cpuStatusText(d.state === 'running', last, d.hardware.sockets * d.hardware.cores)}</dd>
								<dt>Memory</dt>
								<dd>{memoryStatusText(d.state === 'running', last, d.hardware.memoryMb, mib)}</dd>
								<dt>Boot disk</dt>
								<dd>{disk0?.sizeGb ? `${disk0.sizeGb} GB${disk0.usedGb !== null ? ` (${disk0.usedGb} GB used)` : ''}` : '–'}</dd>
								{d.createdAt ? (
									<>
										<dt>Created</dt>
										<dd>{when(d.createdAt)}</dd>
									</>
								) : null}
							</dl>
						</div>
					</div>
				}
				live={live}
				charts={
					<div className="mx-charts">
						<Chart title="CPU usage" points={pts} series={[{key: 'cpu', label: 'CPU', color: 'var(--blue)'}]} max={100} format={(n) => `${n}%`} />
						<Chart title="Memory usage" points={pts} series={[{key: 'memMb', label: 'Used', color: 'var(--green)'}]} max={d.hardware.memoryMb} format={mib} />
						<Chart
							title="Network traffic"
							points={pts}
							series={[
								{key: 'netIn', label: 'In', color: 'var(--teal)'},
								{key: 'netOut', label: 'Out', color: 'var(--mauve, #c084fc)'},
							]}
							format={rate}
						/>
						<Chart
							title="Disk IO"
							points={pts}
							series={[
								{key: 'diskRead', label: 'Read', color: 'var(--peach, #fb923c)'},
								{key: 'diskWrite', label: 'Write', color: 'var(--red)'},
							]}
							format={rate}
						/>
					</div>
				}
			/>
		</div>
	)
}
