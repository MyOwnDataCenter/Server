import {NetworkMap} from '../network/NetworkMap'

export function Network({onBack}: {onBack?: () => void}) {
	return <NetworkMap onBack={onBack} />
}
