// Read-only Kubernetes (k3s) nodes and workloads from this user's kubeconfig, and the tab's model.
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import os from 'node:os'
import {join} from 'node:path'
import {after, test} from 'node:test'

import {openAccounts} from '../omarchyd/accounts.mjs'
import {toolsFor} from '../omarchyd/assistant/tools.mjs'
import {createKubernetes} from '../omarchyd/kubernetes.mjs'
import {startOmarchyd} from '../omarchyd/server.mjs'
import {ALLOWED} from '../server/app.mjs'
import {clusterCounts, filterCluster, nodeRoleLabel, nodeStatus, workloadReady, workloadStatus} from '../web/src/kubernetes/model.ts'

const tempDirs = []
after(async () => {
	for (const dir of tempDirs) await rm(dir, {recursive: true, force: true})
})

async function homeWithKubeconfig() {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-kube-'))
	tempDirs.push(root)
	const home = join(root, 'home')
	await mkdir(join(home, '.kube'), {recursive: true})
	await writeFile(join(home, '.kube', 'config'), 'apiVersion: v1\nkind: Config\n')
	return {root, home}
}

function sampleList() {
	return {
		kind: 'List',
		items: [
			{
				kind: 'Node',
				metadata: {name: 'alpha', labels: {}},
				spec: {},
				status: {
					conditions: [{type: 'Ready', status: 'True'}],
					addresses: [{type: 'InternalIP', address: '192.0.2.10'}],
					nodeInfo: {kubeletVersion: 'v1.37.0+k3s1', osImage: 'Omarchy', architecture: 'amd64'},
				},
			},
			{
				kind: 'Node',
				metadata: {name: 'bravo', labels: {'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/etcd': 'true'}},
				spec: {unschedulable: true},
				status: {
					conditions: [{type: 'Ready', status: 'False'}],
					addresses: [{type: 'InternalIP', address: '192.0.2.11'}],
					nodeInfo: {kubeletVersion: 'v1.37.0+k3s1', osImage: 'Omarchy', architecture: 'amd64'},
				},
			},
			{
				kind: 'Node',
				metadata: {name: 'charlie', labels: {'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/etcd': 'true'}},
				spec: {},
				status: {
					conditions: [{type: 'Ready', status: 'True'}],
					addresses: [{type: 'InternalIP', address: '192.0.2.12'}],
					nodeInfo: {kubeletVersion: 'v1.37.0+k3s1', osImage: 'Omarchy', architecture: 'amd64'},
				},
			},
			{
				kind: 'Deployment',
				metadata: {name: 'argocd-server', namespace: 'argocd', annotations: {'example.com/token': 'secret-value'}},
				spec: {replicas: 1, template: {spec: {containers: [{image: 'ghcr.io/argoproj/argocd:v3.0.0'}, {image: 'ghcr.io/argoproj/argocd:v3.0.0'}]}}},
				status: {readyReplicas: 1},
			},
			{
				kind: 'DaemonSet',
				metadata: {name: 'cilium-agent', namespace: 'kube-system'},
				spec: {template: {spec: {containers: [{image: 'quay.io/cilium/cilium:v1.16'}]}}},
				status: {desiredNumberScheduled: 6, numberReady: 6},
			},
			{
				kind: 'Deployment',
				metadata: {name: 'sleepy', namespace: 'default'},
				spec: {replicas: 0, template: {spec: {containers: [{image: 'example/sleep:1'}]}}},
				status: {},
			},
			{
				kind: 'StatefulSet',
				metadata: {name: 'media-db', namespace: 'media'},
				spec: {replicas: 2, template: {spec: {containers: [{image: 'postgres:17'}]}}},
				status: {readyReplicas: 1},
			},
		],
	}
}

test('kubectl output maps to safe node and workload rows, and one reading is cached', async () => {
	const {home} = await homeWithKubeconfig()
	const calls = []
	const run = async (cmd, args) => {
		calls.push([cmd, ...args])
		if (args[0] === 'version') return JSON.stringify({clientVersion: {gitVersion: 'v1.37.3'}})
		return JSON.stringify(sampleList())
	}
	const kube = createKubernetes({home, env: {}, run, now: () => 1_000})
	assert.deepEqual(await kube.status(), {available: true})
	assert.deepEqual(await kube.status(), {available: true})
	assert.equal(calls.length, 1, 'status is cached')
	const cluster = await kube.cluster()
	assert.equal(calls.length, 2)
	assert.deepEqual(calls[1].slice(0, 3), ['kubectl', 'get', 'nodes,deployments,statefulsets,daemonsets'])
	assert.ok(calls[1].includes('--all-namespaces'))
	assert.deepEqual(cluster.nodes.map((n) => n.name), ['alpha', 'bravo', 'charlie'])
	assert.deepEqual(cluster.nodes.find((n) => n.name === 'bravo'), {
		name: 'bravo',
		ready: false,
		roles: ['control-plane', 'etcd'],
		version: 'v1.37.0+k3s1',
		os: 'Omarchy',
		arch: 'amd64',
		address: '192.0.2.11',
		unschedulable: true,
	})
	assert.deepEqual(cluster.nodes.find((n) => n.name === 'alpha').roles, [])
	const byName = Object.fromEntries(cluster.workloads.map((w) => [w.name, w]))
	assert.deepEqual(byName['argocd-server'].images, ['ghcr.io/argoproj/argocd:v3.0.0'])
	assert.equal(byName['argocd-server'].ready, 1)
	assert.equal(byName['argocd-server'].desired, 1)
	assert.equal(byName['cilium-agent'].ready, 6)
	assert.equal(byName['cilium-agent'].desired, 6)
	assert.equal(byName['sleepy'].desired, 0)
	assert.equal(byName['media-db'].ready, 1)
	assert.equal(byName['media-db'].desired, 2)
	assert.equal(JSON.stringify(cluster).includes('secret-value'), false, 'annotations stay out of the answer')
	await kube.cluster()
	assert.equal(calls.length, 2, 'the cluster reading is cached for a few seconds')
})

test('a missing kubeconfig or kubectl hides the feature with a plain reason', async () => {
	const root = await mkdtemp(join(os.tmpdir(), 'modc-kube-empty-'))
	tempDirs.push(root)
	let called = 0
	const missingConfig = createKubernetes({home: root, env: {}, run: async () => (called++, '')})
	assert.equal((await missingConfig.status()).available, false)
	assert.match((await missingConfig.status()).reason, /No kubeconfig found/)
	assert.equal(called, 0)
	await assert.rejects(missingConfig.cluster(), /No kubeconfig found/)
	const {home} = await homeWithKubeconfig()
	const missingKubectl = createKubernetes({
		home,
		env: {},
		run: async () => {
			throw Object.assign(new Error('spawn kubectl ENOENT'), {code: 'ENOENT'})
		},
	})
	const status = await missingKubectl.status()
	assert.equal(status.available, false)
	assert.match(status.reason, /kubectl is not installed/)
})

test('KUBECONFIG is used when set, and a bad answer becomes a plain error', async () => {
	const {root, home} = await homeWithKubeconfig()
	const custom = join(root, 'cluster.conf')
	await writeFile(custom, 'apiVersion: v1\n')
	const base = async (cmd, args) => {
		if (args[0] === 'version') return JSON.stringify({clientVersion: {gitVersion: 'v1.37.3'}})
		throw Object.assign(new Error('Unable to connect to the server: dial tcp 192.0.2.12:6443: connect: connection refused'), {stderr: 'Unable to connect to the server: dial tcp 192.0.2.12:6443: connect: connection refused\n'})
	}
	const kube = createKubernetes({home, env: {KUBECONFIG: custom}, run: base})
	assert.deepEqual(await kube.status(), {available: true})
	await assert.rejects(kube.cluster(), (error) => {
		assert.match(error.message, /Can’t reach the Kubernetes cluster/)
		assert.equal(error.message.includes('192.0.2.12'), false)
		return true
	})
	const bad = createKubernetes({
		home,
		env: {},
		run: async (cmd, args) => (args[0] === 'version' ? '{}' : 'not json'),
	})
	await assert.rejects(bad.cluster(), /could not read/)
})

test('the tab model counts, filters, and describes nodes and workloads', () => {
	const cluster = {
		nodes: [
			{name: 'bravo', ready: true, roles: ['control-plane', 'etcd'], version: 'v1.37.0+k3s1', os: 'Omarchy', arch: 'amd64', address: '192.0.2.11', unschedulable: false},
			{name: 'delta', ready: false, roles: [], version: 'v1.37.3+k3s1', os: 'Arch Linux', arch: 'amd64', address: '192.0.2.22', unschedulable: false},
		],
		workloads: [
			{kind: 'Deployment', namespace: 'argocd', name: 'argocd-server', ready: 1, desired: 1, images: ['ghcr.io/argoproj/argocd:v3.0.0']},
			{kind: 'DaemonSet', namespace: 'kube-system', name: 'cilium-agent', ready: 5, desired: 6, images: ['quay.io/cilium/cilium:v1.16']},
			{kind: 'Deployment', namespace: 'default', name: 'sleepy', ready: 0, desired: 0, images: ['example/sleep:1']},
		],
	}
	assert.equal(nodeRoleLabel(cluster.nodes[0]), 'control-plane, etcd')
	assert.equal(nodeRoleLabel(cluster.nodes[1]), 'worker')
	assert.deepEqual(nodeStatus(cluster.nodes[0]), {kind: 'running', label: 'Ready'})
	assert.deepEqual(nodeStatus(cluster.nodes[1]), {kind: 'error', label: 'Not ready'})
	assert.equal(workloadReady(cluster.workloads[0]), true)
	assert.equal(workloadReady(cluster.workloads[1]), false)
	assert.equal(workloadReady(cluster.workloads[2]), false)
	assert.deepEqual(workloadStatus(cluster.workloads[1]), {kind: 'error', label: '5/6 ready'})
	assert.deepEqual(workloadStatus(cluster.workloads[2]), {kind: 'stopped', label: '0/0 ready'})
	assert.deepEqual(clusterCounts(cluster), {nodes: 2, nodesReady: 1, workloads: 3, workloadsReady: 1})
	const byOs = filterCluster(cluster, 'nodes', 'arch linux')
	assert.deepEqual(byOs.nodes.map((n) => n.name), ['delta'])
	assert.equal(byOs.workloads.length, 0)
	const byImage = filterCluster(cluster, 'workloads', 'cilium')
	assert.equal(byImage.nodes.length, 0)
	assert.deepEqual(byImage.workloads.map((w) => w.name), ['cilium-agent'])
	const byNamespace = filterCluster(cluster, 'all', 'ARGOCD')
	assert.deepEqual(byNamespace.nodes.map((n) => n.name), [])
	assert.deepEqual(byNamespace.workloads.map((w) => w.name), ['argocd-server'])
	const all = filterCluster(cluster, 'all', '')
	assert.equal(all.nodes.length, 2)
	assert.equal(all.workloads.length, 3)
})

test('the kubernetes queries are owner-only, exposed through the web server, and available to the assistant', async () => {
	assert.equal(ALLOWED['kubernetes.status'], 'query')
	assert.equal(ALLOWED['kubernetes.cluster'], 'query')
	assert.ok(toolsFor('owner').some((tool) => tool.name === 'kubernetes_cluster'))
	assert.equal(toolsFor('member').some((tool) => tool.name === 'kubernetes_cluster'), false)
	const {root, home} = await homeWithKubeconfig()
	const data = join(root, 'data')
	const accounts = await openAccounts(data)
	await accounts.createOwner({name: 'Chris', password: 'correct horse'})
	const state = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'))
	state.users.push({...state.users[0], userId: 'member', name: 'Pat', role: 'member'})
	await writeFile(join(data, 'accounts.json'), JSON.stringify(state, null, '\t'))
	const run = async (cmd, args) => (args[0] === 'version' ? '{}' : JSON.stringify(sampleList()))
	const server = await startOmarchyd({port: 0, dataDir: data, home, kubernetesOptions: {run, env: {}}, updaterOptions: {autoCheck: false, installerCheck: true}})
	const call = async (path, token) => {
		const res = await fetch(`${server.url}/trpc/${path}`, {headers: {authorization: `Bearer ${token}`}})
		return {status: res.status, body: await res.json()}
	}
	const login = async (userId) => {
		const res = await fetch(`${server.url}/trpc/user.loginNative`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({userId, password: 'correct horse', client: {id: 't'}})})
		const body = await res.json()
		assert.equal(res.status, 200)
		return body.result.data.accessToken
	}
	try {
		const owner = await login('owner')
		const member = await login('member')
		const status = await call('kubernetes.status', owner)
		assert.equal(status.status, 200)
		assert.deepEqual(status.body.result.data, {available: true})
		const cluster = await call('kubernetes.cluster', owner)
		assert.equal(cluster.status, 200)
		assert.equal(cluster.body.result.data.nodes.length, 3)
		assert.equal(cluster.body.result.data.workloads.length, 4)
		for (const path of ['kubernetes.status', 'kubernetes.cluster']) {
			const refused = await call(path, member)
			assert.equal(refused.status, 403)
		}
	} finally {
		await server.close()
	}
})
