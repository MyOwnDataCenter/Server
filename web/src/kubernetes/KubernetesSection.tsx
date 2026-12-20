import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {FilterBar} from '../FilterBar'
import {query} from '../api'
import {Group, KV, Row, StatusPill} from '../ui'
import {KUBE_SLOTS, clusterCounts, filterCluster, nodeRoleLabel, nodeStatus, workloadStatus, type KubeCluster, type KubeFilter} from './model'

export function KubernetesSection() {
	const [filter, setFilter] = useState<KubeFilter>('all')
	const [needle, setNeedle] = useState('')
	const data = useQuery({
		queryKey: ['kubernetes.cluster'],
		queryFn: () => query<KubeCluster>('kubernetes.cluster'),
		refetchInterval: 15_000,
	})
	const payload = data.data
	const counts = payload ? clusterCounts(payload) : null
	const shown = payload ? filterCluster(payload, filter, needle) : null
	const slots = KUBE_SLOTS.map((slot) => ({...slot, pressed: filter === slot.id}))
	const showNodes = filter !== 'workloads'
	const showWorkloads = filter !== 'nodes'
	return (
		<>
			<FilterBar
				query={needle}
				onQuery={setNeedle}
				queryLabel="Find a node or workload"
				placeholder="Name"
				slots={slots}
				onSlot={(id) => setFilter(id)}
				slotsLabel="What to show"
			/>
			{data.isLoading && <p className="muted">Loading…</p>}
			{data.error && <div className="error" role="alert">{(data.error as Error).message}</div>}
			{payload && counts && shown && (
				<>
					<KV
						rows={[
							['Nodes', `${counts.nodesReady} of ${counts.nodes} ready`],
							['Workloads', `${counts.workloadsReady} of ${counts.workloads} ready`],
						]}
					/>
					{showNodes && (
						<Group title="Nodes">
							{shown.nodes.length === 0 ? (
								<Row icon="search" label={needle.trim() ? 'No nodes match' : 'No nodes found'} />
							) : (
								shown.nodes.map((node) => {
									const status = nodeStatus(node)
									const facts = [nodeRoleLabel(node), node.version, node.os, node.address, node.unschedulable ? 'Not schedulable' : ''].filter(Boolean)
									return (
										<Row
											key={`node:${node.name}`}
											icon="server"
											color={node.ready ? 'var(--green)' : 'var(--red)'}
											label={node.name}
											sub={facts.join(' · ')}
											trailing={<StatusPill kind={status.kind} label={status.label} />}
										/>
									)
								})
							)}
						</Group>
					)}
					{showWorkloads && (
						<Group title="Workloads">
							{shown.workloads.length === 0 ? (
								<Row icon="search" label={needle.trim() ? 'No workloads match' : 'No workloads found'} />
							) : (
								shown.workloads.map((workload) => {
									const status = workloadStatus(workload)
									const facts = [workload.kind, workload.namespace, workload.images[0] ?? ''].filter(Boolean)
									return (
										<Row
											key={`${workload.kind}:${workload.namespace}:${workload.name}`}
											icon="category"
											color={status.kind === 'running' ? 'var(--green)' : status.kind === 'stopped' ? 'var(--muted)' : 'var(--red)'}
											label={workload.name}
											sub={facts.join(' · ')}
											trailing={<StatusPill kind={status.kind} label={status.label} />}
										/>
									)
								})
							)}
						</Group>
					)}
				</>
			)}
		</>
	)
}
