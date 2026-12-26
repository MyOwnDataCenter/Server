// What the Optimize sheet shows for a plan: the before and after lines, and where each move stands.

import type {PlanLoad, PlanMove} from './optimize.ts'

type ListedVm = {id: string; hostId?: string}
type ListedContainer = {name: string; hostId?: string; job: string | null; pending?: boolean}

const pct = (x: number | null) => (x == null ? '–' : `${Math.round(x * 100)}%`)

function change(label: string, before: number | null, after: number | null) {
	if (before == null && after == null) return null
	return `${label} ${pct(before)} → ${pct(after)}`
}

export function loadLines(before: PlanLoad, after: PlanLoad): string[] {
	const lines = [change('Memory', before.mem, after.mem), change('CPU', before.cpu, after.cpu)].filter((x): x is string => !!x)
	return lines.length ? lines : ['–']
}

/**
 * Where a suggested move stands now. A VM is moved once the list says it runs there (a VM moving shows
 * its progress in Move). A container is moved once it's on the new computer, gone from the old one,
 * and nothing is still being done to it. Started (Move said so) or with a job on it, it's moving.
 */
/** The key a started move is remembered by in the sheet. */
export const moveKey = (m: Pick<PlanMove, 'kind' | 'id' | 'from'>) => `${m.kind}:${m.from}:${m.id}`
export function moveStatus(m: Pick<PlanMove, 'kind' | 'id' | 'from' | 'to'>, machines: readonly ListedVm[], containers: readonly ListedContainer[], started = false): 'todo' | 'moving' | 'moved' {
	const at = (hostId?: string) => hostId || 'server'
	if (m.kind === 'vm') {
		const vm = machines.find((x) => x.id === m.id)
		if (vm && at(vm.hostId) === m.to) return 'moved'
		return started ? 'moving' : 'todo'
	}
	const there = containers.find((c) => c.name === m.id && at(c.hostId) === m.to)
	const left = containers.find((c) => c.name === m.id && at(c.hostId) === m.from)
	if (there && !left && !there.job && !there.pending) return 'moved'
	return started || left?.job || there?.job ? 'moving' : 'todo'
}
