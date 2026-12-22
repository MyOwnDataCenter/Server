
import type {ManagerKind} from './machineManagerLogic.ts'

export function supportsDirectTerminal(input: {kind: ManagerKind; granted: boolean; serverShell: boolean}): boolean {
	if (input.kind === 'server') return input.serverShell
	return input.granted
}

export type ForEachPass = {ids: readonly string[]; done: readonly string[]}

export function startForEach(ids: readonly string[]): ForEachPass {
	return {ids: [...ids], done: []}
}

export function completeMachine(pass: ForEachPass, id: string): ForEachPass {
	if (!pass.ids.includes(id) || pass.done.includes(id)) return pass
	return {ids: pass.ids, done: [...pass.done, id]}
}

export function forEachCounts(pass: ForEachPass): {done: number; total: number} {
	const done = new Set(pass.done)
	return {done: pass.ids.filter((id) => done.has(id)).length, total: pass.ids.length}
}

export function forEachFinished(pass: ForEachPass): boolean {
	const {done, total} = forEachCounts(pass)
	return total > 0 && done === total
}

export function forEachShown(pass: ForEachPass, present: readonly string[]): string[] {
	const have = new Set(present)
	const done = new Set(pass.done)
	return pass.ids.filter((id) => have.has(id) && !done.has(id))
}
