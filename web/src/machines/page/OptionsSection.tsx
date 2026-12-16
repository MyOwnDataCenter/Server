// Options groups, in one order. A group is omitted when its prop is absent.
import {useEffect, useState, type ReactNode} from 'react'

import {Group, Row, Switch, haptic} from '../../ui'

export type OptionsSectionProps = {
	autostart?: {
		on: boolean
		order: string
		delay: string
		hint: string
		orderHint?: string
		delayLabel?: string
		disabled?: boolean
		onToggle: (on: boolean) => void
		onSaveOrder: (order: string, delay: string) => void
		/** The longest order the server accepts. A virtual machine is 999. A container is 100. */
		orderMax?: number
		/** The longest delay, in seconds. Both kinds accept 600. */
		delayMax?: number
		extra?: ReactNode
	}
	notes?: {value: string; tags?: string; name?: string; placeholder?: string; tagsHint?: string; disabled?: boolean; onSave: (value: string, tags?: string) => void; onRename?: (name: string) => void}
	place?: {name: string; lat: string; lon: string; disabled?: boolean; onSave: (value: {name: string; lat: string; lon: string}) => void}
	linkSpeed?: {megabits: string; disabled?: boolean; onSave: (megabits: string) => void}
	signing?: {password: string; running: boolean; busy?: boolean; onPassword: (password: string) => void; onSet: () => void}
	protection?: {on: boolean; note?: string; disabled?: boolean; onToggle: (on: boolean) => void}
	copies?: {onClone: () => void; onMove: () => void; onTemplate?: () => void; cloneSub?: string; moveSub?: string; templateSub?: string; cloneDisabled?: boolean; moveDisabled?: boolean; templateDisabled?: boolean; form?: ReactNode}
	/** Push to network (a virtual machine): drawn after Copies, before Delete. */
	network?: ReactNode
	deleteMachine?: {label: string; disabled: boolean; onDelete: () => void}
}

export function OptionsSection({notes, place, linkSpeed, autostart, signing, protection, copies, network, deleteMachine}: OptionsSectionProps) {
	const [noteValue, setNoteValue] = useState(notes?.value ?? '')
	const [noteTags, setNoteTags] = useState(notes?.tags ?? '')
	const [nameValue, setNameValue] = useState(notes?.name ?? '')
	const [placeName, setPlaceName] = useState(place?.name ?? '')
	const [placeLat, setPlaceLat] = useState(place?.lat ?? '')
	const [placeLon, setPlaceLon] = useState(place?.lon ?? '')
	const [megabits, setMegabits] = useState(linkSpeed?.megabits ?? '')
	const [order, setOrder] = useState(autostart?.order ?? '')
	const [delay, setDelay] = useState(autostart?.delay ?? '')
	useEffect(() => setNoteValue(notes?.value ?? ''), [notes?.value])
	useEffect(() => setNoteTags(notes?.tags ?? ''), [notes?.tags])
	useEffect(() => setNameValue(notes?.name ?? ''), [notes?.name])
	useEffect(() => setPlaceName(place?.name ?? ''), [place?.name])
	useEffect(() => setPlaceLat(place?.lat ?? ''), [place?.lat])
	useEffect(() => setPlaceLon(place?.lon ?? ''), [place?.lon])
	useEffect(() => setMegabits(linkSpeed?.megabits ?? ''), [linkSpeed?.megabits])
	useEffect(() => setOrder(autostart?.order ?? ''), [autostart?.order])
	useEffect(() => setDelay(autostart?.delay ?? ''), [autostart?.delay])
	const showTags = !!notes && typeof notes.tags === 'string'
	const showName = !!notes && typeof notes.name === 'string' && !!notes.onRename
	const orderMax = autostart?.orderMax ?? 999
	const delayMax = autostart?.delayMax ?? 600
	const digits = (value: string, max: number) => {
		const raw = value.replace(/\D/g, '')
		if (raw === '') return ''
		return String(Math.min(max, Number(raw)))
	}
	return (
		<div className="machine-options" style={{display: 'grid', gap: 18, minWidth: 0}}>
			{notes && (
				<Group title="Notes">
					{showName && (
						<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
							<span>Name</span>
							<input className="field" aria-label="Name" value={nameValue} maxLength={64} onChange={(e) => setNameValue(e.target.value)} />
							<div>
								<button type="button" className="btn small" disabled={notes.disabled || !nameValue.trim() || nameValue === notes.name} onClick={() => notes.onRename?.(nameValue.trim())}>
									Save
								</button>
							</div>
						</label>
					)}
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px'}}>
						<span>Notes</span>
						<textarea className="field mx-textarea" aria-label="Notes" placeholder={notes.placeholder} value={noteValue} maxLength={8000} onChange={(e) => setNoteValue(e.target.value)} />
					</label>
					{showTags && (
						<label className="mx-field" style={{display: 'grid', gap: 6, padding: '0 12px 8px'}}>
							<span>Tags</span>
							<input className="field" aria-label="Tags" value={noteTags} onChange={(e) => setNoteTags(e.target.value)} />
							{notes.tagsHint ? <span className="hint">{notes.tagsHint}</span> : null}
						</label>
					)}
					<div style={{padding: '0 12px 12px'}}>
						<button type="button" className="btn small" disabled={notes.disabled} onClick={() => notes.onSave(noteValue, showTags ? noteTags : undefined)}>
							Save
						</button>
					</div>
				</Group>
			)}
			{place && (
				<Group title="Place">
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
						<span>Name</span>
						<input className="field" aria-label="Name" value={placeName} maxLength={80} onChange={(e) => setPlaceName(e.target.value)} />
					</label>
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
						<span>Latitude</span>
						<input className="field" aria-label="Latitude" value={placeLat} inputMode="decimal" onChange={(e) => setPlaceLat(e.target.value)} />
					</label>
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
						<span>Longitude</span>
						<input className="field" aria-label="Longitude" value={placeLon} inputMode="decimal" onChange={(e) => setPlaceLon(e.target.value)} />
					</label>
					<div style={{padding: '8px 12px 12px'}}>
						<button type="button" className="btn small" disabled={place.disabled} onClick={() => place.onSave({name: placeName, lat: placeLat, lon: placeLon})}>
							Save
						</button>
					</div>
				</Group>
			)}
			{linkSpeed && (
				<Group title="Link speed">
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
						<span>Megabits</span>
						<input className="field" aria-label="Megabits" value={megabits} inputMode="numeric" onChange={(e) => setMegabits(e.target.value)} />
					</label>
					<div style={{padding: '8px 12px 12px'}}>
						<button type="button" className="btn small" disabled={linkSpeed.disabled} onClick={() => linkSpeed.onSave(megabits)}>
							Save
						</button>
					</div>
				</Group>
			)}
			{autostart && (
				<Group title="Start at boot" footer={autostart.hint}>
					<div className="row static" style={{minHeight: 56}}>
						<span className="main">
							<b style={{fontWeight: 550}}>Start at boot</b>
						</span>
						<Switch label="Start at boot" on={autostart.on} disabled={autostart.disabled} onChange={autostart.onToggle} />
					</div>
					{autostart.on && (
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px 12px', alignItems: 'end'}}>
							<label style={{flex: '1 1 120px', minWidth: 0}}>
								<span>Order</span>
								<input className="field" aria-label="Order" value={order} onChange={(e) => setOrder(digits(e.target.value, orderMax))} inputMode="numeric" />
								{autostart.orderHint ? <span className="hint">{autostart.orderHint}</span> : null}
							</label>
							<label style={{flex: '1 1 120px', minWidth: 0}}>
								<span>{autostart.delayLabel ?? 'Delay'}</span>
								<input className="field" aria-label={autostart.delayLabel ?? 'Delay'} value={delay} onChange={(e) => setDelay(digits(e.target.value, delayMax))} inputMode="numeric" />
							</label>
							<button type="button" className="btn small" disabled={autostart.disabled} onClick={() => autostart.onSaveOrder(digits(order, orderMax), digits(delay, delayMax))}>
								Save
							</button>
						</div>
					)}
					{autostart.extra}
				</Group>
			)}
			{signing && (
				<Group title="Signing in" footer="Terminal on this container is its own login. Sign in there as root with the password set here.">
					<label className="mx-field" style={{display: 'grid', gap: 6, padding: '8px 12px 0'}}>
						<span>Root password</span>
						<input className="field" type="password" aria-label="Root password" placeholder="8 characters or more" value={signing.password} onChange={(e) => signing.onPassword(e.target.value)} />
					</label>
					<div style={{padding: '8px 12px 12px'}}>
						<button type="button" className="btn small" disabled={signing.busy || !signing.running || signing.password.length < 8} onClick={() => (haptic(6), signing.onSet())}>
							Set
						</button>
					</div>
				</Group>
			)}
			{protection && (
				<Group title="Protection">
					<div className="row static" style={{minHeight: 56}}>
						<span className="main">
							<b style={{fontWeight: 550}}>Protect from deleting</b>
							{protection.note ? <span>{protection.note}</span> : null}
						</span>
						<Switch label="Protect from deleting" on={protection.on} disabled={protection.disabled} onChange={protection.onToggle} />
					</div>
				</Group>
			)}
			{copies && (
				<Group title="Copies">
					<Row icon="copy" label="Clone" sub={copies.cloneSub} disabled={copies.cloneDisabled} onClick={() => (haptic(6), copies.onClone())} />
					<Row icon="share" label="Move to…" sub={copies.moveSub} disabled={copies.moveDisabled} onClick={() => (haptic(6), copies.onMove())} />
					{copies.onTemplate && <Row icon="save" label="Save as template" sub={copies.templateSub} disabled={copies.templateDisabled} onClick={() => (haptic(6), copies.onTemplate?.())} />}
					{copies.form}
				</Group>
			)}
			{network}
			{deleteMachine && (
				<Group title="Delete">
					<button type="button" className="btn danger block" disabled={deleteMachine.disabled} onClick={() => (haptic(8), deleteMachine.onDelete())}>
						{deleteMachine.label}
					</button>
				</Group>
			)}
		</div>
	)
}
