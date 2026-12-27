import {useEffect, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {Sheet, SheetHeader, useToast} from '../ui'
import {OPEN_MOVE_LEFTOVER, takePendingMoveLeftover, type MoveLeftoverOpen} from './openMember'

type LeftoverRow = {id: string; name: string}

export function MoveLeftoverHost() {
	const [open, setOpen] = useState<MoveLeftoverOpen | null>(() => takePendingMoveLeftover())
	useEffect(() => {
		const onOpen = (e: Event) => {
			const detail = (e as CustomEvent<MoveLeftoverOpen>).detail
			if (detail?.id) setOpen(detail)
		}
		window.addEventListener(OPEN_MOVE_LEFTOVER, onOpen)
		const pending = takePendingMoveLeftover()
		if (pending) setOpen(pending)
		return () => window.removeEventListener(OPEN_MOVE_LEFTOVER, onOpen)
	}, [])
	if (!open) return null
	return <MoveLeftoverSheet note={open} onClose={() => setOpen(null)} />
}

export function MoveLeftoverSheet({note, onClose}: {note: MoveLeftoverOpen; onClose: () => void}) {
	const toast = useToast()
	const qc = useQueryClient()
	const leftovers = useQuery({
		queryKey: ['machines.moveLeftovers'],
		queryFn: () => query<LeftoverRow[]>('machines.moveLeftovers'),
	})
	const row = (leftovers.data ?? []).find((item) => item.id === note.id)
	const name = row?.name || note.id
	const [busy, setBusy] = useState(false)

	const cleanup = async () => {
		setBusy(true)
		try {
			await mutate('machines.cleanupMoveLeftover', {id: note.id})
			await Promise.all([
				qc.invalidateQueries({queryKey: ['notifications.get']}),
				qc.invalidateQueries({queryKey: ['machines.moveLeftovers']}),
				qc.invalidateQueries({queryKey: ['machines.list']}),
				qc.invalidateQueries({queryKey: ['machines.tasks']}),
			])
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}

	return (
		<Sheet open onClose={onClose} label={name}>
			<SheetHeader title={name} subtitle="The source files could not be removed" onClose={onClose} />
			<button className="btn block primary" disabled={busy || !row} onClick={() => void cleanup()}>
				{busy && <span className="spinner" />}
				Cleanup
			</button>
		</Sheet>
	)
}
