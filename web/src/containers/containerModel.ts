import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {containerDownloadLabel} from '../fleet/machineManagerLogic'
import {useToast} from '../ui'

export type ContainerStatus = {available: true; version: string | null} | {available: false; reason: string; setupCommand: string; containersAllowed?: boolean}
export type Container = {
	name: string
	status: string
	os: string
	release: string
	description: string
	cpus: number | null
	cpuAllowance: number | null
	cpuPriority: number | null
	memory: string | null
	swap: boolean
	disk: string | null
	memoryUsedGiB: number | null
	addresses: {family: string; address: string}[]
	ports: {protocol: 'tcp' | 'udp'; hostPort: number; containerPort: number | null}[]
	snapshots: {name: string; createdAt: string | null}[]
	autostart: boolean
	bootOrder: number
	bootDelay: number
	protected: boolean
	notes: string
	tags: string[]
	job: string | null
	error: string | null
	from?: string | null
	// Not in Incus yet: being created, cloned or restored (or that failed).
	pending?: boolean
	progress?: string | null
	startedAt?: string | null
	nixos?: boolean
	hostId?: string
}
export type Distro = {os: string; name: string; releases: {alias: string; release: string; description: string}[]}
export type Template = {alias: string; name: string; os: string; release: string; size: number; from: string}
export type Backup = {file: string; name: string; createdAt: string; size: number}
export type Stats = Record<string, {cpu: number[]; rxKBs: number[]; txKBs: number[]; t?: number[]; memPct?: Array<number | null>; diskPct?: Array<number | null>}>
const OS_COLOR: Record<string, string> = {
	debian: '#d70a53',
	ubuntu: '#e95420',
	alpine: '#0d597f',
	archlinux: '#1793d1',
	fedora: '#3c6eb4',
	rockylinux: '#10b981',
	almalinux: '#0f4266',
	centos: '#a14f8c',
	opensuse: '#73ba25',
	devuan: '#5c5c7a',
	gentoo: '#54487a',
	nixos: '#5277c3',
}
export const osColor = (os: string) => OS_COLOR[os] ?? '#4b5563'
const OS_NAME: Record<string, string> = {archlinux: 'Arch Linux', rockylinux: 'Rocky Linux', almalinux: 'AlmaLinux', centos: 'CentOS Stream', opensuse: 'openSUSE', nixos: 'NixOS'}
export const osLabel = (c: {os: string; release: string}) => [OS_NAME[c.os] ?? (c.os ? c.os[0].toUpperCase() + c.os.slice(1) : ''), c.release].filter(Boolean).join(' ')
export const bytes = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
export const plain = (e: Error) => e.message.replace(/^[A-Z_]+: /, '')

/** Machine reach for a system container: Online / Offline / Paused, same words as other machines. */
export function containerPill(c: Pick<Container, 'status' | 'job' | 'progress'>): {kind: 'running' | 'stopped' | 'busy' | 'error'; label: string} {
	const download = containerDownloadLabel(c.progress)
	if (download) return {kind: 'busy', label: download}
	if (c.job) return {kind: 'busy', label: c.job}
	const s = c.status
	if (s === 'running') return {kind: 'running', label: 'Online'}
	if (s === 'stopped') return {kind: 'stopped', label: 'Offline'}
	if (['creating', 'cloning', 'restoring', 'starting', 'stopping'].includes(s)) return {kind: 'busy', label: s.charAt(0).toUpperCase() + s.slice(1)}
	if (s === 'frozen') return {kind: 'stopped', label: 'Paused'}
	return {kind: 'error', label: s === 'error' ? 'Failed' : s}
}

export function containerState(c: Pick<Container, 'status'>): string {
	if (c.status === 'frozen') return 'frozen'
	if (c.status === 'running') return 'running'
	if (['creating', 'cloning', 'restoring', 'starting', 'stopping', 'error'].includes(c.status)) return c.status
	return 'stopped'
}


export function useContainerStatus(enabled = true) {
	return useQuery({
		queryKey: ['containers.status'],
		queryFn: () => query<ContainerStatus>('containers.status'),
		retry: false,
		enabled,
		staleTime: 60_000,
		// While containers aren't set up, check every few seconds so the page moves on by itself
		// as soon as machines-add-lxc finishes.
		refetchInterval: (q) => (q.state.data && !q.state.data.available ? 5000 : false),
	})
}
export function useContainers(enabled: boolean) {
	return useQuery({
		queryKey: ['containers.list'],
		queryFn: () => query<Container[]>('containers.list'),
		enabled,
		refetchInterval: (q) => ((q.state.data ?? []).some((c) => containerPill(c).kind === 'busy') ? 2000 : 8000),
	})
}

export function useContainerAction() {
	const qc = useQueryClient()
	const toast = useToast()
	return useMutation({
		mutationFn: (a: {path: string; input: unknown; done?: string}) => mutate(a.path, a.input),
		onSuccess: (_r, a) => a.done && toast(a.done),
		onError: (e: Error) => !/STOP_TIMED_OUT/.test(e.message) && toast(plain(e), true),
		onSettled: (_r, _e, a) => {
			qc.invalidateQueries({queryKey: ['containers.list']})
			if (/Template/.test(a.path) || a.path === 'containers.create') qc.invalidateQueries({queryKey: ['containers.templates']})
			if (/ackup/.test(a.path)) qc.invalidateQueries({queryKey: ['containers.backups']})
			if (a.path === 'containers.installConnector') qc.invalidateQueries({queryKey: ['swarm.list']})
		},
	})
}
