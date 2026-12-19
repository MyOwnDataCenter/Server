import {createContext, useContext} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {
	ApiError,
	mutate,
	query,
	type Bootstrap,
	type InstallReview,
	type Machine,
	type Registry,
	type SystemStats,
	type User,
	type UserApp,
} from './api'
import {OFFLINE_ACTION_MESSAGE, isBrowserOnline} from './connection'
import type {PostureSummary} from './fleet/statView'
import {isOwner} from './isOwner'
import {browserMs, resolvePace, type BrowserKey, type PaceSnapshot} from './pollPace'
import {applyOptimisticAppState, rollbackOptimisticAppState} from './optimisticApps'
import {isAppBusy, useToast} from './ui'

export const BootstrapContext = createContext<Bootstrap | null>(null)
export const useBootstrap = () => useContext(BootstrapContext)!

export function useApps() {
	return useQuery({
		queryKey: ['apps.list'],
		queryFn: () => query<UserApp[]>('apps.list'),
		// Poll fast while anything is installing/starting/stopping so progress feels live.
		refetchInterval: (q) => ((q.state.data ?? []).some((a) => isAppBusy(a.state)) ? 1500 : 6000),
	})
}
export const useUpdates = () =>
	useQuery({queryKey: ['apps.updates'], queryFn: () => query<{id: string; version: string}[]>('apps.updates'), refetchInterval: 5 * 60_000})
export const useUser = () => useQuery({queryKey: ['user.get'], queryFn: () => query<User>('user.get'), staleTime: 5 * 60_000})

export function usePaceSnapshot() {
	return useQuery({
		queryKey: ['system.pollPace'],
		queryFn: () => query<PaceSnapshot>('system.pollPace'),
		refetchInterval: 60_000,
		staleTime: 15_000,
	})
}

export type UpdateReady = {answer: 'ready' | 'check' | 'not-ready'; reasons: string[]; missing: string[]}

/** Whether this server is ready for an operating-system update. Owner only. */
export function useUpdateReady() {
	const owner = isOwner(useUser().data)
	return useQuery({
		queryKey: ['system.updateReady'],
		queryFn: () => query<UpdateReady>('system.updateReady', undefined, {timeoutMs: 75_000}),
		enabled: owner,
		retry: false,
		staleTime: 60_000,
		refetchInterval: owner ? 5 * 60_000 : false,
	})
}

/** The machine tab order for this whole server. Null means the default order. */
export function useMachineTabs() {
	return useQuery({
		queryKey: ['system.machineTabs'],
		queryFn: () => query<{order: string[] | null; damaged: boolean}>('system.machineTabs'),
		staleTime: 30_000,
	})
}

/** The keyboard layout of this server's Desktop. `keys` is how a phone types each character, null for US.
 *  A desktop stream does not read this. Saving a layout invalidates it so the next read is not stuck for this minute. */
export function useKeyboardLayout() {
	return useQuery({
		queryKey: ['system.keyboardLayout'],
		queryFn: () => query<{layout: string; inUse: string; damaged: boolean; keys: Record<string, number[]> | null}>('system.keyboardLayout'),
		staleTime: 60_000,
	})
}

/** Until the pace has loaded, callers keep today’s Normal interval. */
export function usePaceInterval(scope: 'server' | 'list' | string, key: BrowserKey, fallback: number): number {
	const snap = usePaceSnapshot().data
	if (!snap) return fallback
	const level = scope === 'list' ? snap.listLevel : scope === 'server' ? resolvePace(snap.level, snap.overrides.server ?? null) : resolvePace(snap.level, snap.overrides[scope] ?? null)
	return browserMs(snap, level, key)
}

const statsQuery = {
	queryKey: ['system.stats'] as const,
	queryFn: () => query<SystemStats>('system.stats'),
}
function useSystemStats<T>(select: (s: SystemStats) => T) {
	const refetchInterval = usePaceInterval('server', 'stats', 3_000)
	return useQuery({...statsQuery, refetchInterval, select})
}
export const useCpu = () => useSystemStats((s) => s.cpu)
export const useMemory = () => useSystemStats((s) => s.memory)
export const useDisk = () => useSystemStats((s) => s.disk)
export const useTemp = () => useSystemStats((s) => s.temp)
export const useGpus = () => useSystemStats((s) => s.gpu)
export const useCpuPower = () => useSystemStats((s) => s.cpuPower ?? null)
export const useBattery = () => useSystemStats((s) => s.battery)
export const useUptime = () => useSystemStats((s) => s.uptime)
export const useSystemNet = () => useSystemStats((s) => s.net ?? null)
/** This server's restart, failed-service and listening-port readings. The owner's only, so a member's browser never asks. */
export const useServerPosture = () => {
	const owner = isOwner(useUser().data)
	return useQuery({queryKey: ['system.posture'], queryFn: () => query<PostureSummary>('system.posture'), enabled: owner, refetchInterval: 60_000, staleTime: 30_000})
}
export const useNotifications = () =>
	useQuery({queryKey: ['notifications.get'], queryFn: () => query<string[]>('notifications.get'), refetchInterval: 30_000})
const MACHINE_STEADY = ['running', 'stopped', 'error', 'suspended', 'hibernated']
export const useMachines = () => {
	const steady = usePaceInterval('list', 'machines', 8_000)
	return useQuery({
		queryKey: ['machines.list'],
		queryFn: () => query<Machine[]>('machines.list'),
		refetchInterval: (q) => ((q.state.data ?? []).some((m) => !MACHINE_STEADY.includes(m.state)) ? 2_000 : steady),
	})
}
export const useRegistry = (enabled = true) =>
	useQuery({queryKey: ['appStore.registry'], queryFn: () => query<Registry>('appStore.registry'), staleTime: 10 * 60_000, enabled})
export const useInstallReview = (appId: string | null, folders: {appId: string; id: string; path: string}[] = [], target?: string | null) =>
	useQuery({
		queryKey: ['apps.installReview', appId, folders, target ?? ''],
		queryFn: () => query<InstallReview>('apps.installReview', {appId, ...(folders.length ? {folders} : {}), ...(target && target !== 'server' ? {target} : {})}),
		enabled: !!appId,
		retry: false,
		// Keep this app's last review while the next folder path is checked. Clearing it
		// unmounts the path field, so focus leaves the box on every key.
		placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === appId && previousQuery?.queryKey[3] === (target ?? '') ? previous : undefined),
		// Waiting for a one-time setup you run in a terminal: notice as soon as it's done.
		refetchInterval: (q) => (q.state.data?.setup?.length ? 3000 : false),
	})

// Run an omarchyd mutation with optimistic state, a toast, and a refresh.
export function useAction() {
	const qc = useQueryClient()
	const toast = useToast()
	return useMutation({
		networkMode: 'always',
		mutationFn: async (a: {path: string; input?: unknown; optimistic?: {appId: string; state: UserApp['state']}; adding?: Pick<UserApp, 'id' | 'name' | 'icon'>[]; done?: string}) => {
			if (!isBrowserOnline()) throw new ApiError(OFFLINE_ACTION_MESSAGE, 'OFFLINE', 0)
			return mutate(a.path, a.input)
		},
		onMutate: (a) => (a.optimistic ? applyOptimisticAppState(qc, a.optimistic) : undefined),
		onSuccess: (_, a) => {
			// A new install shows (installing) right away, everywhere the app list is shown, even
			// before the list is fetched again.
			if (a.adding?.length)
				qc.setQueryData<UserApp[]>(['apps.list'], (apps = []) => [
					...apps,
					...a.adding!.filter((n) => !apps.some((x) => x.id === n.id)).map((n) => ({path: '', ...n, state: 'installing', progress: 0}) as UserApp),
				])
			if (a.done) toast(a.done)
		},
		onError: (error: Error, _a, ctx) => {
			rollbackOptimisticAppState(qc, ctx)
			toast(error.message, true)
		},
		onSettled: (_, __, a) => {
			const domain = a.path.split('.')[0]
			if (domain === 'apps') {
				qc.invalidateQueries({queryKey: ['apps.list']})
				qc.invalidateQueries({queryKey: ['apps.updates']})
			}
			if (domain === 'machines') {
				qc.invalidateQueries({queryKey: ['machines.list']})
				if (a.path === 'machines.attachUsb' || a.path === 'machines.detachUsb') qc.invalidateQueries({queryKey: ['machines.hostUsb']})
			}
			if (domain === 'usb') qc.invalidateQueries({queryKey: ['usb.list']})
			if (domain === 'notifications') qc.invalidateQueries({queryKey: ['notifications.get']})
		},
	})
}

export {appUrl} from './appUrl'
