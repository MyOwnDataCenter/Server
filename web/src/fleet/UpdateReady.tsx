import {useEffect, useRef, useState} from 'react'

import {useUpdateReady, type UpdateReady} from '../data'
import {Icon} from '../icons'
import {Group, Row, haptic} from '../ui'

const FOCUS = 'modc-focus-update-card'
let focusPending = false

export function focusUpdateCard() {
	focusPending = true
	window.dispatchEvent(new Event(FOCUS))
}

export const updateFocusWanted = () => focusPending

export function useUpdateFocusAsk(onAsk: () => void, enabled = true) {
	const ask = useRef(onAsk)
	ask.current = onAsk
	useEffect(() => {
		if (!enabled) return
		if (focusPending) ask.current()
		const on = () => ask.current()
		window.addEventListener(FOCUS, on)
		return () => window.removeEventListener(FOCUS, on)
	}, [enabled])
}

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
	const ref = useRef<HTMLDivElement>(null)
	const [flash, setFlash] = useState(false)
	useUpdateFocusAsk(() => {
		focusPending = false
		setFlash(true)
		window.setTimeout(() => {
			const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
			ref.current?.scrollIntoView({behavior: reduce ? 'auto' : 'smooth', block: 'center'})
		}, 120)
	})
	useEffect(() => {
		if (!flash) return
		const timer = window.setTimeout(() => setFlash(false), 2600)
		return () => window.clearTimeout(timer)
	}, [flash])
	return (
		<div ref={ref} className={flash ? 'update-card-wrap is-flash' : 'update-card-wrap'}>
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
		</div>
	)
}

export function UpdateReadyNote({onOpen}: {onOpen?: () => void}) {
	const ready = useUpdateReady()
	const data = ready.data
	if (!data || data.answer === 'ready') return null
	const title = data.answer === 'not-ready' ? 'Not ready to update' : 'Check before you update'
	const detail = data.reasons[0] ?? (data.missing[0] ? `${data.missing[0]} was not checked.` : '')
	const body = (
		<>
			<Icon name="alert" size={18} />
			<span>
				<b style={{fontWeight: 600}}>{title}.</b> {detail}
			</span>
		</>
	)
	if (!onOpen)
		return (
			<div className="error" role="alert">
				{body}
			</div>
		)
	return (
		<div role="alert">
			<button
				type="button"
				className="error update-note-btn"
				onClick={() => {
					haptic(6)
					focusUpdateCard()
					onOpen()
				}}
			>
				{body}
				<Icon name="chevron" size={18} className="update-note-chev" />
			</button>
		</div>
	)
}
