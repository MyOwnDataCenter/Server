export type KubeNode = {
	name: string
	ready: boolean
	roles: string[]
	version: string
	os: string
	arch: string
	address: string
	unschedulable: boolean
}

export type KubeWorkload = {
	kind: string
	namespace: string
	name: string
	ready: number
	desired: number
	images: string[]
}

export type KubeCluster = {nodes: KubeNode[]; workloads: KubeWorkload[]}

export type KubeFilter = 'all' | 'nodes' | 'workloads'

export const KUBE_SLOTS: readonly {id: KubeFilter; label: string}[] = [
	{id: 'all', label: 'All'},
	{id: 'nodes', label: 'Nodes'},
	{id: 'workloads', label: 'Workloads'},
]

export function nodeRoleLabel(node: KubeNode): string {
	return node.roles.length ? node.roles.join(', ') : 'worker'
}

export function nodeStatus(node: KubeNode): {kind: 'running' | 'error'; label: string} {
	return node.ready ? {kind: 'running', label: 'Ready'} : {kind: 'error', label: 'Not ready'}
}

export function workloadReady(workload: KubeWorkload): boolean {
	return workload.desired > 0 && workload.ready >= workload.desired
}

export function workloadStatus(workload: KubeWorkload): {kind: 'running' | 'stopped' | 'error'; label: string} {
	const label = `${workload.ready}/${workload.desired} ready`
	if (workload.desired === 0) return {kind: 'stopped', label}
	return {kind: workloadReady(workload) ? 'running' : 'error', label}
}

export function clusterCounts(cluster: KubeCluster) {
	return {
		nodes: cluster.nodes.length,
		nodesReady: cluster.nodes.filter((node) => node.ready).length,
		workloads: cluster.workloads.length,
		workloadsReady: cluster.workloads.filter(workloadReady).length,
	}
}

export function filterCluster(cluster: KubeCluster, filter: KubeFilter, query: string): KubeCluster {
	const needle = String(query ?? '').trim().toLowerCase()
	const matches = (parts: string[]) => !needle || parts.join(' ').toLowerCase().includes(needle)
	const nodes =
		filter === 'workloads'
			? []
			: cluster.nodes.filter((node) => matches([node.name, ...node.roles, node.version, node.os, node.arch, node.address]))
	const workloads =
		filter === 'nodes'
			? []
			: cluster.workloads.filter((workload) => matches([workload.name, workload.namespace, workload.kind, ...workload.images]))
	return {nodes, workloads}
}
