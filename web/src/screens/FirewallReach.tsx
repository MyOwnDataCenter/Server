import {useEffect, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {Row, haptic, useToast} from '../ui'

type Reach = {mode: 'private' | 'public' | 'unknown'; waiting: boolean; until: number | null; available: boolean}

const CHOICE = {
	private: 'Home network and Tailscale',
	public: 'Any address',
} as const

export function FirewallReach() {
	const toast = useToast()
	const qc = useQueryClient()
	const reach = useQuery({
		queryKey: ['system.firewallReach'],
		queryFn: () => query<Reach>('system.firewallReach'),
		retry: false,
		staleTime: 15_000,
	})
	const [busy, setBusy] = useState(false)
	const [left, setLeft] = useState<number | null>(null)
	useEffect(() => {
		if (left == null || left <= 0) return
		const id = setTimeout(() => setLeft((n) => (n == null || n <= 1 ? 0 : n - 1)), 1000)
		return () => clearTimeout(id)
	}, [left])

	const data = reach.data
	if (reach.isSuccess && data?.available === false) {
		return <Row icon="shield" color="var(--green)" label="Who can reach this server" value="Run the installer again" />
	}

	async function pick(mode: 'private' | 'public') {
		if (busy || data?.mode === mode) return
		haptic(6)
		setBusy(true)
		setLeft(60)
		try {
			await mutate('system.setFirewallReach', {mode})
			await mutate('system.keepFirewall')
			setLeft(null)
			toast(mode === 'private' ? 'Only your home network and Tailscale can reach this server.' : 'Any address can reach this server.')
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} catch (error) {
			setLeft(null)
			toast(error instanceof Error ? error.message : 'That change was put back.', true)
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} finally {
			setBusy(false)
		}
	}

	const mode = data?.mode === 'private' || data?.mode === 'public' ? data.mode : null
	return (
		<>
			<Row icon="shield" color="var(--green)" label="Who can reach this server" value={mode ? CHOICE[mode] : data ? 'Not set' : ''} />
			<div className="row static" style={{minHeight: 56, gap: 8}}>
				<button type="button" className={mode === 'private' ? 'btn primary small' : 'btn small'} disabled={busy || !data} onClick={() => pick('private')}>
					Home network and Tailscale
				</button>
				<button type="button" className={mode === 'public' ? 'btn primary small' : 'btn small'} disabled={busy || !data} onClick={() => pick('public')}>
					Any address
				</button>
			</div>
			{left != null && (
				<p className="footer-note" role="status" style={{textAlign: 'left', margin: '0 16px 12px'}}>
					{left > 0 ? `Keeping this change. If this page stops loading, it puts itself back in ${left}s.` : 'That change was put back.'}
				</p>
			)}
		</>
	)
}
