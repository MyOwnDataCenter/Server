import {useCallback, type ReactNode} from 'react'

import {useDesktopShell, type DrillId} from './DesktopShell'
import {usePhoneStack} from './PhoneStack'

export function useSectionPlace() {
	const phone = usePhoneStack()
	const shell = useDesktopShell()
	return useCallback(
		(id: DrillId, panel: ReactNode, showInline: () => void) => {
			if (phone) {
				phone.push(panel)
				return
			}
			if (shell?.mode === 'window') {
				shell.go(id)
				return
			}
			showInline()
		},
		[phone, shell],
	)
}
