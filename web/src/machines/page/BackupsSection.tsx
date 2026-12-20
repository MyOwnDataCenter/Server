// One backup list. Folder backups are a second group, passed through when the connector granted them.
import {useState, type ReactNode} from 'react'

import {Icon} from '../../icons'
import {Group, Row} from '../../ui'

export type BackupRow = {id: string; date: string; size: string; notes?: string; live?: boolean}
export type BackupDestination = {id: string; name: string; online?: boolean}
export type BackupNotice = {text?: string; count?: number; offline?: boolean}

const DEST_OFFLINE = 'The destination is off or not responding'
export const PREVIOUS_OFFLINE = 'The previous computer is off or not responding'

export function leftoverMoveStarted(result: unknown) {
	return Number((result as {started?: number} | null)?.started) > 0
}

const VM_HOST_FOOTER = 'Backups are saved in Home → Backups → Machines, so you can see them in Files and copy them to another drive or a pool.'
const CONTAINER_HOST_FOOTER = 'A backup is a single file with the whole container (without its snapshots), kept on the computer that hosts this container.'
const CONTAINER_SERVER_FOOTER = 'A backup is a single file with the whole container (without its snapshots), kept in My Own Data Center’s data folder on this server.'

function destName(dest: string | undefined, destinations: BackupDestination[] = []) {
	return destinations.find((row) => row.id === dest)?.name || dest || 'the destination'
}

export function vmBackupFooter({customize = false, dest, destinations = []}: {customize?: boolean; dest?: string; destinations?: BackupDestination[]} = {}) {
	if (!customize) return VM_HOST_FOOTER
	if (!dest || dest === 'server') return 'Backups are saved in Home → Backups → Machines on this server.'
	return `Backups are saved on ${destName(dest, destinations)} in that computer’s connector data folder, vms/backups.`
}

export function vmBackupDeleteBody({customize = false, dest, destinations = []}: {customize?: boolean; dest?: string; destinations?: BackupDestination[]} = {}) {
	if (!customize || !dest || dest === 'server') return 'Its files are deleted from Home → Backups → Machines. This can’t be undone.'
	return `Its files are deleted from ${destName(dest, destinations)} in that computer’s connector data folder, vms/backups. This can’t be undone.`
}

export function containerBackupFooter({
	customize = false,
	dest,
	hostId,
	destinations = [],
}: {
	customize?: boolean
	dest?: string
	hostId?: string
	destinations?: BackupDestination[]
} = {}) {
	if (!customize) return hostId ? CONTAINER_HOST_FOOTER : CONTAINER_SERVER_FOOTER
	if (!dest || dest === 'server') return 'A backup is a single file with the whole container (without its snapshots), kept in this server’s data folder, container-backups.'
	return `A backup is a single file with the whole container (without its snapshots), kept on ${destName(dest, destinations)} in container-backups.`
}

export function BackupsSection({
	rows,
	footer,
	onBackup,
	onRestore,
	onDelete,
	folderBackups,
	extra,
	machineCopies = true,
	askNotes = false,
	notesHint,
	disabled = false,
	pending = false,
	rowLocked = pending,
	running,
	empty = 'No backups yet.',
	loading = false,
	error,
	below,
	customize = false,
	dest,
	destinations = [],
	notice,
	destOffline = false,
	hostGone = false,
	previousOffline = false,
	onCustomize,
	onDest,
	onMove,
	placePending = false,
}: {
	rows: BackupRow[]
	footer: string
	onBackup: (notes: string) => void | Promise<unknown>
	onRestore: (id: string) => void
	onDelete: (id: string) => void
	folderBackups?: ReactNode
	extra?: ReactNode
	machineCopies?: boolean
	askNotes?: boolean
	notesHint?: string
	disabled?: boolean
	pending?: boolean
	/** Row Restore and Delete. Defaults to `pending`. A container passes its busy rule here. */
	rowLocked?: boolean
	running?: string
	empty?: string
	loading?: boolean
	error?: string | null
	below?: (row: BackupRow) => ReactNode
	customize?: boolean
	dest?: string
	destinations?: BackupDestination[]
	notice?: BackupNotice | null
	destOffline?: boolean
	hostGone?: boolean
	previousOffline?: boolean
	onCustomize?: (on: boolean) => void
	onDest?: (dest: string) => void
	onMove?: () => void
	placePending?: boolean
}) {
	if (destOffline) rowLocked = true
	const [asking, setAsking] = useState(false)
	const [notes, setNotes] = useState('')
	const leftover = !!notice?.text && (notice.count == null || notice.count > 0)
	const showPreviousOffline = leftover && previousOffline === true
	const picker = destinations.some((row) => row.id === dest) || !dest ? destinations : [...destinations, {id: dest, name: dest}]
	const start = () => {
		const result = onBackup(notes)
		if (result && typeof (result as Promise<unknown>).then === 'function') {
			void Promise.resolve(result).then(
				() => {
					setAsking(false)
					setNotes('')
				},
				() => {},
			)
			return
		}
		setAsking(false)
		setNotes('')
	}
	return (
		<div className="machine-section" style={{display: 'grid', gap: 12, minWidth: 0}}>
			{machineCopies && (
				<Group title="Backups" footer={footer || undefined}>
					<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '10px 12px', alignItems: 'center'}}>
						<button
							type="button"
							className="btn small primary"
							disabled={disabled || pending}
							aria-expanded={askNotes ? asking : undefined}
							onClick={() => (askNotes ? setAsking((open) => !open) : onBackup(''))}
						>
							<Icon name="save" size={15} /> Back up now
						</button>
						{running ? (
							<span className="muted mx-small">
								<span className="spinner" /> {running}
							</span>
						) : null}
					</div>
					<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '0 12px 10px', alignItems: 'center'}}>
						<label style={{display: 'inline-flex', gap: 6, alignItems: 'center'}}>
							<input type="checkbox" checked={customize} disabled={placePending} onChange={(e) => onCustomize?.(e.target.checked)} />
							Customize
						</label>
						{customize ? (
							<select className="field" aria-label="Destination" value={dest ?? ''} disabled={placePending} onChange={(e) => onDest?.(e.target.value)} style={{maxWidth: 220}}>
								{picker.map((row) => (
									<option key={row.id} value={row.id}>
										{row.name}
									</option>
								))}
							</select>
						) : null}
					</div>
					{askNotes && asking && (
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '0 12px 12px', alignItems: 'end'}}>
							<label style={{flex: '1 1 180px', minWidth: 0, display: 'grid', gap: 4}}>
								<span>Notes</span>
								<input className="field" aria-label="Notes" value={notes} placeholder="Before upgrading" onChange={(e) => setNotes(e.target.value.slice(0, 500))} />
								{notesHint ? <small className="muted">{notesHint}</small> : null}
							</label>
							<button type="button" className="btn small primary" disabled={pending} onClick={start}>
								Start backup
							</button>
						</div>
					)}
					{destOffline ? (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{DEST_OFFLINE}
						</div>
					) : null}
					{leftover ? (
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px 10px', alignItems: 'center'}}>
							<span>{notice?.text}</span>
							{showPreviousOffline ? <span>{PREVIOUS_OFFLINE}</span> : null}
							<button type="button" className="btn small" disabled={placePending} onClick={() => onMove?.()}>
								Move
							</button>
						</div>
					) : null}
					{loading && <p className="quiet" style={{padding: '4px 12px'}}>Loading…</p>}
					{error && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{error}
						</div>
					)}
					{!loading && !error && rows.length === 0 && <p className="quiet" style={{padding: '4px 12px'}}>{empty}</p>}
					{rows.map((row) => (
						<div key={row.id}>
							<Row
								icon="restore"
								label={row.date}
								sub={[row.size, row.notes].filter(Boolean).join(' · ') || undefined}
								value={row.live ? <em className="mx-tag">live</em> : undefined}
								trailing={
									<span style={{display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end'}}>
										{hostGone ? null : (
											<button type="button" className="btn small" disabled={rowLocked} aria-label={`Restore the backup from ${row.date}`} onClick={() => onRestore(row.id)}>
												Restore
											</button>
										)}
										<button type="button" className="btn small danger" disabled={rowLocked} aria-label={`Delete the backup from ${row.date}`} onClick={() => onDelete(row.id)}>
											<Icon name="trash" size={14} /> Delete
										</button>
									</span>
								}
							/>
							{below?.(row)}
						</div>
					))}
				</Group>
			)}
			{folderBackups ? <Group title="Folder backups">{folderBackups}</Group> : null}
			{extra}
		</div>
	)
}
