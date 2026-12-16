// Read-only Kubernetes (k3s) view for this server: nodes and workloads from the user's kubeconfig.
// Credentials stay in the kubeconfig. Nothing here changes the cluster.
import {execFile} from 'node:child_process'
import {access} from 'node:fs/promises'
import os from 'node:os'
import {delimiter, join} from 'node:path'

import {RpcError} from './rpc.mjs'

const KUBECTL_TIMEOUT_MS = 8_000
const CACHE_MS = 5_000
const STATUS_MS = 30_000
const MAX_BUFFER = 16 * 1024 * 1024
const KUBECTL_ARGS = ['get', 'nodes,deployments,statefulsets,daemonsets', '--all-namespaces', '--output=json', '--request-timeout=5s']
const NODE_LIMIT = 500
const WORKLOAD_LIMIT = 1000

const text = (value, limit = 200) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0)

function kubectlMessage(error, stderr) {
	const raw = String(stderr || error?.stderr || '').trim()
	const first = raw.split('\n').find((line) => line.trim())?.trim() ?? ''
	if (error?.code === 'ENOENT' || /executable file not found|no such file or directory/i.test(first)) return 'kubectl is not installed on this server.'
	if (/Unable to connect to the server|connection refused|no such host|i\/o timeout|dial tcp|context deadline exceeded/i.test(raw)) return 'Can’t reach the Kubernetes cluster. Check that k3s is running and the kubeconfig points at it.'
	if (/Unauthorized|must be logged in|Forbidden|cannot list|User .* cannot list/i.test(raw)) return 'The kubeconfig was refused. It needs read access to nodes and workloads.'
	if (error?.killed || error?.signal === 'SIGTERM') return 'Kubernetes did not answer in time.'
	return first ? `Kubernetes did not answer: ${first.slice(0, 160)}` : 'Kubernetes did not answer.'
}

export function defaultRunKubectl(cmd, args, {timeout = KUBECTL_TIMEOUT_MS} = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, {timeout, maxBuffer: MAX_BUFFER, windowsHide: true}, (error, stdout, stderr) => {
			if (!error) return resolve(String(stdout ?? ''))
			const wrapped = new Error(kubectlMessage(error, stderr))
			wrapped.kind = 'kubectl'
			reject(wrapped)
		})
	})
}

function nodeRoles(labels) {
	const roles = []
	for (const [key, value] of Object.entries(labels ?? {})) {
		if (!key.startsWith('node-role.kubernetes.io/') || value === 'false') continue
		const role = text(key.slice('node-role.kubernetes.io/'.length), 40)
		if (role && !roles.includes(role)) roles.push(role)
	}
	return roles.sort()
}

function parseNode(item) {
	const meta = item?.metadata ?? {}
	const status = item?.status ?? {}
	const info = status.nodeInfo ?? {}
	const conditions = Array.isArray(status.conditions) ? status.conditions : []
	const ready = conditions.some((condition) => condition?.type === 'Ready' && condition?.status === 'True')
	const addresses = Array.isArray(status.addresses) ? status.addresses : []
	const address = addresses.find((entry) => entry?.type === 'InternalIP')?.address ?? addresses.find((entry) => entry?.type === 'ExternalIP')?.address ?? ''
	return {
		name: text(meta.name, 120),
		ready,
		roles: nodeRoles(meta.labels),
		version: text(info.kubeletVersion, 60),
		os: text(info.osImage, 80),
		arch: text(info.architecture, 20),
		address: text(address, 80),
		unschedulable: item?.spec?.unschedulable === true,
	}
}

function parseWorkload(item) {
	const kind = text(item?.kind, 30)
	const meta = item?.metadata ?? {}
	const spec = item?.spec ?? {}
	const status = item?.status ?? {}
	const template = spec.template?.spec ?? {}
	const containers = [...(Array.isArray(template.containers) ? template.containers : []), ...(Array.isArray(template.initContainers) ? template.initContainers : [])]
	const images = []
	for (const container of containers) {
		const image = text(container?.image, 160)
		if (image && !images.includes(image)) images.push(image)
	}
	const desired = kind === 'DaemonSet' ? count(status.desiredNumberScheduled) : count(spec.replicas ?? 1)
	const ready = kind === 'DaemonSet' ? count(status.numberReady) : count(status.readyReplicas)
	return {
		kind,
		namespace: text(meta.namespace, 80),
		name: text(meta.name, 120),
		ready,
		desired,
		images: images.slice(0, 4),
	}
}

function parseList(raw) {
	let list
	try {
		list = JSON.parse(String(raw ?? ''))
	} catch {
		throw new RpcError('BAD_GATEWAY', 'Kubernetes sent a reading this server could not read.')
	}
	const items = Array.isArray(list?.items) ? list.items : []
	const nodes = []
	const workloads = []
	for (const item of items) {
		if (item?.kind === 'Node') nodes.push(parseNode(item))
		else if (item?.kind === 'Deployment' || item?.kind === 'StatefulSet' || item?.kind === 'DaemonSet') workloads.push(parseWorkload(item))
	}
	nodes.sort((a, b) => a.name.localeCompare(b.name))
	workloads.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
	return {nodes: nodes.slice(0, NODE_LIMIT), workloads: workloads.slice(0, WORKLOAD_LIMIT)}
}

export function createKubernetes({run = defaultRunKubectl, env = process.env, home = os.homedir(), kubectl = 'kubectl', now = Date.now} = {}) {
	let statusCache = null
	let clusterCache = null
	let pending = null

	const exists = async (path) => {
		if (!path) return false
		return access(path).then(
			() => true,
			() => false,
		)
	}

	async function hasKubeconfig() {
		const paths = String(env.KUBECONFIG ?? '')
			.split(delimiter)
			.filter(Boolean)
		if (paths.length) {
			for (const path of paths) if (await exists(path)) return true
			return false
		}
		if (await exists(join(home, '.kube', 'config'))) return true
		if (env.KUBERNETES_SERVICE_HOST && (await exists('/var/run/secrets/kubernetes.io/serviceaccount/token'))) return true
		return false
	}

	async function status() {
		if (statusCache && now() < statusCache.until) return statusCache.value
		let value
		if (!(await hasKubeconfig())) {
			value = {available: false, reason: 'No kubeconfig found for this user. Set KUBECONFIG or put one at ~/.kube/config.'}
		} else {
			try {
				await run(kubectl, ['version', '--client', '--output=json'], {timeout: 3000})
				value = {available: true}
			} catch (error) {
				value = {available: false, reason: error?.kind === 'kubectl' ? error.message : kubectlMessage(error, error?.stderr || error?.message || '')}
			}
		}
		statusCache = {value, until: now() + STATUS_MS}
		return value
	}

	async function load() {
		const state = await status()
		if (!state.available) throw new RpcError('PRECONDITION_FAILED', state.reason)
		let raw
		try {
			raw = await run(kubectl, KUBECTL_ARGS, {timeout: KUBECTL_TIMEOUT_MS})
		} catch (error) {
			if (error instanceof RpcError) throw error
			const message = error?.kind === 'kubectl' ? error.message : kubectlMessage(error, error?.stderr || error?.message || '')
			throw new RpcError('BAD_GATEWAY', message)
		}
		return parseList(raw)
	}

	async function cluster() {
		if (clusterCache && now() < clusterCache.until) return clusterCache.value
		if (pending) return pending
		pending = load()
			.then((value) => {
				clusterCache = {value, until: now() + CACHE_MS}
				return value
			})
			.finally(() => {
				pending = null
			})
		return pending
	}

	return {status, cluster}
}
