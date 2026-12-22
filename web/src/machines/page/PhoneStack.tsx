import {createContext, useCallback, useContext, useState, type ReactNode} from 'react'

import {Icon} from '../../icons'
import {Sheet, haptic} from '../../ui'

type PhoneStackApi = {
	push: (panel: ReactNode) => void
	pop: () => void
}

const PhoneStackContext = createContext<PhoneStackApi | null>(null)

export function usePhoneStack(): PhoneStackApi | null {
	return useContext(PhoneStackContext)
}

export function PhoneStack({children, onBack, label = 'Machine', covered = false}: {children: ReactNode; onBack: () => void; label?: string; covered?: boolean}) {
	const [stack, setStack] = useState<ReactNode[]>([])
	const push = useCallback(function push(panel: ReactNode) {
		setStack((prev) => [...prev, panel])
	}, [])
	const pop = useCallback(() => {
		setStack((prev) => prev.slice(0, -1))
	}, [])
	const back = () => {
		haptic(6)
		if (stack.length === 0) onBack()
		else pop()
	}
	const top = stack.length > 0 ? stack[stack.length - 1] : children
	return (
		<PhoneStackContext.Provider value={{push, pop}}>
			<Sheet open onClose={back} label={label} tall parked={covered}>
				<div className="sheet-drag" style={{display: 'flex', alignItems: 'center', minHeight: 44}}>
					<button type="button" className="round-btn" aria-label="Back" onClick={back}>
						<Icon name="back" size={18} />
					</button>
				</div>
				{top}
			</Sheet>
		</PhoneStackContext.Provider>
	)
}
