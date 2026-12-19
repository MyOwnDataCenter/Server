import {useEffect, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {ApiError, mutate, query} from '../api'
import {Row, haptic, useConfirm, useToast} from '../ui'

type Reach = {mode: 'private' | 'public' | 'unknown'; waiting: boolean; until: number | null; available: boolean}

const CHOICE = {
	private: 'Home network and Tailscale',
	public: 'Any address',
} as const

const slow = {timeoutMs: 90_000}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export function FirewallReach() {
	const toast = useToast()
	const confirm = useConfirm()
	const qc = useQueryClient()
	const reach = useQuery({
		queryKey: ['system.firewallReach'],
		queryFn: () => query<Reach>('system.firewallReach'),
		retry: false,
		staleTime: 15_000,
		refetchInterval: (q) => (q.state.data?.waiting ? 5_000 : false),
	})
	const lock = useRef(false)
	const autoKept = useRef<number | 'damaged' | null>(null)
	const [busy, setBusy] = useState(false)
	const [left, setLeft] = useState<number | null>(null)

	// After a reload the server still has the pending change and its deadline.
	useEffect(() => {
		const data = reach.data
		if (!data?.waiting) return
		if (data.until == null) {
			setLeft((n) => n ?? 0)
			return
		}
		const seconds = Math.max(1, Math.ceil((data.until - Date.now()) / 1000))
		setLeft(seconds)
	}, [reach.data?.waiting, reach.data?.until])

	useEffect(() => {
		if (left == null || left <= 0) return
		const id = setTimeout(() => setLeft((n) => (n == null || n <= 1 ? 0 : n - 1)), 1000)
		return () => clearTimeout(id)
	}, [left])

	async function keepChange() {
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				await mutate('system.keepFirewall', undefined, slow)
				return
			} catch (error) {
				// The server closes the connection used for the change. A client that races the
				// close can still land keep on the old connection; retry on the next one.
				if (!(error instanceof ApiError) || error.code !== 'STALE_CONNECTION' || attempt === 3) throw error
				await wait(150 * (attempt + 1))
			}
		}
	}

	async function confirmKeep() {
		if (lock.current) return
		lock.current = true
		setBusy(true)
		try {
			await keepChange()
			setLeft(null)
			toast('The firewall change was kept.')
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} catch (error) {
			toast(error instanceof Error ? error.message : 'The firewall change was not confirmed.', true)
			await qc.invalidateQueries({queryKey: ['system.firewallReach']})
		} finally {
			lock.current = false
			setBusy(false)
		}
	}

	// On reload, confirm the change over a fresh connection so the old rules do not
	// silently come back while the countdown is visible.
	useEffect(() => {
		const data = reach.data
		if (!data?.waiting || lock.current) return
		const key = data.until == null ? 'damaged' : data.until
		if (autoKept.current === key) return
		autoKept.current = key
		confirmKeep()
	}, [reach.data?.waiting, reach.data?.until])

	const data = reach.data
	if (reach.isSuccess && data?.available === false) {
		return <Row icon="shield" color="var(--green)" label="Who can reach this server" value="Run the installer again" />
	}

	async function pick(mode: 'private' | 'public') {
		if (lock.current || data?.mode === mode) return
		if (mode === 'public') {
			const ok = await confirm({
				title: 'Let any address reach this server?',
				body: 'This server, its machine forwards, and its app windows will accept connections from any address that can reach it. If a new connection cannot open this page, the change puts itself back.',
				confirm: 'Open it',
				danger: true,
				icon: 'network',
			})
			if (!ok) return
		}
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
			await keepChange()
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
	const waiting = left != null || Boolean(data?.waiting)
	const seconds = left != null ? left : data?.until != null ? Math.max(0, Math.ceil((data.until - Date.now()) / 1000)) : null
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
			{waiting && (
				<p className="footer-note" role="status" style={{textAlign: 'left', margin: '0 16px 12px'}}>
					{seconds != null && seconds > 0
						? `If a new connection cannot open this page, this change puts itself back in ${seconds}s.`
						: left === 0
							? 'That change was put back.'
							: 'A firewall change is waiting to be confirmed.'}{' '}
					{seconds !== 0 && (
						<button type="button" className="btn small" disabled={busy} onClick={confirmKeep}>
							Keep
						</button>
					)}{' '}
					<button type="button" className="btn small" disabled={busy} onClick={undo}>
						Undo
					</button>
				</p>
			)}
		</>
	)
}
