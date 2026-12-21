// One backup list. Folder backups are a second group, passed through when the connector granted them.
import {useId, useState, type ReactNode} from 'react'

import {Icon} from '../../icons'
import {Field, Group, Row, Segmented} from '../../ui'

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

function destLabel(dest: string | undefined, destinations: BackupDestination[] = [], destName?: string) {
	if (dest === 'system') return 'System Store'
	return destinations.find((row) => row.id === dest)?.name || destName || dest || 'the destination'
}

export type BackupPlace = 'system' | 'other' | 'host'

export function backupPlaceOf(customize: boolean, dest: string | undefined, host = 'server'): BackupPlace {
	if (dest === 'system') return 'system'
	if (customize && dest && dest !== host && dest !== 'server') return 'other'
	if (customize && dest === 'server' && host !== 'server') return 'other'
	return 'host'
}

// Turning Customize on must pick a listed online destination. The host is the current dest while Customize is off, and that host can be offline.
export function customizeOnDest(dest: string | undefined, destinations: BackupDestination[] = [], fallback = 'server') {
	if (dest && destinations.some((row) => row.id === dest)) return dest
	if (fallback && destinations.some((row) => row.id === fallback)) return fallback
	return destinations[0]?.id || 'server'
}

export function vmBackupFooter({customize = false, dest, destName, destinations = []}: {customize?: boolean; dest?: string; destName?: string; destinations?: BackupDestination[]} = {}) {
	if (!customize) return VM_HOST_FOOTER
	if (dest === 'system') return 'Backups go to the System Store on this server, then to the destinations set on Backups.'
	if (!dest || dest === 'server') return 'Backups are saved in Home → Backups → Machines on this server.'
	return `Backups are saved on ${destLabel(dest, destinations, destName)}.`
}

export function vmBackupDeleteBody({customize = false, dest, destName, destinations = []}: {customize?: boolean; dest?: string; destName?: string; destinations?: BackupDestination[]} = {}) {
	if (dest === 'system') return 'Its files are deleted from the System Store. This can’t be undone.'
	if (!customize || !dest || dest === 'server') return 'Its files are deleted from Home → Backups → Machines. This can’t be undone.'
	return `Its files are deleted from ${destLabel(dest, destinations, destName)}. This can’t be undone.`
}

export function containerBackupFooter({
	customize = false,
	dest,
	hostId,
	destName,
	destinations = [],
}: {
	customize?: boolean
	dest?: string
	hostId?: string
	destName?: string
	destinations?: BackupDestination[]
} = {}) {
	if (!customize) return hostId ? CONTAINER_HOST_FOOTER : CONTAINER_SERVER_FOOTER
	if (dest === 'system') return 'A backup is a single file with the whole container (without its snapshots), kept in the System Store.'
	if (!dest || dest === 'server') return CONTAINER_SERVER_FOOTER
	return `A backup is a single file with the whole container (without its snapshots), kept on ${destLabel(dest, destinations, destName)}.`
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
	destName,
	destinations = [],
	host = 'server',
	notice,
	destOffline = false,
	hostGone = false,
	previousOffline = false,
	onCustomize,
	onDest,
	onPlace,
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
	destName?: string
	destinations?: BackupDestination[]
	host?: string
	notice?: BackupNotice | null
	destOffline?: boolean
	hostGone?: boolean
	previousOffline?: boolean
	onCustomize?: (on: boolean) => void
	onDest?: (dest: string) => void
	onPlace?: (place: BackupPlace, dest?: string) => void
	onMove?: () => void
	placePending?: boolean
}) {
	if (destOffline) rowLocked = true
	const [asking, setAsking] = useState(false)
	const [notes, setNotes] = useState('')
	const leftover = !!notice?.text && (notice.count == null || notice.count > 0)
	const showPreviousOffline = leftover && previousOffline === true
	const place = backupPlaceOf(customize, dest, host)
	const others = destinations.filter((row) => row.id !== 'system' && row.id !== host && (row.id !== 'server' || (dest === 'server' && host !== 'server')))
	const picker = others.some((row) => row.id === dest) || !dest || dest === 'system' || dest === host ? others : [...others, {id: dest, name: destName || dest}]
	const choosePlace = (next: BackupPlace) => {
		if (onPlace) {
			if (next === 'system') onPlace('system', 'system')
			else if (next === 'host') onPlace('host', host)
			else if (next === 'other') {
				const chosen = picker[0]?.id
				if (chosen) onPlace('other', chosen)
			}
			return
		}
		if (next === 'host') onCustomize?.(false)
		else {
			onCustomize?.(true)
			if (next === 'system') onDest?.('system')
			else if (next === 'other') {
				const chosen = picker[0]?.id
				if (chosen) onDest?.(chosen)
			}
		}
	}
	const destFieldId = useId()
	const notesFieldId = useId()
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
					<div className="row static" style={{minHeight: 56, padding: '8px 12px'}}>
						<Segmented
							label="Backup place"
							value={place}
							options={[
								{id: 'system', label: 'Backup to System Store'},
								{id: 'other', label: 'Other machine'},
								{id: 'host', label: 'This host'},
							]}
							onChange={(next) => !placePending && choosePlace(next)}
						/>
					</div>
					{place === 'other' ? (
						<div style={{padding: '8px 12px 12px'}}>
							<Field
								id={destFieldId}
								label="Other machine"
								control={
									<select id={destFieldId} className="field" value={dest ?? ''} disabled={placePending} onChange={(e) => (onPlace ? onPlace('other', e.target.value) : onDest?.(e.target.value))}>
										{picker.map((row) => (
											<option key={row.id} value={row.id}>
												{row.name}
											</option>
										))}
									</select>
								}
							/>
						</div>
					) : null}
					{askNotes && asking && (
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '0 12px 12px', alignItems: 'end'}}>
							<div style={{flex: '1 1 180px', minWidth: 0}}>
								<Field
									id={notesFieldId}
									label="Notes"
									hint={notesHint}
									value={notes}
									placeholder="Before upgrading"
									onChange={(e) => setNotes(e.target.value.slice(0, 500))}
								/>
							</div>
							<button type="button" className="btn small primary" disabled={pending} onClick={start} style={{marginBottom: 14}}>
								Start backup
							</button>
						</div>
					)}
					{destOffline ? (
						<div style={{padding: '8px 12px'}}>
							<div className="error" role="alert" style={{marginBottom: 0}}>
								<Icon name="alert" size={18} />
								{DEST_OFFLINE}
							</div>
						</div>
					) : null}
					{leftover ? (
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '8px 12px 12px', alignItems: 'center'}}>
							<span className="main" style={{flex: '1 1 180px', minWidth: 0}}>
								{notice?.text}
								{showPreviousOffline ? <span className="muted" style={{display: 'block'}}>{PREVIOUS_OFFLINE}</span> : null}
							</span>
							<button type="button" className="btn small" disabled={placePending} onClick={() => onMove?.()}>
								Move
							</button>
						</div>
					) : null}
					{loading && <p className="quiet" style={{padding: '4px 12px'}}>Loading…</p>}
					{error && (
						<div style={{padding: '8px 12px'}}>
							<div className="error" role="alert" style={{marginBottom: 0}}>
								<Icon name="alert" size={18} />
								{error}
							</div>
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
