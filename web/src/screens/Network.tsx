import {NetworkMap} from '../network/NetworkMap'

export function Network({onBack, onOpenMachines}: {onBack?: () => void; onOpenMachines?: () => void}) {
	return <NetworkMap onBack={onBack} onOpenMachines={onOpenMachines} />
}
