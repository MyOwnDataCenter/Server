import {useId, useState, type ReactNode} from 'react'

import {Icon} from '../../icons'
import {Group, Row} from '../../ui'

export type SnapshotRow = {name: string; date: string; description?: string}

export function SnapshotsSection({
	rows,
	canChange,
	footnote,
	blocked,
	empty = 'No snapshots yet.',
	withDescription = false,
	currentMarker = false,
	nameValid,
	nameHint,
	cleanName,
	pending = false,
	onTake,
	onRestore,
	onDelete,
}: {
	rows: SnapshotRow[]
	canChange: boolean
	footnote: string | null
	blocked?: string
	empty?: string
	withDescription?: boolean
	currentMarker?: boolean
	nameValid?: (name: string) => boolean
	nameHint?: string
	cleanName?: (name: string) => string
	pending?: boolean
	onTake: (input: {name: string; description: string}) => void | Promise<unknown>
	onRestore: (name: string) => void
	onDelete: (name: string) => void
}) {
	const uid = useId()
	const [taking, setTaking] = useState(false)
	const [name, setName] = useState('')
	const [description, setDescription] = useState('')
	const valid = nameValid ? nameValid(name) : name.trim().length > 0
	const setSnapshotName = (value: string) => setName(cleanName ? cleanName(value) : value.slice(0, 40))
	const actions = (label: string, restore: () => void, remove: () => void): ReactNode => (
		<span style={{display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end'}}>
			<button type="button" className="btn small" disabled={!canChange || pending} onClick={restore}>
				Restore
			</button>
			<button type="button" className="btn small danger" disabled={!canChange || pending} aria-label={`Delete ${label}`} onClick={remove}>
				<Icon name="trash" size={14} /> Delete
			</button>
		</span>
	)
	return (
		<div className="machine-section" style={{display: 'grid', gap: 12, minWidth: 0}}>
			<Group title="Snapshots" footer={footnote ?? undefined}>
				<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '10px 12px', alignItems: 'center'}}>
					<button type="button" className="btn small primary" disabled={!canChange} aria-expanded={taking} onClick={() => setTaking((open) => !open)}>
						<Icon name="camera" size={15} /> Take snapshot
					</button>
					{!canChange && blocked ? <span className="muted mx-small">{blocked}</span> : null}
				</div>
				{taking && canChange && (
					<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '0 12px 12px', alignItems: 'end'}}>
						<div className="field" style={{flex: '1 1 140px', minWidth: 0, marginBottom: 0}}>
							<label htmlFor={`${uid}snapshot-name`}>Name</label>
							<input id={`${uid}snapshot-name`} aria-label="Snapshot name" value={name} onChange={(e) => setSnapshotName(e.target.value)} placeholder="before-upgrade" />
							{nameHint ? <small className="muted">{nameHint}</small> : null}
						</div>
						{withDescription && (
							<div className="field" style={{flex: '1 1 180px', minWidth: 0, marginBottom: 0}}>
								<label htmlFor={`${uid}snapshot-description`}>Description</label>
								<input id={`${uid}snapshot-description`} aria-label="Description" value={description} onChange={(e) => setDescription(e.target.value.slice(0, 500))} />
							</div>
						)}
						<button
							type="button"
							className="btn small primary"
							disabled={!valid || pending}
							onClick={() => {
								const clear = () => {
									setTaking(false)
									setName('')
									setDescription('')
								}
								const result = onTake({name, description})
								if (result && typeof (result as Promise<unknown>).then === 'function') {
									void Promise.resolve(result).then(clear, () => {})
									return
								}
								clear()
							}}
						>
							Take snapshot
						</button>
					</div>
				)}
				{rows.length === 0 && <p className="quiet" style={{padding: '4px 12px'}}>{empty}</p>}
				{rows.map((row) => (
					<Row
						key={row.name}
						icon="history"
						label={row.name}
						sub={[row.date, row.description].filter(Boolean).join(' · ') || undefined}
						trailing={actions(row.name, () => onRestore(row.name), () => onDelete(row.name))}
					/>
				))}
				{currentMarker && <Row icon="history" label="NOW" sub="You are here" />}
			</Group>
		</div>
	)
}
