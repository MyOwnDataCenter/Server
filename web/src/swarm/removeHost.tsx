import {lazy, Suspense, useSyncExternalStore} from 'react'

import type {Agent} from './Swarm'

let current: Agent | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
export const openRemoveComputer = (a: Agent | null) => ((current = a), emit())
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l))

const RemoveComputer = lazy(() => import('./Swarm').then((m) => ({default: m.RemoveComputer})))

export function RemoveComputerHost() {
	const a = useSyncExternalStore(subscribe, () => current)
	if (!a) return null
	return (
		<Suspense fallback={null}>
			<RemoveComputer key={a.id} a={a} onClose={() => openRemoveComputer(null)} />
		</Suspense>
	)
}
