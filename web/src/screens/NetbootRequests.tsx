// "Network boot requested": when a computer that isn't on the network boot list asks to start from
// the network, the owner sees it right away, wherever they are in MODC (phone or desktop), and can let
// it start without finding it at the bottom of Settings → Network boot. Only new asks pop up: asks
// from before this page opened, and from computers already on the list, don't.
import {useEffect, useRef, useState} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {useUser} from '../data'
import {openSettingsPage} from '../desktop/settingsPage'
import {isOwner} from '../isOwner'
import {Field, Sheet, SheetHeader, haptic, useToast} from '../ui'
import type {NetbootStatus} from './NetBoot'
import {newAsks, type Seen} from './netbootAsks'

const ARCH: Record<string, string> = {bios: 'an older PC (BIOS)', uefi: 'a PC (UEFI)', arm64: 'an ARM computer'}

export function NetbootRequests() {
	const owner = isOwner(useUser().data)
	// Same query as the Network boot page; asked more often while network boot is on, so a computer
	// that is waiting is still waiting when you let it in.
	const status = useQuery({
		queryKey: ['netboot.status'],
		queryFn: () => query<NetbootStatus>('netboot.status'),
		enabled: owner,
		retry: false,
		refetchInterval: (q) => (q.state.data?.on ? 4_000 : 60_000),
	})
	const s = status.data
	const baseline = useRef<Map<string, number> | null>(null)
	const [dismissed, setDismissed] = useState<Map<string, number>>(() => new Map())
	const [name, setName] = useState('')
	const qc = useQueryClient()
	const toast = useToast()
	const allow = useMutation({
		mutationFn: (input: {mac: string; name?: string}) => mutate<NetbootStatus>('netboot.setMachine', input),
		onSuccess: (data) => {
			qc.setQueryData(['netboot.status'], data)
			toast('Allowed. If its network start gave up, start it from the network again.')
		},
		onError: (e: Error) => toast(e.message, true),
	})

	useEffect(() => {
		if (s && !baseline.current) baseline.current = new Map(s.seen.map((x) => [x.mac, x.at]))
	}, [s])

	const asks = s && baseline.current ? newAsks({on: s.on, who: s.who, seen: s.seen as Seen[], baseline: baseline.current, dismissed}) : []
	const ask = asks[0]
	useEffect(() => setName(''), [ask?.mac])
	if (!owner || !ask) return null

	const close = () => {
		haptic(4)
		setDismissed((d) => new Map(d).set(ask.mac, ask.at))
	}
	const letIn = () => {
		haptic(8)
		allow.mutate({mac: ask.mac, ...(name.trim() ? {name: name.trim()} : {})})
		setDismissed((d) => new Map(d).set(ask.mac, ask.at))
	}
	return (
		<Sheet open onClose={close} label="Network boot requested">
			<SheetHeader title="Network boot requested" subtitle={asks.length > 1 ? `${asks.length} computers are asking` : ask.mac} onClose={close} />
			<p className="muted" style={{margin: '0 4px 14px'}}>
				{`A computer${ARCH[ask.arch] ? `, ${ARCH[ask.arch]},` : ''} with network card ${ask.mac} is asking to start from this server. It isn’t on your list, so it hasn’t been answered.`}
			</p>
			<form
				onSubmit={(e) => {
					e.preventDefault()
					letIn()
				}}
			>
				<Field id="netboot-ask-name" label="Name (optional)" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Office laptop" />
				<button className="btn primary block" disabled={allow.isPending}>
					Allow
				</button>
			</form>
			<button type="button" className="btn block" style={{marginTop: 10}} onClick={close}>
				Not now
			</button>
			<button
				type="button"
				className="btn ghost block"
				style={{marginTop: 6}}
				onClick={() => {
					close()
					openSettingsPage('netboot')
				}}
			>
				Network boot settings
			</button>
		</Sheet>
	)
}
