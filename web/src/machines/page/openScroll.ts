import {useRef} from 'react'

import {latchedSection, type FeatureId} from './features.ts'

/** Opening a machine page starts at the top. Choosing another tab keeps the scroll where it is. */
export function keepPageAtTop(opening: boolean, port: {scrollTop: number} | null): void {
	if (opening && port) port.scrollTop = 0
}

/** The first tab shown for this machine stays until the person picks another. */
export function useOpenedSection(machineKey: string, tabs: readonly FeatureId[], picked: FeatureId | null): FeatureId {
	const state = useRef({key: '', held: null as FeatureId | null})
	if (state.current.key !== machineKey) state.current = {key: machineKey, held: null}
	const section = latchedSection(tabs, picked, state.current.held)
	if (picked && tabs.includes(picked)) state.current.held = picked
	else if (tabs.length && !(state.current.held && tabs.includes(state.current.held))) state.current.held = section
	return section
}
