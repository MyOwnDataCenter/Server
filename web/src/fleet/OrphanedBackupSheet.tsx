import {useEffect, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, SLOW_TIMEOUT_MS} from '../api'
import {Sheet, SheetHeader, useConfirm, useToast} from '../ui'
import {OPEN_ORPHANED_BACKUP, takePendingOrphanedBackup, type OrphanedBackupOpen} from './openMember'

type GuestGroup = {kind: 'guest'; id: string; name: string; count: number}
type ContainerGroup = {kind: 'container'; name: string; count: number}

export function OrphanedBackupHost() {
	const [open, setOpen] = useState<OrphanedBackupOpen | null>(() => takePendingOrphanedBackup())
	useEffect(() => {
		const onOpen = (e: Event) => {
			const detail = (e as CustomEvent<OrphanedBackupOpen>).detail
			if (detail?.kind && detail?.id) setOpen(detail)
		}
		window.addEventListener(OPEN_ORPHANED_BACKUP, onOpen)
		const pending = takePendingOrphanedBackup()
		if (pending) setOpen(pending)
		return () => window.removeEventListener(OPEN_ORPHANED_BACKUP, onOpen)
	}, [])
	if (!open) return null
	return <OrphanedBackupSheet note={open} onClose={() => setOpen(null)} />
}

export function OrphanedBackupSheet({note, onClose}: {note: OrphanedBackupOpen; onClose: () => void}) {
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const guests = useQuery({
		queryKey: ['machines.orphanedBackups'],
		queryFn: () => query<GuestGroup[]>('machines.orphanedBackups'),
		enabled: note.kind === 'guest',
	})
	const boxes = useQuery({
		queryKey: ['containers.orphanedBackups'],
		queryFn: () => query<ContainerGroup[]>('containers.orphanedBackups'),
		enabled: note.kind === 'container',
	})
	const row = note.kind === 'guest' ? (guests.data ?? []).find((g) => g.id === note.id) : (boxes.data ?? []).find((g) => g.name === note.id)
	const name = row?.name || note.id
	const count = row?.count ?? 0
	const countText = count === 1 ? '1 backup' : `${count} backups`
	const [busy, setBusy] = useState(false)

	const refresh = async () => {
		await Promise.all([
			qc.invalidateQueries({queryKey: ['notifications.get']}),
			qc.invalidateQueries({queryKey: ['machines.orphanedBackups']}),
			qc.invalidateQueries({queryKey: ['containers.orphanedBackups']}),
			qc.invalidateQueries({queryKey: ['machines.list']}),
			qc.invalidateQueries({queryKey: ['containers.list']}),
		])
	}

	const restore = async () => {
		setBusy(true)
		try {
			if (note.kind === 'guest') await mutate('machines.restoreOrphaned', {id: note.id}, {timeoutMs: SLOW_TIMEOUT_MS})
			else await mutate('containers.restoreOrphaned', {name: note.id}, {timeoutMs: SLOW_TIMEOUT_MS})
			await refresh()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}

	const remove = async () => {
		const ok = await confirm({
			title: 'Delete these backups?',
			body: `Every backup of ${name} will be removed from this server and from external storage.`,
			confirm: 'Delete',
			danger: true,
		})
		if (!ok) return
		setBusy(true)
		try {
			if (note.kind === 'guest') await mutate('machines.deleteOrphaned', {id: note.id}, {timeoutMs: SLOW_TIMEOUT_MS})
			else await mutate('containers.deleteOrphaned', {name: note.id}, {timeoutMs: SLOW_TIMEOUT_MS})
			await refresh()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}

	return (
		<Sheet open onClose={onClose} label={name}>
			<SheetHeader title={name} subtitle={countText} onClose={onClose} />
			<button className="btn block primary" disabled={busy || !row} onClick={() => void restore()}>
				{busy && <span className="spinner" />}
				Restore
			</button>
			<button className="btn block danger" disabled={busy || !row} style={{marginTop: 8}} onClick={() => void remove()}>
				Delete
			</button>
		</Sheet>
	)
}
