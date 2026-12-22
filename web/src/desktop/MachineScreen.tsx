import {lazy, Suspense, type ReactNode} from 'react'

import type {Machine} from '../api'

const Console = lazy(() => import('../Console').then((m) => ({default: m.Console})))

export function MachineScreen({machine, onClose, overSheet = false, fallback = null}: {machine: Machine; onClose: () => void; overSheet?: boolean; fallback?: ReactNode}) {
	return (
		<Suspense fallback={fallback}>
			<Console machine={machine} onClose={onClose} overSheet={overSheet} />
		</Suspense>
	)
}
