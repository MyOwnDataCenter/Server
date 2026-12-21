import {useEffect, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, SLOW_TIMEOUT_MS} from '../api'
import {Sheet, SheetHeader, useConfirm, useToast} from '../ui'
import {OPEN_HASH_MISMATCH, takePendingHashMismatch, type HashMismatchOpen} from './openMember'

type GuestRow = {kind: 'guest'; id: string; name: string; host?: string; canFetch: boolean}
type ContainerRow = {kind: 'container'; file: string; name: string; host?: string; canFetch: boolean}

export function HashMismatchHost() {
	const [open, setOpen] = useState<HashMismatchOpen | null>(() => takePendingHashMismatch())
	useEffect(() => {
		const onOpen = (e: Event) => {
			const detail = (e as CustomEvent<HashMismatchOpen>).detail
			if (detail?.kind && detail?.id) setOpen(detail)
		}
		window.addEventListener(OPEN_HASH_MISMATCH, onOpen)
		const pending = takePendingHashMismatch()
		if (pending) setOpen(pending)
		return () => window.removeEventListener(OPEN_HASH_MISMATCH, onOpen)
	}, [])
	if (!open) return null
	return <HashMismatchSheet note={open} onClose={() => setOpen(null)} />
}

export function HashMismatchSheet({note, onClose}: {note: HashMismatchOpen; onClose: () => void}) {
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const guests = useQuery({
		queryKey: ['machines.hashMismatches'],
		queryFn: () => query<GuestRow[]>('machines.hashMismatches'),
		enabled: note.kind === 'guest',
	})
	const boxes = useQuery({
		queryKey: ['containers.hashMismatches'],
		queryFn: () => query<ContainerRow[]>('containers.hashMismatches'),
		enabled: note.kind === 'container',
	})
	const host = note.host || 'server'
	const row = note.kind === 'guest' ? (guests.data ?? []).find((g) => g.id === note.id && (g.host || 'server') === host) : (boxes.data ?? []).find((g) => g.file === note.id && (g.host || 'server') === host)
	const name = row?.name || note.id
	const canFetch = !!row?.canFetch
	const [busy, setBusy] = useState(false)

	const refresh = async () => {
		await Promise.all([
			qc.invalidateQueries({queryKey: ['notifications.get']}),
			qc.invalidateQueries({queryKey: ['machines.hashMismatches']}),
			qc.invalidateQueries({queryKey: ['containers.hashMismatches']}),
			qc.invalidateQueries({queryKey: ['machines.backups']}),
			qc.invalidateQueries({queryKey: ['containers.backups']}),
		])
	}

	const retry = async () => {
		setBusy(true)
		try {
			if (note.kind === 'guest') await mutate('machines.retryBackupHash', {backupId: note.id, host}, {timeoutMs: SLOW_TIMEOUT_MS})
			else await mutate('containers.retryBackupHash', {file: note.id, host}, {timeoutMs: SLOW_TIMEOUT_MS})
			await refresh()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}

	const fetchCopy = async () => {
		setBusy(true)
		try {
			if (note.kind === 'guest') await mutate('machines.fetchBackupCopy', {backupId: note.id, host}, {timeoutMs: SLOW_TIMEOUT_MS})
			else await mutate('containers.fetchBackupCopy', {file: note.id, host}, {timeoutMs: SLOW_TIMEOUT_MS})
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
			title: 'Delete this backup?',
			body: `Every copy of ${name} will be removed.`,
			confirm: 'Delete',
			danger: true,
		})
		if (!ok) return
		setBusy(true)
		try {
			if (note.kind === 'guest') await mutate('machines.deleteBackupHash', {backupId: note.id, host})
			else await mutate('containers.deleteBackupHash', {file: note.id, host})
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
			<SheetHeader title={name} subtitle="This backup does not match its hash" onClose={onClose} />
			<button className="btn block primary" disabled={busy || !row} onClick={() => void retry()}>
				{busy && <span className="spinner" />}
				Retry
			</button>
			{canFetch && (
				<button className="btn block" disabled={busy || !row} style={{marginTop: 8}} onClick={() => void fetchCopy()}>
					Fetch copy
				</button>
			)}
			<button className="btn block danger" disabled={busy || !row} style={{marginTop: 8}} onClick={() => void remove()}>
				Delete
			</button>
		</Sheet>
	)
}
