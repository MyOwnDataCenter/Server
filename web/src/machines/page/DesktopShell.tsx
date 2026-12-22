import {createContext, useCallback, useContext, useMemo, type ReactNode} from 'react'

import type {FeatureId} from './features'

export type DrillId = FeatureId | 'services'

type DesktopShellApi = {
	mode: 'window' | 'flat'
	go: (id: DrillId) => void
}

const DesktopShellContext = createContext<DesktopShellApi | null>(null)

export function useDesktopShell(): DesktopShellApi | null {
	return useContext(DesktopShellContext)
}

export function DesktopShell({mode, onOpen, children}: {mode: 'window' | 'flat'; onOpen?: (id: DrillId) => void; children: ReactNode}) {
	const go = useCallback(
		(id: DrillId) => {
			if (mode === 'window' && onOpen) onOpen(id)
		},
		[mode, onOpen],
	)
	const api = useMemo(() => ({mode, go}), [mode, go])
	return <DesktopShellContext.Provider value={api}>{children}</DesktopShellContext.Provider>
}
