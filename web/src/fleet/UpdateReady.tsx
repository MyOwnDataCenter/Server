import {useUpdateReady, type UpdateReady} from '../data'
import {Icon} from '../icons'
import {Group, Row} from '../ui'

const TITLE: Record<UpdateReady['answer'], string> = {
	ready: 'Ready',
	check: 'Check first',
	'not-ready': 'Not ready',
}

export function UpdateReadyCard() {
	const ready = useUpdateReady()
	const data = ready.data
	const label = data ? TITLE[data.answer] : ready.isError ? 'Couldn’t check' : 'Checking…'
	const color = data?.answer === 'not-ready' ? 'var(--red)' : data?.answer === 'ready' ? 'var(--green)' : 'var(--accent)'
	const icon = data?.answer === 'not-ready' ? 'alert' : data?.answer === 'ready' ? 'check' : 'update'
	return (
		<Group title="System update" footer={data?.missing.length ? `Not checked: ${data.missing.join(', ')}.` : undefined}>
			<Row icon={icon} color={color} label={label} value="Operating system" />
			{data?.reasons.map((reason) => (
				<div key={reason} className="row static">
					<span className="main">
						<span>{reason}</span>
					</span>
				</div>
			))}
		</Group>
	)
}

/** One line on Home when this server should not be updated yet. */
export function UpdateReadyNote() {
	const ready = useUpdateReady()
	const data = ready.data
	if (!data || data.answer === 'ready' || (data.answer === 'check' && data.reasons.length === 0)) return null
	const title = data.answer === 'not-ready' ? 'Not ready to update' : 'Check before you update'
	const detail = data.reasons[0] ?? (data.missing[0] ? `${data.missing[0]} was not checked.` : '')
	return (
		<div className="error" role="status">
			<Icon name="alert" size={18} />
			<span>
				<b style={{fontWeight: 600}}>{title}.</b> {detail}
			</span>
		</div>
	)
}
