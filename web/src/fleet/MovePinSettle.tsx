import {useEffect, useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from '../api'
import {usePins} from './PinButton'
import {loadMovePins, MOVE_PIN_EVENT, MOVE_PIN_KEY, saveMovePins} from './movePin'
import {settleMovePins} from './pins'
import {safeSession} from '../safeStorage'

type TransferRow = {id: string; state: string; kind: string}

export function MovePinSettle() {
	const pins = usePins()
	const [pending, setPending] = useState(() => loadMovePins(safeSession.get(MOVE_PIN_KEY)))
	const waiting = Object.keys(pending).length > 0
	useEffect(() => {
		const refresh = () => setPending(loadMovePins(safeSession.get(MOVE_PIN_KEY)))
		window.addEventListener(MOVE_PIN_EVENT, refresh)
		return () => window.removeEventListener(MOVE_PIN_EVENT, refresh)
	}, [])
	const jobs = useQuery({
		queryKey: ['transfers.list'],
		queryFn: () => query<TransferRow[]>('transfers.list'),
		enabled: waiting,
		refetchInterval: waiting ? 2000 : false,
	})
	useEffect(() => {
		if (!jobs.data || !waiting) return
		const settled = settleMovePins(pending, jobs.data, pins.pins)
		if (settled.pins !== pins.pins) pins.commit(settled.pins)
		if (settled.pending !== pending) {
			saveMovePins(settled.pending)
			setPending(settled.pending)
		}
	}, [jobs.data, pending, pins, waiting])
	return null
}
