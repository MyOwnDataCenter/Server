import {useEffect, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {Row, haptic, useToast} from '../ui'

type Reach = {mode: 'private' | 'public' | 'unknown'; waiting: boolean; until: number | null; available: boolean}

const CHOICE = {
	private: 'Home network and Tailscale',
	public: 'Any address',
} as const

const slow = {timeoutMs: 90_000}

export function FirewallReach() {
	const toast = useToast()
	const qc = useQueryClient()
	const reach = useQuery({
		queryKey: ['system.firewallReach'],
		queryFn: () => query<Reach>('system.firewallReach'),
		retry: false,
		staleTime: 15_000,
	})
	const lock = useRef(false)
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
		if (lock.current || data?.mode === mode) return
		lock.current = true
		haptic(6)
		setBusy(true)
		setLeft(60)
		let armed = false
		try {
			const changed = await mutate<{waiting: number; until: number}>('system.setFirewallReach', {mode}, slow)
			armed = true
			const secs = Number.isFinite(changed.until) ? Math.max(1, Math.ceil((changed.until - Date.now()) / 1000)) : 60
			setLeft(secs)
			// The server closed the connection that changed the rules. This request opens a new one.
			await mutate('system.keepFirewall', undefined, slow)
			setLeft(null)
			toast(mode === 'private' ? 'Only your home network and Tailscale can reach this server.' : 'Any address can reach this server.')
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} catch (error) {
			if (!armed) setLeft(null)
			toast(error instanceof Error ? error.message : 'That change was put back.', true)
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} finally {
			lock.current = false
			setBusy(false)
		}
	}

	async function undo() {
		if (lock.current) return
		lock.current = true
		setBusy(true)
		try {
			await mutate('system.undoFirewall', undefined, slow)
			setLeft(null)
			toast('The firewall change was put back.')
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} catch (error) {
			toast(error instanceof Error ? error.message : 'That change was put back.', true)
		} finally {
			lock.current = false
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
					{left > 0 ? `If a new connection cannot open this page, this change puts itself back in ${left}s.` : 'That change was put back.'}{' '}
					{left > 0 && (
						<button type="button" className="btn small" disabled={busy} onClick={undo}>
							Undo
						</button>
					)}
				</p>
			)}
		</>
	)
}
