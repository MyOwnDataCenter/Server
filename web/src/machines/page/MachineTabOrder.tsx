import {useEffect, useState} from 'react'

import {useMachineTabs, useUser} from '../../data'
import {Icon} from '../../icons'
import {isOwner} from '../../isOwner'
import {useSave} from '../../screens/formSheet'
import {Group, haptic} from '../../ui'
import {FEATURE_ORDER, FEATURES, tabOrder, type FeatureId} from './features'

export function MachineTabOrder() {
	const user = useUser()
	const saved = useMachineTabs()
	const save = useSave()
	const [draft, setDraft] = useState<FeatureId[] | null>(null)
	const serverOrder = saved.data ? tabOrder(saved.data.order) : null
	const serverKey = saved.data ? JSON.stringify(saved.data.order) : ''
	useEffect(() => {
		if (!draft || !serverOrder) return
		if (draft.length === serverOrder.length && draft.every((tab, i) => tab === serverOrder[i])) setDraft(null)
	}, [draft, serverKey, serverOrder])
	if (!isOwner(user.data) || !saved.data || !serverOrder) return null
	const order = draft ?? serverOrder
	const move = (id: FeatureId, by: -1 | 1) => {
		const from = order.indexOf(id)
		const to = from + by
		if (to < 0 || to >= order.length) return
		const next = [...order]
		const [item] = next.splice(from, 1)
		next.splice(to, 0, item)
		const same = next.every((tab, i) => tab === FEATURE_ORDER[i])
		haptic(6)
		setDraft(next)
		void save.mutateAsync({path: 'system.setMachineTabs', input: {order: same ? null : next}, done: 'Tab order saved', refresh: ['system.machineTabs']}).catch(() => setDraft(null))
	}
	return (
		<Group title="Machine tabs" footer={saved.data.damaged ? 'The saved order could not be read, so the usual order is shown. This order is for the whole server. A machine shows the tabs it has, in this order.' : 'This order is for the whole server. A machine shows the tabs it has, in this order.'}>
			{order.map((id, i) => (
				<div className="row static" key={id}>
					<span className="main">
						<b style={{fontWeight: 550}}>{FEATURES[id].label}</b>
					</span>
					<button type="button" className="icon-btn" aria-label={`Move ${FEATURES[id].label} up`} disabled={i === 0 || save.isPending} onClick={() => move(id, -1)}>
						<Icon name="chevron-up" size={18} />
					</button>
					<button type="button" className="icon-btn" aria-label={`Move ${FEATURES[id].label} down`} disabled={i === order.length - 1 || save.isPending} onClick={() => move(id, 1)}>
						<Icon name="chevron-down" size={18} />
					</button>
				</div>
			))}
		</Group>
	)
}
