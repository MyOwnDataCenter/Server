import {lazy, Suspense} from 'react'

import type {FilesScope} from '../../fleet/filePlaces'
import {filesEmpty} from './sections'

const MachineFiles = lazy(() => import('../../screens/Files').then((m) => ({default: m.Files})))

export function FilesSection({name, stopped, scope, windowId}: {name: string; stopped: boolean; scope?: FilesScope; windowId: string}) {
	if (stopped) return <p className="quiet">{filesEmpty(name)}</p>
	if (!scope) return null
	return (
		<Suspense fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />}>
			<MachineFiles scope={scope} windowId={windowId} />
		</Suspense>
	)
}
